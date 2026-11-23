/**
 * Address source of the social indexer's RPC path: a deployment address file
 * named by SOCIAL_ANALYTICS_ADDRESSES_PATH (default spot-api/deployed-addresses.json
 * outside production; no default in production). An unusable source keeps
 * the RPC path from starting and reports why.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockConfig = {
  isProd: false,
  nodeEnv: 'test',
  blockchain: { wsUrl: 'ws://127.0.0.1:9944' },
  subquery: { enabled: false },
  socialAnalytics: {
    enabled: true,
    chainName: 'lunes',
    addressesPath: '',
  },
};
const mockWsProvider = jest.fn();
const mockCursorUpdate = jest.fn().mockResolvedValue({});

jest.mock('../config', () => ({ config: mockConfig }));
jest.mock('../utils/logger', () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('@polkadot/api', () => ({
  ApiPromise: { create: jest.fn() },
  WsProvider: mockWsProvider,
}));
jest.mock('@polkadot/api-contract', () => ({ ContractPromise: jest.fn() }));
jest.mock('../db', () => ({
  __esModule: true,
  default: {
    socialAnalyticsCursor: {
      findUnique: jest.fn().mockResolvedValue({ chain: 'lunes' }),
      create: jest.fn(),
      update: mockCursorUpdate,
    },
    socialIndexedEvent: { findFirst: jest.fn() },
  },
}));
jest.mock('../services/subqueryClient', () => ({
  subqueryClient: { isEnabled: () => false },
}));
jest.mock('../services/rebalancerService', () => ({ rebalancerService: {} }));

import {
  readDeploymentAddresses,
  socialIndexerService,
} from '../services/socialIndexerService';

const SPOT_API_DIR = path.resolve(__dirname, '..', '..');
const ROUTER = '5ErwTYEP5A1bqbPGW7VcrBsyEzpbiR7xvEyshwwM6NJLP2Ub';
const WNATIVE = '5H1mCeVxprbuZ3BpXr3xpLTvGeZLHzMDJtJT1tVnp5Ri8ymu';

function tempFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lunex-addresses-'));
  const file = path.join(dir, 'deployed-addresses.json');
  fs.writeFileSync(file, content);
  return file;
}

describe('deployment address file', () => {
  it('refuses an unset path and names the variable', async () => {
    await expect(readDeploymentAddresses('')).rejects.toThrow(
      /SOCIAL_ANALYTICS_ADDRESSES_PATH is not set/,
    );
  });

  it('refuses a missing file, naming the file and the variable', async () => {
    const missing = path.join(os.tmpdir(), 'lunex-absent', 'addresses.json');
    await expect(readDeploymentAddresses(missing)).rejects.toThrow(missing);
    await expect(readDeploymentAddresses(missing)).rejects.toThrow(
      /SOCIAL_ANALYTICS_ADDRESSES_PATH/,
    );
  });

  it('refuses a file that is not JSON', async () => {
    await expect(readDeploymentAddresses(tempFile('{'))).rejects.toThrow(
      /not valid JSON/,
    );
  });

  it('refuses JSON that is not an object', async () => {
    await expect(readDeploymentAddresses(tempFile('[]'))).rejects.toThrow(
      /JSON object/,
    );
  });

  it.each([['router'], ['wnative']])(
    'refuses a file without a valid %s address',
    async (key) => {
      const body = {
        router: ROUTER,
        wnative: WNATIVE,
        [key]: 'not-an-address',
      };
      await expect(
        readDeploymentAddresses(tempFile(JSON.stringify(body))),
      ).rejects.toThrow(new RegExp(`"${key}"`));
    },
  );

  it('returns the address map of a valid file', async () => {
    const body = { router: ROUTER, wnative: WNATIVE, pairWlunesLusdt: ROUTER };
    await expect(
      readDeploymentAddresses(tempFile(JSON.stringify(body))),
    ).resolves.toEqual(body);
  });

  it('accepts the versioned local development file', async () => {
    await expect(
      readDeploymentAddresses(
        path.join(SPOT_API_DIR, 'deployed-addresses.json'),
      ),
    ).resolves.toHaveProperty('router');
  });
});

describe('SOCIAL_ANALYTICS_ADDRESSES_PATH configuration', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  function loadConfig(env: Record<string, string | undefined>) {
    let loaded: { socialAnalytics: { addressesPath: string } } | undefined;
    process.env = { ...saved, ...env };
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
    }
    jest.isolateModules(() => {
      loaded = jest.requireActual('../config').config;
    });
    return loaded!;
  }

  it('defaults to spot-api/deployed-addresses.json outside production', () => {
    const cfg = loadConfig({
      NODE_ENV: 'development',
      SOCIAL_ANALYTICS_ADDRESSES_PATH: undefined,
    });
    expect(cfg.socialAnalytics.addressesPath).toBe(
      path.join(SPOT_API_DIR, 'deployed-addresses.json'),
    );
  });

  it('has no default in production', () => {
    const cfg = loadConfig({
      NODE_ENV: 'production',
      SOCIAL_ANALYTICS_ADDRESSES_PATH: undefined,
    });
    expect(cfg.socialAnalytics.addressesPath).toBe('');
  });

  it('uses the configured file', () => {
    const cfg = loadConfig({
      NODE_ENV: 'production',
      SOCIAL_ANALYTICS_ADDRESSES_PATH: '/app/config/deployed-addresses.json',
    });
    expect(cfg.socialAnalytics.addressesPath).toBe(
      '/app/config/deployed-addresses.json',
    );
  });
});

describe('social indexer RPC path with an unusable address source', () => {
  it('does not connect and records the reason on the cursor', async () => {
    mockConfig.socialAnalytics.addressesPath = '';
    await expect(socialIndexerService.ensureReady()).resolves.toBe(false);
    expect(mockWsProvider).not.toHaveBeenCalled();

    await socialIndexerService.syncOnce();
    const errorUpdate = mockCursorUpdate.mock.calls
      .map(([arg]) => arg?.data)
      .find((data) => data?.status === 'ERROR');
    expect(errorUpdate?.lastError).toMatch(/SOCIAL_ANALYTICS_ADDRESSES_PATH/);
  });
});
