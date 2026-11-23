/**
 * markets-2 (spot-api half): with SubQuery listing proofs enabled, the
 * production boot must fail fast unless the ListingManager and LiquidityLock
 * addresses are set and decodable — the proof verifier fails closed without
 * them, so every activation / unlock would answer 503 at request time.
 */
import { encodeAddress } from '@polkadot/util-crypto';
import { collectProductionConfigErrors } from '../utils/productionGuards';

const account = (byte: number, prefix = 42) =>
  encodeAddress(new Uint8Array(32).fill(byte), prefix);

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
    spotContractAddress: '5Spot',
    spotContractMetadataPath: './abis/SpotSettlement.json',
    nativeTokenAddress: '5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM',
    factoryContractAddress: '5Factory',
    listingManagerContractAddress: account(7),
    liquidityLockContractAddress: account(8, 57),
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
  subquery: { enabled: true },
};

function withBlockchain(patch: Record<string, string>) {
  return { ...baseProd, blockchain: { ...baseProd.blockchain, ...patch } };
}

describe('markets-2: listing contract addresses production guard', () => {
  it('accepts production with both addresses valid (SS58 any prefix)', () => {
    expect(collectProductionConfigErrors(baseProd)).toEqual([]);
  });

  it('accepts a 0x hex AccountId', () => {
    expect(
      collectProductionConfigErrors(
        withBlockchain({ listingManagerContractAddress: `0x${'07'.repeat(32)}` }),
      ),
    ).toEqual([]);
  });

  it.each([
    ['LISTING_MANAGER_CONTRACT_ADDRESS', 'listingManagerContractAddress'],
    ['LIQUIDITY_LOCK_CONTRACT_ADDRESS', 'liquidityLockContractAddress'],
  ])('refuses to boot without %s', (name, key) => {
    const errors = collectProductionConfigErrors(withBlockchain({ [key]: '' }));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`${name} is required in production`);
  });

  it.each([
    ['LISTING_MANAGER_CONTRACT_ADDRESS', 'listingManagerContractAddress'],
    ['LIQUIDITY_LOCK_CONTRACT_ADDRESS', 'liquidityLockContractAddress'],
  ])('refuses to boot with an undecodable %s', (name, key) => {
    const errors = collectProductionConfigErrors(
      withBlockchain({ [key]: '5NotAnAccountAtAll' }),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`${name} must be a valid`);
  });

  it('refuses a whitespace-only address', () => {
    const errors = collectProductionConfigErrors(
      withBlockchain({ liquidityLockContractAddress: '   ' }),
    );
    expect(errors).toHaveLength(1);
  });

  it('reports both when both are missing', () => {
    const errors = collectProductionConfigErrors(
      withBlockchain({
        listingManagerContractAddress: '',
        liquidityLockContractAddress: '',
      }),
    );
    expect(errors).toHaveLength(2);
  });

  it('does not require them while SubQuery listing proofs are disabled', () => {
    expect(
      collectProductionConfigErrors({
        ...withBlockchain({
          listingManagerContractAddress: '',
          liquidityLockContractAddress: '',
        }),
        subquery: { enabled: false },
      }),
    ).toEqual([]);
  });

  it('does not constrain them outside production', () => {
    expect(
      collectProductionConfigErrors({
        ...withBlockchain({
          listingManagerContractAddress: '',
          liquidityLockContractAddress: '',
        }),
        isProd: false,
        nodeEnv: 'development',
      }),
    ).toEqual([]);
  });
});
