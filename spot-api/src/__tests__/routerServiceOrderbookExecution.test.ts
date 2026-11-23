/**
 * ORDERBOOK router execution (ledger mode) against the real orderService and
 * the real in-memory Orderbook. Only persistence (prisma, tradeService) and
 * chain/risk collaborators are replaced by in-memory fakes.
 *
 * amountOutMin / the slippage-protected minimum bound the TOTAL output of the
 * swap. The matching engine enforces that total (taker quote bound) before any
 * trade is written, so a refused swap persists nothing, while a static book
 * that meets the total is never refused because of float noise or because the
 * sweep spans several price levels.
 */
import { Decimal } from '@prisma/client/runtime/library';

type StoredOrder = Record<string, any> & { id: string };
type LedgerTrade = {
  takerOrderId: string;
  amount: Decimal;
  quoteAmount: Decimal;
};

const mockState: {
  orders: Map<string, StoredOrder>;
  trades: LedgerTrade[];
  seq: number;
  pair: Record<string, any>;
  raceInsideLock: (() => void) | null;
} = {
  orders: new Map(),
  trades: [],
  seq: 0,
  pair: {},
  raceInsideLock: null,
};

jest.mock('../db', () => ({
  __esModule: true,
  default: {
    pair: { findUnique: jest.fn(async () => ({ ...mockState.pair })) },
    asymmetricStrategy: { findFirst: jest.fn(async () => null) },
    order: {
      create: jest.fn(async ({ data }: { data: Record<string, any> }) => {
        const order = { ...data, id: `order-${++mockState.seq}` };
        mockState.orders.set(order.id, order);
        return { ...order };
      }),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
        const order = mockState.orders.get(where.id);
        return order ? { ...order } : null;
      }),
      findFirst: jest.fn(
        async ({ where }: { where: { makerAddress: string; nonce: string } }) =>
          [...mockState.orders.values()].find(
            (order) =>
              order.makerAddress === where.makerAddress &&
              order.nonce === where.nonce,
          ) ?? null,
      ),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, any>;
        }) => {
          const order = mockState.orders.get(where.id);
          if (!order) throw new Error('Record to update not found');
          Object.assign(order, data);
          return { ...order };
        },
      ),
      delete: jest.fn(async ({ where }: { where: { id: string } }) => {
        const order = mockState.orders.get(where.id);
        if (!order) throw new Error('Record to delete does not exist');
        mockState.orders.delete(where.id);
        return { ...order };
      }),
      findMany: jest.fn(async () => []),
    },
    trade: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(
        async ({ where }: { where: { takerOrderId: string } }) =>
          mockState.trades.filter(
            (trade) => trade.takerOrderId === where.takerOrderId,
          ),
      ),
    },
  },
}));
jest.mock('../services/tradeService', () => ({
  tradeService: {
    // Same quote rounding as tradeService.processMatches.
    processMatches: jest.fn(
      async (
        _pairId: string,
        matches: Array<{
          takerOrderId: string;
          fillAmount: number;
          fillPrice: number;
        }>,
      ) => {
        const { Decimal: MockDecimal } = jest.requireActual(
          '@prisma/client/runtime/library',
        );
        for (const match of matches) {
          const amount = new MockDecimal(match.fillAmount.toString());
          mockState.trades.push({
            takerOrderId: match.takerOrderId,
            amount,
            quoteAmount: amount
              .mul(match.fillPrice.toString())
              .toDecimalPlaces(
                mockState.pair.quoteDecimals,
                MockDecimal.ROUND_DOWN,
              ),
          });
          const taker = mockState.orders.get(match.takerOrderId)!;
          taker.remainingAmount = taker.remainingAmount.minus(amount);
          taker.filledAmount = taker.filledAmount.plus(amount);
          taker.status = taker.remainingAmount.gt(0)
            ? 'PARTIALLY_FILLED'
            : 'FILLED';
        }
      },
    ),
  },
}));
jest.mock('../services/settlementService', () => ({
  settlementService: {
    isEnabled: () => false,
    isNonceUsed: async () => false,
    isNonceCancelled: async () => false,
    getVaultBalance: async () => null,
  },
}));
jest.mock('../services/balanceService', () => ({
  balanceService: { computeLockedByToken: async () => new Map() },
}));
jest.mock('../services/walletRiskService', () => ({
  walletRiskService: { assertWalletCanAct: async () => undefined },
}));
jest.mock('../services/matchingLockService', () => ({
  // A concurrent maker action that won the pair lock first.
  withMatchingLock: async (key: string, callback: () => Promise<unknown>) => {
    if (!key.startsWith('maker:') && mockState.raceInsideLock) {
      const race = mockState.raceInsideLock;
      mockState.raceInsideLock = null;
      race();
    }
    return callback();
  },
}));
jest.mock('../services/orderbookBootstrapService', () => ({
  rehydrateOrderbookForPair: async () => ({ restoredOrders: 0 }),
}));
jest.mock('../websocket/server', () => ({ broadcastOrderbook: jest.fn() }));
jest.mock('../services/rebalancerService', () => ({
  rebalancerService: { getCurveState: jest.fn() },
}));
jest.mock('../utils/logger', () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { orderbookManager } from '../utils/orderbook';
import { orderService } from '../services/orderService';
import { routerService } from '../services/routerService';

const PAIR_SYMBOL = 'LUNES/LUSDT';
// Valid canonical SS58: createOrder rejects undecodable makers.
const TAKER = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

function usePair(baseDecimals: number, quoteDecimals: number) {
  mockState.pair = {
    id: 'pair-1',
    symbol: PAIR_SYMBOL,
    baseToken: '5Fbase',
    quoteToken: '5Fquote',
    pairAddress: null,
    baseName: 'LUNES',
    quoteName: 'LUSDT',
    baseDecimals,
    quoteDecimals,
    isNativeBase: true,
    isNativeQuote: false,
    isActive: true,
    makerFeeBps: 10,
    takerFeeBps: 25,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  };
}

function book() {
  return orderbookManager.getOrCreate(PAIR_SYMBOL);
}

function rest(id: string, side: 'BUY' | 'SELL', price: number, amount: number) {
  book().restoreLimitOrder(id, side, price, amount, amount, `maker-${id}`, 1);
}

function swap(params: {
  side: 'BUY' | 'SELL';
  amountIn: number;
  amountOutMin?: number;
  maxSlippageBps?: number;
}) {
  return routerService.executeViaRouter({
    pairSymbol: PAIR_SYMBOL,
    makerAddress: TAKER,
    nonce: `router-${mockState.seq}`,
    ...params,
  });
}

function tradeTotals() {
  return mockState.trades.map((trade) => ({
    amount: trade.amount.toFixed(),
    quoteAmount: trade.quoteAmount.toFixed(),
  }));
}

describe('routerService.executeViaRouter on the real matching engine', () => {
  let createOrderSpy: jest.SpyInstance;

  beforeEach(() => {
    orderbookManager.clearAll();
    mockState.orders.clear();
    mockState.trades = [];
    mockState.seq = 0;
    mockState.raceInsideLock = null;
    usePair(8, 6);
    createOrderSpy = jest.spyOn(orderService, 'createOrder');
  });

  afterEach(() => createOrderSpy.mockRestore());

  it('SELL: executes when amountOutMin equals the float-noisy quoted output (224 @ 3.8071, 8/6)', async () => {
    rest('bid-a', 'BUY', 3.8071, 1e7);
    const amountOutMin = 224 * 3.8071; // 852.7904000000001 in JS

    const result = await swap({ side: 'SELL', amountIn: 224, amountOutMin });

    expect(createOrderSpy.mock.calls[0][0]).toMatchObject({
      type: 'LIMIT',
      timeInForce: 'FOK',
      price: '3.8071',
      amount: '224',
    });
    expect(result).toMatchObject({ success: true, executedVia: 'ORDERBOOK' });
    expect(tradeTotals()).toEqual([{ amount: '224', quoteAmount: '852.7904' }]);
  });

  it('SELL: fills across two levels when the total meets amountOutMin (bids 5x10, 4.9x10)', async () => {
    rest('bid-a', 'BUY', 5, 10);
    rest('bid-b', 'BUY', 4.9, 10);

    const result = await swap({
      side: 'SELL',
      amountIn: 20,
      amountOutMin: 98.505,
      maxSlippageBps: 500,
    });

    expect(createOrderSpy.mock.calls[0][0]).toMatchObject({
      price: '4.9',
      amount: '20',
    });
    expect(result).toMatchObject({ success: true, actualAmountOut: 99 });
    expect(tradeTotals()).toEqual([
      { amount: '10', quoteAmount: '50' },
      { amount: '10', quoteAmount: '49' },
    ]);
    expect(book().getSnapshot().bids).toEqual([]);
  });

  it('BUY: fills across two levels and spends exactly amountIn (asks 4x99, 4.4x1, BUY 400.4)', async () => {
    rest('ask-a', 'SELL', 4, 99);
    rest('ask-b', 'SELL', 4.4, 1);

    const result = await swap({ side: 'BUY', amountIn: 400.4 });

    expect(createOrderSpy.mock.calls[0][0]).toMatchObject({
      price: '4.4',
      amount: '100',
    });
    expect(result).toMatchObject({ success: true, actualAmountOut: 100 });
    expect(tradeTotals()).toEqual([
      { amount: '99', quoteAmount: '396' },
      { amount: '1', quoteAmount: '4.4' },
    ]);
  });

  it('SELL: refuses, without persisting anything, when the book worsens inside the lock below amountOutMin', async () => {
    rest('bid-a', 'BUY', 5, 10);
    rest('bid-b', 'BUY', 4.9, 10);
    mockState.raceInsideLock = () => {
      book().cancelOrder('bid-a');
      rest('bid-c', 'BUY', 4.9, 10);
    };

    // 20 @ 4.9 = 98 still fills the whole FOK amount at the marginal price,
    // but the total is below the 98.505 the user required.
    await expect(
      swap({
        side: 'SELL',
        amountIn: 20,
        amountOutMin: 98.505,
        maxSlippageBps: 500,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(mockState.trades).toEqual([]);
    expect(mockState.orders.size).toBe(0);
    expect(book().getSnapshot().bids).toEqual([
      { price: 4.9, amount: 20, total: 20 },
    ]);
  });

  it('BUY: refuses, without persisting anything, when filling the quoted base would cost more than amountIn', async () => {
    rest('ask-a', 'SELL', 4, 99);
    rest('ask-b', 'SELL', 4.4, 1);
    mockState.raceInsideLock = () => {
      book().cancelOrder('ask-a');
      rest('ask-c', 'SELL', 4.4, 99);
    };

    // 100 base @ 4.4 = 440 quote for a 400.4 quote swap.
    await expect(
      swap({ side: 'BUY', amountIn: 400.4, maxSlippageBps: 1_000 }),
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(mockState.trades).toEqual([]);
    expect(mockState.orders.size).toBe(0);
    expect(book().getSnapshot().asks).toEqual([
      { price: 4.4, amount: 100, total: 100 },
    ]);
  });
});

describe('orderService.createOrder taker quote bound', () => {
  beforeEach(() => {
    orderbookManager.clearAll();
    mockState.orders.clear();
    mockState.trades = [];
    mockState.seq = 0;
    mockState.raceInsideLock = null;
    usePair(8, 8);
  });

  function fok(side: 'BUY' | 'SELL', price: string, amount: string) {
    return {
      pairSymbol: PAIR_SYMBOL,
      side,
      type: 'LIMIT' as const,
      price,
      amount,
      makerAddress: TAKER,
      nonce: `bound-${mockState.seq}`,
      timestamp: Date.now(),
      signature: 'agent:test',
      timeInForce: 'FOK' as const,
    };
  }

  it('evaluates the SELL minimum in Decimal (3 @ 0.7 yields exactly 2.1)', async () => {
    rest('bid-a', 'BUY', 0.7, 3);

    const order = await orderService.createOrder(fok('SELL', '0.7', '3'), {
      takerQuoteBound: { minQuoteOut: new Decimal('2.1') },
    });

    expect(order?.status).toBe('FILLED');
    expect(tradeTotals()).toEqual([{ amount: '3', quoteAmount: '2.1' }]);
  });

  it('kills a SELL whose total quote is below minQuoteOut and persists nothing', async () => {
    rest('bid-a', 'BUY', 5, 10);
    rest('bid-b', 'BUY', 4.9, 10);

    await expect(
      orderService.createOrder(fok('SELL', '4.9', '20'), {
        takerQuoteBound: { minQuoteOut: new Decimal('99.00000001') },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(mockState.trades).toEqual([]);
    expect(mockState.orders.size).toBe(0);
    expect(book().getSnapshot().bids).toEqual([
      { price: 5, amount: 10, total: 10 },
      { price: 4.9, amount: 10, total: 20 },
    ]);
  });

  it('kills a BUY whose total quote exceeds maxQuoteIn and persists nothing', async () => {
    rest('ask-a', 'SELL', 4, 99);
    rest('ask-b', 'SELL', 4.4, 1);

    await expect(
      orderService.createOrder(fok('BUY', '4.4', '100'), {
        takerQuoteBound: { maxQuoteIn: new Decimal('400.39999999') },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(mockState.trades).toEqual([]);
    expect(mockState.orders.size).toBe(0);
    expect(book().getSnapshot().asks).toEqual([
      { price: 4, amount: 99, total: 99 },
      { price: 4.4, amount: 1, total: 100 },
    ]);
  });

  it('fills a BUY whose total quote equals maxQuoteIn', async () => {
    rest('ask-a', 'SELL', 4, 99);
    rest('ask-b', 'SELL', 4.4, 1);

    const order = await orderService.createOrder(fok('BUY', '4.4', '100'), {
      takerQuoteBound: { maxQuoteIn: new Decimal('400.4') },
    });

    expect(order?.status).toBe('FILLED');
    expect(tradeTotals()).toEqual([
      { amount: '99', quoteAmount: '396' },
      { amount: '1', quoteAmount: '4.4' },
    ]);
  });
});
