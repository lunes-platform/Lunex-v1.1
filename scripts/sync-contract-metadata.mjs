#!/usr/bin/env node
// Copies ink! contract metadata from a contract build into the two
// directories that version it: spot-api/abis (API image, listing relayer)
// and lunes-dex-main/src/abis (DEX UI). Files are copied byte for byte.
//
// Usage:
//   node scripts/sync-contract-metadata.mjs <build-dir>          write both directories
//   node scripts/sync-contract-metadata.mjs <build-dir> --check  compare both directories with the build
//   node scripts/sync-contract-metadata.mjs --check              compare the two directories with each other
//
// Options:
//   --spot-dir <dir>      default: spot-api/abis
//   --frontend-dir <dir>  default: lunes-dex-main/src/abis
//
// <build-dir> holds one metadata file per contract directory, named after it
// (liquidity_lock.json, listing_manager.json, ...), as produced by
// `cargo contract build` for each Lunex/contracts/<dir>. Every file is
// validated (JSON object, contract.name, source.hash, spec.messages,
// spec.events) before anything is written; one invalid or missing file
// means nothing is written.
//
// The asymmetric pair bundle (<build-dir>/asymmetric_pair.contract: metadata
// plus wasm) is also required and is copied, byte for byte, into spot-api/abis
// only (the public /contract-bundle route serves it; the UI fetches it from
// the API). It must carry the wasm, name asymmetric_pair and have the same
// source.hash as asymmetric_pair.json. Exit codes: 0 ok, 1 invalid input or
// differences found, 2 usage error.

import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Contract directory → canonical metadata file name and ink! contract name. */
export const CONTRACTS = [
  { dir: 'asymmetric_pair', file: 'AsymmetricPair.json', contractName: 'asymmetric_pair' },
  { dir: 'copy_vault', file: 'CopyVault.json', contractName: 'copy_vault' },
  { dir: 'factory', file: 'Factory.json', contractName: 'factory_contract' },
  { dir: 'liquidity_lock', file: 'LiquidityLock.json', contractName: 'liquidity_lock' },
  { dir: 'listing_manager', file: 'ListingManager.json', contractName: 'listing_manager' },
  { dir: 'pair', file: 'Pair.json', contractName: 'pair_contract' },
  { dir: 'router', file: 'Router.json', contractName: 'router_contract' },
  { dir: 'spot_settlement', file: 'SpotSettlement.json', contractName: 'spot_settlement_contract' },
  { dir: 'staking', file: 'Staking.json', contractName: 'staking_contract' },
  { dir: 'wnative', file: 'WNative.json', contractName: 'wnative_contract' },
];

/** Bundle: build file, canonical name in spot-api/abis. */
export const BUNDLE = {
  source: 'asymmetric_pair.contract',
  file: 'AsymmetricPair.contract',
  contractName: 'asymmetric_pair',
  metadataFile: 'AsymmetricPair.json',
};

function usage(message) {
  if (message) console.error(`error: ${message}`);
  console.error(
    'usage: node scripts/sync-contract-metadata.mjs [<build-dir>] [--check] [--spot-dir <dir>] [--frontend-dir <dir>]',
  );
  process.exit(2);
}

function parseArgs(argv) {
  const opts = {
    buildDir: null,
    check: false,
    spotDir: join(REPO_ROOT, 'spot-api', 'abis'),
    frontendDir: join(REPO_ROOT, 'lunes-dex-main', 'src', 'abis'),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--spot-dir' || arg === '--frontend-dir') {
      const value = argv[++i];
      if (!value) usage(`${arg} needs a directory`);
      opts[arg === '--spot-dir' ? 'spotDir' : 'frontendDir'] = resolve(value);
    } else if (arg.startsWith('--')) usage(`unknown option ${arg}`);
    else if (opts.buildDir === null) opts.buildDir = resolve(arg);
    else usage(`unexpected argument ${arg}`);
  }
  if (!opts.buildDir && !opts.check) usage('a build directory is required to write');
  for (const dir of [opts.buildDir, opts.spotDir, opts.frontendDir]) {
    if (dir && !existsSync(dir)) usage(`directory not found: ${dir}`);
  }
  return opts;
}

/** Returns the list of problems of one metadata file (empty when valid). */
export function validateMetadata(content, entry) {
  let json;
  try {
    json = JSON.parse(content.toString('utf8'));
  } catch {
    return ['is not valid JSON'];
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return ['is not a JSON object'];
  const problems = [];
  const name = json.contract?.name;
  if (name !== entry.contractName) {
    problems.push(`contract.name is ${JSON.stringify(name)}, expected "${entry.contractName}"`);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(json.source?.hash ?? '')) {
    problems.push('source.hash is missing or not a 32-byte hex hash');
  }
  if (!Array.isArray(json.spec?.messages) || json.spec.messages.length === 0) {
    problems.push('spec.messages is missing or empty');
  }
  if (!Array.isArray(json.spec?.events)) problems.push('spec.events is missing');
  return problems;
}

/** Problems of a bundle; `metadata` is the matching metadata file content. */
export function validateBundle(content, metadata) {
  let json;
  try {
    json = JSON.parse(content.toString('utf8'));
  } catch {
    return ['is not valid JSON'];
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return ['is not a JSON object'];
  const problems = [];
  if (json.contract?.name !== BUNDLE.contractName) {
    problems.push(`contract.name is ${JSON.stringify(json.contract?.name)}, expected "${BUNDLE.contractName}"`);
  }
  const hash = json.source?.hash ?? '';
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) problems.push('source.hash is missing or not a 32-byte hex hash');
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(json.source?.wasm ?? '')) {
    problems.push('source.wasm is missing, empty or not hex');
  }
  if (metadata) {
    let metaHash;
    try {
      metaHash = JSON.parse(metadata.toString('utf8')).source?.hash;
    } catch {
      metaHash = undefined;
    }
    if (metaHash !== hash) problems.push(`source.hash differs from ${BUNDLE.metadataFile}`);
  }
  return problems;
}

function readIfPresent(file) {
  return existsSync(file) ? readFileSync(file) : null;
}

function loadBuild(buildDir) {
  const files = new Map();
  const problems = [];
  for (const entry of CONTRACTS) {
    const source = join(buildDir, `${entry.dir}.json`);
    const content = readIfPresent(source);
    if (!content) {
      problems.push(`${source}: missing`);
      continue;
    }
    for (const p of validateMetadata(content, entry)) problems.push(`${source}: ${p}`);
    files.set(entry.file, content);
  }
  const bundleSource = join(buildDir, BUNDLE.source);
  const bundle = readIfPresent(bundleSource);
  if (!bundle) problems.push(`${bundleSource}: missing`);
  else {
    const metadata = files.get(BUNDLE.metadataFile);
    for (const p of validateBundle(bundle, metadata).map((m) => m.replace(BUNDLE.metadataFile, 'asymmetric_pair.json'))) {
      problems.push(`${bundleSource}: ${p}`);
    }
    files.set(BUNDLE.file, bundle);
  }
  const known = new Set(CONTRACTS.map((c) => `${c.dir}.json`));
  const ignored = readdirSync(buildDir).filter((f) => f.endsWith('.json') && !known.has(f));
  return { files, problems, ignored };
}

function check(opts) {
  const differences = [];
  const build = opts.buildDir ? loadBuild(opts.buildDir) : null;
  if (build) differences.push(...build.problems);
  for (const entry of CONTRACTS) {
    const spot = readIfPresent(join(opts.spotDir, entry.file));
    const front = readIfPresent(join(opts.frontendDir, entry.file));
    if (!spot) differences.push(`${join(opts.spotDir, entry.file)}: missing`);
    if (!front) differences.push(`${join(opts.frontendDir, entry.file)}: missing`);
    if (spot && front && !spot.equals(front)) {
      differences.push(`${entry.file}: ${opts.spotDir} and ${opts.frontendDir} differ`);
    }
    const built = build?.files.get(entry.file);
    if (built) {
      if (spot && !spot.equals(built)) differences.push(`${entry.file}: ${opts.spotDir} differs from the build`);
      if (front && !front.equals(built)) differences.push(`${entry.file}: ${opts.frontendDir} differs from the build`);
    }
  }
  const spotBundlePath = join(opts.spotDir, BUNDLE.file);
  const spotBundle = readIfPresent(spotBundlePath);
  if (!spotBundle) differences.push(`${spotBundlePath}: missing`);
  else {
    for (const p of validateBundle(spotBundle, readIfPresent(join(opts.spotDir, BUNDLE.metadataFile)))) {
      differences.push(`${BUNDLE.file}: ${p.replace(BUNDLE.metadataFile, 'asymmetric_pair.json')}`);
    }
    const built = build?.files.get(BUNDLE.file);
    if (built && !spotBundle.equals(built)) {
      differences.push(`${BUNDLE.file}: ${opts.spotDir} differs from the build`);
    }
  }
  if (differences.length) {
    console.error(`contract metadata out of sync (${differences.length}):`);
    for (const d of differences) console.error(`  - ${d}`);
    process.exit(1);
  }
  console.log(`contract metadata in sync (${CONTRACTS.length} files + bundle)`);
}

function write(opts) {
  const build = loadBuild(opts.buildDir);
  if (build.problems.length) {
    console.error('refusing to write: invalid build output');
    for (const p of build.problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  for (const dir of [opts.spotDir, opts.frontendDir]) {
    for (const entry of CONTRACTS) {
      const target = join(dir, entry.file);
      const tmp = `${target}.${process.pid}.tmp`;
      writeFileSync(tmp, build.files.get(entry.file));
      renameSync(tmp, target);
    }
    console.log(`wrote ${CONTRACTS.length} files to ${dir}`);
  }
  const bundleTarget = join(opts.spotDir, BUNDLE.file);
  const bundleTmp = `${bundleTarget}.${process.pid}.tmp`;
  writeFileSync(bundleTmp, build.files.get(BUNDLE.file));
  renameSync(bundleTmp, bundleTarget);
  console.log(`wrote ${BUNDLE.file} to ${opts.spotDir}`);
  for (const f of build.ignored) console.log(`ignored ${f} (no consumer of this metadata)`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.check) check(opts);
  else write(opts);
}
