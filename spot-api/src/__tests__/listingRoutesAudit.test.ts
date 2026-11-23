/**
 * markets-10 / markets-13 — listing route validation and status mapping.
 */
jest.mock('../services/listingService', () => ({
  getAllTierConfigs: jest.fn(),
  createListing: jest.fn(async (input: Record<string, unknown>) => ({
    id: 'listing-1',
    ...input,
  })),
  activateListing: jest.fn(async () => ({ id: 'listing-1' })),
  rejectListing: jest.fn(),
  getListingById: jest.fn(),
  getListingByToken: jest.fn(async () => ({ id: 'listing-1' })),
  getListings: jest.fn(async () => []),
  getOwnerListings: jest.fn(),
  withdrawLock: jest.fn(),
  finalizeWithdrawLockByOnChainId: jest.fn(),
  getListingStats: jest.fn(),
  processExpiredLocks: jest.fn(),
  TIER_CONFIG: { BASIC: {}, VERIFIED: {}, FEATURED: {} },
}));

jest.mock('../middleware/adminGuard', () => ({
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

jest.mock('../middleware/auth', () => ({
  ...jest.requireActual('../middleware/auth'),
  verifyWalletActionSignature: jest.fn(),
}));

import express from 'express';
import request from 'supertest';
import { encodeAddress } from '@polkadot/util-crypto';
import listingRouter from '../routes/listing';
import {
  activateListing,
  createListing,
  finalizeWithdrawLockByOnChainId,
  getListingById,
  getListingByToken,
  getListings,
  rejectListing,
  withdrawLock,
} from '../services/listingService';
import { verifyWalletActionSignature } from '../middleware/auth';
import { ApiError, errorHandler } from '../middleware/errors';
import { Prisma } from '@prisma/client';

const verifyMock = verifyWalletActionSignature as jest.Mock;
const createMock = createListing as jest.Mock;
const activateMock = activateListing as jest.Mock;
const rejectMock = rejectListing as jest.Mock;
const byTokenMock = getListingByToken as jest.Mock;
const byIdMock = getListingById as jest.Mock;
const listMock = getListings as jest.Mock;
const finalizeMock = finalizeWithdrawLockByOnChainId as jest.Mock;
const withdrawMock = withdrawLock as jest.Mock;

const app = express();
app.use(express.json());
app.use('/api/v1/listing', listingRouter);
app.use(errorHandler());

const account = (byte: number, prefix = 42) =>
  encodeAddress(new Uint8Array(32).fill(byte), prefix);

const FIELDS = {
  ownerAddress: account(1, 57),
  tokenAddress: account(2, 57),
  tokenName: 'Token',
  tokenSymbol: 'TKN',
  tokenDecimals: 18,
  tier: 'BASIC',
  lunesLiquidity: '10000',
  tokenLiquidity: '1000000.5',
  nonce: 'nonce-12345678',
  timestamp: Date.now(),
  signature: 'signature-123',
};

const ACTIVATION = {
  onChainListingId: 7,
  onChainLockId: 11,
  pairAddress: account(3),
  lpTokenAddress: account(3),
  lpAmount: '340282366920938463463374607431768211455',
  txHash: `0x${'ab'.repeat(32)}`,
};

beforeEach(() => {
  jest.clearAllMocks();
  verifyMock.mockResolvedValue({ ok: true, message: 'm' });
});

describe('markets-13 — POST /listing validation', () => {
  it.each([
    ['non-numeric tokenLiquidity', { tokenLiquidity: 'abc' }],
    ['trailing garbage lunesLiquidity', { lunesLiquidity: '10000abc' }],
    ['exponent lunesLiquidity', { lunesLiquidity: '1e5' }],
    ['zero tokenLiquidity', { tokenLiquidity: '0' }],
    [
      'tokenLiquidity overflowing Decimal(36,18)',
      {
        tokenLiquidity: '1234567890123456789',
      },
    ],
    ['fractional tokenDecimals', { tokenDecimals: 1.5 }],
    ['out-of-range tokenDecimals', { tokenDecimals: 40 }],
    ['invalid ownerAddress', { ownerAddress: '5NotAnAccountAtAll' }],
    ['invalid tokenAddress', { tokenAddress: '5TokenAddressXYZ' }],
    ['invalid pairAddress', { pairAddress: 'x'.repeat(48) }],
    ['fractional lpAmount', { lpAmount: '123.45' }],
    ['lpAmount above 39 digits', { lpAmount: '1'.repeat(40) }],
  ])('rejects %s with 400 before the nonce is consumed', async (_k, patch) => {
    const res = await request(app)
      .post('/api/v1/listing')
      .send({ ...FIELDS, ...patch });
    expect(res.status).toBe(400);
    expect(verifyMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it('verifies the signature over the raw fields but stores canonical accounts', async () => {
    const res = await request(app).post('/api/v1/listing').send(FIELDS);
    expect(res.status).toBe(201);
    const signed = verifyMock.mock.calls[0][0];
    expect(signed.address).toBe(FIELDS.ownerAddress);
    expect(signed.fields.tokenAddress).toBe(FIELDS.tokenAddress);
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerAddress: account(1),
        tokenAddress: account(2),
      }),
    );
  });

  // The UI posts tokenLiquidity = raw / 10^tokenDecimals only AFTER the fee
  // was paid and the LP locked on-chain: every value a token with up to 24
  // decimals can produce must be registrable.
  it.each([
    [19, '1000000.1234567890123456789'],
    [24, '0.000000000000000000000001'],
    [24, '123456789012345678.123456789012345678901234'],
  ])(
    'accepts a %i-decimals tokenLiquidity with more than 18 fractional digits',
    async (tokenDecimals, tokenLiquidity) => {
      const res = await request(app)
        .post('/api/v1/listing')
        .send({ ...FIELDS, tokenDecimals, tokenLiquidity });
      expect(res.status).toBe(201);
      // Signed over the exact value the wallet signed...
      expect(verifyMock.mock.calls[0][0].fields.tokenLiquidity).toBe(
        tokenLiquidity,
      );
      // ...stored with the 18 fractional digits Decimal(36,18) holds.
      const [whole, fraction] = tokenLiquidity.split('.');
      expect(createMock).toHaveBeenCalledWith(
        expect.objectContaining({
          tokenLiquidity: `${whole}.${fraction.slice(0, 18)}`,
        }),
      );
    },
  );

  it('truncates (never rounds up into a 19th integer digit) the stored amount', async () => {
    const tokenLiquidity = `${'9'.repeat(18)}.${'9'.repeat(24)}`;
    const res = await request(app)
      .post('/api/v1/listing')
      .send({ ...FIELDS, tokenDecimals: 24, tokenLiquidity });
    expect(res.status).toBe(201);
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tokenLiquidity: `${'9'.repeat(18)}.${'9'.repeat(18)}`,
      }),
    );
  });

  it.each([
    [
      'integer part above 18 digits with a long fraction',
      { tokenLiquidity: `1234567890123456789.${'1'.repeat(24)}` },
    ],
    [
      'more than 24 fractional digits',
      { tokenLiquidity: `1.${'1'.repeat(25)}` },
    ],
    ['all-zero long fraction', { tokenLiquidity: `0.${'0'.repeat(24)}` }],
  ])('still rejects %s with 400', async (_k, patch) => {
    const res = await request(app)
      .post('/api/v1/listing')
      .send({ ...FIELDS, tokenDecimals: 24, ...patch });
    expect(res.status).toBe(400);
    expect(verifyMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it('accepts a JSON number that JavaScript prints in exponent notation', async () => {
    const res = await request(app)
      .post('/api/v1/listing')
      .send({ ...FIELDS, tokenLiquidity: 1e-7 });
    expect(res.status).toBe(201);
    expect(verifyMock.mock.calls[0][0].fields.tokenLiquidity).toBe(1e-7);
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ tokenLiquidity: '0.0000001' }),
    );
  });

  it('rejects an onChainListingId beyond the Int column with 400', async () => {
    const res = await request(app)
      .post('/api/v1/listing')
      .send({ ...FIELDS, onChainListingId: 2 ** 31 });
    expect(res.status).toBe(400);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('looks tokens up by the address as received (the service matches every encoding)', async () => {
    await request(app).get(`/api/v1/listing/token/${account(2, 57)}`);
    expect(byTokenMock).toHaveBeenCalledWith(account(2, 57));
  });
});

describe('markets-8 / markets-13 — POST /listing/:id/activate validation', () => {
  it.each([
    ['numeric lpAmount (precision loss)', { lpAmount: 1e21 }],
    ['40-digit lpAmount', { lpAmount: '1'.repeat(40) }],
    ['fractional lpAmount', { lpAmount: '123.45' }],
    ['malformed txHash', { txHash: '0xabc12345' }],
    ['invalid pairAddress', { pairAddress: '5NotAnAccountAtAll' }],
    ['onChainListingId beyond the Int column', { onChainListingId: 2 ** 31 }],
    ['onChainLockId beyond the Int column', { onChainLockId: 2 ** 31 }],
  ])('rejects %s with 400', async (_k, patch) => {
    const res = await request(app)
      .post('/api/v1/listing/listing-1/activate')
      .send({ ...ACTIVATION, ...patch });
    expect(res.status).toBe(400);
    expect(activateMock).not.toHaveBeenCalled();
  });

  it('passes a 39-digit raw lpAmount through unchanged', async () => {
    const res = await request(app)
      .post('/api/v1/listing/listing-1/activate')
      .send({ ...ACTIVATION, pairAddress: account(3, 57) });
    expect(res.status).toBe(200);
    expect(activateMock).toHaveBeenCalledWith(
      'listing-1',
      expect.objectContaining({
        lpAmount: ACTIVATION.lpAmount,
        pairAddress: account(3),
      }),
    );
  });
});

describe('markets-10 — POST /listing/:id/reject status codes', () => {
  it('responds 404 for an unknown listing', async () => {
    rejectMock.mockRejectedValue(new Error('Listing not found'));
    const res = await request(app).post('/api/v1/listing/nope/reject');
    expect(res.status).toBe(404);
  });

  it('responds 409 when the listing is not PENDING', async () => {
    rejectMock.mockRejectedValue(
      new Error('Listing must be PENDING before rejection'),
    );
    const res = await request(app).post('/api/v1/listing/listing-1/reject');
    expect(res.status).toBe(409);
  });
});

// Prisma.Decimal#toJSON is toString(), which prints 1e21 and above in
// exponent notation: a raw u128 lpAmount must leave the API as plain digits.
describe('markets-8 — lpAmount is serialized as plain digits', () => {
  const U128_MAX = '340282366920938463463374607431768211455';
  const row = () => ({
    id: 'listing-1',
    lpAmount: new Prisma.Decimal(U128_MAX),
    tokenLiquidity: new Prisma.Decimal('0.00000001'),
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    liquidityLock: {
      id: 'lock-1',
      lpAmount: new Prisma.Decimal('1000000000000000000000'),
    },
  });

  it('GET /listing/:id', async () => {
    byIdMock.mockResolvedValue(row());
    const res = await request(app).get('/api/v1/listing/listing-1');
    expect(res.status).toBe(200);
    expect(res.body.lpAmount).toBe(U128_MAX);
    expect(res.body.liquidityLock.lpAmount).toBe('1000000000000000000000');
    expect(res.body.tokenLiquidity).toBe('0.00000001');
    expect(res.body.createdAt).toBe('2026-01-02T03:04:05.000Z');
  });

  it('GET /listing', async () => {
    listMock.mockResolvedValue([row()]);
    const res = await request(app).get('/api/v1/listing');
    expect(res.status).toBe(200);
    expect(res.body.listings[0].lpAmount).toBe(U128_MAX);
    expect(res.body.listings[0].liquidityLock.lpAmount).toBe(
      '1000000000000000000000',
    );
  });

  it('POST /listing/:id/activate', async () => {
    activateMock.mockResolvedValue(row());
    const res = await request(app)
      .post('/api/v1/listing/listing-1/activate')
      .send(ACTIVATION);
    expect(res.status).toBe(200);
    expect(res.body.listing.lpAmount).toBe(U128_MAX);
  });

  it('POST /listing/lock/onchain/:id/withdraw-finalized', async () => {
    finalizeMock.mockResolvedValue(row().liquidityLock);
    const res = await request(app)
      .post('/api/v1/listing/lock/onchain/11/withdraw-finalized')
      .send({ ownerAddress: account(1), txHash: ACTIVATION.txHash });
    expect(res.status).toBe(200);
    expect(res.body.lock.lpAmount).toBe('1000000000000000000000');
  });
});

describe('POST /listing/lock/onchain/:onChainLockId/withdraw-finalized', () => {
  it.each([
    ['a non-numeric id', 'abc'],
    ['a negative id', '-1'],
    ['an id beyond the Int column', String(2 ** 31)],
  ])('rejects %s with 400', async (_k, id) => {
    const res = await request(app)
      .post(`/api/v1/listing/lock/onchain/${id}/withdraw-finalized`)
      .send({ ownerAddress: account(1), txHash: ACTIVATION.txHash });
    expect(res.status).toBe(400);
    expect(finalizeMock).not.toHaveBeenCalled();
  });
});

// markets-2: an api deployed without SubQuery or without the ListingManager /
// LiquidityLock addresses cannot verify any proof. That is a deployment
// fault, so it must not be reported to the relayer as a 400 "bad proof".
describe('markets-2 — proof verification not configured is a 503', () => {
  const notConfigured = () =>
    new ApiError(
      503,
      'LISTING_PROOF_NOT_CONFIGURED',
      'Finalized listing proof verification requires valid LISTING_MANAGER_CONTRACT_ADDRESS and LIQUIDITY_LOCK_CONTRACT_ADDRESS',
    );
  const expectNotConfigured = (res: request.Response) => {
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('LISTING_PROOF_NOT_CONFIGURED');
    expect(res.body.error).toContain('LIQUIDITY_LOCK_CONTRACT_ADDRESS');
  };

  it('POST /listing/:id/activate', async () => {
    activateMock.mockRejectedValue(notConfigured());
    expectNotConfigured(
      await request(app)
        .post('/api/v1/listing/listing-1/activate')
        .send(ACTIVATION),
    );
  });

  it('POST /listing/lock/onchain/:id/withdraw-finalized', async () => {
    finalizeMock.mockRejectedValue(notConfigured());
    expectNotConfigured(
      await request(app)
        .post('/api/v1/listing/lock/onchain/11/withdraw-finalized')
        .send({ ownerAddress: account(1), txHash: ACTIVATION.txHash }),
    );
  });

  it('POST /listing/lock/:lockId/withdraw', async () => {
    withdrawMock.mockRejectedValue(notConfigured());
    expectNotConfigured(
      await request(app)
        .post('/api/v1/listing/lock/lock-1/withdraw')
        .send({
          ownerAddress: account(1),
          txHash: ACTIVATION.txHash,
          nonce: FIELDS.nonce,
          timestamp: FIELDS.timestamp,
          signature: FIELDS.signature,
        }),
    );
  });

  it('still answers 400 for a proof that does not match', async () => {
    activateMock.mockRejectedValue(
      new Error(
        'Finalized TokenListed and LiquidityLocked events were not found for the submitted activation proof',
      ),
    );
    const res = await request(app)
      .post('/api/v1/listing/listing-1/activate')
      .send(ACTIVATION);
    expect(res.status).toBe(400);
  });
});

// A duplicate listing created concurrently passes the service's findFirst
// check and loses on the tokenAddress unique index: a conflict, not a 500.
describe('markets-13 — concurrent duplicate listing', () => {
  it('maps the Prisma unique violation (P2002) to 409', async () => {
    createMock.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    const res = await request(app).post('/api/v1/listing').send(FIELDS);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('LISTING_ALREADY_EXISTS');
  });

  it('still maps an unrelated Prisma error to 500', async () => {
    createMock.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Boom', {
        code: 'P2003',
        clientVersion: 'test',
      }),
    );
    const res = await request(app).post('/api/v1/listing').send(FIELDS);
    expect(res.status).toBe(500);
  });
});

describe('POST /listing/lock/:lockId/withdraw — unknown lock', () => {
  it('responds 404 LOCK_NOT_FOUND instead of 500', async () => {
    withdrawMock.mockRejectedValue(new Error('Lock not found'));
    const res = await request(app)
      .post('/api/v1/listing/lock/nope/withdraw')
      .send({
        ownerAddress: account(1),
        txHash: ACTIVATION.txHash,
        nonce: FIELDS.nonce,
        timestamp: FIELDS.timestamp,
        signature: FIELDS.signature,
      });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('LOCK_NOT_FOUND');
  });
});
