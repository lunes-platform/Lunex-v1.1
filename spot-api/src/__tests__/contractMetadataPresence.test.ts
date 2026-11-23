/**
 * Every contract metadata file that spot-api code loads must be versioned in
 * spot-api/abis (it ships in the API image) and be identical to the copy the
 * DEX UI uses in lunes-dex-main/src/abis. Both copies are written by
 * scripts/sync-contract-metadata.mjs from the contract build.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  ASYMMETRIC_BUNDLE_FILE,
  CONTRACT_METADATA,
  asymmetricBundleProblem,
} from '../utils/contractMetadata';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SPOT_ABIS = path.join(REPO_ROOT, 'spot-api', 'abis');
const FRONTEND_ABIS = path.join(REPO_ROOT, 'lunes-dex-main', 'src', 'abis');

// Loaded through the resolver, plus the settlement metadata that
// SPOT_CONTRACT_METADATA_PATH points at in the deploy templates.
const REQUIRED = [
  ...Object.values(CONTRACT_METADATA).map((entry) => entry.file),
  'SpotSettlement.json',
].sort();

// Produced only by the contract build: pending until the sync has run. Once
// the file exists in either directory it is checked like every other file.
const PENDING_UNTIL_SYNC = new Set(['LiquidityLock.json']);

const present = (dir: string, file: string) =>
  fs.existsSync(path.join(dir, file));

describe('contract metadata versioned in spot-api/abis', () => {
  for (const file of REQUIRED) {
    const pending =
      PENDING_UNTIL_SYNC.has(file) &&
      !present(SPOT_ABIS, file) &&
      !present(FRONTEND_ABIS, file);

    if (pending) {
      it.todo(
        `${file} is present in spot-api/abis and identical to lunes-dex-main/src/abis (run scripts/sync-contract-metadata.mjs on the contract build)`,
      );
      continue;
    }

    it(`${file} is present in spot-api/abis and identical to lunes-dex-main/src/abis`, () => {
      expect(present(SPOT_ABIS, file)).toBe(true);
      expect(present(FRONTEND_ABIS, file)).toBe(true);
      const spot = fs.readFileSync(path.join(SPOT_ABIS, file));
      const front = fs.readFileSync(path.join(FRONTEND_ABIS, file));
      expect(spot.equals(front)).toBe(true);
    });
  }

  it('only LiquidityLock.json may be pending', () => {
    expect([...PENDING_UNTIL_SYNC]).toEqual(['LiquidityLock.json']);
  });
});

// The asymmetric pair bundle (wasm + metadata) served by /contract-bundle.
// Produced by the contract build and copied by the sync script; pending until
// the sync has run, then checked against AsymmetricPair.json.
describe('asymmetric pair bundle versioned in spot-api/abis', () => {
  const bundleFile = path.join(SPOT_ABIS, ASYMMETRIC_BUNDLE_FILE);

  if (!fs.existsSync(bundleFile)) {
    it.todo(
      `${ASYMMETRIC_BUNDLE_FILE} is present in spot-api/abis with the wasm and the source.hash of AsymmetricPair.json (run scripts/sync-contract-metadata.mjs on the contract build)`,
    );
    return;
  }

  it(`${ASYMMETRIC_BUNDLE_FILE} is a valid bundle matching AsymmetricPair.json`, () => {
    expect(asymmetricBundleProblem(bundleFile, SPOT_ABIS)).toBeNull();
    const bundle = JSON.parse(fs.readFileSync(bundleFile, 'utf8'));
    const metadata = JSON.parse(
      fs.readFileSync(path.join(SPOT_ABIS, 'AsymmetricPair.json'), 'utf8'),
    );
    expect(bundle.source.hash).toBe(metadata.source.hash);
  });
});
