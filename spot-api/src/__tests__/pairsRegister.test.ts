/**
 * markets-13 — POST /pairs/register validation (RegisterPairSchema).
 */
const mockPrisma = {
  pair: { findUnique: jest.fn(), create: jest.fn() },
};

jest.mock('../db', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('../services/factoryService', () => ({
  factoryService: {
    getPair: jest.fn(),
    getAllPairs: jest.fn(),
    getAllPairsLength: jest.fn(),
  },
}));

jest.mock('../utils/orderbook', () => ({
  orderbookManager: { get: jest.fn().mockReturnValue(null) },
}));

jest.mock('../utils/logger', () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('../middleware/adminGuard', () => ({
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

jest.mock('../config', () => ({
  config: { isProd: false, blockchain: { factoryContractAddress: '' } },
}));

import express from 'express';
import request from 'supertest';
import { encodeAddress } from '@polkadot/util-crypto';
import pairsRouter from '../routes/pairs';
import { RegisterPairSchema } from '../utils/validation';

const app = express();
app.use(express.json());
app.use('/api/v1/pairs', pairsRouter);

const account = (byte: number, prefix = 42) =>
  encodeAddress(new Uint8Array(32).fill(byte), prefix);

const BODY = {
  symbol: 'WBTC/LUSDT',
  baseToken: account(1),
  quoteToken: account(2),
  baseName: 'Wrapped BTC',
  quoteName: 'LUSDT',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.pair.findUnique.mockResolvedValue(null);
  mockPrisma.pair.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'pair-1',
      ...data,
    }),
  );
});

describe('markets-13 — RegisterPairSchema', () => {
  it('applies the historical defaults', () => {
    const parsed = RegisterPairSchema.parse(BODY);
    expect(parsed).toMatchObject({
      baseDecimals: 8,
      quoteDecimals: 8,
      isNativeBase: false,
      isNativeQuote: false,
      makerFeeBps: 10,
      takerFeeBps: 25,
    });
  });

  it('canonicalizes the token accounts (any SS58 prefix or hex)', () => {
    const parsed = RegisterPairSchema.parse({
      ...BODY,
      baseToken: account(1, 57),
      quoteToken: `0x${'02'.repeat(32)}`,
    });
    expect(parsed.baseToken).toBe(account(1));
    expect(parsed.quoteToken).toBe(account(2));
  });

  it('accepts the bounds', () => {
    expect(
      RegisterPairSchema.safeParse({
        ...BODY,
        baseDecimals: 0,
        quoteDecimals: 18,
        makerFeeBps: 0,
        takerFeeBps: 500,
      }).success,
    ).toBe(true);
  });
});

describe('markets-13 — POST /pairs/register', () => {
  it('registers a valid pair with canonical accounts', async () => {
    const res = await request(app)
      .post('/api/v1/pairs/register')
      .send({ ...BODY, baseToken: account(1, 57) });
    expect(res.status).toBe(201);
    expect(mockPrisma.pair.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        symbol: 'WBTC/LUSDT',
        baseToken: account(1),
        quoteToken: account(2),
        baseDecimals: 8,
        quoteDecimals: 8,
        makerFeeBps: 10,
        takerFeeBps: 25,
      }),
    });
  });

  it.each([
    ['lowercase symbol (listed but never tradable)', { symbol: 'wBTC/LUSDT' }],
    ['symbol with a dash', { symbol: 'W-BTC/LUSDT' }],
    ['symbol with a dot', { symbol: 'WBTC.X/LUSDT' }],
    ['symbol without a slash', { symbol: 'WBTCLUSDT' }],
    ['symbol over 32 characters', { symbol: `${'A'.repeat(32)}/LUSDT` }],
    ['non-string symbol', { symbol: { not: 'x' } }],
    ['invalid baseToken', { baseToken: '5BaseToken' }],
    ['invalid quoteToken', { quoteToken: 'x'.repeat(48) }],
    ['identical base and quote token', { quoteToken: account(1, 57) }],
    ['baseDecimals above 18', { baseDecimals: 40 }],
    ['negative quoteDecimals', { quoteDecimals: -1 }],
    ['fractional baseDecimals', { baseDecimals: 1.5 }],
    ['string decimals', { quoteDecimals: '6' }],
    ['makerFeeBps above 500', { makerFeeBps: 501 }],
    ['negative takerFeeBps', { takerFeeBps: -1 }],
    ['fractional takerFeeBps', { takerFeeBps: 2.5 }],
    ['non-boolean isNativeBase', { isNativeBase: 'yes' }],
    ['empty baseName', { baseName: '' }],
    ['oversized quoteName', { quoteName: 'N'.repeat(65) }],
  ])('rejects %s with 400 before touching the database', async (_k, patch) => {
    const res = await request(app)
      .post('/api/v1/pairs/register')
      .send({ ...BODY, ...patch });
    expect(res.status).toBe(400);
    expect(mockPrisma.pair.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.pair.create).not.toHaveBeenCalled();
  });

  it('rejects a missing required field with 400', async () => {
    const { baseName: _omit, ...rest } = BODY;
    const res = await request(app).post('/api/v1/pairs/register').send(rest);
    expect(res.status).toBe(400);
    expect(mockPrisma.pair.create).not.toHaveBeenCalled();
  });

  it('keeps answering 409 for an already registered symbol', async () => {
    mockPrisma.pair.findUnique.mockResolvedValue({ id: 'pair-0' });
    const res = await request(app).post('/api/v1/pairs/register').send(BODY);
    expect(res.status).toBe(409);
  });
});
