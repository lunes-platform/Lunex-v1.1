/**
 * critic-2 (tradeSettlementService side): a FAILED result flagged as an
 * infrastructure failure (node unreachable, settlement init failed, RPC error
 * before broadcast) must not consume the per-trade retry budget that leads to
 * a terminal FAILED (nextSettlementRetryAt = null). Only failures attributable
 * to the trade itself count.
 */

type MockPrisma = {
  trade: {
    update: jest.Mock;
    updateMany: jest.Mock;
    findUnique: jest.Mock;
    findMany: jest.Mock;
  };
  $transaction: jest.Mock;
};

const mockPrisma: MockPrisma = {
  trade: {
    update: jest.fn(),
    updateMany: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
  },
  $transaction: jest.fn(
    async (callback: (tx: MockPrisma) => unknown): Promise<unknown> =>
      callback(mockPrisma),
  ),
};

const mockSettlementService = {
  isEnabled: jest.fn(),
  settleTrades: jest.fn(),
};

jest.mock('../db', () => ({
  __esModule: true,
  default: mockPrisma,
}));

jest.mock('../services/settlementService', () => ({
  settlementService: mockSettlementService,
}));

jest.mock('../services/affiliateService', () => ({
  affiliateService: { distributeSpotTradeCommissions: jest.fn() },
}));

jest.mock('../utils/logger', () => ({
  log: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

import {
  tradeSettlementService,
  INFRASTRUCTURE_RETRY_DELAY_MS,
} from '../services/tradeSettlementService';

const input = {
  tradeId: 'trade-1',
  pair: {
    symbol: 'LUNES/USDT',
    baseToken: 'base-token',
    quoteToken: 'quote-token',
    isNativeBase: false,
    isNativeQuote: false,
    baseDecimals: 8,
    quoteDecimals: 6,
  },
  makerOrder: {
    makerAddress: 'maker-1',
    side: 'SELL',
    type: 'LIMIT',
    price: '100',
    amount: '1',
    filledAmount: '0',
    nonce: '1700000000001',
    signature: '0x' + 'ab'.repeat(64),
    expiresAt: null,
  },
  takerOrder: {
    makerAddress: 'maker-2',
    side: 'BUY',
    type: 'LIMIT',
    price: '100',
    amount: '1',
    filledAmount: '0',
    nonce: '1700000000002',
    signature: '0x' + 'cd'.repeat(64),
    expiresAt: null,
  },
  fillAmount: '1',
  fillPrice: '100',
};

function updateManyCalls(): any[] {
  return mockPrisma.trade.updateMany.mock.calls.map((c: any[]) => c[0]);
}

function arrange(attempts: number, result: Record<string, unknown>) {
  mockSettlementService.isEnabled.mockReturnValue(true);
  mockPrisma.trade.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.trade.findUnique.mockResolvedValue({
    id: 'trade-1',
    settlementAttempts: attempts,
  });
  mockSettlementService.settleTrades.mockResolvedValue([
    { tradeId: 'trade-1', ...result },
  ]);
}

describe('tradeSettlementService infrastructure failures', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('an infrastructure failure gives the attempt back and reschedules even after the budget is exhausted', async () => {
    // Attempt 6 is past RETRY_DELAYS_MS: a trade-attributable failure here
    // would be terminal (nextSettlementRetryAt = null).
    arrange(6, {
      status: 'FAILED',
      error: 'Settlement service unavailable',
      infrastructureFailure: true,
    });
    const before = Date.now();

    await tradeSettlementService.processNewTradeSettlements([input]);

    const [claim, applied] = updateManyCalls();
    expect(claim.data.settlementStatus).toBe('SETTLING');
    expect(applied.where).toEqual({
      id: 'trade-1',
      settlementAttempts: 6,
      // Only undo this worker's own live, never-broadcast claim.
      settlementStatus: 'SETTLING',
      lastSettlementAttemptAt: claim.data.lastSettlementAttemptAt,
      submittedTxHash: null,
    });
    expect(applied.data).toEqual(
      expect.objectContaining({
        settlementStatus: 'FAILED',
        settlementAttempts: { decrement: 1 },
        nextSettlementRetryAt: expect.any(Date),
      }),
    );
    expect(applied.data.settlementError).toContain(
      'Settlement service unavailable',
    );
    const retryAt = (applied.data.nextSettlementRetryAt as Date).getTime();
    expect(retryAt).toBeGreaterThanOrEqual(
      before + INFRASTRUCTURE_RETRY_DELAY_MS,
    );
  });

  it('a trade-attributable failure still consumes the budget (terminal after the last delay)', async () => {
    arrange(6, { status: 'FAILED', error: 'Dry-run reverted: OrderMismatch' });

    await tradeSettlementService.processNewTradeSettlements([input]);

    const applied = updateManyCalls()[1];
    expect(applied.where).toEqual({ id: 'trade-1', settlementAttempts: 6 });
    expect(applied.data).toEqual(
      expect.objectContaining({
        settlementStatus: 'FAILED',
        nextSettlementRetryAt: null,
      }),
    );
    expect(applied.data.settlementAttempts).toBeUndefined();
  });
});
