// Test world for docker/deploy/lunex-deploy and the TLS bootstrap of
// scripts/provision-vps.sh: a temporary directory with fake docker/git/curl
// binaries (docker/tests/fakes) and a patched copy of the script that points at
// that directory instead of /opt/lunex, /etc/lunex and /var/lib.
//
// Nothing here touches a real daemon, repository or network.
//
// LUNEX_DEPLOY_SCRIPT=<path> runs the same scenarios against another version of
// the wrapper (used to show that the assertions fail on the previous one); the
// patch step is then lenient about constants that version does not have.

import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DOCKER_DIR, REPO_ROOT } from './lib.mjs';

// One wrapper run spawns many short processes: on a loaded machine the default
// can be too tight. LUNEX_TEST_TIMEOUT_MS raises it; a timeout is a null status.
const RUN_TIMEOUT_MS = Number(process.env.LUNEX_TEST_TIMEOUT_MS) || 60000;

const FAKES = join(dirname(fileURLToPath(import.meta.url)), 'fakes');
export const DEPLOY_SCRIPT = process.env.LUNEX_DEPLOY_SCRIPT || join(DOCKER_DIR, 'deploy', 'lunex-deploy');
export const SSH_SCRIPT = join(DOCKER_DIR, 'deploy', 'lunex-deploy-ssh');
export const PROVISION_SCRIPT = join(REPO_ROOT, 'scripts', 'provision-vps.sh');
const LENIENT = Boolean(process.env.LUNEX_DEPLOY_SCRIPT);

export const sha = (c, n = 40) => c.repeat(Math.ceil(n / c.length)).slice(0, n);
export const OLD = '1111111';
export const OLDER = '2222222';
export const NEW = '3333333';

function installFakes(bin) {
  mkdirSync(bin, { recursive: true });
  for (const f of readdirSync(FAKES)) {
    copyFileSync(join(FAKES, f), join(bin, f));
    chmodSync(join(bin, f), 0o755);
  }
}

function patchScript(text, { dir, bin }) {
  const replacements = [
    ['CONF=/etc/lunex/deploy.env', `CONF=${dir}/deploy.env`],
    ['STATE_DIR=/var/lib/lunex-deploy', `STATE_DIR=${dir}/state`],
    ['CONTRACT_ALLOW_FILE=/etc/lunex/contract-migrations.allow', `CONTRACT_ALLOW_FILE=${dir}/allow`],
    ['HEALTH_TRIES=24', 'HEALTH_TRIES=2'],
    ['export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', `export PATH=${bin}:/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin`],
  ];
  let out = text;
  for (const [from, to] of replacements) {
    if (!out.includes(from)) {
      if (LENIENT) continue;
      throw new Error(`deploy script no longer contains the line the harness rewrites: ${from}`);
    }
    out = out.replace(from, to);
  }
  if (!out.includes('/opt/lunex')) throw new Error('deploy script does not mention /opt/lunex');
  return out.split('/opt/lunex').join(`${dir}/opt/lunex`);
}

/**
 * Build a world. Options:
 *   lastGood, previousGood   recorded tags (prod stack)
 *   running                  services `ps -q` reports as existing
 *   apiTag                   tag of the api container running now
 *   head                     commit currently checked out
 *   badTags                  tags whose api health probe fails
 *   sandboxEnv               create docker/.env.sandbox
 *   files                    extra files for $FAKE (name -> content); fake switches:
 *                            has_fail, applied_fail, dump_fail (migration gate queries exit 1),
 *                            checkout_fail_for=<commit> (that checkout fails)
 */
export function makeWorld(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lunex-deploy-'));
  const bin = join(dir, 'bin');
  const fake = join(dir, 'fake');
  installFakes(bin);
  mkdirSync(fake, { recursive: true });
  mkdirSync(join(dir, 'opt', 'lunex', '.git'), { recursive: true });
  mkdirSync(join(dir, 'opt', 'lunex', 'docker'), { recursive: true });
  mkdirSync(join(dir, 'state'), { recursive: true });
  if (opts.sandboxEnv) writeFileSync(join(dir, 'opt', 'lunex', 'docker', '.env.sandbox'), '');
  writeFileSync(join(dir, 'deploy.env'), 'REGISTRY=ghcr.io\nIMAGE_PREFIX=lunes-project/lunex\nPUBLIC_HOST=lunex.example.org\nSANDBOX_HOST=sandbox.example.org\n');
  const apiTag = opts.apiTag ?? opts.lastGood ?? '';
  const files = {
    api_tag: apiTag,
    head: opts.head ?? sha('a'),
    running: (opts.running ?? ['api', 'postgres', 'nginx', 'listing-relayer', 'frontend']).join(' '),
    bad_tags: (opts.badTags ?? []).join(' '),
    has_table: 't',
    applied: '',
    migrations_sql: '-- LUNEX-MIGRATION 20250101_baseline\nCREATE TABLE "Baseline" (id int);\n',
    ...(opts.files ?? {}),
  };
  for (const [k, v] of Object.entries(files)) writeFileSync(join(fake, k), v);
  if (opts.lastGood) writeFileSync(join(dir, 'state', 'prod.last_good'), `${opts.lastGood}\n`);
  if (opts.previousGood) writeFileSync(join(dir, 'state', 'prod.previous_good'), `${opts.previousGood}\n`);
  const script = join(dir, 'lunex-deploy');
  writeFileSync(script, patchScript(readFileSync(DEPLOY_SCRIPT, 'utf8'), { dir, bin }));
  chmodSync(script, 0o755);

  const world = {
    dir,
    fake,
    run(args, env = {}) {
      const r = spawnSync('bash', [script, ...args], {
        encoding: 'utf8',
        env: { PATH: `${bin}:/usr/bin:/bin:/usr/local/bin`, HOME: dir, FAKE: fake, ...env },
        timeout: RUN_TIMEOUT_MS,
      });
      return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
    },
    set(name, content) {
      writeFileSync(join(fake, name), content);
    },
    log() {
      return existsSync(join(fake, 'log')) ? readFileSync(join(fake, 'log'), 'utf8').split('\n').filter(Boolean) : [];
    },
    /** index of the first log line matching (string or RegExp), -1 if none */
    idx(pattern, from = 0) {
      const lines = world.log();
      for (let i = from; i < lines.length; i++) {
        if (pattern instanceof RegExp ? pattern.test(lines[i]) : lines[i].includes(pattern)) return i;
      }
      return -1;
    },
    count(pattern) {
      return world.log().filter((l) => (pattern instanceof RegExp ? pattern.test(l) : l.includes(pattern))).length;
    },
    state(name) {
      const p = join(dir, 'state', name);
      return existsSync(p) ? readFileSync(p, 'utf8').trim() : null;
    },
    fakeFile(name) {
      const p = join(fake, name);
      return existsSync(p) ? readFileSync(p, 'utf8').trim() : null;
    },
    stateDirListing() {
      return readdirSync(join(dir, 'state'));
    },
    writeAllow(content) {
      writeFileSync(join(dir, 'allow'), content);
    },
    bin,
  };
  return world;
}

/** Patched copy of provision-vps.sh restricted to what the TLS bootstrap needs. */
export function makeProvisionWorld(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lunex-provision-'));
  const bin = join(dir, 'bin');
  const fake = join(dir, 'fake');
  installFakes(bin);
  mkdirSync(fake, { recursive: true });
  const app = join(dir, 'opt', 'lunex');
  mkdirSync(join(app, 'docker'), { recursive: true });
  writeFileSync(join(app, 'docker', '.env.prod'), '');
  const text = readFileSync(PROVISION_SCRIPT, 'utf8');
  if (!text.includes('APP_DIR="/opt/lunex"')) throw new Error('provision script no longer defines APP_DIR="/opt/lunex"');
  const script = join(dir, 'provision.sh');
  writeFileSync(script, text.replace('APP_DIR="/opt/lunex"', `APP_DIR="${app}"`));
  chmodSync(script, 0o755);
  const files = { running_state: 'true', ...(opts.files ?? {}) };
  for (const [k, v] of Object.entries(files)) writeFileSync(join(fake, k), v);
  return {
    dir,
    app,
    run(args, env = {}) {
      const r = spawnSync('bash', [script, ...args], {
        encoding: 'utf8',
        env: { PATH: `${bin}:/usr/bin:/bin:/usr/local/bin`, HOME: dir, FAKE: fake, ...env },
        timeout: RUN_TIMEOUT_MS,
      });
      return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
    },
    log() {
      const p = join(fake, 'log');
      return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean) : [];
    },
  };
}
