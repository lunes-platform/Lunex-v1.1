/**
 * ORDERBOOK router execution (ledger mode): the minimum output must be
 * enforced by the order itself, inside the matching step, not verified after
 * the trades were already written.
 *
 * The router runs against the real in-memory Orderbook. orderService is
 * replaced by a small engine that applies the order the router sends exactly
 * like orderService.executeOrderOnBook does (MARKET vs LIMIT, IOC/FOK, taker
 * quote bound), after an optional concurrent maker action that won the
 * matching lock first. routerServiceOrderbookExecution.test.ts runs the same
 * path against the real orderService.
 */
jest.mock('../db', () => ({
  __esModule: true,
  default: {
    pair: { findUnique: jest.fn() },
    trade: { findMany: jest.fn() },
    asymmetricStrategy: { findFirst: jest.fn() },
  },
}));
jest.mock('../services/rebalancerService', () => ({
  rebalancerService: { getCurveState: jest.fn() },
}));
jest.mock('../services/settlementService', () => ({
  settlementService: { isEnabled: () => false },
}));
const mockCreateOrder = jest.fn();
jest.mock('../services/orderService', () => ({
  orderService: { createOrder: (...a: unknown[]) => mockCreateOrder(...a) },
}));
jest.mock('../utils/logger', () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import type { Pair } from '@prisma/client';
import prisma from '../db';
import { orderbookManager } from '../utils/orderbook';
import { routerService } from '../services/routerService';

const PAIR_SYMBOL = 'LUNES/LUSDT';
const TAKER = '5Ftaker';

type EngineOrder = {
  pairSymbol: string;
  side: 'BUY' | 'SELL';
  type: string;
  price?: string;
  amount: string;
  makerAddress: string;
  timeInForce?: string;
};
type LedgerTrade = {
  takerOrderId: string;
  amount: number;
  quoteAmount: number;
};

let ledgerTrades: LedgerTrade[];
let beforeMatch: (() => void) | null;
let orderSeq: number;

function pairRow(overrides: Partial<Pair> = {}): Pair {
  return {
    id: 'pair-1',
    symbol: PAIR_SYMBOL,
    baseToken: '5Fbase',
    quoteToken: '5Fquote',
    pairAddress: null,
    baseName: 'LUNES',
    quoteName: 'LUSDT',
    baseDecimals: 8,
    quoteDecimals: 8,
    isNativeBase: true,
    isNativeQuote: false,
    isActive: true,
    makerFeeBps: 10,
    takerFeeBps: 25,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

function rest(id: string, side: 'BUY' | 'SELL', price: number, amount: number) {
  orderbookManager
    .getOrCreate(PAIR_SYMBOL)
    .restoreLimitOrder(id, side, price, amount, amount, `maker-${id}`, 1);
}

type EngineOptions = {
  takerQuoteBound?: {
    minQuoteOut?: { toString(): string };
    maxQuoteIn?: { toString(): string };
  };
};

function engineCreateOrder(input: EngineOrder, options: EngineOptions = {}) {
  beforeMatch?.();

  const id = `taker-order-${++orderSeq}`;
  const book = orderbookManager.getOrCreate(input.pairSymbol);
  const checkpoint = book.createCheckpoint();
  const amount = Number(input.amount);
  let matches =
    input.type === 'MARKET'
      ? book.addMarketOrder(id, input.side, amount, input.makerAddress)
      : book.addLimitOrder(
          id,
          input.side,
          Number(input.price),
          amount,
          input.makerAddress,
        );

  const filled = matches.reduce((sum, match) => sum + match.fillAmount, 0);
  if (input.timeInForce === 'FOK' && filled !== amount) {
    book.restoreCheckpoint(checkpoint);
    matches = [];
  } else if (input.type === 'MARKET' || input.timeInForce !== 'GTC') {
    book.cancelOrder(id);
  }

  // Taker quote bound (total quote of the immediate matches), as in
  // orderService.executeOrderOnBook: nothing executes when it fails.
  const bound = options.takerQuoteBound;
  const totalQuote = matches.reduce(
    (sum, match) => sum + match.fillAmount * match.fillPrice,
    0,
  );
  if (
    bound &&
    matches.length > 0 &&
    ((bound.minQuoteOut && totalQuote < Number(bound.minQuoteOut.toString())) ||
      (bound.maxQuoteIn && totalQuote > Number(bound.maxQuoteIn.toString())))
  ) {
    book.restoreCheckpoint(checkpoint);
    throw Object.assign(new Error('taker quote bound not met'), {
      statusCode: 409,
    });
  }

  for (const match of matches) {
    ledgerTrades.push({
      takerOrderId: id,
      amount: match.fillAmount,
      quoteAmount: match.fillAmount * match.fillPrice,
    });
  }
  return { id, status: matches.length > 0 ? 'FILLED' : 'CANCELLED' };
}

function snapshot() {
  return orderbookManager.getOrCreate(PAIR_SYMBOL).getSnapshot();
}

function swap(overrides: {
  side: 'BUY' | 'SELL';
  amountIn: number;
  amountOutMin?: number;
  maxSlippageBps?: number;
}) {
  return routerService.executeViaRouter({
    pairSymbol: PAIR_SYMBOL,
    makerAddress: TAKER,
    nonce: 'router-atomicity',
    maxSlippageBps: 100,
    ...overrides,
  });
}

describe('routerService.executeViaRouter minimum output on the ORDERBOOK route', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    orderbookManager.clearAll();
    ledgerTrades = [];
    beforeMatch = null;
    orderSeq = 0;

    (prisma.pair.findUnique as jest.Mock).mockResolvedValue(pairRow());
    (prisma.asymmetricStrategy.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.trade.findMany as jest.Mock).mockImplementation(
      async ({ where }: { where: { takerOrderId: string } }) =>
        ledgerTrades
          .filter((trade) => trade.takerOrderId === where.takerOrderId)
          .map((trade) => ({
            amount: { toString: () => trade.amount.toString() },
            quoteAmount: { toString: () => trade.quoteAmount.toString() },
          })),
    );
    mockCreateOrder.mockImplementation(
      async (input: EngineOrder, options?: EngineOptions) =>
        engineCreateOrder(input, options),
    );
  });

  it('BUY: executes nothing when the quoted ask is cancelled before matching', async () => {
    rest('ask-a', 'SELL', 2, 50);
    rest('ask-b', 'SELL', 2.5, 40);
    beforeMatch = () =>
      orderbookManager.getOrCreate(PAIR_SYMBOL).cancelOrder('ask-a');

    await expect(
      swap({ side: 'BUY', amountIn: 100, amountOutMin: 50 }),
    ).rejects.toThrow();

    // A rejected swap must not have moved the ledger or consumed liquidity.
    expect(mockCreateOrder).toHaveBeenCalledTimes(1);
    expect(ledgerTrades).toEqual([]);
    expect(snapshot()).toEqual({
      bids: [],
      asks: [{ price: 2.5, amount: 40, total: 40 }],
    });
  });

  it('SELL: executes nothing when the quoted bid is cancelled before matching', async () => {
    rest('bid-a', 'BUY', 5, 10);
    rest('bid-b', 'BUY', 4, 10);
    beforeMatch = () =>
      orderbookManager.getOrCreate(PAIR_SYMBOL).cancelOrder('bid-a');

    await expect(
      swap({ side: 'SELL', amountIn: 10, amountOutMin: 50 }),
    ).rejects.toThrow();

    expect(mockCreateOrder).toHaveBeenCalledTimes(1);
    expect(ledgerTrades).toEqual([]);
    expect(snapshot()).toEqual({
      bids: [{ price: 4, amount: 10, total: 10 }],
      asks: [],
    });
  });

  it('BUY: does not buy the quoted base amount at a worse price than the minimum allows', async () => {
    // Without a price bound the taker would pay 125 LUSDT for a 100 LUSDT swap
    // and the router would report success (base output still looks fine).
    rest('ask-a', 'SELL', 2, 50);
    rest('ask-b', 'SELL', 2.5, 100);
    beforeMatch = () =>
      orderbookManager.getOrCreate(PAIR_SYMBOL).cancelOrder('ask-a');

    await expect(swap({ side: 'BUY', amountIn: 100 })).rejects.toThrow();

    expect(ledgerTrades).toEqual([]);
    expect(snapshot().asks).toEqual([{ price: 2.5, amount: 100, total: 100 }]);
  });

  it('sends the minimum output to the matching engine as a fill-or-kill limit price', async () => {
    rest('ask-a', 'SELL', 2, 50);

    const result = await swap({ side: 'BUY', amountIn: 100, amountOutMin: 50 });

    expect(mockCreateOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        side: 'BUY',
        type: 'LIMIT',
        timeInForce: 'FOK',
        price: '2',
        amount: '50',
      }),
      expect.anything(),
    );
    // BUY: the engine bounds the total quote paid by amountIn.
    expect(
      mockCreateOrder.mock.calls[0][1].takerQuoteBound.maxQuoteIn.toFixed(),
    ).toBe('100');
    expect(result).toMatchObject({
      executedVia: 'ORDERBOOK',
      success: true,
      actualAmountOut: 50,
    });
    expect(ledgerTrades).toEqual([
      { takerOrderId: 'taker-order-1', amount: 50, quoteAmount: 100 },
    ]);
  });

  it('still fills across price levels that stay within the slippage-protected minimum', async () => {
    rest('ask-a', 'SELL', 4, 30);
    rest('ask-b', 'SELL', 4.0625, 20);

    const result = await swap({ side: 'BUY', amountIn: 201.25 });

    expect(result).toMatchObject({ success: true, actualAmountOut: 50 });
    expect(ledgerTrades).toEqual([
      { takerOrderId: 'taker-order-1', amount: 30, quoteAmount: 120 },
      { takerOrderId: 'taker-order-1', amount: 20, quoteAmount: 81.25 },
    ]);
    expect(snapshot().asks).toEqual([]);
  });

  it.each([
    // [side, book side, price, amount, amountIn, amountOutMin, quoteDecimals, limit]
    // The minimum output is a TOTAL bound enforced by the engine (taker quote
    // bound), so the limit is the marginal price the sweep touches, never a
    // per-fill price derived from the minimum.
    ['BUY', 'SELL', 3, 33, 99, 32.9, 8, '3'],
    ['SELL', 'BUY', 10, 3, 3, 29.9, 8, '10'],
    ['SELL', 'BUY', 10, 3, 3, 29.9, 6, '10'],
  ] as const)(
    '%s: sends the marginal swept price as the limit price',
    async (
      side,
      bookSide,
      price,
      amount,
      amountIn,
      amountOutMin,
      quoteDecimals,
      limit,
    ) => {
      (prisma.pair.findUnique as jest.Mock).mockResolvedValue(
        pairRow({ quoteDecimals }),
      );
      rest('maker-1', bookSide, price, amount);

      await swap({ side, amountIn, amountOutMin, maxSlippageBps: 500 });

      expect(mockCreateOrder).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'LIMIT', price: limit }),
        expect.anything(),
      );
    },
  );

  it('refuses to execute when no positive minimum output can be derived', async () => {
    rest('ask-a', 'SELL', 2, 50);

    await expect(
      swap({ side: 'BUY', amountIn: 100, maxSlippageBps: 10_000 }),
    ).rejects.toThrow('minimum output');

    expect(mockCreateOrder).not.toHaveBeenCalled();
  });

  it('reports the execution instead of throwing once fills exist', async () => {
    // An engine that ignored the limit price: the trades are final, so the
    // caller must get the executed result, never a "failed swap" to retry.
    rest('bid-a', 'BUY', 5, 10);
    mockCreateOrder.mockImplementation(async () => {
      ledgerTrades.push({
        takerOrderId: 'rogue-order',
        amount: 10,
        quoteAmount: 40,
      });
      return { id: 'rogue-order', status: 'FILLED' };
    });

    const result = await swap({ side: 'SELL', amountIn: 10, amountOutMin: 50 });

    expect(result).toMatchObject({
      executedVia: 'ORDERBOOK',
      actualAmountOut: 40,
      order: { id: 'rogue-order' },
    });
  });
});
