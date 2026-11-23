/**
 * The listing relayer is a spot-api worker: compiled into dist/workers and
 * started from the API image with only the container environment.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as relayer from '../workers/listing-relayer';

const SPOT_API_DIR = path.resolve(__dirname, '..', '..');
const REPO_ROOT = path.resolve(SPOT_API_DIR, '..');
const VERSIONED_MANAGER = path.join(
  SPOT_API_DIR,
  'abis',
  'ListingManager.json',
);

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lunex-relayer-'));
}

describe('listing relayer worker', () => {
  it('exports an entry point and does not start on import', () => {
    expect(typeof relayer.runListingRelayer).toBe('function');
  });

  it('reads both metadata files from spot-api/abis by default', () => {
    expect(relayer.relayerMetadataPaths({})).toEqual({
      manager: path.join(SPOT_API_DIR, 'abis', 'ListingManager.json'),
      lock: path.join(SPOT_API_DIR, 'abis', 'LiquidityLock.json'),
    });
  });

  it('keeps the metadata path overrides', () => {
    expect(
      relayer.relayerMetadataPaths({
        LISTING_MANAGER_METADATA_PATH: '/srv/lm.json',
        LIQUIDITY_LOCK_METADATA_PATH: '/srv/ll.json',
      }),
    ).toEqual({ manager: '/srv/lm.json', lock: '/srv/ll.json' });
  });

  it('refuses to start when the LiquidityLock metadata is missing', () => {
    const missing = path.join(tempDir(), 'LiquidityLock.json');
    expect(() =>
      relayer.loadRelayerMetadata({
        LISTING_MANAGER_METADATA_PATH: VERSIONED_MANAGER,
        LIQUIDITY_LOCK_METADATA_PATH: missing,
      }),
    ).toThrow(missing);
  });

  it('refuses to start when the ListingManager metadata is not JSON', () => {
    const bad = path.join(tempDir(), 'ListingManager.json');
    fs.writeFileSync(bad, '{');
    expect(() =>
      relayer.loadRelayerMetadata({
        LISTING_MANAGER_METADATA_PATH: bad,
        LIQUIDITY_LOCK_METADATA_PATH: VERSIONED_MANAGER,
      }),
    ).toThrow(/ListingManager.*not valid JSON/);
  });

  it('loads both files when they are present', () => {
    const loaded = relayer.loadRelayerMetadata({
      LISTING_MANAGER_METADATA_PATH: VERSIONED_MANAGER,
      LIQUIDITY_LOCK_METADATA_PATH: VERSIONED_MANAGER,
    });
    expect(Object.keys(loaded).sort()).toEqual(['lock', 'manager']);
    expect(loaded.manager).toHaveProperty('spec');
  });

  it('runs without a .env file (production passes the environment directly)', () => {
    const absent = path.join(tempDir(), '.env');
    expect(relayer.loadLocalEnv(absent)).toBe(false);
  });

  it('loads a local .env file when one exists', () => {
    const file = path.join(tempDir(), '.env');
    fs.writeFileSync(file, 'LUNEX_RELAYER_TEST_ONLY_VALUE=1\n');
    try {
      expect(relayer.loadLocalEnv(file)).toBe(true);
      expect(process.env.LUNEX_RELAYER_TEST_ONLY_VALUE).toBe('1');
    } finally {
      delete process.env.LUNEX_RELAYER_TEST_ONLY_VALUE;
    }
  });

  it('sends ADMIN_SECRET only in the Authorization header, never in a URL', () => {
    const source = fs.readFileSync(
      path.join(SPOT_API_DIR, 'src', 'workers', 'listing-relayer.ts'),
      'utf8',
    );
    const uses = source
      .split('\n')
      .filter((line) => line.includes('${ADMIN_SECRET}'));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) {
      expect(line.trim()).toBe("'Authorization': `Bearer ${ADMIN_SECRET}`,");
    }
  });

  it('keeps no second copy of the relayer logic under scripts/', () => {
    const shim = path.join(REPO_ROOT, 'scripts', 'listing-relayer.ts');
    if (!fs.existsSync(shim)) return;
    const code = fs
      .readFileSync(shim, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('//'));
    expect(code.length).toBeLessThanOrEqual(2);
    expect(code.join('\n')).toContain('spot-api/src/workers/listing-relayer');
  });
});

describe('listing relayer withdraw finalization', () => {
  const originalFetch = global.fetch;

  function mockFetch(status: number, body: unknown): jest.Mock {
    const fn = jest.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
    global.fetch = fn as unknown as typeof fetch;
    return fn;
  }

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('posts the finalized withdraw for the lock id', async () => {
    const fn = mockFetch(200, { message: 'Lock withdrawal finalized' });
    await expect(
      relayer.withdrawLockRecord(7, '5Owner', '0xabc'),
    ).resolves.toBeUndefined();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(String(fn.mock.calls[0][0])).toMatch(
      /\/api\/v1\/listing\/lock\/onchain\/7\/withdraw-finalized$/,
    );
  });

  it('treats a lock already marked withdrawn as done (replay of a finalized unlock)', async () => {
    mockFetch(400, { error: 'Already withdrawn' });
    await expect(
      relayer.withdrawLockRecord(7, '5Owner', '0xabc'),
    ).resolves.toBeUndefined();
  });

  it.each([
    [400, { error: 'Lock not found' }],
    [400, { error: 'Not the lock owner' }],
    [400, { error: 'Already withdrawn by another request' }],
    [400, {}],
    [401, { error: 'Already withdrawn' }],
    [409, { error: 'Already withdrawn' }],
    [500, { error: 'Already withdrawn' }],
    [503, { error: 'Service unavailable' }],
  ])('still fails on HTTP %i %j', async (status, body) => {
    mockFetch(status, body);
    await expect(
      relayer.withdrawLockRecord(7, '5Owner', '0xabc'),
    ).rejects.toThrow(/on-chain lock 7/);
  });
});
