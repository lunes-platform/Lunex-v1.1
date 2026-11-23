/**
 * listing-relayer worker
 *
 * Listens for on-chain TokenListed and LiquidityLocked events emitted by the
 * ListingManager and LiquidityLock contracts, then calls the spot-api to
 * activate or update the corresponding database records.
 *
 * Usage:
 *   node dist/workers/listing-relayer.js          (API image, from /app)
 *   npm run listing:relayer                       (local, from spot-api/)
 *
 * Environment (local runs also read spot-api/.env when it exists):
 *   LISTING_MANAGER_CONTRACT_ADDRESS   (required)
 *   LIQUIDITY_LOCK_CONTRACT_ADDRESS    (required)
 *   ADMIN_SECRET                       (required)
 *   LISTING_MANAGER_METADATA_PATH      (default: spot-api/abis/ListingManager.json)
 *   LIQUIDITY_LOCK_METADATA_PATH       (default: spot-api/abis/LiquidityLock.json)
 *   LUNES_WS_URL                       (default: ws://127.0.0.1:9944)
 *   SPOT_API_URL                       (default: http://localhost:4000)
 *   LISTING_RELAYER_STATE_FILE         (default: spot-api/.state/listing-relayer-state.json)
 *   LISTING_RELAYER_START_BLOCK        (optional first-run replay start)
 *   LISTING_RELAYER_REPLAY_BLOCKS      (default: 128)
 *   LISTING_RELAYER_METRICS_PORT       (default: 9471)
 *
 * Startup fails when either metadata file is missing, is not JSON or does not
 * declare the events the relayer decodes. See docs/runbooks/listing-relayer.md.
 */

import { ApiPromise, WsProvider } from '@polkadot/api';
import { Abi } from '@polkadot/api-contract';
import type { EventRecord } from '@polkadot/types/interfaces';
import type { Codec } from '@polkadot/types/types';
import { u8aToHex } from '@polkadot/util';
import { decodeAddress } from '@polkadot/util-crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';
import * as http from 'http';
import { SPOT_API_ROOT, contractMetadataPath } from '../utils/contractMetadata';

// ── Load env ──────────────────────────────────────────────────────

/**
 * Local development convenience: load spot-api/.env when it exists. In the
 * image there is no .env file and the container environment is used as is.
 * Variables already set in the environment are never overwritten.
 */
export function loadLocalEnv(envPath: string): boolean {
  if (!fs.existsSync(envPath)) return false;
  dotenv.config({ path: envPath });
  console.log(`[relayer] Loaded env from ${envPath}`);
  return true;
}

loadLocalEnv(path.join(SPOT_API_ROOT, '.env'));

type Env = Record<string, string | undefined>;

/** Metadata file locations (spot-api/abis unless overridden). */
export function relayerMetadataPaths(env: Env = process.env): {
  manager: string;
  lock: string;
} {
  return {
    manager: contractMetadataPath('ListingManager', env),
    lock: contractMetadataPath('LiquidityLock', env),
  };
}

const WS_URL = process.env.LUNES_WS_URL || 'ws://127.0.0.1:9944';
const API_BASE = process.env.SPOT_API_URL || 'http://localhost:4000';
const MANAGER_ADDR = process.env.LISTING_MANAGER_CONTRACT_ADDRESS || '';
const LOCK_ADDR = process.env.LIQUIDITY_LOCK_CONTRACT_ADDRESS || '';
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';
const STATE_FILE =
  process.env.LISTING_RELAYER_STATE_FILE ||
  path.join(SPOT_API_ROOT, '.state', 'listing-relayer-state.json');
function parseNonNegativeInt(value: string | undefined, fallback: number) {
  const parsed = parseInt(value || String(fallback), 10);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : fallback;
}

function parseOptionalPositiveInt(value: string | undefined) {
  if (!value) return null;
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

const REPLAY_BLOCKS = parseNonNegativeInt(
  process.env.LISTING_RELAYER_REPLAY_BLOCKS,
  128,
);
const START_BLOCK = parseOptionalPositiveInt(
  process.env.LISTING_RELAYER_START_BLOCK,
);
const METRICS_PORT = parseNonNegativeInt(
  process.env.LISTING_RELAYER_METRICS_PORT,
  9471,
);

// ── Types ─────────────────────────────────────────────────────────

export interface TokenListedEvent {
  listingId: number;
  owner: string;
  tokenAddress: string;
  pairAddress: string;
  tier: number;
  lockId: number;
  listedAt: string;
}

export interface LiquidityLockedEvent {
  lockId: number;
  owner: string;
  pairAddress: string;
  lpAmount: string;
  unlockTimestamp: string;
  tier: number;
}

interface PendingActivation {
  tokenListed?: TokenListedEvent;
  liquidityLocked?: LiquidityLockedEvent;
  txHash: string;
}

interface RelayerState {
  lastFinalizedBlock: number;
  lastFinalizedHash: string;
  updatedAt: string;
}

interface RelayerMetrics {
  startedAt: number;
  lastFinalizedBlock: number;
  lastFinalizedAt: number;
  processedBlocksTotal: number;
  failedBlocksTotal: number;
  decodeFailureTotal: number;
  activationSuccessTotal: number;
  activationFailureTotal: number;
  withdrawSuccessTotal: number;
  withdrawFailureTotal: number;
}

// ── Logger ────────────────────────────────────────────────────────

function log(msg: string) {
  console.log(`[relayer] ${msg}`);
}
function warn(msg: string) {
  console.warn(`[relayer] ⚠ ${msg}`);
}
function err(msg: string) {
  console.error(`[relayer] ❌ ${msg}`);
}

// ── Durable cursor ───────────────────────────────────────────────

function loadState(): RelayerState {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      return {
        lastFinalizedBlock: 0,
        lastFinalizedHash: '',
        updatedAt: new Date(0).toISOString(),
      };
    }
    const parsed = JSON.parse(
      fs.readFileSync(STATE_FILE, 'utf8'),
    ) as Partial<RelayerState>;
    return {
      lastFinalizedBlock: Number(parsed.lastFinalizedBlock ?? 0),
      lastFinalizedHash: String(parsed.lastFinalizedHash ?? ''),
      updatedAt: String(parsed.updatedAt ?? new Date(0).toISOString()),
    };
  } catch (e) {
    throw new Error(`Failed to read relayer state file ${STATE_FILE}: ${e}`);
  }
}

function saveState(state: RelayerState) {
  const dir = path.dirname(STATE_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, STATE_FILE);
}

function renderMetrics(metrics: RelayerMetrics) {
  const now = Date.now();
  const cursorAgeSeconds =
    metrics.lastFinalizedAt > 0
      ? Math.max(0, Math.floor((now - metrics.lastFinalizedAt) / 1000))
      : -1;

  return [
    '# HELP lunex_listing_relayer_up Whether the listing relayer process is running',
    '# TYPE lunex_listing_relayer_up gauge',
    'lunex_listing_relayer_up 1',
    '# HELP lunex_listing_relayer_uptime_seconds Process uptime in seconds',
    '# TYPE lunex_listing_relayer_uptime_seconds gauge',
    `lunex_listing_relayer_uptime_seconds ${Math.floor(
      (now - metrics.startedAt) / 1000,
    )}`,
    '# HELP lunex_listing_relayer_last_finalized_block Last finalized block successfully processed by the listing relayer',
    '# TYPE lunex_listing_relayer_last_finalized_block gauge',
    `lunex_listing_relayer_last_finalized_block ${metrics.lastFinalizedBlock}`,
    '# HELP lunex_listing_relayer_cursor_age_seconds Age of the persisted finalized cursor in seconds',
    '# TYPE lunex_listing_relayer_cursor_age_seconds gauge',
    `lunex_listing_relayer_cursor_age_seconds ${cursorAgeSeconds}`,
    '# HELP lunex_listing_relayer_processed_blocks_total Finalized blocks successfully processed',
    '# TYPE lunex_listing_relayer_processed_blocks_total counter',
    `lunex_listing_relayer_processed_blocks_total ${metrics.processedBlocksTotal}`,
    '# HELP lunex_listing_relayer_failed_blocks_total Finalized blocks that failed processing before cursor advance',
    '# TYPE lunex_listing_relayer_failed_blocks_total counter',
    `lunex_listing_relayer_failed_blocks_total ${metrics.failedBlocksTotal}`,
    '# HELP lunex_listing_relayer_decode_failure_total Contract events from the configured contracts that could not be decoded and were skipped',
    '# TYPE lunex_listing_relayer_decode_failure_total counter',
    `lunex_listing_relayer_decode_failure_total ${metrics.decodeFailureTotal}`,
    '# HELP lunex_listing_relayer_activation_success_total Successful listing activation API calls',
    '# TYPE lunex_listing_relayer_activation_success_total counter',
    `lunex_listing_relayer_activation_success_total ${metrics.activationSuccessTotal}`,
    '# HELP lunex_listing_relayer_activation_failure_total Failed listing activation API calls',
    '# TYPE lunex_listing_relayer_activation_failure_total counter',
    `lunex_listing_relayer_activation_failure_total ${metrics.activationFailureTotal}`,
    '# HELP lunex_listing_relayer_withdraw_success_total Successful lock withdraw finalization API calls',
    '# TYPE lunex_listing_relayer_withdraw_success_total counter',
    `lunex_listing_relayer_withdraw_success_total ${metrics.withdrawSuccessTotal}`,
    '# HELP lunex_listing_relayer_withdraw_failure_total Failed lock withdraw finalization API calls',
    '# TYPE lunex_listing_relayer_withdraw_failure_total counter',
    `lunex_listing_relayer_withdraw_failure_total ${metrics.withdrawFailureTotal}`,
    '',
  ].join('\n');
}

function startMetricsServer(metrics: RelayerMetrics) {
  if (METRICS_PORT <= 0) {
    warn('Metrics server disabled because LISTING_RELAYER_METRICS_PORT <= 0');
    return null;
  }

  const server = http.createServer((req, res) => {
    if (req.url !== '/metrics') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found\n');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    res.end(renderMetrics(metrics));
  });

  server.listen(METRICS_PORT, '0.0.0.0', () => {
    log(`Metrics endpoint: :${METRICS_PORT}/metrics`);
  });
  return server;
}

// ── API calls ─────────────────────────────────────────────────────

async function activateListing(
  listingId: string,
  proof: TokenListedEvent & { lpAmount: string; txHash: string },
): Promise<void> {
  const res = await fetch(`${API_BASE}/api/v1/listing/${listingId}/activate`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${ADMIN_SECRET}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      onChainListingId: proof.listingId,
      onChainLockId: proof.lockId,
      pairAddress: proof.pairAddress,
      // The LiquidityLock contract does not emit a separate LP token address.
      // In the current AMM model the pair contract is the LP token issuer.
      lpTokenAddress: proof.pairAddress,
      lpAmount: proof.lpAmount,
      txHash: proof.txHash,
    }),
  });
  const data = (await res.json()) as { error?: string };
  if (!res.ok) {
    throw new Error(`Failed to activate listing ${listingId}: ${data.error}`);
  }
  log(
    `✅ Listing ${listingId} activated (on-chain ID: ${proof.listingId}, lock ID: ${proof.lockId})`,
  );
}

async function findListingByTokenAddress(
  tokenAddress: string,
): Promise<string | null> {
  try {
    const res = await fetch(`${API_BASE}/api/v1/listing/token/${tokenAddress}`);
    if (res.status === 404) return null;
    const data = (await res.json()) as { id?: string };
    return data.id ?? null;
  } catch {
    return null;
  }
}

/** Error text of withdraw-finalized for a lock already recorded as withdrawn. */
const ALREADY_WITHDRAWN_ERROR = 'Already withdrawn';

export async function withdrawLockRecord(
  onChainLockId: number,
  ownerAddress: string,
  txHash: string,
): Promise<void> {
  const res = await fetch(
    `${API_BASE}/api/v1/listing/lock/onchain/${onChainLockId}/withdraw-finalized`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${ADMIN_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ownerAddress, txHash }),
    },
  );
  const data = (await res.json()) as { error?: string };
  // The request names this lock id, so this answer means this lock is already
  // recorded as withdrawn (for example when the startup replay sees an unlock
  // that was processed before a restart). Nothing is left to do; any other
  // status or message still fails the block.
  if (res.status === 400 && data.error === ALREADY_WITHDRAWN_ERROR) {
    log(`ℹ️ On-chain lock ${onChainLockId} already marked as withdrawn`);
    return;
  }
  if (!res.ok) {
    throw new Error(
      `Failed to mark on-chain lock ${onChainLockId} withdrawn: ${data.error}`,
    );
  }
  log(`✅ On-chain lock ${onChainLockId} marked as withdrawn`);
}

// ── Event decoders ────────────────────────────────────────────────

// Events are decoded with the contract metadata (ink! ABI), never by slicing
// SCALE bytes by hand. An event that cannot be decoded, or that was emitted by
// a contract other than the configured ones, is rejected and never becomes a
// payload for the spot-api.

export interface LiquidityUnlockedEvent {
  lockId: number;
  owner: string;
  lpAmount: string;
}

export type RelayerEvent =
  | { kind: 'TokenListed'; event: TokenListedEvent }
  | { kind: 'LiquidityLocked'; event: LiquidityLockedEvent }
  | { kind: 'LiquidityUnlocked'; event: LiquidityUnlockedEvent }
  | { kind: 'Ignored'; name: string };

export type DecodeSuccess = { ok: true; value: RelayerEvent };
export type DecodeFailure = { ok: false; reason: string };
export type DecodeResult = DecodeSuccess | DecodeFailure;

// A type guard, because the root tsconfig is not strict and would not narrow
// the union on the boolean discriminant.
export function isDecodeFailure(result: DecodeResult): result is DecodeFailure {
  return result.ok === false;
}

export interface RelayerDecoder {
  manager: { abi: Abi; address: string };
  lock: { abi: Abi; address: string };
}

/** The part of a system.events record that the decoder reads. */
export interface ContractEmittedRecord {
  event: { data: ArrayLike<unknown> };
  topics?: unknown;
}

export const REQUIRED_MANAGER_EVENTS = ['TokenListed'];
export const REQUIRED_LOCK_EVENTS = ['LiquidityLocked', 'LiquidityUnlocked'];

type AbiChainProperties = ConstructorParameters<typeof Abi>[1];

function unqualifiedName(identifier: string): string {
  return identifier.split('::').pop() ?? identifier;
}

/** Compare two SS58 addresses by public key, independent of the SS58 prefix. */
export function sameAddress(a: string, b: string): boolean {
  try {
    return u8aToHex(decodeAddress(a)) === u8aToHex(decodeAddress(b));
  } catch {
    return false;
  }
}

export function readMetadataFile(
  filePath: string,
  label: string,
): Record<string, unknown> {
  if (!filePath) {
    throw new Error(`${label} metadata path is not set`);
  }
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} metadata file not found: ${filePath}`);
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    throw new Error(`${label} metadata file is not valid JSON: ${filePath}`);
  }
}

/** Reads both metadata files; throws (naming the file) when one is unusable. */
export function loadRelayerMetadata(env: Env = process.env): {
  manager: Record<string, unknown>;
  lock: Record<string, unknown>;
} {
  const paths = relayerMetadataPaths(env);
  return {
    manager: readMetadataFile(
      paths.manager,
      'LISTING_MANAGER_METADATA_PATH (ListingManager)',
    ),
    lock: readMetadataFile(
      paths.lock,
      'LIQUIDITY_LOCK_METADATA_PATH (LiquidityLock)',
    ),
  };
}

/** Build an Abi and fail closed if it lacks the events the relayer needs. */
export function buildEventAbi(
  metadata: Record<string, unknown>,
  label: string,
  requiredEvents: string[],
  chainProperties?: AbiChainProperties,
): Abi {
  const abi = new Abi(metadata, chainProperties);
  const known = new Set(abi.events.map((e) => unqualifiedName(e.identifier)));
  const missing = requiredEvents.filter((name) => !known.has(name));
  if (missing.length > 0) {
    throw new Error(
      `${label} metadata does not declare the events: ${missing.join(', ')}`,
    );
  }
  return abi;
}

export function decodeListingEvent(
  decoder: RelayerDecoder,
  record: ContractEmittedRecord,
): DecodeResult {
  const fail = (reason: string): DecodeResult => ({ ok: false, reason });

  const address = String(record.event.data[0]);
  const payload = record.event.data[1];

  let source: 'manager' | 'lock';
  let abi: Abi;
  if (sameAddress(address, decoder.manager.address)) {
    source = 'manager';
    abi = decoder.manager.abi;
  } else if (sameAddress(address, decoder.lock.address)) {
    source = 'lock';
    abi = decoder.lock.abi;
  } else {
    return fail(`event emitted by unconfigured contract ${address}`);
  }

  if (!ArrayBuffer.isView(payload)) {
    return fail('contract event payload is not a byte array');
  }
  const bytes = payload as Uint8Array;

  try {
    const decoded = abi.decodeEvent(record as unknown as EventRecord);
    const name = unqualifiedName(decoded.event.identifier);

    // The Abi decodes a short buffer into zero-padded values instead of
    // failing, so the payload must be consumed exactly (ink! 4 prefixes the
    // event index byte).
    const prefix = abi.metadata.version.toString() === '4' ? 1 : 0;
    const consumed = decoded.args.reduce((n, a) => n + a.encodedLength, 0);
    if (consumed !== bytes.length - prefix) {
      return fail(
        `${name} payload has ${bytes.length - prefix} bytes, expected ${consumed}`,
      );
    }

    const fields = new Map<string, Codec>();
    decoded.event.args.forEach((arg, i) =>
      fields.set(arg.name, decoded.args[i]),
    );
    const text = (field: string): string => {
      const value = fields.get(field);
      if (!value) throw new Error(`${name} has no field ${field}`);
      return value.toString();
    };
    const decimal = (field: string): string => {
      const value = text(field);
      if (!/^\d+$/.test(value)) {
        throw new Error(
          `${name}.${field} is not an unsigned integer: ${value}`,
        );
      }
      return value;
    };
    const safeInt = (field: string): number => {
      const value = decimal(field);
      if (BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`${name}.${field} exceeds the safe integer range`);
      }
      return Number(value);
    };

    if (source === 'manager' && name === 'TokenListed') {
      return {
        ok: true,
        value: {
          kind: 'TokenListed',
          event: {
            listingId: safeInt('listingId'),
            owner: text('owner'),
            tokenAddress: text('tokenAddress'),
            pairAddress: text('pairAddress'),
            tier: safeInt('tier'),
            lockId: safeInt('lockId'),
            listedAt: decimal('listedAt'),
          },
        },
      };
    }
    if (source === 'lock' && name === 'LiquidityLocked') {
      return {
        ok: true,
        value: {
          kind: 'LiquidityLocked',
          event: {
            lockId: safeInt('lockId'),
            owner: text('owner'),
            pairAddress: text('pairAddress'),
            lpAmount: decimal('lpAmount'),
            unlockTimestamp: decimal('unlockTimestamp'),
            tier: safeInt('tier'),
          },
        },
      };
    }
    if (source === 'lock' && name === 'LiquidityUnlocked') {
      return {
        ok: true,
        value: {
          kind: 'LiquidityUnlocked',
          event: {
            lockId: safeInt('lockId'),
            owner: text('owner'),
            lpAmount: decimal('lpAmount'),
          },
        },
      };
    }
    return { ok: true, value: { kind: 'Ignored', name } };
  } catch (e) {
    return fail(`could not decode contract event: ${e}`);
  }
}

// ── Reconnect with exponential backoff ───────────────────────────

async function connectWithRetry(
  wsUrl: string,
  maxRetries = 10,
): Promise<ApiPromise> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      log(`Connecting to ${wsUrl} (attempt ${attempt})…`);
      const provider = new WsProvider(wsUrl);
      const api = await ApiPromise.create({ provider });
      await api.isReady;
      log('Connected ✅');
      return api;
    } catch (e) {
      const delay = Math.min(1000 * Math.pow(2, attempt), 30_000);
      warn(`Connection failed: ${e}. Retrying in ${delay / 1000}s…`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw new Error(`Failed to connect to ${wsUrl} after ${maxRetries} attempts`);
}

// ── Main event loop ───────────────────────────────────────────────

async function main() {
  if (!MANAGER_ADDR) {
    err(
      'LISTING_MANAGER_CONTRACT_ADDRESS is not set. Run deploy-listing-contracts.ts first.',
    );
    process.exit(1);
  }
  if (!LOCK_ADDR) {
    err(
      'LIQUIDITY_LOCK_CONTRACT_ADDRESS is not set. Run deploy-listing-contracts.ts first.',
    );
    process.exit(1);
  }
  if (!ADMIN_SECRET) {
    err(
      'ADMIN_SECRET is not set. Relayer cannot call protected spot-api endpoints.',
    );
    process.exit(1);
  }
  if (sameAddress(MANAGER_ADDR, LOCK_ADDR)) {
    err(
      'LISTING_MANAGER_CONTRACT_ADDRESS and LIQUIDITY_LOCK_CONTRACT_ADDRESS must differ.',
    );
    process.exit(1);
  }

  // Fail closed: without the contract metadata no event can be decoded.
  let managerMetadata: Record<string, unknown>;
  let lockMetadata: Record<string, unknown>;
  try {
    ({ manager: managerMetadata, lock: lockMetadata } = loadRelayerMetadata());
  } catch (e) {
    err(`${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }

  log(`Listing Manager : ${MANAGER_ADDR}`);
  log(`Liquidity Lock  : ${LOCK_ADDR}`);
  log(`API endpoint    : ${API_BASE}`);
  log(`State file      : ${STATE_FILE}`);
  log(`Start block     : ${START_BLOCK ?? 'cursor/replay-window'}`);
  log(`Replay window   : ${REPLAY_BLOCKS} finalized blocks`);

  // Verify API is reachable
  try {
    const health = await fetch(`${API_BASE}/health`);
    const data = (await health.json()) as {
      status?: string;
      db?: string;
      redis?: string;
    };
    log(`API health: ${data.status} | DB: ${data.db} | Redis: ${data.redis}`);
  } catch {
    warn('Could not reach spot-api /health — will retry events anyway');
  }

  let api = await connectWithRetry(WS_URL);

  // Built with the chain properties so decoded accounts use the chain SS58 format.
  const chainProperties = api.registry.getChainProperties();
  const decoder: RelayerDecoder = {
    manager: {
      abi: buildEventAbi(
        managerMetadata,
        'ListingManager',
        REQUIRED_MANAGER_EVENTS,
        chainProperties,
      ),
      address: MANAGER_ADDR,
    },
    lock: {
      abi: buildEventAbi(
        lockMetadata,
        'LiquidityLock',
        REQUIRED_LOCK_EVENTS,
        chainProperties,
      ),
      address: LOCK_ADDR,
    },
  };

  log('Subscribing to finalized contracts.ContractEmitted events…');

  // Track processed events to avoid duplicates after reconnects
  const processed = new Set<string>();
  const pendingActivations = new Map<string, PendingActivation>();
  let state = loadState();
  const metrics: RelayerMetrics = {
    startedAt: Date.now(),
    lastFinalizedBlock: state.lastFinalizedBlock,
    lastFinalizedAt: state.updatedAt ? Date.parse(state.updatedAt) || 0 : 0,
    processedBlocksTotal: 0,
    failedBlocksTotal: 0,
    decodeFailureTotal: 0,
    activationSuccessTotal: 0,
    activationFailureTotal: 0,
    withdrawSuccessTotal: 0,
    withdrawFailureTotal: 0,
  };
  const metricsServer = startMetricsServer(metrics);
  log(
    `Loaded cursor   : block=${state.lastFinalizedBlock} hash=${
      state.lastFinalizedHash || 'none'
    }`,
  );

  let unsub: (() => void) | null = null;

  function getTxHashForEvent(block: any, record: any) {
    if (!record.phase?.isApplyExtrinsic) return null;
    const extrinsicIndex = record.phase.asApplyExtrinsic.toNumber();
    return block.block.extrinsics[extrinsicIndex]?.hash?.toHex?.() ?? null;
  }

  function queueActivation(
    txHash: string,
    update: Partial<PendingActivation>,
    eventTasks: Promise<void>[],
  ) {
    const pending = pendingActivations.get(txHash) ?? { txHash };
    Object.assign(pending, update);
    pendingActivations.set(txHash, pending);

    if (!pending.tokenListed || !pending.liquidityLocked) return;
    if (pending.tokenListed.lockId !== pending.liquidityLocked.lockId) return;

    const listed = pending.tokenListed;
    const locked = pending.liquidityLocked;
    pendingActivations.delete(txHash);

    eventTasks.push(
      findListingByTokenAddress(listed.tokenAddress)
        .then((dbId) => {
          if (!dbId) {
            throw new Error(
              `No DB listing found for token ${listed.tokenAddress}`,
            );
          }
          return activateListing(dbId, {
            ...listed,
            lpAmount: locked.lpAmount,
            txHash,
          });
        })
        .then(() => {
          metrics.activationSuccessTotal += 1;
        })
        .catch((e) => {
          metrics.activationFailureTotal += 1;
          throw e;
        }),
    );
  }

  async function processFinalizedBlock(
    blockHash: any,
    source: 'replay' | 'live',
  ) {
    const [rawEvents, block] = await Promise.all([
      api.query.system.events.at(blockHash),
      api.rpc.chain.getBlock(blockHash),
    ]);
    const events = rawEvents as unknown as any[];
    const blockNumber = Number(block.block.header.number.toString());
    const blockHashString = blockHash.toString();
    const eventTasks: Promise<void>[] = [];
    const touchedTxHashes = new Set<string>();

    if (source === 'live' && blockNumber <= state.lastFinalizedBlock) {
      return;
    }

    for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
      const record = events[eventIndex] as any;
      const { event } = record;

      if (event.section !== 'contracts' || event.method !== 'ContractEmitted') {
        continue;
      }

      const [contractAddr] = event.data as any[];
      const addr = contractAddr.toString();
      // ContractEmitted is chain-wide traffic; only the two configured
      // contracts are relevant, everything else is silently ignored.
      if (!sameAddress(addr, MANAGER_ADDR) && !sameAddress(addr, LOCK_ADDR)) {
        continue;
      }
      const txHash = getTxHashForEvent(block, record);
      if (!txHash) continue;

      // Deduplicate by block hash + event index
      const dedupKey = `${blockHash.toString()}:${eventIndex}:${addr}`;
      if (processed.has(dedupKey)) continue;
      processed.add(dedupKey);

      const decoded = decodeListingEvent(decoder, record);
      if (isDecodeFailure(decoded)) {
        metrics.decodeFailureTotal += 1;
        err(
          `Skipping undecodable event ${eventIndex} of block ${blockNumber} (${addr}): ${decoded.reason}`,
        );
        continue;
      }
      handleDecodedEvent(decoded.value, txHash, eventTasks);
      if (
        decoded.value.kind === 'TokenListed' ||
        decoded.value.kind === 'LiquidityLocked'
      ) {
        touchedTxHashes.add(txHash);
      }
    }

    // TokenListed and LiquidityLocked come from the same atomic list_token
    // extrinsic, so a half-complete pair left after the block is orphaned.
    for (const txHash of touchedTxHashes) {
      if (pendingActivations.delete(txHash)) {
        warn(`Dropping incomplete activation pair for tx ${txHash}`);
      }
    }

    const results = await Promise.allSettled(eventTasks);
    const rejected = results.find((result) => result.status === 'rejected');
    if (rejected?.status === 'rejected') {
      metrics.failedBlocksTotal += 1;
      throw rejected.reason;
    }

    if (blockNumber > state.lastFinalizedBlock) {
      state = {
        lastFinalizedBlock: blockNumber,
        lastFinalizedHash: blockHashString,
        updatedAt: new Date().toISOString(),
      };
      saveState(state);
      metrics.lastFinalizedBlock = blockNumber;
      metrics.lastFinalizedAt = Date.now();
      metrics.processedBlocksTotal += 1;
    }
  }

  async function replayFromCursor() {
    const latestHash = await api.rpc.chain.getFinalizedHead();
    const latestHeader = await api.rpc.chain.getHeader(latestHash);
    const latestBlock = Number(latestHeader.number.toString());
    const startBlock =
      state.lastFinalizedBlock > 0
        ? Math.max(1, state.lastFinalizedBlock - REPLAY_BLOCKS + 1)
        : (START_BLOCK ?? Math.max(1, latestBlock - REPLAY_BLOCKS + 1));

    if (startBlock > latestBlock) return;

    log(`Replaying finalized blocks ${startBlock}..${latestBlock}`);
    for (
      let blockNumber = startBlock;
      blockNumber <= latestBlock;
      blockNumber++
    ) {
      const hash = await api.rpc.chain.getBlockHash(blockNumber);
      await processFinalizedBlock(hash, 'replay');
    }
  }

  async function processLiveHead(header: any) {
    const currentBlock = Number(header.number.toString());
    const startBlock = Math.max(1, state.lastFinalizedBlock + 1);

    for (
      let blockNumber = startBlock;
      blockNumber <= currentBlock;
      blockNumber++
    ) {
      const hash =
        blockNumber === currentBlock
          ? header.hash
          : await api.rpc.chain.getBlockHash(blockNumber);
      await processFinalizedBlock(hash, 'live');
    }
  }

  async function subscribe() {
    unsub = (await api.rpc.chain.subscribeFinalizedHeads((header) => {
      processLiveHead(header).catch((e) => {
        err(
          `Failed to process finalized block ${
            header.hash?.toString?.() ?? ''
          }: ${e}`,
        );
      });
    })) as unknown as () => void;
  }

  function handleDecodedEvent(
    decoded: RelayerEvent,
    txHash: string,
    eventTasks: Promise<void>[],
  ) {
    switch (decoded.kind) {
      case 'TokenListed': {
        const listed = decoded.event;
        log(
          `📋 TokenListed event — token: ${listed.tokenAddress}, tier: ${listed.tier}, on-chain ID: ${listed.listingId}`,
        );
        queueActivation(txHash, { tokenListed: listed, txHash }, eventTasks);
        return;
      }
      case 'LiquidityLocked': {
        const locked = decoded.event;
        log(
          `🔒 LiquidityLocked — lock ${locked.lockId}, owner: ${locked.owner}, tier: ${locked.tier}, unlock: ${locked.unlockTimestamp}`,
        );
        queueActivation(
          txHash,
          { liquidityLocked: locked, txHash },
          eventTasks,
        );
        return;
      }
      case 'LiquidityUnlocked': {
        const unlocked = decoded.event;
        log(
          `🔓 LiquidityUnlocked — lock ${unlocked.lockId}, owner: ${unlocked.owner}, amount: ${unlocked.lpAmount}`,
        );
        eventTasks.push(
          withdrawLockRecord(unlocked.lockId, unlocked.owner, txHash)
            .then(() => {
              metrics.withdrawSuccessTotal += 1;
            })
            .catch((e) => {
              metrics.withdrawFailureTotal += 1;
              throw e;
            }),
        );
        return;
      }
      default:
        // Other events of the configured contracts (fees, admin changes…) need no action.
        return;
    }
  }

  await replayFromCursor();
  await subscribe();
  log('Listening for listing events… (Ctrl+C to stop)');

  // ── Handle disconnections ────────────────────────────────────────
  api.on('disconnected', async () => {
    warn('Node disconnected — reconnecting…');
    if (unsub) {
      try {
        unsub();
      } catch {
        // The subscription is already gone with the dropped connection.
      }
    }

    await new Promise((r) => setTimeout(r, 3_000));
    try {
      api = await connectWithRetry(WS_URL);
      await subscribe();
      log('Resubscribed after reconnect');
    } catch (e) {
      err(`Failed to reconnect: ${e}`);
      process.exit(1);
    }
  });

  // Keep process alive
  process.on('SIGINT', () => {
    if (unsub) unsub();
    metricsServer?.close();
    api.disconnect();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    if (unsub) unsub();
    metricsServer?.close();
    api.disconnect();
    process.exit(0);
  });
}

/** Starts the relayer; exits the process on a fatal error. */
export function runListingRelayer(): void {
  main().catch((e) => {
    err(String(e));
    process.exit(1);
  });
}

// Only start when run as a script, so the decoding helpers stay importable.
if (require.main === module) {
  runListingRelayer();
}
