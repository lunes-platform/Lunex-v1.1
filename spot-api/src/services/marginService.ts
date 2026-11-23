import { Decimal } from '@prisma/client/runtime/library';
/**
 * Margin Service — Lunex Leveraged Trading
 *
 * Manages leveraged positions with automated risk controls:
 *
 * Position Lifecycle:
 *   OPEN → (price moves) → AUTO_LIQUIDATED | MANUALLY_CLOSED
 *
 * Key Concepts:
 *   - Collateral: LUSDT deposited by the trader
 *   - Leverage: 1x-10x (configured per pair)
 *   - Liquidation Price: (entryPrice * (1 ∓ 1/leverage)) ± margin
 *   - Health Factor: collateral / (position size × liquidation margin)
 *   - Funding Rate: periodic cost for holding leveraged positions overnight
 *
 * Liquidations:
 *   - The marginService.checkLiquidations() cron runs on a configurable
 *     interval and marks positions with health factor < 1 as LIQUIDATED.
 *   - Collateral is forfeited; a LIQUIDATION TradeRecord is created.
 *
 * @module marginService
 */
import prisma from '../db';
import { Prisma } from '@prisma/client';
import { config } from '../config';
import { decimalToNumber } from '../utils/helpers';
import { orderbookManager } from '../utils/orderbook';
import { log } from '../utils/logger';
import { ApiError } from '../middleware/errors';
import { settlementService } from './settlementService';

const DEFAULT_COLLATERAL_TOKEN = 'USDT';
const MIN_LEVERAGE = 1;
const MAX_LEVERAGE = 10;
// 5% maintenance margin: lets 10x positions open with a 2.0 health factor
// (min 1.25). Positions store their own maintenanceMargin at open time, so
// changing this only affects new positions.
const MAINTENANCE_MARGIN_RATIO = 0.05;
const LIQUIDATION_PENALTY_RATIO = 0.025;
const MIN_OPEN_POSITION_HEALTH_FACTOR = 1.25;
const MAX_SAFE_INITIAL_LEVERAGE = Math.min(
  MAX_LEVERAGE,
  Math.floor(
    (1 / (MAINTENANCE_MARGIN_RATIO * MIN_OPEN_POSITION_HEALTH_FACTOR) - 1e-9) *
      10,
  ) / 10,
);

// Plain decimals only (no exponent, sign, hex or blanks), within the
// Decimal(36,18) columns that store them.
const COLLATERAL_AMOUNT_PATTERN = /^\d{1,18}(\.\d{1,18})?$/;
const LEVERAGE_PATTERN = /^\d{1,2}(\.\d{1,8})?$/;
const LEDGER_SCALE = 18;
// decimal.js rounds every operation to `precision` significant digits (20 by
// default) — fewer than a Decimal(36,18) column holds. Ledger math runs on a
// wider clone and is quantized to the column scale when written back.
const Money = Decimal.clone({ precision: 80 });
const MARK_PRICE_UNAVAILABLE_REASONS = new Set([
  'CIRCUIT_BREAKER',
  'MARK_PRICE_STALE',
  'MARK_PRICE_UNAVAILABLE',
]);

type MarginAccountRecord = {
  id: string;
  address: string;
  collateralToken: string;
  collateralAvailable: Decimal;
  collateralLocked: Decimal;
  totalRealizedPnl: Decimal;
  createdAt: Date;
  updatedAt: Date;
};

const marginPriceMonitor = new Map<string, MarginPriceMonitorState>();

type MarginPositionRecord = {
  id: string;
  accountId: string;
  pairId: string;
  pairSymbol: string;
  side: string;
  status: string;
  collateralAmount: Decimal;
  leverage: Decimal;
  notional: Decimal;
  quantity: Decimal;
  entryPrice: Decimal;
  markPrice: Decimal;
  borrowedAmount: Decimal;
  maintenanceMargin: Decimal;
  liquidationPrice: Decimal;
  unrealizedPnl: Decimal;
  realizedPnl: Decimal;
  openedAt: Date;
  closedAt: Date | null;
  updatedAt: Date;
  account?: MarginAccountRecord;
};

type MarginPriceReference = {
  observedAt: number;
  price: number;
  source: 'LAST_TRADE' | 'BOOK_MID';
};

type MarginPriceMetadata = {
  source: 'LAST_TRADE' | 'BOOK_MID';
  observedAt: string;
  ageMs: number;
};

type MarginPriceMonitorState = {
  pairSymbol: string;
  status: 'HEALTHY' | 'UNHEALTHY';
  isOperationallyBlocked: boolean;
  totalSuccesses: number;
  totalFailures: number;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureReason: string | null;
  lastResolvedSource: 'LAST_TRADE' | 'BOOK_MID' | null;
  lastResolvedObservedAt: string | null;
  lastResolvedAgeMs: number | null;
  lastResolvedPrice: number | null;
};

type FormattedMarginPosition = {
  id: string;
  pairSymbol: string;
  side: string;
  status: string;
  collateralAmount: number;
  leverage: number;
  notional: number;
  quantity: number;
  entryPrice: number;
  markPrice: number;
  borrowedAmount: number;
  maintenanceMargin: number;
  liquidationPrice: number;
  unrealizedPnl: number;
  realizedPnl: number;
  equity: number;
  healthFactor: number | null;
  isLiquidatable: boolean;
  markPriceMeta?: MarginPriceMetadata;
  openedAt: Date;
  closedAt: Date | null;
  updatedAt: Date;
};

function toDecimal(value: number | string) {
  // Numbers go through their shortest round-trip form (0.1 stays 0.1): the
  // binary expansion that Number#toFixed(18) exposes (0.100000000000000006)
  // would show up as dust PnL once the ledger math is exact.
  return new Decimal(
    typeof value === 'number'
      ? new Decimal(value).toFixed(LEDGER_SCALE)
      : value,
  );
}

function money(value: Decimal | number | string) {
  return new Money(value.toString());
}

/** Quantizes a ledger value to the column scale (rounds down by default). */
function toLedger(
  value: Decimal,
  rounding: Decimal.Rounding = Decimal.ROUND_DOWN,
) {
  return new Decimal(value.toFixed(LEDGER_SCALE, rounding));
}

function parseCollateralAmount(value: string) {
  const amount = COLLATERAL_AMOUNT_PATTERN.test(value)
    ? new Decimal(value)
    : null;
  if (!amount || !amount.gt(0)) {
    throw ApiError.badRequest(
      'Collateral amount must be positive (plain decimal, up to 18 integer and 18 fractional digits)',
    );
  }
  return amount;
}

function parseLeverage(value: string) {
  const leverage = LEVERAGE_PATTERN.test(value) ? new Decimal(value) : null;
  if (
    !leverage ||
    leverage.lt(MIN_LEVERAGE) ||
    leverage.gt(MAX_SAFE_INITIAL_LEVERAGE)
  ) {
    throw ApiError.badRequest(
      `Leverage must be between ${MIN_LEVERAGE}x and ${MAX_SAFE_INITIAL_LEVERAGE.toFixed(
        2,
      )}x`,
    );
  }
  return leverage;
}

function assertCollateralToken(account: MarginAccountRecord, token?: string) {
  if (token && token !== account.collateralToken) {
    throw new ApiError(
      400,
      'UNSUPPORTED_COLLATERAL_TOKEN',
      `Margin collateral for this account must be ${account.collateralToken}`,
    );
  }
}

function positionNotFound() {
  return new ApiError(
    404,
    'MARGIN_POSITION_NOT_FOUND',
    'Margin position not found',
  );
}

function positionNotOpen(message = 'Position is not open') {
  return new ApiError(409, 'POSITION_NOT_OPEN', message);
}

function insufficientCollateral() {
  return new ApiError(
    409,
    'INSUFFICIENT_COLLATERAL',
    'Insufficient available collateral',
  );
}

function isMarkPriceUnavailable(error: unknown) {
  return (
    error instanceof ApiError &&
    MARK_PRICE_UNAVAILABLE_REASONS.has(String(error.details?.reason))
  );
}

function getBpsDistance(a: number, b: number) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) {
    return null;
  }

  return (Math.abs(a - b) / b) * 10_000;
}

function getBookMidReference(
  pairSymbol: string,
  now: number,
): MarginPriceReference | null {
  const book = orderbookManager.get(pairSymbol);
  if (!book) {
    return null;
  }

  const bestBid = book.getBestBid();
  const bestAsk = book.getBestAsk();
  const lastUpdatedAt = book.getLastUpdatedAt();
  if (bestBid === null || bestAsk === null || lastUpdatedAt === null) {
    return null;
  }

  if (now - lastUpdatedAt > config.margin.markPriceMaxAgeMs) {
    return null;
  }

  const midPrice = (bestBid + bestAsk) / 2;
  const spreadBps = getBpsDistance(bestAsk, bestBid);
  if (!Number.isFinite(midPrice) || midPrice <= 0 || spreadBps === null) {
    return null;
  }

  const normalizedSpreadBps = ((bestAsk - bestBid) / midPrice) * 10_000;
  if (normalizedSpreadBps > config.margin.maxBookSpreadBps) {
    return null;
  }

  return {
    observedAt: lastUpdatedAt,
    price: midPrice,
    source: 'BOOK_MID',
  };
}

function getLiquidationPrice(
  side: string,
  entryPrice: number,
  collateralAmount: number,
  maintenanceMargin: number,
  quantity: number,
) {
  if (quantity <= 0) return entryPrice;

  if (side === 'BUY') {
    return entryPrice + (maintenanceMargin - collateralAmount) / quantity;
  }

  return entryPrice + (collateralAmount - maintenanceMargin) / quantity;
}

function toPriceMetadata(
  reference: MarginPriceReference,
  now: number,
): MarginPriceMetadata {
  return {
    source: reference.source,
    observedAt: new Date(reference.observedAt).toISOString(),
    ageMs: Math.max(now - reference.observedAt, 0),
  };
}

function isOperationallyBlocked(consecutiveFailures: number) {
  return consecutiveFailures >= config.margin.operationalBlockAfterFailures;
}

function getOperationalBlockError(pairSymbol: string) {
  return `Margin price health is operationally blocked for ${pairSymbol}`;
}

function recordPriceResolution(
  pairSymbol: string,
  reference: MarginPriceReference,
  now: number,
) {
  const previous = marginPriceMonitor.get(pairSymbol);
  const next: MarginPriceMonitorState = {
    pairSymbol,
    status: 'HEALTHY',
    isOperationallyBlocked: false,
    totalSuccesses: (previous?.totalSuccesses ?? 0) + 1,
    totalFailures: previous?.totalFailures ?? 0,
    consecutiveFailures: 0,
    lastSuccessAt: new Date(now).toISOString(),
    lastFailureAt: previous?.lastFailureAt ?? null,
    lastFailureReason: previous?.lastFailureReason ?? null,
    lastResolvedSource: reference.source,
    lastResolvedObservedAt: new Date(reference.observedAt).toISOString(),
    lastResolvedAgeMs: Math.max(now - reference.observedAt, 0),
    lastResolvedPrice: reference.price,
  };

  marginPriceMonitor.set(pairSymbol, next);

  if (previous?.status === 'UNHEALTHY') {
    console.info(
      JSON.stringify({
        event: 'margin.safe_mark_price_restored',
        pairSymbol,
        source: reference.source,
        observedAt: next.lastResolvedObservedAt,
        ageMs: next.lastResolvedAgeMs,
        totalSuccesses: next.totalSuccesses,
        totalFailures: next.totalFailures,
        timestamp: next.lastSuccessAt,
      }),
    );
  }
}

function recordPriceFailure(
  pairSymbol: string,
  reason: string,
  now: number,
  countsTowardBlock = true,
) {
  const previous = marginPriceMonitor.get(pairSymbol);
  // Read-only refreshes (overview polling) are still reported as failures but
  // never advance the streak that puts the pair under operational block.
  const consecutiveFailures =
    (previous?.consecutiveFailures ?? 0) + (countsTowardBlock ? 1 : 0);
  const next: MarginPriceMonitorState = {
    pairSymbol,
    status: 'UNHEALTHY',
    isOperationallyBlocked: isOperationallyBlocked(consecutiveFailures),
    totalSuccesses: previous?.totalSuccesses ?? 0,
    totalFailures: (previous?.totalFailures ?? 0) + 1,
    consecutiveFailures,
    lastSuccessAt: previous?.lastSuccessAt ?? null,
    lastFailureAt: new Date(now).toISOString(),
    lastFailureReason: reason,
    lastResolvedSource: previous?.lastResolvedSource ?? null,
    lastResolvedObservedAt: previous?.lastResolvedObservedAt ?? null,
    lastResolvedAgeMs: previous?.lastResolvedAgeMs ?? null,
    lastResolvedPrice: previous?.lastResolvedPrice ?? null,
  };

  marginPriceMonitor.set(pairSymbol, next);

  if (
    !previous ||
    previous.status === 'HEALTHY' ||
    previous.lastFailureReason !== reason
  ) {
    log.error(
      {
        event: 'margin.safe_mark_price_unavailable',
        pairSymbol,
        reason,
        isOperationallyBlocked: next.isOperationallyBlocked,
        consecutiveFailures: next.consecutiveFailures,
        totalFailures: next.totalFailures,
        timestamp: next.lastFailureAt,
      },
      'Safe mark price unavailable',
    );
  }
}

function assertPairNotOperationallyBlocked(pairSymbol: string) {
  const state = marginPriceMonitor.get(pairSymbol);
  if (state?.isOperationallyBlocked) {
    throw new ApiError(
      503,
      'MARGIN_PAIR_BLOCKED',
      getOperationalBlockError(pairSymbol),
    );
  }
}

function getPriceHealthSnapshot(pairSymbol?: string) {
  const pairs = Array.from(marginPriceMonitor.values())
    .filter((entry) => !pairSymbol || entry.pairSymbol === pairSymbol)
    .sort((a, b) => a.pairSymbol.localeCompare(b.pairSymbol));

  const blockedPairs = pairs.filter(
    (entry) => entry.isOperationallyBlocked,
  ).length;

  return {
    generatedAt: new Date().toISOString(),
    summary: {
      trackedPairs: pairs.length,
      healthyPairs: pairs.filter((entry) => entry.status === 'HEALTHY').length,
      unhealthyPairs: pairs.filter((entry) => entry.status === 'UNHEALTHY')
        .length,
      hasActiveAlerts: pairs.some((entry) => entry.status === 'UNHEALTHY'),
      blockedPairs,
      operationalBlockAfterFailures:
        config.margin.operationalBlockAfterFailures,
    },
    pairs,
  };
}

async function resolveReferencePriceWithClient(
  client: Prisma.TransactionClient,
  pairId: string,
  pairSymbol: string,
  countsTowardBlock = true,
): Promise<MarginPriceReference> {
  const now = Date.now();

  try {
    const lastTrade = await client.trade.findFirst({
      where: { pairId },
      orderBy: { createdAt: 'desc' },
    });

    const bookReference = getBookMidReference(pairSymbol, now);

    let tradeReference: MarginPriceReference | null = null;
    if (lastTrade) {
      const observedAt = lastTrade.createdAt
        ? new Date(lastTrade.createdAt).getTime()
        : now;
      tradeReference = {
        observedAt,
        price: decimalToNumber(lastTrade.price),
        source: 'LAST_TRADE',
      };
    }

    if (
      tradeReference &&
      now - tradeReference.observedAt <= config.margin.markPriceMaxAgeMs
    ) {
      if (bookReference) {
        const deviationBps = getBpsDistance(
          tradeReference.price,
          bookReference.price,
        );
        if (
          deviationBps !== null &&
          deviationBps > config.margin.maxTradeToBookDeviationBps
        ) {
          throw ApiError.badRequest(
            `Mark price unavailable for ${pairSymbol}: last trade deviates too far from book mid-price (circuit breaker). Wait for the spread to tighten before opening a position.`,
            { pairSymbol, reason: 'CIRCUIT_BREAKER' },
          );
        }
      }

      recordPriceResolution(pairSymbol, tradeReference, now);
      return tradeReference;
    }

    if (bookReference) {
      recordPriceResolution(pairSymbol, bookReference, now);
      return bookReference;
    }

    if (tradeReference) {
      throw ApiError.badRequest(
        `Mark price unavailable for ${pairSymbol}: the most recent trade is stale and the order book has no fresh mid-price. Generate a recent trade or wait for book liquidity before opening a position.`,
        { pairSymbol, reason: 'MARK_PRICE_STALE' },
      );
    }

    throw ApiError.badRequest(
      `Mark price unavailable for ${pairSymbol}: no recent trade and no fresh order-book mid-price. Generate a trade or wait for book liquidity before opening a position.`,
      { pairSymbol, reason: 'MARK_PRICE_UNAVAILABLE' },
    );
  } catch (error: unknown) {
    recordPriceFailure(
      pairSymbol,
      error instanceof Error ? error.message : String(error),
      now,
      countsTowardBlock,
    );
    throw error;
  }
}

/**
 * Resolve the safe mark price OUTSIDE of any interactive transaction.
 *
 * The mark-price lookup is a read-only query (last trade + in-memory book
 * mid). Performing it inside `prisma.$transaction` kept an interactive
 * transaction open while waiting on that I/O, which under load blew past
 * the 5000ms interactive-transaction timeout (surfacing as a 500 on the
 * `trade.findFirst` call). Resolving it up-front keeps the transaction
 * short (writes + balance checks only) and lets a stale price degrade to a
 * clear 4xx instead of an opaque timeout.
 */
async function resolveReferencePrice(
  pairId: string,
  pairSymbol: string,
): Promise<MarginPriceReference> {
  return resolveReferencePriceWithClient(prisma, pairId, pairSymbol);
}

async function getOrCreateMarginAccountWithClient(
  client: Prisma.TransactionClient,
  address: string,
) {
  let account = (await client.marginAccount.findUnique({
    where: { address },
  })) as MarginAccountRecord | null;
  if (!account) {
    account = (await client.marginAccount.create({
      data: {
        address,
        collateralToken: DEFAULT_COLLATERAL_TOKEN,
        collateralAvailable: new Decimal('0'),
        collateralLocked: new Decimal('0'),
        totalRealizedPnl: new Decimal('0'),
      },
    })) as MarginAccountRecord;
  }
  return account;
}

/**
 * Proof-of-funds gate for margin collateral (BE-06).
 *
 * There is no on-chain margin custody (no margin contract, no custody
 * address), and the spot vault is user-controlled on-chain, so the backend can
 * neither verify a deposit transfer nor lock/debit vault funds for margin. The
 * margin ledger is therefore an unproven journal: it is only allowed where no
 * real funds exist — non-production with on-chain settlement disabled.
 * Everywhere else collateral moves fail closed with 409, so no forged
 * collateral or CONFIRMED transfer record can be created.
 */
function assertUnprovenCollateralAllowed(operation: 'deposit' | 'withdraw') {
  if (config.isProd || settlementService.isEnabled()) {
    throw new ApiError(
      409,
      'MARGIN_COLLATERAL_PROOF_REQUIRED',
      `Margin collateral ${operation} is disabled: no on-chain margin custody exists to prove or release funds`,
    );
  }
}

/**
 * Takes a row lock on the margin account for the rest of the transaction and
 * returns a fresh read. Every balance-mutating path serializes on this lock,
 * so balance checks are never made against a stale snapshot (lost update).
 */
async function lockMarginAccount(
  client: Prisma.TransactionClient,
  accountId: string,
): Promise<MarginAccountRecord> {
  await client.$queryRaw`SELECT "id" FROM "MarginAccount" WHERE "id" = ${accountId} FOR UPDATE`;
  const fresh = (await client.marginAccount.findUnique({
    where: { id: accountId },
  })) as MarginAccountRecord | null;
  if (!fresh) {
    throw new ApiError(
      404,
      'MARGIN_ACCOUNT_NOT_FOUND',
      'Margin account not found',
    );
  }
  return fresh;
}

/**
 * Conditional debit: decrements collateralAvailable only if the row still
 * holds at least `amount`. Returns false when the guard fails.
 */
async function debitAvailableCollateral(
  client: Prisma.TransactionClient,
  accountId: string,
  amount: string,
  extra: Prisma.MarginAccountUpdateManyMutationInput = {},
): Promise<boolean> {
  const debit = new Decimal(amount);
  const claimed = await client.marginAccount.updateMany({
    where: { id: accountId, collateralAvailable: { gte: debit } },
    data: { collateralAvailable: { decrement: debit }, ...extra },
  });
  return claimed.count === 1;
}

async function getOrCreateMarginAccount(address: string) {
  return getOrCreateMarginAccountWithClient(prisma, address);
}

function formatPosition(
  position: MarginPositionRecord,
): FormattedMarginPosition {
  const collateralAmount = decimalToNumber(position.collateralAmount);
  const notional = decimalToNumber(position.notional);
  const unrealizedPnl = decimalToNumber(position.unrealizedPnl);
  const maintenanceMargin = decimalToNumber(position.maintenanceMargin);
  const equity = collateralAmount + unrealizedPnl;
  const healthFactor =
    maintenanceMargin > 0 ? equity / maintenanceMargin : null;

  return {
    id: position.id,
    pairSymbol: position.pairSymbol,
    side: position.side,
    status: position.status,
    collateralAmount,
    leverage: decimalToNumber(position.leverage),
    notional,
    quantity: decimalToNumber(position.quantity),
    entryPrice: decimalToNumber(position.entryPrice),
    markPrice: decimalToNumber(position.markPrice),
    borrowedAmount: decimalToNumber(position.borrowedAmount),
    maintenanceMargin,
    liquidationPrice: decimalToNumber(position.liquidationPrice),
    unrealizedPnl,
    realizedPnl: decimalToNumber(position.realizedPnl),
    equity,
    healthFactor,
    isLiquidatable: equity <= maintenanceMargin,
    openedAt: position.openedAt,
    closedAt: position.closedAt,
    updatedAt: position.updatedAt,
  };
}

function formatPositionWithPriceMetadata(
  position: MarginPositionRecord,
  priceMetadata: MarginPriceMetadata,
): FormattedMarginPosition {
  return {
    ...formatPosition(position),
    markPriceMeta: priceMetadata,
  };
}

/**
 * Marks an OPEN position to the current safe mark price and returns the stored
 * row. `metadata` is null when nothing was refreshed: the position was not
 * OPEN, or it left OPEN (close/liquidation) between the caller's read and this
 * write — the write is conditional on the status, so a final row is never
 * overwritten and the caller gets it back as it is stored.
 */
async function refreshPositionRecord(
  client: Prisma.TransactionClient,
  position: MarginPositionRecord,
  countsTowardBlock = true,
): Promise<{
  record: MarginPositionRecord;
  metadata: MarginPriceMetadata | null;
}> {
  if (position.status !== 'OPEN') {
    return { record: position, metadata: null };
  }

  const reference = await resolveReferencePriceWithClient(
    client,
    position.pairId,
    position.pairSymbol,
    countsTowardBlock,
  );
  const metadata = toPriceMetadata(reference, Date.now());
  const markPrice = toDecimal(reference.price);
  const priceMove =
    position.side === 'BUY'
      ? money(markPrice).minus(money(position.entryPrice))
      : money(position.entryPrice).minus(money(markPrice));
  // Rounded toward -infinity: never credits more PnL than the exact value.
  const unrealizedPnl = toLedger(
    priceMove.times(money(position.quantity)),
    Decimal.ROUND_FLOOR,
  );
  const liquidationPrice = getLiquidationPrice(
    position.side,
    decimalToNumber(position.entryPrice),
    decimalToNumber(position.collateralAmount),
    decimalToNumber(position.maintenanceMargin),
    decimalToNumber(position.quantity),
  );

  try {
    const updated = (await client.marginPosition.update({
      where: { id: position.id, status: 'OPEN' },
      data: {
        markPrice,
        unrealizedPnl,
        liquidationPrice: toDecimal(liquidationPrice),
      },
    })) as MarginPositionRecord;
    return { record: updated, metadata };
  } catch (error: unknown) {
    if (
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== 'P2025'
    ) {
      throw error;
    }
    const current = (await client.marginPosition.findUnique({
      where: { id: position.id },
    })) as MarginPositionRecord | null;
    if (!current) throw error;
    return { record: current, metadata: null };
  }
}

async function refreshPositionWithClient(
  client: Prisma.TransactionClient,
  position: MarginPositionRecord,
  countsTowardBlock = true,
): Promise<FormattedMarginPosition> {
  const { record, metadata } = await refreshPositionRecord(
    client,
    position,
    countsTowardBlock,
  );
  return metadata
    ? formatPositionWithPriceMetadata(record, metadata)
    : formatPosition(record);
}

async function refreshPosition(
  position: MarginPositionRecord,
  countsTowardBlock = true,
): Promise<FormattedMarginPosition> {
  return refreshPositionWithClient(prisma, position, countsTowardBlock);
}

async function getAccountRiskSnapshot(
  client: Prisma.TransactionClient,
  account: MarginAccountRecord,
) {
  const openPositions = (await client.marginPosition.findMany({
    where: {
      accountId: account.id,
      status: 'OPEN',
    },
    orderBy: { openedAt: 'desc' },
  })) as MarginPositionRecord[];

  const refreshedOpenPositions = [];
  for (const position of openPositions) {
    const refreshed = await refreshPositionWithClient(client, position);
    if (refreshed.status === 'OPEN') refreshedOpenPositions.push(refreshed);
  }

  const totalUnrealizedPnl = refreshedOpenPositions.reduce(
    (sum, position) => sum + position.unrealizedPnl,
    0,
  );
  const totalMaintenanceMargin = refreshedOpenPositions.reduce(
    (sum, position) => sum + position.maintenanceMargin,
    0,
  );
  const totalEquity =
    decimalToNumber(account.collateralAvailable) +
    decimalToNumber(account.collateralLocked) +
    totalUnrealizedPnl;

  return {
    positions: refreshedOpenPositions,
    totalUnrealizedPnl,
    totalMaintenanceMargin,
    totalEquity,
  };
}

async function getAccountPositions(
  accountId: string,
): Promise<FormattedMarginPosition[]> {
  const positions = (await prisma.marginPosition.findMany({
    where: { accountId },
    orderBy: { openedAt: 'desc' },
  })) as MarginPositionRecord[];

  const formatted: FormattedMarginPosition[] = [];
  for (const position of positions) {
    try {
      formatted.push(await refreshPosition(position, false));
    } catch (error: unknown) {
      // No safe mark right now: serve the last stored mark (no write, no
      // markPriceMeta) instead of failing the whole overview. The gap is
      // reported through risk.markPriceHealth.hasStaleMarks.
      if (!isMarkPriceUnavailable(error)) throw error;
      formatted.push(formatPosition(position));
    }
  }
  return formatted;
}

function getOverviewPriceHealth(positions: FormattedMarginPosition[]) {
  const allOpenPositions = positions.filter(
    (position) => position.status === 'OPEN',
  );
  if (allOpenPositions.length === 0) {
    return null;
  }
  // Positions whose mark was refreshed by this read.
  const openPositions = allOpenPositions.filter(
    (position) => position.markPriceMeta,
  );

  const latestObservedAt = openPositions.reduce((latest, position) => {
    const observedAt = position.markPriceMeta
      ? new Date(position.markPriceMeta.observedAt).getTime()
      : 0;
    return Math.max(latest, observedAt);
  }, 0);

  const maxAgeMs = openPositions.reduce((maxAge, position) => {
    const ageMs = position.markPriceMeta?.ageMs ?? 0;
    return Math.max(maxAge, ageMs);
  }, 0);

  const sources = Array.from(
    new Set(
      openPositions
        .map((position) => position.markPriceMeta?.source)
        .filter(Boolean),
    ),
  );

  return {
    sources,
    latestObservedAt:
      latestObservedAt > 0 ? new Date(latestObservedAt).toISOString() : null,
    maxAgeMs,
    hasStaleMarks:
      openPositions.length < allOpenPositions.length ||
      maxAgeMs > config.margin.markPriceMaxAgeMs,
  };
}

function escapePrometheusLabel(value: string) {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

function toPrometheusMetrics() {
  const snapshot = getPriceHealthSnapshot();
  const lines = [
    '# HELP lunex_margin_mark_price_tracked_pairs Number of pairs tracked by the margin safe mark price monitor',
    '# TYPE lunex_margin_mark_price_tracked_pairs gauge',
    `lunex_margin_mark_price_tracked_pairs ${snapshot.summary.trackedPairs}`,
    '# HELP lunex_margin_mark_price_healthy_pairs Number of pairs currently healthy in the margin safe mark price monitor',
    '# TYPE lunex_margin_mark_price_healthy_pairs gauge',
    `lunex_margin_mark_price_healthy_pairs ${snapshot.summary.healthyPairs}`,
    '# HELP lunex_margin_mark_price_unhealthy_pairs Number of pairs currently unhealthy in the margin safe mark price monitor',
    '# TYPE lunex_margin_mark_price_unhealthy_pairs gauge',
    `lunex_margin_mark_price_unhealthy_pairs ${snapshot.summary.unhealthyPairs}`,
    '# HELP lunex_margin_mark_price_active_alerts Whether the margin safe mark price monitor has active alerts',
    '# TYPE lunex_margin_mark_price_active_alerts gauge',
    `lunex_margin_mark_price_active_alerts ${
      snapshot.summary.hasActiveAlerts ? 1 : 0
    }`,
    '# HELP lunex_margin_mark_price_blocked_pairs Number of pairs currently under operational block in the margin safe mark price monitor',
    '# TYPE lunex_margin_mark_price_blocked_pairs gauge',
    `lunex_margin_mark_price_blocked_pairs ${snapshot.summary.blockedPairs}`,
    '# HELP lunex_margin_mark_price_pair_status Pair-level status for the margin safe mark price monitor (1=healthy, 0=unhealthy)',
    '# TYPE lunex_margin_mark_price_pair_status gauge',
    '# HELP lunex_margin_mark_price_pair_operationally_blocked Pair-level operational block state for the margin safe mark price monitor (1=blocked, 0=not blocked)',
    '# TYPE lunex_margin_mark_price_pair_operationally_blocked gauge',
    '# HELP lunex_margin_mark_price_pair_consecutive_failures Consecutive failures per pair in the margin safe mark price monitor',
    '# TYPE lunex_margin_mark_price_pair_consecutive_failures gauge',
    '# HELP lunex_margin_mark_price_pair_total_failures Total failures per pair in the margin safe mark price monitor',
    '# TYPE lunex_margin_mark_price_pair_total_failures counter',
    '# HELP lunex_margin_mark_price_pair_total_successes Total successful resolutions per pair in the margin safe mark price monitor',
    '# TYPE lunex_margin_mark_price_pair_total_successes counter',
    '# HELP lunex_margin_mark_price_pair_last_resolved_age_ms Last resolved mark price age in milliseconds per pair',
    '# TYPE lunex_margin_mark_price_pair_last_resolved_age_ms gauge',
  ];

  for (const pair of snapshot.pairs) {
    const pairLabel = `pair_symbol="${escapePrometheusLabel(pair.pairSymbol)}"`;
    lines.push(
      `lunex_margin_mark_price_pair_status{${pairLabel}} ${
        pair.status === 'HEALTHY' ? 1 : 0
      }`,
    );
    lines.push(
      `lunex_margin_mark_price_pair_operationally_blocked{${pairLabel}} ${
        pair.isOperationallyBlocked ? 1 : 0
      }`,
    );
    lines.push(
      `lunex_margin_mark_price_pair_consecutive_failures{${pairLabel}} ${pair.consecutiveFailures}`,
    );
    lines.push(
      `lunex_margin_mark_price_pair_total_failures{${pairLabel}} ${pair.totalFailures}`,
    );
    lines.push(
      `lunex_margin_mark_price_pair_total_successes{${pairLabel}} ${pair.totalSuccesses}`,
    );
    lines.push(
      `lunex_margin_mark_price_pair_last_resolved_age_ms{${pairLabel}} ${
        pair.lastResolvedAgeMs ?? 0
      }`,
    );
  }

  return `${lines.join('\n')}\n`;
}

export const marginService = {
  getPriceHealth(pairSymbol?: string) {
    return getPriceHealthSnapshot(pairSymbol);
  },

  getPriceHealthSummary() {
    return getPriceHealthSnapshot().summary;
  },

  getPriceHealthMetrics() {
    return toPrometheusMetrics();
  },

  resetPriceHealthMonitor(pairSymbol?: string) {
    if (pairSymbol) {
      marginPriceMonitor.delete(pairSymbol);
      return getPriceHealthSnapshot(pairSymbol);
    }

    marginPriceMonitor.clear();
    return getPriceHealthSnapshot();
  },

  async getOverview(address: string) {
    const account = await getOrCreateMarginAccount(address);
    const positions = await getAccountPositions(account.id);
    const openPositions = positions.filter(
      (position) => position.status === 'OPEN',
    );
    const totalUnrealizedPnl = openPositions.reduce(
      (sum, position) => sum + position.unrealizedPnl,
      0,
    );
    const totalEquity =
      decimalToNumber(account.collateralAvailable) +
      decimalToNumber(account.collateralLocked) +
      totalUnrealizedPnl;
    const markPriceHealth = getOverviewPriceHealth(positions);

    return {
      account: {
        id: account.id,
        address: account.address,
        collateralToken: account.collateralToken,
        collateralAvailable: decimalToNumber(account.collateralAvailable),
        collateralLocked: decimalToNumber(account.collateralLocked),
        totalRealizedPnl: decimalToNumber(account.totalRealizedPnl),
        totalEquity,
        updatedAt: account.updatedAt,
      },
      positions,
      risk: {
        openPositions: openPositions.length,
        totalUnrealizedPnl,
        liquidatablePositions: openPositions.filter(
          (position) => position.isLiquidatable,
        ).length,
        markPriceHealth,
      },
    };
  },

  async depositCollateral(input: {
    address: string;
    token?: string;
    amount: string;
    signature: string;
  }) {
    const amount = parseCollateralAmount(input.amount);
    assertUnprovenCollateralAllowed('deposit');

    const updated = await prisma.$transaction(async (tx) => {
      const txAny = tx;
      const created = await getOrCreateMarginAccountWithClient(
        txAny,
        input.address,
      );
      const account = await lockMarginAccount(txAny, created.id);
      assertCollateralToken(account, input.token);
      // Atomic increment — never an absolute write from a prior read.
      const nextAccount = (await txAny.marginAccount.update({
        where: { id: account.id },
        data: {
          collateralAvailable: { increment: amount },
        },
      })) as MarginAccountRecord;

      await txAny.marginCollateralTransfer.create({
        data: {
          accountId: account.id,
          direction: 'DEPOSIT',
          status: 'CONFIRMED',
          token: account.collateralToken,
          amount,
          signature: input.signature,
        },
      });

      return nextAccount;
    });

    return {
      account: {
        id: updated.id,
        address: updated.address,
        collateralToken: updated.collateralToken,
        collateralAvailable: decimalToNumber(updated.collateralAvailable),
        collateralLocked: decimalToNumber(updated.collateralLocked),
        totalRealizedPnl: decimalToNumber(updated.totalRealizedPnl),
        updatedAt: updated.updatedAt,
      },
    };
  },

  async withdrawCollateral(input: {
    address: string;
    token?: string;
    amount: string;
    signature: string;
  }) {
    const amount = parseCollateralAmount(input.amount);
    assertUnprovenCollateralAllowed('withdraw');

    const updated = await prisma.$transaction(async (tx) => {
      const txAny = tx;
      const created = await getOrCreateMarginAccountWithClient(
        txAny,
        input.address,
      );
      const account = await lockMarginAccount(txAny, created.id);
      assertCollateralToken(account, input.token);
      if (new Decimal(account.collateralAvailable.toString()).lt(amount)) {
        throw insufficientCollateral();
      }

      const riskSnapshot = await getAccountRiskSnapshot(txAny, account);
      const postWithdrawalEquity =
        riskSnapshot.totalEquity - decimalToNumber(amount);
      if (
        riskSnapshot.totalMaintenanceMargin > 0 &&
        postWithdrawalEquity <= riskSnapshot.totalMaintenanceMargin
      ) {
        throw new ApiError(
          409,
          'MARGIN_MAINTENANCE_BREACH',
          'Withdrawal would breach maintenance margin requirements',
        );
      }

      // Conditional atomic debit: even if two withdrawals passed the checks
      // above, only one can take the balance below the amount.
      if (!(await debitAvailableCollateral(txAny, account.id, input.amount))) {
        throw insufficientCollateral();
      }
      const nextAccount = (await txAny.marginAccount.findUnique({
        where: { id: account.id },
      })) as MarginAccountRecord;

      await txAny.marginCollateralTransfer.create({
        data: {
          accountId: account.id,
          direction: 'WITHDRAW',
          status: 'CONFIRMED',
          token: account.collateralToken,
          amount,
          signature: input.signature,
        },
      });

      return nextAccount;
    });

    return {
      account: {
        id: updated.id,
        address: updated.address,
        collateralToken: updated.collateralToken,
        collateralAvailable: decimalToNumber(updated.collateralAvailable),
        collateralLocked: decimalToNumber(updated.collateralLocked),
        totalRealizedPnl: decimalToNumber(updated.totalRealizedPnl),
        updatedAt: updated.updatedAt,
      },
    };
  },

  async openPosition(input: {
    address: string;
    pairSymbol: string;
    side: 'BUY' | 'SELL';
    collateralAmount: string;
    leverage: string;
    signature: string;
  }) {
    const collateral = parseCollateralAmount(input.collateralAmount);
    const leverage = parseLeverage(input.leverage);
    // Dust positions cost a row + a mark refresh on every risk snapshot.
    if (collateral.lt(new Decimal(config.margin.minPositionCollateral))) {
      throw new ApiError(
        400,
        'MARGIN_COLLATERAL_TOO_SMALL',
        `Position collateral must be at least ${config.margin.minPositionCollateral}`,
      );
    }

    assertPairNotOperationallyBlocked(input.pairSymbol);

    // Resolve pair + safe mark price BEFORE opening the interactive
    // transaction. Both are read-only; keeping them outside the transaction
    // avoids holding it open on I/O (the root cause of the 5000ms
    // interactive-transaction timeout / opaque 500) and lets a stale mark
    // price surface as a clear 4xx via resolveReferencePrice.
    const pair = await prisma.pair.findUnique({
      where: { symbol: input.pairSymbol },
    });
    if (!pair || !pair.isActive) {
      throw new ApiError(
        404,
        'PAIR_NOT_FOUND',
        `Pair ${input.pairSymbol} not found or inactive`,
      );
    }

    const entryPrice = (await resolveReferencePrice(pair.id, input.pairSymbol))
      .price;

    const position = await prisma.$transaction(async (tx) => {
      const txAny = tx;

      const created = await getOrCreateMarginAccountWithClient(
        txAny,
        input.address,
      );
      const account = await lockMarginAccount(txAny, created.id);
      if (new Decimal(account.collateralAvailable.toString()).lt(collateral)) {
        throw insufficientCollateral();
      }

      const riskSnapshot = await getAccountRiskSnapshot(txAny, account);
      // Every open position is re-marked on each risk snapshot, so the count
      // per account is bounded.
      if (
        riskSnapshot.positions.length >=
        config.margin.maxOpenPositionsPerAccount
      ) {
        throw new ApiError(
          409,
          'MARGIN_POSITION_LIMIT',
          `Open position limit reached (${config.margin.maxOpenPositionsPerAccount} per account)`,
        );
      }

      const entry = toDecimal(entryPrice);
      const notional = toLedger(money(collateral).times(money(leverage)));
      const quantity = entry.gt(0)
        ? toLedger(money(notional).div(money(entry)))
        : new Decimal('0');
      if (!quantity.gt(0)) {
        throw new ApiError(
          400,
          'MARGIN_POSITION_TOO_SMALL',
          'Position size is too small for the current mark price',
        );
      }
      const borrowedAmount = toLedger(
        Money.max(money(notional).minus(money(collateral)), 0),
      );
      // Rounded up: never understates the requirement.
      const maintenanceMargin = toLedger(
        money(notional).times(money(MAINTENANCE_MARGIN_RATIO)),
        Decimal.ROUND_UP,
      );
      // Initial health factor (collateral / maintenance) must exceed the floor.
      if (
        !maintenanceMargin.gt(0) ||
        money(collateral).lte(
          money(maintenanceMargin).times(
            money(MIN_OPEN_POSITION_HEALTH_FACTOR),
          ),
        )
      ) {
        throw ApiError.badRequest(
          'Requested leverage creates insufficient initial margin buffer',
        );
      }

      const postOpenMaintenanceMargin =
        riskSnapshot.totalMaintenanceMargin +
        decimalToNumber(maintenanceMargin);
      if (riskSnapshot.totalEquity <= postOpenMaintenanceMargin) {
        throw new ApiError(
          409,
          'INSUFFICIENT_MARGIN_EQUITY',
          'Insufficient account equity for requested margin exposure',
        );
      }

      const liquidationPrice = getLiquidationPrice(
        input.side,
        entryPrice,
        decimalToNumber(collateral),
        decimalToNumber(maintenanceMargin),
        decimalToNumber(quantity),
      );

      // Conditional atomic move available → locked.
      const moved = await debitAvailableCollateral(
        txAny,
        account.id,
        input.collateralAmount,
        {
          collateralLocked: { increment: collateral },
        },
      );
      if (!moved) throw insufficientCollateral();

      return (await txAny.marginPosition.create({
        data: {
          accountId: account.id,
          pairId: pair.id,
          pairSymbol: input.pairSymbol,
          side: input.side,
          status: 'OPEN',
          collateralAmount: collateral,
          leverage,
          notional,
          quantity,
          entryPrice: entry,
          markPrice: entry,
          borrowedAmount,
          maintenanceMargin,
          liquidationPrice: toDecimal(liquidationPrice),
          unrealizedPnl: new Decimal('0'),
          realizedPnl: new Decimal('0'),
        },
      })) as MarginPositionRecord;
    });

    return {
      position: await refreshPosition(position),
      overview: await this.getOverview(input.address),
    };
  },

  async closePosition(positionId: string, address: string) {
    await prisma.$transaction(async (tx) => {
      const txAny = tx;
      const position = (await txAny.marginPosition.findUnique({
        where: { id: positionId },
        include: { account: true },
      })) as MarginPositionRecord | null;

      if (!position) throw positionNotFound();
      if (!position.account || position.account.address !== address)
        throw new ApiError(403, 'NOT_POSITION_OWNER', 'Not position owner');
      if (position.status !== 'OPEN') throw positionNotOpen();

      const account = await lockMarginAccount(txAny, position.account.id);
      const { record } = await refreshPositionRecord(txAny, position);
      // Closed or liquidated between the read above and the refresh.
      if (record.status !== 'OPEN') throw positionNotOpen();
      const pnl = toLedger(money(record.unrealizedPnl), Decimal.ROUND_FLOOR);
      const netRelease = toLedger(
        Money.max(money(record.collateralAmount).plus(money(pnl)), 0),
      );

      // Atomic claim OPEN → CLOSED (same CAS as liquidation): two concurrent
      // closes can both pass the status check above under READ COMMITTED;
      // only the one that wins this transition releases collateral.
      const claimed = await txAny.marginPosition.updateMany({
        where: { id: position.id, status: 'OPEN' },
        data: {
          status: 'CLOSED',
          markPrice: new Decimal(record.markPrice.toString()),
          unrealizedPnl: new Decimal('0'),
          realizedPnl: pnl,
          closedAt: new Date(),
        },
      });
      if (claimed.count === 0) throw positionNotOpen();

      await txAny.marginAccount.update({
        where: { id: account.id },
        data: {
          collateralAvailable: { increment: netRelease },
          collateralLocked: {
            decrement: new Decimal(position.collateralAmount.toString()),
          },
          totalRealizedPnl: { increment: pnl },
        },
      });
    });

    return await this.getOverview(address);
  },

  async liquidatePosition(positionId: string, liquidatorAddress: string) {
    let ownerAddress = '';

    const liquidation = await prisma.$transaction(async (tx) => {
      const txAny = tx;
      const position = (await txAny.marginPosition.findUnique({
        where: { id: positionId },
        include: { account: true },
      })) as MarginPositionRecord | null;

      if (!position) throw positionNotFound();
      if (!position.account) {
        throw new ApiError(
          404,
          'MARGIN_ACCOUNT_NOT_FOUND',
          'Margin account not found',
        );
      }
      if (position.status !== 'OPEN') throw positionNotOpen();

      // Same lock order as close/open/withdraw — account row first, position
      // row after — so a liquidation can never deadlock against them.
      const account = await lockMarginAccount(txAny, position.account.id);
      ownerAddress = account.address;

      const { record } = await refreshPositionRecord(txAny, position);
      // Closed or liquidated between the read above and the refresh.
      if (record.status !== 'OPEN') throw positionNotOpen();
      const collateral = money(record.collateralAmount);
      const pnl = money(record.unrealizedPnl);
      const equity = collateral.plus(pnl);
      if (equity.gt(money(record.maintenanceMargin))) {
        throw new ApiError(
          409,
          'POSITION_NOT_LIQUIDATABLE',
          'Position is not liquidatable',
        );
      }

      const markPrice = new Decimal(record.markPrice.toString());
      const penaltyAmount = toLedger(
        Money.min(
          collateral.times(money(LIQUIDATION_PENALTY_RATIO)),
          Money.max(equity, 0),
        ),
      );
      const releasedCollateral = toLedger(
        Money.max(equity.minus(money(penaltyAmount)), 0),
      );
      const realizedPnl = toLedger(
        pnl.minus(money(penaltyAmount)),
        Decimal.ROUND_FLOOR,
      );

      // Atomic claim: only one liquidation can win this transition. Default
      // PostgreSQL READ COMMITTED would let two concurrent transactions both
      // pass the `status === 'OPEN'` check above and both succeed with their
      // updates, double-decrementing `collateralLocked`. The `updateMany`
      // with `status: 'OPEN'` filter is the row-level CAS that prevents this.
      const claimed = await txAny.marginPosition.updateMany({
        where: { id: position.id, status: 'OPEN' },
        data: {
          status: 'LIQUIDATED',
          markPrice,
          unrealizedPnl: new Decimal('0'),
          realizedPnl,
          closedAt: new Date(),
        },
      });

      if (claimed.count === 0) {
        // Lost the race — another transaction already liquidated this position.
        // Throwing rolls back the transaction (no double credit on the account
        // and no duplicate marginLiquidation record).
        throw positionNotOpen('Position already liquidated');
      }

      // Atomic increments/decrements (BE-06): an absolute write computed from
      // the earlier read would overwrite a concurrent deposit/withdraw/close.
      await txAny.marginAccount.update({
        where: { id: account.id },
        data: {
          collateralAvailable: { increment: releasedCollateral },
          collateralLocked: {
            decrement: new Decimal(position.collateralAmount.toString()),
          },
          totalRealizedPnl: { increment: realizedPnl },
        },
      });

      await txAny.marginLiquidation.create({
        data: {
          positionId: position.id,
          liquidatorAddress,
          markPrice,
          equityBefore: toLedger(equity, Decimal.ROUND_FLOOR),
          penaltyAmount,
          releasedCollateral,
        },
      });

      return {
        positionId: position.id,
        pairSymbol: record.pairSymbol,
        status: 'LIQUIDATED' as const,
        markPrice: decimalToNumber(markPrice),
      };
    });

    // The owner liquidating their own position gets their overview back, like
    // a close. Anyone else only learns the outcome for the position they
    // named — never the owner's balances, PnL or other positions.
    if (liquidatorAddress === ownerAddress) {
      return await this.getOverview(ownerAddress);
    }
    return { liquidation };
  },
};
