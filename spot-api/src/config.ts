import dotenv from 'dotenv';
import path from 'path';
import { parseTrustProxy } from './utils/trustProxy';
import { parseInternalHttpPort } from './utils/httpSecurity';
import {
  SPOT_API_ROOT,
  asymmetricBundlePath,
  contractMetadataPath,
} from './utils/contractMetadata';
dotenv.config();

function parseCsv(value: string | undefined, fallback: string[]) {
  const normalized = value
    ?.split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  return normalized && normalized.length > 0 ? normalized : fallback;
}

const TEST_ADMIN_SECRET = 'test-admin-secret-local-only-000000000001';

// Fail closed: only the two explicit non-production values relax the guards.
// Anything else ("prod", "staging", "Production", typos) is treated as
// production, and collectProductionConfigErrors then refuses to boot unless
// NODE_ENV is exactly "production".
const NODE_ENV = process.env.NODE_ENV || 'development';
const NON_PRODUCTION_ENVS = new Set(['development', 'test']);
const IS_PROD = !NON_PRODUCTION_ENVS.has(NODE_ENV);

function normalizeSigningDomain(value: string | undefined) {
  return (value ?? '').trim().toLowerCase();
}
const rewardPoolPct = parseInt(process.env.REWARD_POOL_PCT || '20', 10);
const leaderPoolPct = parseInt(process.env.LEADER_POOL_PCT || '40', 10);
const traderPoolPct = parseInt(process.env.TRADER_POOL_PCT || '30', 10);
const stakerPoolPct = parseInt(process.env.STAKER_POOL_PCT || '30', 10);
const rewardSplitTotalPct = leaderPoolPct + traderPoolPct + stakerPoolPct;

const HTTP_PORT = parseInt(process.env.PORT || '4000', 10);
const WS_PORT = parseInt(process.env.WS_PORT || '4001', 10);

export const config = {
  port: HTTP_PORT,
  wsPort: WS_PORT,
  // Optional listener for services on the private network (listing relayer,
  // admin server actions). Never published and never a reverse-proxy
  // upstream; see createHttpsEnforcer. Blank = disabled.
  internalHttpPort: parseInternalHttpPort(process.env.INTERNAL_HTTP_PORT, {
    port: HTTP_PORT,
    wsPort: WS_PORT,
  }),
  nodeEnv: NODE_ENV,
  isProd: IS_PROD,
  // TRUST_PROXY: hop count ("1" = nginx, "2" = Cloudflare → nginx), legacy
  // "true" (= 1 hop) or a CIDR/IP list. Shared by Express and the WS server.
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  // Canonical public origin of this API (e.g. https://api.lunex.io). The
  // HTTPS redirect uses it instead of the client-controlled Host header.
  publicApiOrigin: (process.env.PUBLIC_API_ORIGIN || '').trim(),

  // Domain/chain binding of every wallet-signed message (lunex-auth bound
  // format and lunex-order-v3). A signature produced for another deployment
  // (sandbox/testnet) or another chain never validates here.
  signing: {
    domain: normalizeSigningDomain(
      process.env.SIGNING_DOMAIN ?? (IS_PROD ? '' : 'localhost'),
    ),
    genesisHash: (process.env.LUNES_GENESIS_HASH || '').trim().toLowerCase(),
    // Unbound legacy formats (lunex-auth without domain/chain, lunex-order-v2
    // and v1). Default OFF in production; ON elsewhere for local tooling.
    acceptLegacy: process.env.SIGNING_ACCEPT_LEGACY
      ? process.env.SIGNING_ACCEPT_LEGACY === 'true'
      : !IS_PROD,
    // Deprecation window only: accept the signed-read proof (nonce, timestamp,
    // signature) from the query string. Default OFF in every environment; the
    // proof belongs in the X-Lunex-* headers, never in the URL.
    allowQuerySignedReads: process.env.ALLOW_QUERY_SIGNED_READS === 'true',
  },

  cors: {
    allowedOrigins: parseCsv(
      process.env.CORS_ALLOWED_ORIGINS,
      IS_PROD ? [] : ['*'],
    ),
  },

  websocket: {
    allowedOrigins: parseCsv(
      process.env.ALLOWED_WS_ORIGINS,
      IS_PROD
        ? []
        : [
            'http://localhost:3000',
            'http://localhost:5173',
            'http://127.0.0.1:3000',
          ],
    ),
  },

  rateLimit: {
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10),
    maxRequests: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '100', 10),
    orderMax: parseInt(process.env.ORDER_RATE_LIMIT_MAX || '10', 10),
  },

  blockchain: {
    wsUrl: process.env.LUNES_WS_URL || 'ws://127.0.0.1:9944',
    spotContractAddress: process.env.SPOT_CONTRACT_ADDRESS || '',
    spotContractMetadataPath: process.env.SPOT_CONTRACT_METADATA_PATH || '',
    relayerSeed: process.env.RELAYER_SEED || '',
    // AccountId used by the Spot contract to represent the native LUNES token.
    // Must match the on-chain constant (conventionally all-zero bytes: 0x00...00).
    // Set NATIVE_TOKEN_ADDRESS in .env if the contract uses a different sentinel.
    nativeTokenAddress: process.env.NATIVE_TOKEN_ADDRESS || '',
    // Factory contract — source of truth for pair existence (on-chain validation)
    factoryContractAddress: process.env.FACTORY_CONTRACT_ADDRESS || '',
    // FACTORY_CONTRACT_METADATA_PATH or spot-api/abis/Factory.json.
    factoryContractMetadataPath: contractMetadataPath('Factory'),
    // Only events emitted by these contracts count as listing proofs.
    listingManagerContractAddress:
      process.env.LISTING_MANAGER_CONTRACT_ADDRESS || '',
    liquidityLockContractAddress:
      process.env.LIQUIDITY_LOCK_CONTRACT_ADDRESS || '',
  },

  bridge: {
    adminSeed: process.env.BRIDGE_ADMIN_SEED || '',
  },

  // Admin secret for protected admin routes (pair registration, etc.)
  adminSecret:
    process.env.ADMIN_SECRET ||
    (process.env.NODE_ENV === 'test' ? TEST_ADMIN_SECRET : ''),

  // One-signature READ sessions (HMAC-SHA256 bearer tokens, scope "read").
  // Required (>= 32 chars) in production; a random per-process secret is
  // generated in development when unset.
  session: {
    secret: process.env.SESSION_SECRET || '',
    ttlSeconds: 8 * 60 * 60,
  },

  settlement: {
    retryIntervalMs: parseInt(
      process.env.SETTLEMENT_RETRY_INTERVAL_MS || '10000',
      10,
    ),
    // Independent ECDSA attestor secp256k1 seed (32-byte / 64-hex-char).
    // The attestor signs blake2_256(build_order_message_v2(order)); the
    // contract recovers the pubkey via ecdsa_recover and compares it with
    // the on-chain attestor_pubkey (ADR-001 option c, 2-of-2: relayer +
    // attestor). MUST live on a separate host/secret from RELAYER_SEED in
    // production (Doppler). Empty => no attestations => reverts under enforced.
    attestorSeed: process.env.ATTESTOR_SEED || '',
  },

  socialAnalytics: {
    enabled: process.env.SOCIAL_ANALYTICS_ENABLED === 'true',
    chainName: process.env.SOCIAL_ANALYTICS_CHAIN_NAME || 'lunes',
    // Deployment address file read by the RPC indexing path (router, wnative,
    // pairs, tokens, copy vaults). Production has no default: the file must
    // be named explicitly so local devnet addresses never apply there.
    addressesPath:
      (process.env.SOCIAL_ANALYTICS_ADDRESSES_PATH || '').trim() ||
      (IS_PROD ? '' : path.join(SPOT_API_ROOT, 'deployed-addresses.json')),
    startBlock: parseInt(process.env.SOCIAL_ANALYTICS_START_BLOCK || '0', 10),
    backfillBlocks: parseInt(
      process.env.SOCIAL_ANALYTICS_BACKFILL_BLOCKS || '2000',
      10,
    ),
    pollIntervalMs: parseInt(
      process.env.SOCIAL_ANALYTICS_POLL_INTERVAL_MS || '15000',
      10,
    ),
    maxBlocksPerRun: parseInt(
      process.env.SOCIAL_ANALYTICS_MAX_BLOCKS_PER_RUN || '100',
      10,
    ),
    trackedPallets: parseCsv(process.env.SOCIAL_ANALYTICS_TRACKED_PALLETS, [
      'router',
      'factory',
      'pair',
      'market',
      'orders',
      'copytrade',
      'social',
    ]),
    trackedMethods: parseCsv(process.env.SOCIAL_ANALYTICS_TRACKED_METHODS, [
      'swapexecuted',
      'liquidityadded',
      'liquidityremoved',
      'tradeopened',
      'tradeclosed',
      'deposit',
      'withdraw',
    ]),
  },

  margin: {
    // Backend kill-switch for every user-facing margin route. The margin
    // ledger has no on-chain custody, so it defaults to OFF in production
    // (and the production guards refuse to boot with it forced on).
    enabled: process.env.MARGIN_ENABLED
      ? process.env.MARGIN_ENABLED === 'true'
      : !IS_PROD,
    // Smallest collateral accepted when opening a position (collateral token
    // units) and the cap of simultaneously OPEN positions per account.
    minPositionCollateral: process.env.MARGIN_MIN_POSITION_COLLATERAL || '1',
    maxOpenPositionsPerAccount: parseInt(
      process.env.MARGIN_MAX_OPEN_POSITIONS_PER_ACCOUNT || '20',
      10,
    ),
    markPriceMaxAgeMs: parseInt(
      process.env.MARGIN_MARK_PRICE_MAX_AGE_MS || '120000',
      10,
    ),
    maxBookSpreadBps: parseInt(
      process.env.MARGIN_MAX_BOOK_SPREAD_BPS || '1000',
      10,
    ),
    maxTradeToBookDeviationBps: parseInt(
      process.env.MARGIN_MAX_TRADE_TO_BOOK_DEVIATION_BPS || '500',
      10,
    ),
    operationalBlockAfterFailures: parseInt(
      process.env.MARGIN_OPERATIONAL_BLOCK_AFTER_FAILURES || '3',
      10,
    ),
  },

  subquery: {
    endpoint: process.env.SUBQUERY_ENDPOINT || '',
    // When true, socialIndexerService uses SubQuery GraphQL as primary source
    // instead of polling the blockchain directly via Polkadot.js
    enabled: process.env.SUBQUERY_ENDPOINT
      ? process.env.SUBQUERY_ENABLED !== 'false'
      : false,
  },

  // Asymmetric pair: the /api/v1/asymmetric routes are always mounted, so the
  // bundle served by /contract-bundle is checked at boot in production.
  // ASYMMETRIC_CONTRACT_BUNDLE_PATH or spot-api/abis/AsymmetricPair.contract.
  asymmetric: {
    enabled: true,
    bundlePath: asymmetricBundlePath(),
    // Only tests set it; unset means spot-api/abis.
    allowedDir: undefined as string | undefined,
  },

  redis: {
    url: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
    nonceTtlSeconds: parseInt(process.env.NONCE_TTL_SECONDS || '300', 10),
  },

  matching: {
    lockTtlMs: parseInt(process.env.MATCHING_LOCK_TTL_MS || '30000', 10),
    lockWaitMs: parseInt(process.env.MATCHING_LOCK_WAIT_MS || '2000', 10),
    lockRetryMs: parseInt(process.env.MATCHING_LOCK_RETRY_MS || '50', 10),
  },

  reconciliation: {
    enabled: process.env.VAULT_RECONCILIATION_ENABLED === 'true',
    intervalMs: parseInt(
      process.env.VAULT_RECONCILIATION_INTERVAL_MS || '60000',
      10,
    ),
  },

  copytrade: {
    walletContinuationSchedulerEnabled:
      process.env.COPYTRADE_WALLET_CONTINUATION_SCHEDULER_ENABLED !== 'false',
    walletContinuationSweepIntervalMs: parseInt(
      process.env.COPYTRADE_WALLET_CONTINUATION_SWEEP_INTERVAL_MS || '60000',
      10,
    ),
    walletContinuationTtlMs: parseInt(
      process.env.COPYTRADE_WALLET_CONTINUATION_TTL_MS || '1800000',
      10,
    ),
  },

  rewards: {
    enabled: process.env.REWARDS_ENABLED === 'true',
    rewardPoolPct,
    leaderPoolPct,
    traderPoolPct,
    stakerPoolPct,
    rewardSplitTotalPct,
    rewardSplitValid: rewardSplitTotalPct === 100,
    treasuryAddress: process.env.TREASURY_ADDRESS || '',
    stakingContractAddress: process.env.STAKING_CONTRACT_ADDRESS || '',
    // STAKING_CONTRACT_METADATA_PATH or spot-api/abis/Staking.json.
    stakingContractMetadataPath: contractMetadataPath('Staking'),
  },

  // Price precision: 10^8 (same as contract)
  PRICE_PRECISION: BigInt(100_000_000),
  FEE_DENOMINATOR: BigInt(10_000),
};
