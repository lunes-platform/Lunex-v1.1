/**
 * scripts/sync-contract-metadata.mjs: copies a contract build's metadata into
 * spot-api/abis and lunes-dex-main/src/abis, and checks they agree. Every run
 * here targets temporary directories.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'sync-contract-metadata.mjs');
const VERSIONED = path.join(REPO_ROOT, 'spot-api', 'abis');

// Contract directory → canonical file, as the script maps them.
const CONTRACTS: Array<[string, string]> = [
  ['asymmetric_pair', 'AsymmetricPair.json'],
  ['copy_vault', 'CopyVault.json'],
  ['factory', 'Factory.json'],
  ['liquidity_lock', 'LiquidityLock.json'],
  ['listing_manager', 'ListingManager.json'],
  ['pair', 'Pair.json'],
  ['router', 'Router.json'],
  ['spot_settlement', 'SpotSettlement.json'],
  ['staking', 'Staking.json'],
  ['wnative', 'WNative.json'],
];

function tempDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lunex-sync-${label}-`));
}

/** A build directory made from the versioned metadata (test fixture only). */
function fixtureBuild(): string {
  const dir = tempDir('build');
  for (const [contractDir, file] of CONTRACTS) {
    if (file === 'LiquidityLock.json') {
      // No LiquidityLock metadata is versioned yet: derive a structurally
      // valid stand-in from ListingManager for the script's own tests.
      const json = JSON.parse(
        fs.readFileSync(path.join(VERSIONED, 'ListingManager.json'), 'utf8'),
      );
      json.contract.name = 'liquidity_lock';
      fs.writeFileSync(
        path.join(dir, `${contractDir}.json`),
        JSON.stringify(json),
      );
    } else {
      fs.copyFileSync(
        path.join(VERSIONED, file),
        path.join(dir, `${contractDir}.json`),
      );
    }
  }
  fs.writeFileSync(
    path.join(dir, 'asymmetric_pair.contract'),
    JSON.stringify(bundleFrom(path.join(dir, 'asymmetric_pair.json'))),
  );
  return dir;
}

/** A bundle (metadata + wasm) matching the metadata file at `metadataFile`. */
function bundleFrom(metadataFile: string) {
  const json = JSON.parse(fs.readFileSync(metadataFile, 'utf8'));
  json.source.wasm = '0x0061736d01000000';
  return json;
}

const BUNDLE = 'AsymmetricPair.contract';

function run(args: string[]) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
  });
  return { status: res.status, output: `${res.stdout}${res.stderr}` };
}

function targets() {
  const spot = tempDir('spot');
  const front = tempDir('front');
  return { spot, front, flags: ['--spot-dir', spot, '--frontend-dir', front] };
}

describe('contract metadata sync script', () => {
  it('writes byte-identical canonical files into both directories', () => {
    const build = fixtureBuild();
    const t = targets();
    const res = run([build, ...t.flags]);
    expect(res.status).toBe(0);
    for (const [contractDir, file] of CONTRACTS) {
      const built = fs.readFileSync(path.join(build, `${contractDir}.json`));
      expect(fs.readFileSync(path.join(t.spot, file)).equals(built)).toBe(true);
      expect(fs.readFileSync(path.join(t.front, file)).equals(built)).toBe(
        true,
      );
    }
    expect(run([build, '--check', ...t.flags]).status).toBe(0);
    expect(run(['--check', ...t.flags]).status).toBe(0);
  });

  it('reports build files without a consumer instead of copying them', () => {
    const build = fixtureBuild();
    fs.copyFileSync(
      path.join(build, 'pair.json'),
      path.join(build, 'psp22.json'),
    );
    const t = targets();
    const res = run([build, ...t.flags]);
    expect(res.status).toBe(0);
    expect(res.output).toContain('ignored psp22.json');
    expect(fs.readdirSync(t.spot).sort()).toEqual(
      [...CONTRACTS.map(([, file]) => file), BUNDLE].sort(),
    );
  });

  it.each([
    ['spec.events', (j: any) => delete j.spec.events],
    ['spec.messages', (j: any) => delete j.spec.messages],
    ['source.hash', (j: any) => delete j.source.hash],
    ['contract.name', (j: any) => (j.contract.name = 'router_contract')],
  ])('refuses to write anything when %s is invalid', (field, mutate) => {
    const build = fixtureBuild();
    const file = path.join(build, 'pair.json');
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    mutate(json);
    fs.writeFileSync(file, JSON.stringify(json));
    const t = targets();
    const res = run([build, ...t.flags]);
    expect(res.status).toBe(1);
    expect(res.output).toContain(field);
    expect(fs.readdirSync(t.spot)).toEqual([]);
    expect(fs.readdirSync(t.front)).toEqual([]);
  });

  it('refuses to write when a contract is missing from the build', () => {
    const build = fixtureBuild();
    fs.unlinkSync(path.join(build, 'liquidity_lock.json'));
    const t = targets();
    const res = run([build, ...t.flags]);
    expect(res.status).toBe(1);
    expect(res.output).toContain('liquidity_lock.json: missing');
    expect(fs.readdirSync(t.spot)).toEqual([]);
  });

  it('refuses a file that is not JSON', () => {
    const build = fixtureBuild();
    fs.writeFileSync(path.join(build, 'router.json'), 'not json');
    const t = targets();
    const res = run([build, ...t.flags]);
    expect(res.status).toBe(1);
    expect(res.output).toContain('is not valid JSON');
  });

  it('--check fails when the two directories differ', () => {
    const build = fixtureBuild();
    const t = targets();
    expect(run([build, ...t.flags]).status).toBe(0);
    fs.appendFileSync(path.join(t.front, 'Router.json'), '\n');
    const res = run(['--check', ...t.flags]);
    expect(res.status).toBe(1);
    expect(res.output).toContain('Router.json');
  });

  it('--check fails when a directory differs from the build', () => {
    const build = fixtureBuild();
    const t = targets();
    expect(run([build, ...t.flags]).status).toBe(0);
    fs.appendFileSync(path.join(build, 'factory.json'), ' ');
    const res = run([build, '--check', ...t.flags]);
    expect(res.status).toBe(1);
    expect(res.output).toContain('Factory.json');
    expect(res.output).toContain('differs from the build');
  });

  it('--check fails when a file is missing from both directories', () => {
    const t = targets();
    const res = run(['--check', ...t.flags]);
    expect(res.status).toBe(1);
    expect(res.output).toContain('LiquidityLock.json: missing');
  });

  it('needs a build directory to write', () => {
    expect(run([]).status).toBe(2);
  });

  describe('asymmetric pair bundle', () => {
    it('copies the bundle byte for byte into spot-api only', () => {
      const build = fixtureBuild();
      const t = targets();
      expect(run([build, ...t.flags]).status).toBe(0);
      const built = fs.readFileSync(
        path.join(build, 'asymmetric_pair.contract'),
      );
      expect(fs.readFileSync(path.join(t.spot, BUNDLE)).equals(built)).toBe(
        true,
      );
      expect(fs.existsSync(path.join(t.front, BUNDLE))).toBe(false);
      expect(run([build, '--check', ...t.flags]).status).toBe(0);
      expect(run(['--check', ...t.flags]).status).toBe(0);
    });

    it('refuses to write anything when the bundle is missing from the build', () => {
      const build = fixtureBuild();
      fs.unlinkSync(path.join(build, 'asymmetric_pair.contract'));
      const t = targets();
      const res = run([build, ...t.flags]);
      expect(res.status).toBe(1);
      expect(res.output).toContain('asymmetric_pair.contract: missing');
      expect(fs.readdirSync(t.spot)).toEqual([]);
      expect(fs.readdirSync(t.front)).toEqual([]);
    });

    it.each([
      ['source.wasm', (j: any) => delete j.source.wasm],
      ['source.wasm', (j: any) => (j.source.wasm = '0x')],
      ['source.hash', (j: any) => delete j.source.hash],
      ['contract.name', (j: any) => (j.contract.name = 'pair_contract')],
      [
        'differs from asymmetric_pair.json',
        (j: any) => (j.source.hash = `0x${'cd'.repeat(32)}`),
      ],
    ])(
      'refuses to write anything when the bundle has an invalid %s',
      (field, mutate) => {
        const build = fixtureBuild();
        const file = path.join(build, 'asymmetric_pair.contract');
        const json = JSON.parse(fs.readFileSync(file, 'utf8'));
        mutate(json);
        fs.writeFileSync(file, JSON.stringify(json));
        const t = targets();
        const res = run([build, ...t.flags]);
        expect(res.status).toBe(1);
        expect(res.output).toContain(field);
        expect(fs.readdirSync(t.spot)).toEqual([]);
      },
    );

    it('refuses a bundle that is not JSON', () => {
      const build = fixtureBuild();
      fs.writeFileSync(path.join(build, 'asymmetric_pair.contract'), 'nope');
      const t = targets();
      const res = run([build, ...t.flags]);
      expect(res.status).toBe(1);
      expect(res.output).toContain('is not valid JSON');
      expect(fs.readdirSync(t.spot)).toEqual([]);
    });

    it('--check fails when the bundle is missing from spot-api', () => {
      const build = fixtureBuild();
      const t = targets();
      expect(run([build, ...t.flags]).status).toBe(0);
      fs.unlinkSync(path.join(t.spot, BUNDLE));
      const res = run(['--check', ...t.flags]);
      expect(res.status).toBe(1);
      expect(res.output).toContain(`${BUNDLE}: missing`);
    });

    it('--check fails when the bundle differs from the build', () => {
      const build = fixtureBuild();
      const t = targets();
      expect(run([build, ...t.flags]).status).toBe(0);
      fs.appendFileSync(path.join(build, 'asymmetric_pair.contract'), ' ');
      const res = run([build, '--check', ...t.flags]);
      expect(res.status).toBe(1);
      expect(res.output).toContain(
        `${BUNDLE}: ${t.spot} differs from the build`,
      );
    });

    it('--check fails when the bundle does not match the AsymmetricPair metadata', () => {
      const build = fixtureBuild();
      const t = targets();
      expect(run([build, ...t.flags]).status).toBe(0);
      const file = path.join(t.spot, BUNDLE);
      const json = JSON.parse(fs.readFileSync(file, 'utf8'));
      json.source.hash = `0x${'cd'.repeat(32)}`;
      fs.writeFileSync(file, JSON.stringify(json));
      const res = run(['--check', ...t.flags]);
      expect(res.status).toBe(1);
      expect(res.output).toContain('differs from asymmetric_pair.json');
    });
  });
});
