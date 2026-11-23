// Shared helpers for the static infra harness (see infra.test.mjs).
//
// Everything here is static: no daemon, no network, no containers. The only
// external program used is `docker compose config`, which renders (and
// validates) a compose model without contacting the engine.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DOCKER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = resolve(DOCKER_DIR, '..');

export const composePath = (name) => join(DOCKER_DIR, `docker-compose.${name}.yml`);
export const read = (absOrDockerRelative) =>
  readFileSync(
    absOrDockerRelative.startsWith('/') ? absOrDockerRelative : join(DOCKER_DIR, absOrDockerRelative),
    'utf8',
  );

/** Variables a compose file marks as required: ${NAME:?message}. */
export function requiredVars(files) {
  const names = new Set();
  for (const f of files) {
    for (const m of read(f).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*):\?/g)) names.add(m[1]);
  }
  return [...names].sort();
}

let emptyEnvFile;
function emptyEnv() {
  if (!emptyEnvFile) {
    emptyEnvFile = join(mkdtempSync(join(tmpdir(), 'lunex-infra-')), 'empty.env');
    writeFileSync(emptyEnvFile, '');
  }
  return emptyEnvFile;
}

/**
 * Render one or more compose files with a clean, synthetic environment.
 *   omit    names of required variables to leave unset
 *   env     extra/override variables
 *   profiles  profile names to enable ('*' = all)
 * Returns { ok, model, stderr }.
 */
export function render(files, { omit = [], env = {}, profiles = ['*'] } = {}) {
  const abs = files.map((f) => (f.startsWith('/') ? f : join(DOCKER_DIR, f)));
  const dummy = {};
  for (const name of requiredVars(abs)) {
    if (!omit.includes(name)) dummy[name] = `dummy-${name.toLowerCase()}`;
  }
  const args = ['compose'];
  for (const f of abs) args.push('-f', f);
  args.push('--env-file', emptyEnv());
  for (const p of profiles) args.push('--profile', p);
  args.push('config', '--format', 'json');
  const res = spawnSync('docker', args, {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...dummy, ...env },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  let model = null;
  if (res.status === 0) {
    try {
      model = JSON.parse(res.stdout);
    } catch {
      model = null;
    }
  }
  return { ok: res.status === 0 && model !== null, model, stderr: res.stderr || '' };
}

/** Environment of a rendered service as an object. */
export const envOf = (svc) => svc?.environment ?? {};

/** Join Dockerfile continuation lines and drop comments: returns instructions. */
export function dockerfileInstructions(text) {
  const out = [];
  let cur = '';
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    if (cur === '' && (line.trim() === '' || line.trim().startsWith('#'))) continue;
    if (cur !== '' && line.trim().startsWith('#')) continue;
    if (line.endsWith('\\')) {
      cur += `${line.slice(0, -1)} `;
    } else {
      out.push((cur + line).trim());
      cur = '';
    }
  }
  if (cur) out.push(cur.trim());
  return out;
}

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, acc);
    else if (p.endsWith('.ts')) acc.push(p);
  }
  return acc;
}

/**
 * ABI files the API loads at runtime, derived from the source (read-only scan
 * of spot-api/src, tests excluded): PascalCase `Name.json` string literals.
 * Lower-case json names (deployment manifests) are not ABIs.
 */
export function abiFilesReferencedBySource() {
  const names = new Set();
  const loaderMentionsFrontendTree = [];
  for (const file of walk(join(REPO_ROOT, 'spot-api', 'src'))) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/['"`/]([A-Z][A-Za-z0-9]*\.json)['"`]/g)) names.add(m[1]);
    if (/lunes-dex-main/.test(text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''))) {
      loaderMentionsFrontendTree.push(relative(REPO_ROOT, file));
    }
  }
  return { names: [...names].sort(), loaderMentionsFrontendTree };
}

export const fileExists = (rel) => existsSync(join(REPO_ROOT, rel));
