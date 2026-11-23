/**
 * markets-12 — GET /markets/:pairSymbol/info uses the shared Prisma client,
 * decodes the path parameter once and rejects malformed symbols with 400.
 */
const ownClientFind = jest.fn();
jest.mock('@prisma/client', () => ({
  ...jest.requireActual('@prisma/client'),
  // Any route that builds its own client lands here instead of a database.
  PrismaClient: jest.fn(() => ({ pair: { findUnique: ownClientFind } })),
}));

jest.mock('../db', () => ({
  __esModule: true,
  default: { pair: { findUnique: jest.fn() } },
}));

jest.mock('../services/subqueryClient', () => ({
  subqueryClient: {
    isEnabled: jest.fn(() => false),
    getPairStats: jest.fn(),
  },
}));

import express from 'express';
import request from 'supertest';
import prisma from '../db';
import marketInfoRouter from '../routes/marketInfo';

const findPair = (prisma as unknown as { pair: { findUnique: jest.Mock } }).pair
  .findUnique;

const app = express();
app.use('/api/v1/markets', marketInfoRouter);

const PAIR = {
  symbol: 'LUNES/LUSDT',
  baseName: 'Lunes',
  quoteName: 'LUSDT',
  baseToken: '5Base',
  quoteToken: '5Quote',
  pairAddress: null,
  baseDecimals: 8,
  quoteDecimals: 6,
  makerFeeBps: 10,
  takerFeeBps: 25,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

beforeEach(() => {
  jest.clearAllMocks();
  findPair.mockResolvedValue(PAIR);
});

describe('markets-12 — marketInfo route', () => {
  it('reads the pair through the shared prisma instance', async () => {
    const res = await request(app).get('/api/v1/markets/LUNES%2FLUSDT/info');
    expect(res.status).toBe(200);
    expect(res.body.pair.symbol).toBe('LUNES/LUSDT');
    expect(findPair).toHaveBeenCalledWith({ where: { symbol: 'LUNES/LUSDT' } });
    expect(ownClientFind).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown pair', async () => {
    findPair.mockResolvedValue(null);
    const res = await request(app).get('/api/v1/markets/NOPE%2FLUSDT/info');
    expect(res.status).toBe(404);
  });

  it.each([
    ['a lone percent sign (was a URIError, 500)', '%25'],
    ['a double-encoded percent sign', '%2525'],
    ['a double-encoded slash', 'LUNES%252FLUSDT'],
    ['characters outside the symbol alphabet', 'LUN%20ES'],
  ])('rejects %s with 400 and never queries', async (_k, segment) => {
    const res = await request(app).get(`/api/v1/markets/${segment}/info`);
    expect(res.status).toBe(400);
    expect(findPair).not.toHaveBeenCalled();
    expect(ownClientFind).not.toHaveBeenCalled();
  });
});
