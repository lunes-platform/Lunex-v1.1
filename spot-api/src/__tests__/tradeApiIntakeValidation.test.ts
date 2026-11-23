/**
 * spot-orders-4 / spot-orders-10: the agent trade API must apply the same
 * intake rules as the wallet path (routes/orders.ts):
 *   - decimal and pair-symbol validation of the request body;
 *   - a canonical, unique u64 order nonce (the on-chain nonce key type);
 *   - a real 24h window for the daily trade limit (not the lifetime total);
 *   - the per-wallet cancel quota on DELETE.
 */
import express from 'express';
import request from 'supertest';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';

const CANONICAL_WALLET = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const DAILY_TRADE_LIMIT = 3;
const U64_MAX = 18446744073709551615n;

let mockAgentWallet = CANONICAL_WALLET;
const mockCreateOrder = jest.fn();
const mockCancelOrder = jest.fn();
const mockValidateAndLog = jest.fn();
const mockAgentFindUnique = jest.fn();
const mockOrderCount = jest.fn();
const mockCheckRedisRateLimit = jest.fn();

jest.mock('../middleware/agentAuth', () => ({
  agentAuth: () => (req: any, _res: any, next: any) => {
    req.agent = {
      id: 'agent-1',
      walletAddress: mockAgentWallet,
      permissions: ['TRADE_SPOT'],
      stakingTier: 1,
      maxPositionSize: 1_000_000,
      dailyTradeLimit: 3,
    };
    next();
  },
}));

jest.mock('../services/botSandbox', () => ({
  botRateLimiter: () => (_req: any, _res: any, next: any) => next(),
  botAnomalyGuard: () => (_req: any, _res: any, next: any) => next(),
  keyRotationWarning: () => (_req: any, _res: any, next: any) => next(),
  recordLargeOrderPlaced: jest.fn(),
  recordOrderCancelled: jest.fn(),
}));

jest.mock('../services/settlementService', () => ({
  settlementService: { isEnabled: () => false },
}));

jest.mock('../services/orderService', () => ({
  orderService: {
    createOrder: (...a: unknown[]) => mockCreateOrder(...a),
    cancelOrder: (...a: unknown[]) => mockCancelOrder(...a),
  },
}));

jest.mock('../services/executionLayerService', () => ({
  executionLayerService: {
    validateAndLog: (...a: unknown[]) => mockValidateAndLog(...a),
    updateExecutionStatus: jest.fn().mockResolvedValue(null),
  },
}));

jest.mock('../services/copytradeService', () => ({
  copytradeService: { createSignal: jest.fn() },
}));

jest.mock('../db', () => ({
  __esModule: true,
  default: {
    agent: {
      findUnique: (...a: unknown[]) => mockAgentFindUnique(...a),
      update: jest.fn().mockResolvedValue({}),
    },
    order: { count: (...a: unknown[]) => mockOrderCount(...a) },
  },
}));

jest.mock('../utils/redisRateLimit', () => ({
  checkRedisRateLimit: (...a: unknown[]) => mockCheckRedisRateLimit(...a),
}));

jest.mock('../utils/logger', () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import tradeApiRouter from '../routes/tradeApi';

const app = express();
app.use(express.json());
app.use('/api/v1/trade', tradeApiRouter);
app.use((err: any, _req: any, res: any, _next: any) => {
  res
    .status(err.statusCode ?? 500)
    .json({ error: err.message, code: err.code });
});

const limitBody = {
  pairSymbol: 'LUNES/USDT',
  side: 'BUY',
  price: '0.1',
  amount: '10',
};
const swapBody = { pairSymbol: 'LUNES/USDT', side: 'BUY', amount: '10' };

const ROUTES = [
  ['/limit', limitBody],
  ['/swap', swapBody],
] as const;

const post = (route: string, body: Record<string, unknown>) =>
  request(app).post(`/api/v1/trade${route}`).send(body);

beforeEach(() => {
  jest.clearAllMocks();
  mockAgentWallet = CANONICAL_WALLET;
  mockValidateAndLog.mockResolvedValue({
    logId: 'log-1',
    validation: { allowed: true, checks: {} },
  });
  mockCreateOrder.mockResolvedValue({ id: 'ord-1' });
  mockCancelOrder.mockResolvedValue({ id: 'ord-1', status: 'CANCELLED' });
  mockAgentFindUnique.mockResolvedValue({ totalTrades: 0 });
  mockOrderCount.mockResolvedValue(0);
  mockCheckRedisRateLimit.mockResolvedValue({
    allowed: true,
    remaining: 19,
    retryAfterMs: 0,
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe.each(ROUTES)('POST /trade%s request validation', (route, body) => {
  function expectRejected(res: request.Response) {
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
    expect(mockCreateOrder).not.toHaveBeenCalled();
    expect(mockValidateAndLog).not.toHaveBeenCalled();
  }

  it.each(['0', 'abc', '-1', '', '0.0', '1e999', '0x10', ' 1'])(
    'returns 400 for amount %p',
    async (amount) => {
      expectRejected(await post(route, { ...body, amount }));
    },
  );

  it.each(['lunes/usdt', 'LUNES-USDT', 'LUNES', 'LUNES/USDT/X', 'LU NES/USDT'])(
    'returns 400 for pair symbol %p',
    async (pairSymbol) => {
      expectRejected(await post(route, { ...body, pairSymbol }));
    },
  );

  it('still accepts a well-formed order', async () => {
    const res = await post(route, body);
    expect(res.status).toBe(201);
    expect(mockCreateOrder).toHaveBeenCalledTimes(1);
  });
});

describe('POST /trade/limit price validation', () => {
  it.each([
    ['price', '0'],
    ['price', 'abc'],
    ['price', '-0.1'],
    ['stopPrice', '0'],
    ['stopPrice', 'abc'],
    ['stopPrice', '-1'],
  ])('returns 400 for %s %p', async (field, value) => {
    const res = await post('/limit', { ...limitBody, [field]: value });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
    expect(mockCreateOrder).not.toHaveBeenCalled();
  });

  it('still accepts a stop-limit order', async () => {
    const res = await post('/limit', { ...limitBody, stopPrice: '0.09' });
    expect(res.status).toBe(201);
    expect(mockCreateOrder).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'STOP_LIMIT', stopPrice: '0.09' }),
    );
  });
});

describe('agent order nonce', () => {
  const sentNonces = () =>
    mockCreateOrder.mock.calls.map(([input]) => input.nonce as string);

  it.each(ROUTES)(
    'POST /trade%s passes a canonical decimal u64 nonce',
    async (route, body) => {
      expect((await post(route, body)).status).toBe(201);
      const [nonce] = sentNonces();
      expect(nonce).toMatch(/^(0|[1-9]\d{0,19})$/);
      expect(BigInt(nonce) <= U64_MAX).toBe(true);
    },
  );

  it('never repeats a nonce, even within the same millisecond', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    for (let i = 0; i < 40; i += 1) {
      const [route, body] = ROUTES[i % ROUTES.length];
      expect((await post(route, body)).status).toBe(201);
    }
    const nonces = sentNonces();
    expect(nonces).toHaveLength(40);
    expect(new Set(nonces).size).toBe(40);
    for (const nonce of nonces) {
      expect(nonce).toMatch(/^(0|[1-9]\d{0,19})$/);
      expect(BigInt(nonce) <= U64_MAX).toBe(true);
    }
  });
});

describe.each(ROUTES)('POST /trade%s daily trade limit', (route, body) => {
  it('blocks the order once the 24h window holds the daily limit', async () => {
    mockOrderCount.mockResolvedValue(DAILY_TRADE_LIMIT);

    const res = await post(route, body);

    expect(res.status).toBe(429);
    expect(res.body.code).toBe('DAILY_TRADE_LIMIT_EXCEEDED');
    expect(res.body.error).toContain('Daily trade limit (3) exceeded');
    expect(mockCreateOrder).not.toHaveBeenCalled();
    expect(mockValidateAndLog).not.toHaveBeenCalled();
  });

  it('accepts the last order allowed in the window', async () => {
    mockOrderCount.mockResolvedValue(DAILY_TRADE_LIMIT - 1);

    const res = await post(route, body);

    expect(res.status).toBe(201);
    expect(mockCreateOrder).toHaveBeenCalledTimes(1);
  });

  it('counts only orders this agent placed in the last 24 hours', async () => {
    const before = Date.now();
    await post(route, body);
    const after = Date.now();

    expect(mockOrderCount).toHaveBeenCalledTimes(1);
    const { where } = mockOrderCount.mock.calls[0][0];
    expect(where.signature).toBe('agent:agent-1');
    expect(where.makerAddress).toEqual({
      in: expect.arrayContaining([CANONICAL_WALLET]),
    });
    const windowStart = where.createdAt.gte.getTime();
    expect(windowStart).toBeGreaterThanOrEqual(before - 86_400_000);
    expect(windowStart).toBeLessThanOrEqual(after - 86_400_000);
  });

  it('does not block a long-lived agent on its lifetime trade total', async () => {
    mockAgentFindUnique.mockResolvedValue({ totalTrades: 10_000_000 });

    const res = await post(route, body);

    expect(res.status).toBe(201);
    expect(mockCreateOrder).toHaveBeenCalledTimes(1);
  });
});

describe('DELETE /trade/orders/:id cancel quota', () => {
  it('returns 429 and cancels nothing once the wallet quota is spent', async () => {
    mockCheckRedisRateLimit.mockResolvedValue({
      allowed: false,
      remaining: 0,
      retryAfterMs: 30_000,
    });

    const res = await request(app).delete('/api/v1/trade/orders/ord-1');

    expect(res.status).toBe(429);
    expect(res.body).toEqual({
      error: 'Too many cancellations. Max 20 per minute.',
      code: 'RATE_LIMITED',
    });
    expect(mockCancelOrder).not.toHaveBeenCalled();
  });

  it('shares the per-wallet quota of the wallet cancel route', async () => {
    // Agent stored under the Lunes prefix: the quota key must still be the
    // canonical address routes/orders.ts uses.
    mockAgentWallet = encodeAddress(decodeAddress(CANONICAL_WALLET), 57);

    const res = await request(app).delete('/api/v1/trade/orders/ord-1');

    expect(res.status).toBe(200);
    expect(mockCheckRedisRateLimit).toHaveBeenCalledWith({
      key: `ratelimit:cancel:${CANONICAL_WALLET}`,
      limit: 20,
      windowMs: 60_000,
    });
    expect(mockCancelOrder).toHaveBeenCalledWith('ord-1', mockAgentWallet);
  });
});
