/**
 * Boot-time guards owned by the margin audit package:
 *
 *  - margin-1: MARGIN_ENABLED defaults to OFF in production and the guards
 *    refuse to boot when it is forced on (the margin ledger has no on-chain
 *    custody, so it is only safe where no real funds exist).
 *  - critic-5: spot_settlement hardcodes the native LUNES sentinel to the
 *    all-zero AccountId (constants::ZERO_ADDRESS), so NATIVE_TOKEN_ADDRESS
 *    must decode to 32 zero bytes. Any other value silently breaks every
 *    LUNES market.
 */
import { encodeAddress } from '@polkadot/util-crypto';

// Never read the developer's local .env: the defaults under test must come
// from the code, and the config module calls dotenv.config() on load.
jest.mock('dotenv', () => ({
  __esModule: true,
  default: { config: jest.fn() },
  config: jest.fn(),
}));

import { collectProductionConfigErrors } from '../utils/productionGuards';

const ZERO_ACCOUNT_SS58 = '5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM';
const ZERO_ACCOUNT_HEX = `0x${'00'.repeat(32)}`;
const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

const validProd = {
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
    spotContractAddress: '5Spot',
    spotContractMetadataPath: './abis/SpotSettlement.json',
    nativeTokenAddress: ZERO_ACCOUNT_SS58,
    factoryContractAddress: '5Factory',
  },
  bridge: { adminSeed: 'real bridge seed injected by secret manager' },
  redis: { url: 'redis://redis.internal:6379' },
  matching: { lockTtlMs: 30000, lockWaitMs: 2000, lockRetryMs: 50 },
  rewards: {
    enabled: false,
    leaderPoolPct: 40,
    traderPoolPct: 30,
    stakerPoolPct: 30,
    rewardSplitTotalPct: 100,
    rewardSplitValid: true,
    treasuryAddress: '',
    stakingContractAddress: '',
  },
  margin: { enabled: false },
};

function withNativeToken(nativeTokenAddress: string) {
  return {
    ...validProd,
    blockchain: { ...validProd.blockchain, nativeTokenAddress },
  };
}

describe('margin-1: MARGIN_ENABLED production guard', () => {
  it('accepts production with margin disabled', () => {
    expect(collectProductionConfigErrors(validProd)).toEqual([]);
  });

  it('refuses to boot production with MARGIN_ENABLED=true (unbacked ledger)', () => {
    const marginForcedOn = { ...validProd, margin: { enabled: true } };
    const errors = collectProductionConfigErrors(marginForcedOn);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^MARGIN_ENABLED must not be true in production/);
  });

  it('does not constrain margin outside production', () => {
    const devWithMargin = {
      ...validProd,
      isProd: false,
      nodeEnv: 'development',
      margin: { enabled: true },
    };
    expect(collectProductionConfigErrors(devWithMargin)).toEqual([]);
  });
});

describe('margin-1: MARGIN_ENABLED config default', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  function loadMarginEnabled(env: Record<string, string | undefined>) {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    let enabled: unknown;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      enabled = require('../config').config.margin.enabled;
    });
    return enabled;
  }

  it('defaults to OFF in production', () => {
    expect(
      loadMarginEnabled({ NODE_ENV: 'production', MARGIN_ENABLED: undefined }),
    ).toBe(false);
  });

  it('treats any unknown NODE_ENV as production (fail closed)', () => {
    expect(
      loadMarginEnabled({ NODE_ENV: 'staging', MARGIN_ENABLED: undefined }),
    ).toBe(false);
  });

  it('defaults to ON in development and test', () => {
    expect(
      loadMarginEnabled({ NODE_ENV: 'development', MARGIN_ENABLED: undefined }),
    ).toBe(true);
    expect(
      loadMarginEnabled({ NODE_ENV: 'test', MARGIN_ENABLED: undefined }),
    ).toBe(true);
  });

  it('honours an explicit MARGIN_ENABLED in either direction', () => {
    expect(
      loadMarginEnabled({ NODE_ENV: 'development', MARGIN_ENABLED: 'false' }),
    ).toBe(false);
    expect(
      loadMarginEnabled({ NODE_ENV: 'production', MARGIN_ENABLED: 'true' }),
    ).toBe(true);
  });
});

describe('critic-5: NATIVE_TOKEN_ADDRESS must be the contract native sentinel', () => {
  it('accepts the zero AccountId in SS58', () => {
    expect(
      collectProductionConfigErrors(withNativeToken(ZERO_ACCOUNT_SS58)),
    ).toEqual([]);
  });

  it('accepts the zero AccountId in hex', () => {
    expect(
      collectProductionConfigErrors(withNativeToken(ZERO_ACCOUNT_HEX)),
    ).toEqual([]);
  });

  it('accepts the zero AccountId encoded with another SS58 prefix', () => {
    expect(
      collectProductionConfigErrors(
        withNativeToken(encodeAddress(new Uint8Array(32), 57)),
      ),
    ).toEqual([]);
  });

  it('rejects a real account (e.g. the WLUNES contract) as the native sentinel', () => {
    const errors = collectProductionConfigErrors(withNativeToken(ALICE));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(
      /^NATIVE_TOKEN_ADDRESS must be the zero AccountId/,
    );
    expect(errors[0]).toContain(ZERO_ACCOUNT_SS58);
  });

  it('rejects a value that is not an AccountId at all', () => {
    const errors = collectProductionConfigErrors(
      withNativeToken('CHANGE_ME_NATIVE_TOKEN_ADDRESS'),
    );

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(
      /^NATIVE_TOKEN_ADDRESS must be the zero AccountId/,
    );
  });

  it('still reports a missing NATIVE_TOKEN_ADDRESS once', () => {
    const errors = collectProductionConfigErrors(withNativeToken(''));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^NATIVE_TOKEN_ADDRESS is required/);
  });
});
