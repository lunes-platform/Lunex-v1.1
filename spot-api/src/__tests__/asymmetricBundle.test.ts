/**
 * The asymmetric pair bundle (.contract: wasm + metadata) is served to the
 * client that instantiates the pair. Its default location is inside the API
 * directory (`abis/AsymmetricPair.contract`, part of the image); the env
 * variable only overrides it. Production refuses to boot when the file the
 * route would serve is not usable.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import express from 'express';
import request from 'supertest';

jest.mock('../services/asymmetricService', () => ({ asymmetricService: {} }));
jest.mock('../services/rebalancerService', () => ({ rebalancerService: {} }));
jest.mock('../services/asymmetricContractVerifier', () => ({
  verifyAsymmetricContract: jest.fn(),
}));

import asymmetricRouter from '../routes/asymmetric';
import {
  ASYMMETRIC_BUNDLE_ENV_VAR,
  ASYMMETRIC_BUNDLE_FILE,
  CONTRACT_METADATA_DIR,
  SPOT_API_ROOT,
  asymmetricBundleProblem,
  asymmetricBundlePath,
  readAsymmetricBundle,
} from '../utils/contractMetadata';
import { collectProductionConfigErrors } from '../utils/productionGuards';

const HASH = `0x${'ab'.repeat(32)}`;

function validBundle() {
  return {
    source: { hash: HASH, wasm: '0x0061736d01000000', language: 'ink! 5' },
    contract: { name: 'asymmetric_pair' },
    spec: { messages: [{ label: 'get_owner' }], events: [] },
  };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lunex-bundle-'));
}

function writeBundle(dir: string, content: unknown, name = 'bundle.contract') {
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    typeof content === 'string' ? content : JSON.stringify(content),
  );
  return file;
}

describe('asymmetric bundle location', () => {
  it('defaults to a file inside the API abis directory', () => {
    const resolved = asymmetricBundlePath({});
    expect(resolved).toBe(
      path.join(CONTRACT_METADATA_DIR, ASYMMETRIC_BUNDLE_FILE),
    );
    expect(ASYMMETRIC_BUNDLE_FILE).toBe('AsymmetricPair.contract');
    expect(path.relative(SPOT_API_ROOT, resolved).startsWith('..')).toBe(false);
  });

  it('lets the env variable override the default', () => {
    expect(
      asymmetricBundlePath({
        [ASYMMETRIC_BUNDLE_ENV_VAR]: '/srv/x/p.contract',
      }),
    ).toBe(path.resolve('/srv/x/p.contract'));
    expect(asymmetricBundlePath({ [ASYMMETRIC_BUNDLE_ENV_VAR]: '  ' })).toBe(
      path.join(CONTRACT_METADATA_DIR, ASYMMETRIC_BUNDLE_FILE),
    );
  });

  it('names the env variable ASYMMETRIC_CONTRACT_BUNDLE_PATH', () => {
    expect(ASYMMETRIC_BUNDLE_ENV_VAR).toBe('ASYMMETRIC_CONTRACT_BUNDLE_PATH');
  });
});

describe('asymmetricBundleProblem', () => {
  it('accepts a readable bundle inside the allowed directory', () => {
    const dir = tempDir();
    const file = writeBundle(dir, validBundle());
    expect(asymmetricBundleProblem(file, dir)).toBeNull();
  });

  it('rejects a missing file', () => {
    const dir = tempDir();
    expect(
      asymmetricBundleProblem(path.join(dir, 'nope.contract'), dir),
    ).toMatch(/not found/);
  });

  it('rejects a directory instead of a file', () => {
    const dir = tempDir();
    const sub = path.join(dir, 'sub.contract');
    fs.mkdirSync(sub);
    expect(asymmetricBundleProblem(sub, dir)).toMatch(/regular file/);
  });

  it('rejects a path outside the allowed directory', () => {
    const allowed = tempDir();
    const other = tempDir();
    const file = writeBundle(other, validBundle());
    expect(asymmetricBundleProblem(file, allowed)).toMatch(/outside/);
  });

  it('rejects a symlink that leaves the allowed directory', () => {
    const allowed = tempDir();
    const other = tempDir();
    const target = writeBundle(other, validBundle());
    const link = path.join(allowed, 'link.contract');
    fs.symlinkSync(target, link);
    expect(asymmetricBundleProblem(link, allowed)).toMatch(/outside/);
  });

  it('rejects a path with .. segments that leaves the allowed directory', () => {
    const allowed = tempDir();
    const other = tempDir();
    const file = writeBundle(other, validBundle());
    const sneaky = path.join(
      allowed,
      '..',
      path.basename(other),
      'bundle.contract',
    );
    expect(fs.existsSync(sneaky)).toBe(true);
    expect(asymmetricBundleProblem(sneaky, allowed)).toMatch(/outside/);
    expect(file).toBeTruthy();
  });

  it('rejects an unreadable file', () => {
    if (process.getuid && process.getuid() === 0) return; // root reads anything
    const dir = tempDir();
    const file = writeBundle(dir, validBundle());
    fs.chmodSync(file, 0o000);
    try {
      expect(asymmetricBundleProblem(file, dir)).toMatch(/not readable/);
    } finally {
      fs.chmodSync(file, 0o600);
    }
  });

  it.each([
    ['not JSON', 'not json'],
    ['a JSON array', '[]'],
    ['without source.wasm', { ...validBundle(), source: { hash: HASH } }],
    [
      'with an empty source.wasm',
      { ...validBundle(), source: { hash: HASH, wasm: '0x' } },
    ],
    [
      'with a non-hex source.wasm',
      { ...validBundle(), source: { hash: HASH, wasm: 'zz' } },
    ],
    [
      'without source.hash',
      { ...validBundle(), source: { wasm: '0x0061736d' } },
    ],
  ])('rejects a bundle that is %s', (_label, content) => {
    const dir = tempDir();
    const file = writeBundle(dir, content as any);
    expect(asymmetricBundleProblem(file, dir)).toMatch(/not a valid/);
  });
});

describe('readAsymmetricBundle', () => {
  it('returns the parsed bundle', () => {
    const dir = tempDir();
    const file = writeBundle(dir, validBundle());
    const bundle = readAsymmetricBundle({ [ASYMMETRIC_BUNDLE_ENV_VAR]: file });
    expect((bundle.source as any).wasm).toBe('0x0061736d01000000');
  });

  it('throws an error that does not carry the server path', () => {
    const missing = path.join(tempDir(), 'gone.contract');
    let message = '';
    try {
      readAsymmetricBundle({ [ASYMMETRIC_BUNDLE_ENV_VAR]: missing });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(ASYMMETRIC_BUNDLE_ENV_VAR);
    expect(message).not.toContain(missing);
  });
});

describe('asymmetricBundleProblem file names', () => {
  it('accepts a file whose name starts with two dots', () => {
    const dir = tempDir();
    const file = writeBundle(dir, validBundle(), '..x.contract');
    expect(asymmetricBundleProblem(file, dir)).toBeNull();
  });
});

describe('readAsymmetricBundle in production', () => {
  it('refuses a bundle outside the allowed directory', () => {
    const allowed = tempDir();
    const other = tempDir();
    const file = writeBundle(other, validBundle());
    const env = { NODE_ENV: 'production', [ASYMMETRIC_BUNDLE_ENV_VAR]: file };
    let message = '';
    try {
      readAsymmetricBundle(env, allowed);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(ASYMMETRIC_BUNDLE_ENV_VAR);
    expect(message).toMatch(/outside/);
    expect(message).not.toContain(file);
  });

  it('serves a bundle inside the allowed directory', () => {
    const allowed = tempDir();
    const file = writeBundle(allowed, validBundle());
    const env = { NODE_ENV: 'production', [ASYMMETRIC_BUNDLE_ENV_VAR]: file };
    expect((readAsymmetricBundle(env, allowed).source as any).hash).toBe(HASH);
  });

  it('keeps accepting a path outside the directory when not in production', () => {
    const allowed = tempDir();
    const file = writeBundle(tempDir(), validBundle());
    const env = { NODE_ENV: 'development', [ASYMMETRIC_BUNDLE_ENV_VAR]: file };
    expect(() => readAsymmetricBundle(env, allowed)).not.toThrow();
  });
});

describe('GET /contract-bundle', () => {
  const saved = process.env[ASYMMETRIC_BUNDLE_ENV_VAR];
  afterEach(() => {
    if (saved === undefined) delete process.env[ASYMMETRIC_BUNDLE_ENV_VAR];
    else process.env[ASYMMETRIC_BUNDLE_ENV_VAR] = saved;
  });

  const app = () => {
    const a = express();
    a.use('/api/v1/asymmetric', asymmetricRouter);
    return a;
  };

  it('serves the bundle with its wasm', async () => {
    const dir = tempDir();
    process.env[ASYMMETRIC_BUNDLE_ENV_VAR] = writeBundle(dir, validBundle());
    const res = await request(app()).get('/api/v1/asymmetric/contract-bundle');
    expect(res.status).toBe(200);
    expect(res.body.source.wasm).toBe('0x0061736d01000000');
  });

  it('answers a clear 503 { error, code } when the file is missing', async () => {
    const missing = path.join(tempDir(), 'gone.contract');
    process.env[ASYMMETRIC_BUNDLE_ENV_VAR] = missing;
    const res = await request(app()).get('/api/v1/asymmetric/contract-bundle');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: 'Contract bundle unavailable',
      code: 'CONTRACT_BUNDLE_UNAVAILABLE',
    });
    expect(res.text).not.toContain(missing);
  });

  it('answers the same 503 when the file is not a valid bundle', async () => {
    const dir = tempDir();
    const file = writeBundle(dir, 'not json');
    process.env[ASYMMETRIC_BUNDLE_ENV_VAR] = file;
    const res = await request(app()).get('/api/v1/asymmetric/contract-bundle');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('CONTRACT_BUNDLE_UNAVAILABLE');
    expect(res.text).not.toContain(dir);
  });
});

describe('production guard: asymmetric bundle', () => {
  const baseProd = {
    isProd: true,
    nodeEnv: 'production',
    adminSecret: 'a'.repeat(32),
    trustProxy: 1 as const,
    publicApiOrigin: 'https://api.lunex.io',
    signing: {
      domain: 'lunex.lunes.io',
      genesisHash: `0x${'ab'.repeat(32)}`,
      acceptLegacy: false,
    },
    settlement: { attestorSeed: `0x${'12'.repeat(32)}` },
    session: { secret: 's'.repeat(32) },
    cors: { allowedOrigins: ['https://app.lunex.io'] },
    websocket: { allowedOrigins: ['https://app.lunex.io'] },
    blockchain: {
      wsUrl: 'wss://rpc.lunes.io',
      relayerSeed: 'real seed injected by secret manager',
      spotContractAddress: '5SpotSettlementContractAddress',
      spotContractMetadataPath: './abis/SpotSettlement.json',
      nativeTokenAddress: '5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM',
      factoryContractAddress: '5FactoryContractAddress',
    },
    bridge: { adminSeed: 'real bridge seed injected by secret manager' },
    redis: { url: 'redis://redis.internal:6379' },
    matching: { lockTtlMs: 30000, lockWaitMs: 2000, lockRetryMs: 50 },
    rewards: {
      enabled: true,
      leaderPoolPct: 40,
      traderPoolPct: 30,
      stakerPoolPct: 30,
      rewardSplitTotalPct: 100,
      rewardSplitValid: true,
      treasuryAddress: '5TreasuryAddress',
      stakingContractAddress: '5StakingContractAddress',
    },
  };

  const bundleErrors = (asymmetric: any) =>
    collectProductionConfigErrors({ ...baseProd, asymmetric }).filter((e) =>
      e.includes(ASYMMETRIC_BUNDLE_ENV_VAR),
    );

  it('accepts a usable bundle inside the allowed directory', () => {
    const dir = tempDir();
    const bundlePath = writeBundle(dir, validBundle());
    expect(
      bundleErrors({ enabled: true, bundlePath, allowedDir: dir }),
    ).toEqual([]);
  });

  it('refuses a missing file, naming the variable', () => {
    const dir = tempDir();
    const errors = bundleErrors({
      enabled: true,
      bundlePath: path.join(dir, 'gone.contract'),
      allowedDir: dir,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/not found/);
  });

  it('refuses an unreadable or invalid file', () => {
    const dir = tempDir();
    const bundlePath = writeBundle(dir, 'not json');
    const errors = bundleErrors({ enabled: true, bundlePath, allowedDir: dir });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/not a valid/);
  });

  it('refuses a path outside the allowed directory', () => {
    const allowed = tempDir();
    const bundlePath = writeBundle(tempDir(), validBundle());
    const errors = bundleErrors({
      enabled: true,
      bundlePath,
      allowedDir: allowed,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/outside/);
  });

  it('does not check anything when the asymmetric mode is disabled', () => {
    expect(
      bundleErrors({
        enabled: false,
        bundlePath: '/nonexistent/x.contract',
        allowedDir: tempDir(),
      }),
    ).toEqual([]);
  });

  it('does not check anything outside production', () => {
    const errors = collectProductionConfigErrors({
      ...baseProd,
      isProd: false,
      nodeEnv: 'development',
      asymmetric: { enabled: true, bundlePath: '/nonexistent/x.contract' },
    } as any);
    expect(errors.filter((e) => e.includes(ASYMMETRIC_BUNDLE_ENV_VAR))).toEqual(
      [],
    );
  });

  it('keeps accepting configs that do not carry the asymmetric section', () => {
    expect(collectProductionConfigErrors(baseProd)).toEqual([]);
  });
});
