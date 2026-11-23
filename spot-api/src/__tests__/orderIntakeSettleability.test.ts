/**
 * spot-orders-3 / spot-settlement-4 / markets-1 / spot-orders-7: order intake
 * must refuse, in BOTH settlement modes and before any side effect, an order
 * the SpotSettlement contract can never settle:
 *   - a LIMIT/STOP_LIMIT price that is not an exact on-chain price unit
 *     (settle_trade would throw "Price cannot be represented exactly");
 *   - an amount below the contract MIN_TRADE_AMOUNT (TradeTooSmall);
 *   - a price/amount the JS-number matching engine cannot hold exactly.
 */
import fs from 'fs';
import path from 'path';
import { Decimal } from '@prisma/client/runtime/library';

const mockPrisma = {
  pair: { findUnique: jest.fn() },
  order: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    findMany: jest.fn(),
  },
  trade: { findFirst: jest.fn(), findMany: jest.fn() },
};

const mockBook = {
  addMarketOrder: jest.fn(),
  addLimitOrder: jest.fn(),
  cancelOrder: jest.fn(),
  createCheckpoint: jest.fn(),
  restoreCheckpoint: jest.fn(),
  getBestBid: jest.fn(),
  getBestAsk: jest.fn(),
};

const mockSettlementService = {
  isEnabled: jest.fn(),
  isNonceUsed: jest.fn(),
  isNonceCancelled: jest.fn(),
  getVaultBalance: jest.fn(),
  cancelOrderFor: jest.fn(),
};

jest.mock('../db', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../utils/orderbook', () => ({
  orderbookManager: {
    getOrCreate: jest.fn(() => mockBook),
    get: jest.fn(() => mockBook),
  },
}));
jest.mock('../services/tradeService', () => ({
  tradeService: { processMatches: jest.fn() },
}));
jest.mock('../services/settlementService', () => ({
  settlementService: mockSettlementService,
}));
jest.mock('../services/walletRiskService', () => ({
  walletRiskService: { assertWalletCanAct: jest.fn() },
}));
jest.mock('../services/matchingLockService', () => ({
  withMatchingLock: jest.fn(async (_key: string, callback: any) => callback()),
}));
jest.mock('../services/orderbookBootstrapService', () => ({
  rehydrateOrderbookForPair: jest.fn(),
}));
jest.mock('../websocket/server', () => ({ broadcastOrderbook: jest.fn() }));

import { orderService } from '../services/orderService';
import { MIN_TRADE_AMOUNT_UNITS } from '../utils/settlementUnits';

const MAKER = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

const basePair = {
  id: 'pair-1',
  symbol: 'LUNES/USDT',
  baseToken: 'base-token',
  quoteToken: 'quote-token',
  baseName: 'LUNES',
  quoteName: 'USDT',
  baseDecimals: 8,
  quoteDecimals: 6,
  isNativeBase: false,
  isNativeQuote: false,
  isActive: true,
  makerFeeBps: 10,
  takerFeeBps: 25,
};

type Mode = 'on-chain' | 'ledger';
const MODES: Mode[] = ['on-chain', 'ledger'];

function setMode(mode: Mode) {
  const enabled = mode === 'on-chain';
  mockSettlementService.isEnabled.mockReturnValue(enabled);
  mockSettlementService.isNonceUsed.mockResolvedValue(enabled ? false : null);
  mockSettlementService.isNonceCancelled.mockResolvedValue(
    enabled ? false : null,
  );
  mockSettlementService.getVaultBalance.mockResolvedValue(
    enabled ? 10n ** 30n : null,
  );
}

function usePair(overrides: Partial<typeof basePair> = {}) {
  mockPrisma.pair.findUnique.mockResolvedValue({ ...basePair, ...overrides });
}

let nonceSeq = 1700000000000;
function orderInput(overrides: Record<string, unknown> = {}) {
  nonceSeq += 1;
  return {
    makerAddress: MAKER,
    pairSymbol: basePair.symbol,
    side: 'SELL' as const,
    type: 'LIMIT' as const,
    price: '2',
    amount: '1',
    timeInForce: 'GTC' as const,
    nonce: String(nonceSeq),
    signature: 'sig',
    timestamp: Date.now(),
    ...overrides,
  } as Parameters<typeof orderService.createOrder>[0];
}

/** Lets a valid order go all the way through persistence. */
function allowPersistence() {
  mockPrisma.order.create.mockImplementation(async ({ data }: any) => ({
    id: 'order-1',
    ...data,
  }));
  mockPrisma.order.findUnique.mockResolvedValue({
    id: 'order-1',
    status: 'FILLED',
    remainingAmount: new Decimal(0),
  });
}

function expectNoSideEffects() {
  expect(mockPrisma.order.create).not.toHaveBeenCalled();
  expect(mockBook.addLimitOrder).not.toHaveBeenCalled();
  expect(mockBook.addMarketOrder).not.toHaveBeenCalled();
  expect(mockSettlementService.isNonceUsed).not.toHaveBeenCalled();
  expect(mockSettlementService.getVaultBalance).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.order.findFirst.mockResolvedValue(null);
  mockPrisma.order.findMany.mockResolvedValue([]);
  mockPrisma.trade.findFirst.mockResolvedValue(null);
  mockPrisma.trade.findMany.mockResolvedValue([]);
  mockBook.addLimitOrder.mockReturnValue([]);
  mockBook.addMarketOrder.mockReturnValue([]);
  mockBook.createCheckpoint.mockReturnValue({ bids: [], asks: [] });
  mockBook.getBestBid.mockReturnValue(null);
  mockBook.getBestAsk.mockReturnValue(null);
  usePair();
  setMode('on-chain');
});

describe('MIN_TRADE_AMOUNT_UNITS', () => {
  const contractPath = path.resolve(
    __dirname,
    '../../../Lunex/contracts/spot_settlement/lib.rs',
  );
  // The contract source is not shipped with every spot-api build context.
  const itWithContract = fs.existsSync(contractPath) ? it : it.skip;

  itWithContract('mirrors the SpotSettlement contract constant', () => {
    const source = fs.readFileSync(contractPath, 'utf-8');
    const match = source.match(
      /pub const MIN_TRADE_AMOUNT: Balance = ([0-9_]+);/,
    );
    expect(match).not.toBeNull();
    expect(MIN_TRADE_AMOUNT_UNITS).toBe(BigInt(match![1].replace(/_/g, '')));
  });
});

describe.each(MODES)('order intake settleability (%s mode)', (mode) => {
  beforeEach(() => setMode(mode));

  it.each([
    // 8/6 decimals: prices carry at most 6 decimal places on-chain.
    ['SELL', 'LIMIT', 6, '0.1234567'],
    ['BUY', 'LIMIT', 6, '0.1234567'],
    ['SELL', 'STOP_LIMIT', 6, '0.1234567'],
    // 8/8 decimals: at most 8 decimal places.
    ['SELL', 'LIMIT', 8, '1.000000001'],
    ['BUY', 'LIMIT', 8, '1.000000001'],
  ] as const)(
    'rejects a %s %s on a 8/%s pair at price %s with 400 before any side effect',
    async (side, type, quoteDecimals, price) => {
      usePair({ quoteDecimals });
      await expect(
        orderService.createOrder(
          orderInput({
            side,
            type,
            price,
            ...(type === 'STOP_LIMIT' ? { stopPrice: '0.1' } : {}),
          }),
        ),
      ).rejects.toMatchObject({
        statusCode: 400,
        message: 'Price cannot be represented exactly for this token pair',
      });
      expectNoSideEffects();
    },
  );

  it('rejects a price below one on-chain price unit', async () => {
    // 18/6 decimals: one price unit is 1e-8 * 1e12 = 10000 quote per base.
    usePair({ baseDecimals: 18, quoteDecimals: 6 });
    await expect(
      orderService.createOrder(orderInput({ price: '2' })),
    ).rejects.toMatchObject({ statusCode: 400 });
    expectNoSideEffects();
  });

  it.each([
    [8, '0.005'],
    [8, '0.00999999'],
    [6, '0.999999'],
    [4, '99.9999'],
    [8, '0'],
  ])(
    'rejects an amount below the contract minimum (base decimals %s, amount %s)',
    async (baseDecimals, amount) => {
      usePair({ baseDecimals, quoteDecimals: baseDecimals });
      await expect(
        orderService.createOrder(orderInput({ amount })),
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('below the minimum trade size'),
      });
      expectNoSideEffects();
    },
  );

  it('rejects a sub-minimum MARKET order too', async () => {
    await expect(
      orderService.createOrder(
        orderInput({
          type: 'MARKET',
          price: undefined,
          amount: '0.005',
          timeInForce: 'IOC',
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expectNoSideEffects();
  });

  it.each(['abc', '-1', '', 'NaN', 'Infinity'])(
    'rejects the non-numeric amount %p with 400',
    async (amount) => {
      await expect(
        orderService.createOrder(orderInput({ amount })),
      ).rejects.toMatchObject({ statusCode: 400 });
      expectNoSideEffects();
    },
  );

  it('rejects an amount finer than the base token decimals with 400', async () => {
    await expect(
      orderService.createOrder(orderInput({ amount: '1.000000001' })),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Amount cannot be represented exactly in token units',
    });
    expectNoSideEffects();
  });

  it('rejects an amount the JS-number matching engine cannot hold exactly', async () => {
    // 18-decimal base: exact in token units, but the book would hold
    // 123456789.12345679 (rounded UP past the signed amount).
    usePair({ baseDecimals: 18, quoteDecimals: 18 });
    await expect(
      orderService.createOrder(
        orderInput({ amount: '123456789.123456789123' }),
      ),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('numeric precision'),
    });
    expectNoSideEffects();
  });

  it('rejects an integer amount above 2^53 that Number would round', async () => {
    usePair({ baseDecimals: 0, quoteDecimals: 0 });
    await expect(
      orderService.createOrder(orderInput({ amount: '9007199254740993' })),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('numeric precision'),
    });
    expectNoSideEffects();
  });

  it('rejects a price the JS-number matching engine cannot hold exactly', async () => {
    // Exact on-chain (8 decimal places on an 8/8 pair) but 20 significant
    // digits: the book would match at 123456789012.12346.
    usePair({ quoteDecimals: 8 });
    await expect(
      orderService.createOrder(orderInput({ price: '123456789012.12345678' })),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('numeric precision'),
    });
    expectNoSideEffects();
  });

  it('rejects a stop price the JS-number trigger check cannot hold exactly', async () => {
    usePair({ quoteDecimals: 8 });
    await expect(
      orderService.createOrder(
        orderInput({
          type: 'STOP',
          price: undefined,
          stopPrice: '123456789012.12345678',
        }),
      ),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('numeric precision'),
    });
    expectNoSideEffects();
  });

  // Order.price / stopPrice / amount are Decimal(36,18) columns. A value the
  // column rounds no longer matches the signed order message that settlement
  // rebuilds from the row, so every fill of that order would be unsettleable;
  // a value with more than 18 integer digits overflows the column (500).
  describe('terms the Decimal(36,18) order columns cannot store exactly', () => {
    const STORAGE_ERROR = {
      statusCode: 400,
      message: expect.stringContaining('18 decimal places'),
    };

    it.each(['0.0000000000000000001', '1e-19'])(
      'rejects a MARKET order carrying the superfluous price %s',
      async (price) => {
        await expect(
          orderService.createOrder(
            orderInput({ type: 'MARKET', price, timeInForce: 'IOC' }),
          ),
        ).rejects.toMatchObject(STORAGE_ERROR);
        expectNoSideEffects();
      },
    );

    it('rejects a STOP order carrying a superfluous price finer than 18 decimal places', async () => {
      await expect(
        orderService.createOrder(
          orderInput({
            type: 'STOP',
            price: '0.0000000000000000001',
            stopPrice: '1.5',
          }),
        ),
      ).rejects.toMatchObject(STORAGE_ERROR);
      expectNoSideEffects();
    });

    it.each([
      ['STOP', undefined],
      ['STOP_LIMIT', '2'],
    ] as const)(
      'rejects a %s order whose stopPrice is finer than 18 decimal places',
      async (type, price) => {
        // 6e-19 would be stored as 1e-18: a different trigger and a
        // different signed message.
        await expect(
          orderService.createOrder(
            orderInput({ type, price, stopPrice: '0.0000000000000000006' }),
          ),
        ).rejects.toMatchObject(STORAGE_ERROR);
        expectNoSideEffects();
      },
    );

    it('rejects a LIMIT price that is exact on-chain but finer than 18 decimal places', async () => {
      // 0/12 decimals: on-chain prices carry up to 8 + 12 - 0 = 20 places.
      usePair({ baseDecimals: 0, quoteDecimals: 12 });
      await expect(
        orderService.createOrder(
          orderInput({ price: '0.0000000000000000001', amount: '1000000' }),
        ),
      ).rejects.toMatchObject(STORAGE_ERROR);
      expectNoSideEffects();
    });

    it.each([
      ['LIMIT', '1e30'],
      ['LIMIT', '1000000000000000000000000000000'],
      ['LIMIT', '1e18'],
      ['MARKET', '1e30'],
    ] as const)(
      'rejects a %s order at price %s (more than 18 integer digits)',
      async (type, price) => {
        // Within u128 on-chain and exact as a JS number on an 8/8 pair.
        usePair({ quoteDecimals: 8 });
        await expect(
          orderService.createOrder(
            orderInput({
              type,
              price,
              timeInForce: type === 'MARKET' ? 'IOC' : 'GTC',
            }),
          ),
        ).rejects.toMatchObject(STORAGE_ERROR);
        expectNoSideEffects();
      },
    );

    it('rejects a stopPrice with more than 18 integer digits', async () => {
      await expect(
        orderService.createOrder(
          orderInput({ type: 'STOP', price: undefined, stopPrice: '1e30' }),
        ),
      ).rejects.toMatchObject(STORAGE_ERROR);
      expectNoSideEffects();
    });

    it('rejects an amount finer than 18 decimal places', async () => {
      // 30-decimal base: 1e-19 is 1e11 base units, above the contract minimum.
      usePair({ baseDecimals: 30, quoteDecimals: 30 });
      await expect(
        orderService.createOrder(
          orderInput({ amount: '0.0000000000000000001' }),
        ),
      ).rejects.toMatchObject(STORAGE_ERROR);
      expectNoSideEffects();
    });

    it('rejects an amount with more than 18 integer digits', async () => {
      usePair({ baseDecimals: 0, quoteDecimals: 0 });
      await expect(
        orderService.createOrder(orderInput({ amount: '1e18' })),
      ).rejects.toMatchObject(STORAGE_ERROR);
      expectNoSideEffects();
    });

    it.each([
      ['amount', { amount: '0x989680' }],
      ['amount', { amount: '0b100110001001011010000000' }],
      ['price', { type: 'MARKET', price: '0x2', timeInForce: 'IOC' }],
      // Superfluous on a LIMIT order, but still stored.
      ['stopPrice', { stopPrice: '0x2' }],
    ] as const)(
      'rejects a non-decimal literal as %s (%j)',
      async (_field, overrides) => {
        await expect(
          orderService.createOrder(orderInput(overrides)),
        ).rejects.toMatchObject({ statusCode: 400 });
        expectNoSideEffects();
      },
    );

    it('still accepts terms at the edge of the column (1e-18 price, 18 integer digits)', async () => {
      usePair({ baseDecimals: 0, quoteDecimals: 12 });
      allowPersistence();
      await expect(
        orderService.createOrder(
          orderInput({ price: '0.000000000000000001', amount: '1e17' }),
        ),
      ).resolves.toBeTruthy();
      expect(mockPrisma.order.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            price: new Decimal('0.000000000000000001'),
            amount: new Decimal('1e17'),
          }),
        }),
      );
    });

    it('still accepts a MARKET order carrying a storable superfluous price', async () => {
      allowPersistence();
      await expect(
        orderService.createOrder(
          orderInput({ type: 'MARKET', price: '2.5', timeInForce: 'IOC' }),
        ),
      ).resolves.toBeTruthy();
      expect(mockPrisma.order.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ price: new Decimal('2.5') }),
        }),
      );
    });
  });

  it.each([
    // [quoteDecimals, price, amount]
    [6, '0.123456', '0.01'],
    [6, '1.23456e-1', '100'],
    [8, '1.00000001', '0.01'],
    [8, '2', '123456789.12345678'],
  ])(
    'still accepts a settleable LIMIT order (8/%s, price %s, amount %s)',
    async (quoteDecimals, price, amount) => {
      usePair({ quoteDecimals });
      allowPersistence();
      await expect(
        orderService.createOrder(orderInput({ price, amount })),
      ).resolves.toBeTruthy();
      expect(mockPrisma.order.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            price: new Decimal(price),
            amount: new Decimal(amount),
          }),
        }),
      );
    },
  );

  it('still accepts a MARKET order at exactly the contract minimum', async () => {
    allowPersistence();
    // A resting ask gives the BUY a reference price for the quote estimate.
    mockBook.getBestAsk.mockReturnValue(2);
    await expect(
      orderService.createOrder(
        orderInput({
          side: 'BUY',
          type: 'MARKET',
          price: undefined,
          amount: '0.01',
          timeInForce: 'IOC',
        }),
      ),
    ).resolves.toBeTruthy();
    expect(mockPrisma.order.create).toHaveBeenCalled();
  });
});
