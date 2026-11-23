jest.mock('../db', () => ({
  __esModule: true,
  default: {
    pair: {
      findUnique: jest.fn(),
    },
    trade: {
      findMany: jest.fn(),
    },
    asymmetricStrategy: {
      findFirst: jest.fn(),
    },
  },
}));

jest.mock('../utils/orderbook', () => ({
  orderbookManager: {
    get: jest.fn(),
  },
}));

jest.mock('../services/rebalancerService', () => ({
  rebalancerService: {
    getCurveState: jest.fn(),
  },
}));

const mockOrderService = {
  createOrder: jest.fn(),
};

jest.mock('../services/orderService', () => ({
  orderService: mockOrderService,
}));

import type { Pair } from '@prisma/client';
import prisma from '../db';
import { orderbookManager } from '../utils/orderbook';
import { rebalancerService } from '../services/rebalancerService';
import { routerService } from '../services/routerService';

const mockPrisma = prisma as jest.Mocked<typeof prisma>;
const mockOrderbookManager = orderbookManager as jest.Mocked<
  typeof orderbookManager
>;
const mockRebalancerService = rebalancerService as jest.Mocked<
  typeof rebalancerService
>;

function decimalLike(value: number | string) {
  return {
    toString: () => value.toString(),
  };
}

function askBook(price: number, amount: number) {
  return {
    getSnapshot: jest.fn(() => ({
      bids: [],
      asks: [{ price, amount, total: amount }],
    })),
  };
}

describe('routerService.getQuote', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    (mockPrisma.pair.findUnique as jest.Mock).mockResolvedValue({
      id: 'pair-1',
      symbol: 'LUNES/LUSDT',
      takerFeeBps: 20,
      makerFeeBps: 10,
      pairAddress: '5Fpair',
    });
    (mockPrisma.asymmetricStrategy.findFirst as jest.Mock).mockResolvedValue({
      pairAddress: '5Fpair',
    });
    (mockOrderbookManager.get as jest.Mock).mockReturnValue(null);
  });

  it('keeps ASYMMETRIC unavailable when live curve state cannot be fetched', async () => {
    mockRebalancerService.getCurveState.mockResolvedValue(null);
    // getQuote only resolves when some route is available.
    (mockOrderbookManager.get as jest.Mock).mockReturnValue(askBook(4, 25));

    const quote = await routerService.getQuote({
      pairSymbol: 'LUNES/LUSDT',
      side: 'BUY',
      amountIn: 100,
    });

    const asymmetric = quote.routes.find(
      (route) => route.source === 'ASYMMETRIC',
    );
    expect(asymmetric).toBeDefined();
    expect(asymmetric?.available).toBe(false);
    expect(asymmetric?.unavailableReason).toBe('LIVE_CURVE_UNAVAILABLE');
  });

  it('exposes ASYMMETRIC when live curve state is available and has capacity', async () => {
    mockRebalancerService.getCurveState.mockResolvedValue({
      k: 5000,
      gamma: 1,
      maxCapacity: 10000,
      feeBps: 30,
      currentVolume: 0,
    } as any);

    const quote = await routerService.getQuote({
      pairSymbol: 'LUNES/LUSDT',
      side: 'BUY',
      amountIn: 100,
    });

    const asymmetric = quote.routes.find(
      (route) => route.source === 'ASYMMETRIC',
    );
    expect(asymmetric?.available).toBe(true);
    expect(asymmetric?.unavailableReason).toBeUndefined();
    expect(quote.bestRoute).toBe('ASYMMETRIC');
  });

  it('reports AMM_V1 as explicitly unavailable for a Pair row shaped like the Prisma model', async () => {
    // The Pair model has no reserve columns and the backend has no on-chain
    // reserve reader, so there is nothing to price the AMM route from.
    const pair: Pair = {
      id: 'pair-1',
      symbol: 'LUNES/LUSDT',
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
      takerFeeBps: 20,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    (mockPrisma.pair.findUnique as jest.Mock).mockResolvedValue(pair);
    (mockOrderbookManager.get as jest.Mock).mockReturnValue(askBook(4, 25));

    const quote = await routerService.getQuote({
      pairSymbol: 'LUNES/LUSDT',
      side: 'BUY',
      amountIn: 100,
    });

    expect(quote.routes.find((route) => route.source === 'AMM_V1')).toEqual({
      source: 'AMM_V1',
      amountIn: 100,
      amountOut: 0,
      effectivePrice: 0,
      priceImpactBps: 0,
      feeBps: 30,
      txCostEstimate: 'LOW',
      available: false,
      unavailableReason: 'AMM_QUOTE_NOT_IMPLEMENTED',
    });
    expect(quote.bestRoute).toBe('ORDERBOOK');
  });

  it('never prices AMM_V1 from reserve fields that are not part of the Pair model', async () => {
    (mockPrisma.pair.findUnique as jest.Mock).mockResolvedValue({
      id: 'pair-1',
      symbol: 'LUNES/LUSDT',
      reserveBase: decimalLike(1000),
      reserveQuote: decimalLike(1000),
      takerFeeBps: 20,
      makerFeeBps: 10,
      pairAddress: null,
    });
    (mockOrderbookManager.get as jest.Mock).mockReturnValue(askBook(4, 25));

    const quote = await routerService.getQuote({
      pairSymbol: 'LUNES/LUSDT',
      side: 'BUY',
      amountIn: 100,
    });

    const amm = quote.routes.find((route) => route.source === 'AMM_V1');
    expect(amm?.available).toBe(false);
    expect(amm?.amountOut).toBe(0);
    expect(amm?.unavailableReason).toBe('AMM_QUOTE_NOT_IMPLEMENTED');
    expect(quote.bestRoute).toBe('ORDERBOOK');
    expect(quote.bestAmountOut).toBe(25);
  });
});

describe('routerService.executeViaRouter', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    (mockPrisma.pair.findUnique as jest.Mock).mockResolvedValue({
      id: 'pair-1',
      symbol: 'LUNES/LUSDT',
      takerFeeBps: 20,
      makerFeeBps: 10,
      pairAddress: '5Fpair',
    });
    (mockPrisma.asymmetricStrategy.findFirst as jest.Mock).mockResolvedValue({
      pairAddress: '5Fpair',
    });
    (mockOrderbookManager.get as jest.Mock).mockReturnValue(null);
    (mockPrisma.trade.findMany as jest.Mock).mockResolvedValue([]);
    mockRebalancerService.getCurveState.mockResolvedValue(null);
    mockOrderService.createOrder.mockReset();
  });

  it('rejects execution when best quote is below amountOutMin', async () => {
    // Best (and only) route: ORDERBOOK, 100 LUSDT buys 25 LUNES.
    (mockOrderbookManager.get as jest.Mock).mockReturnValue(askBook(4, 25));

    await expect(
      routerService.executeViaRouter({
        pairSymbol: 'LUNES/LUSDT',
        side: 'BUY',
        amountIn: 100,
        amountOutMin: 30,
        maxSlippageBps: 500,
        makerAddress: '5Fmaker',
        nonce: 'router-test-1',
      }),
    ).rejects.toThrow('below amountOutMin');
  });

  it('rejects stale orderbook execution before creating an order when amountOutMin cannot be met', async () => {
    (mockPrisma.pair.findUnique as jest.Mock).mockResolvedValue({
      id: 'pair-1',
      symbol: 'LUNES/LUSDT',
      takerFeeBps: 20,
      makerFeeBps: 10,
      pairAddress: null,
    });
    (mockPrisma.asymmetricStrategy.findFirst as jest.Mock).mockResolvedValue(
      null,
    );

    const freshBook = {
      getSnapshot: jest.fn(() => ({
        bids: [],
        asks: [{ price: 4, amount: 25, total: 25 }],
      })),
    };
    const staleBook = {
      getSnapshot: jest.fn(() => ({
        bids: [],
        asks: [{ price: 4, amount: 5, total: 5 }],
      })),
    };
    (mockOrderbookManager.get as jest.Mock)
      .mockReturnValueOnce(freshBook)
      .mockReturnValueOnce(staleBook);

    await expect(
      routerService.executeViaRouter({
        pairSymbol: 'LUNES/LUSDT',
        side: 'BUY',
        amountIn: 100,
        amountOutMin: 20,
        maxSlippageBps: 500,
        makerAddress: '5Fmaker',
        nonce: 'router-test-2',
      }),
    ).rejects.toThrow('below amountOutMin');

    expect(mockOrderService.createOrder).not.toHaveBeenCalled();
  });

  it('rejects stale orderbook execution before creating an order when maxSlippageBps cannot be met', async () => {
    (mockPrisma.pair.findUnique as jest.Mock).mockResolvedValue({
      id: 'pair-1',
      symbol: 'LUNES/LUSDT',
      takerFeeBps: 20,
      makerFeeBps: 10,
      pairAddress: null,
    });
    (mockPrisma.asymmetricStrategy.findFirst as jest.Mock).mockResolvedValue(
      null,
    );

    const quotedBook = {
      getSnapshot: jest.fn(() => ({
        bids: [],
        asks: [{ price: 4, amount: 25, total: 25 }],
      })),
    };
    const staleBook = {
      getSnapshot: jest.fn(() => ({
        bids: [],
        asks: [{ price: 100 / 24, amount: 24, total: 24 }],
      })),
    };
    (mockOrderbookManager.get as jest.Mock)
      .mockReturnValueOnce(quotedBook)
      .mockReturnValueOnce(staleBook);
    mockOrderService.createOrder.mockResolvedValue({ id: 'order-1' });
    (mockPrisma.trade.findMany as jest.Mock).mockResolvedValue([
      { amount: decimalLike(24), quoteAmount: decimalLike(100) },
    ]);

    await expect(
      routerService.executeViaRouter({
        pairSymbol: 'LUNES/LUSDT',
        side: 'BUY',
        amountIn: 100,
        amountOutMin: 20,
        maxSlippageBps: 100,
        makerAddress: '5Fmaker',
        nonce: 'router-test-3',
      }),
    ).rejects.toThrow('below slippage-protected minimum');

    expect(mockOrderService.createOrder).not.toHaveBeenCalled();
  });

  it('rejects AMM_V1 execution before creating an order because backend execution is not implemented', async () => {
    // getQuote no longer offers AMM_V1; keep the execution guard covered.
    jest.spyOn(routerService, 'getQuote').mockResolvedValueOnce({
      pairSymbol: 'LUNES/LUSDT',
      side: 'BUY',
      amountIn: 100,
      bestRoute: 'AMM_V1',
      bestAmountOut: 24,
      bestEffectivePrice: 100 / 24,
      routes: [
        {
          source: 'AMM_V1',
          amountIn: 100,
          amountOut: 24,
          effectivePrice: 100 / 24,
          priceImpactBps: 0,
          feeBps: 30,
          txCostEstimate: 'LOW',
          available: true,
        },
      ],
      computedAt: new Date().toISOString(),
    });

    await expect(
      routerService.executeViaRouter({
        pairSymbol: 'LUNES/LUSDT',
        side: 'BUY',
        amountIn: 100,
        amountOutMin: 20,
        maxSlippageBps: 500,
        makerAddress: '5Fmaker',
        nonce: 'router-test-4',
      }),
    ).rejects.toThrow('AMM_V1 execution is not implemented');

    expect(mockOrderService.createOrder).not.toHaveBeenCalled();
  });
});
