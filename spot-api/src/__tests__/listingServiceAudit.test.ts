/**
 * markets-8 / markets-9 / markets-10 — atomic, lossless, chain-anchored
 * listing activation; proof-anchored lock withdraw; PENDING-only rejection.
 */
import fs from 'fs';
import path from 'path';
import { ListingStatus, ListingTier, Prisma } from '@prisma/client';
import { encodeAddress } from '@polkadot/util-crypto';

type Mock = jest.Mock;
type Delegate = Record<string, Mock>;

jest.mock('../db', () => {
  const delegate = () => ({
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  });
  const tx = { tokenListing: delegate(), liquidityLock: delegate() };
  return {
    __esModule: true,
    default: {
      tokenListing: delegate(),
      liquidityLock: delegate(),
      $transaction: jest.fn(),
      __tx: tx,
    },
  };
});

jest.mock('../services/tokenRegistryService', () => ({
  registerToken: jest.fn(),
}));

jest.mock('../services/listingProofService', () => ({
  verifyListingActivationProof: jest.fn(),
  verifyListingUnlockProof: jest.fn(),
}));

import prisma from '../db';
import { registerToken } from '../services/tokenRegistryService';
import {
  verifyListingActivationProof,
  verifyListingUnlockProof,
} from '../services/listingProofService';
import {
  activateListing,
  createListing,
  getListingByToken,
  getOwnerListings,
  rejectListing,
  withdrawLock,
} from '../services/listingService';

const db = prisma as unknown as {
  tokenListing: Delegate;
  liquidityLock: Delegate;
  $transaction: Mock;
  __tx: { tokenListing: Delegate; liquidityLock: Delegate };
};
const tx = db.__tx;
const registerTokenMock = registerToken as Mock;
const activationProofMock = verifyListingActivationProof as Mock;
const unlockProofMock = verifyListingUnlockProof as Mock;

const OWNER = encodeAddress(new Uint8Array(32).fill(1), 42);
const LP_U128_MAX = '340282366920938463463374607431768211455';
const UNLOCK_TS = 1_790_000_000_000;
const TX = `0x${'ab'.repeat(32)}`;

const pendingListing = {
  id: 'listing-1',
  ownerAddress: OWNER,
  tokenAddress: '5TokenAddress',
  tokenName: 'Token',
  tokenSymbol: 'TOK',
  tokenDecimals: 18,
  tier: ListingTier.BASIC,
  status: ListingStatus.PENDING,
  lunesLiquidity: '10000',
  tokenLiquidity: '1000000',
  txHash: null,
  onChainListingId: null,
  liquidityLock: null,
  logoURI: null,
};

const input = {
  onChainListingId: 7,
  onChainLockId: 11,
  pairAddress: '5PairAddress',
  lpTokenAddress: '5LpTokenAddress',
  lpAmount: LP_U128_MAX,
  txHash: TX,
};

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (t: unknown) => unknown) =>
    fn(tx),
  );
  db.tokenListing.findUnique.mockResolvedValue(pendingListing);
  tx.tokenListing.update.mockImplementation(async ({ data }) => ({
    ...pendingListing,
    ...data,
  }));
  tx.liquidityLock.create.mockResolvedValue({ id: 'lock-1' });
  registerTokenMock.mockResolvedValue({ id: 'token-1' });
  activationProofMock.mockResolvedValue({
    tokenListed: { kind: 'TOKEN_LISTED', timestamp: '2026-11-10T00:00:00Z' },
    liquidityLocked: {
      kind: 'LIQUIDITY_LOCKED',
      timestamp: '2026-11-10T00:00:00Z',
      lpAmount: LP_U128_MAX,
      unlockTimestamp: String(UNLOCK_TS),
    },
  });
  unlockProofMock.mockResolvedValue({ kind: 'LIQUIDITY_UNLOCKED' });
});

describe('markets-8 — atomic, lossless activation', () => {
  it('writes the listing and its lock inside one prisma.$transaction', async () => {
    await activateListing('listing-1', input);

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.tokenListing.update).toHaveBeenCalledTimes(1);
    expect(tx.liquidityLock.create).toHaveBeenCalledTimes(1);
    expect(db.tokenListing.update).not.toHaveBeenCalled();
    expect(db.liquidityLock.create).not.toHaveBeenCalled();
    expect(db.liquidityLock.update).not.toHaveBeenCalled();
  });

  it('only flips a listing that is still PENDING (race-safe)', async () => {
    await activateListing('listing-1', input);
    expect(tx.tokenListing.update.mock.calls[0][0].where).toEqual({
      id: 'listing-1',
      status: ListingStatus.PENDING,
    });
  });

  it('propagates a lock write failure so the transaction rolls back', async () => {
    tx.liquidityLock.create.mockRejectedValue(new Error('unique violation'));
    await expect(activateListing('listing-1', input)).rejects.toThrow(
      'unique violation',
    );
    // Token registration runs only after a committed activation.
    expect(registerTokenMock).not.toHaveBeenCalled();
  });

  it('persists the raw u128 LP amount exactly (39 digits) on both rows', async () => {
    await activateListing('listing-1', input);
    expect(tx.tokenListing.update.mock.calls[0][0].data.lpAmount).toBe(
      LP_U128_MAX,
    );
    expect(tx.liquidityLock.create.mock.calls[0][0].data.lpAmount).toBe(
      LP_U128_MAX,
    );
  });

  it.each([
    ['fractional', '123.45'],
    ['above u128', '340282366920938463463374607431768211456'],
    ['zero', '0'],
    ['exponent', '1e21'],
  ])('rejects a %s lpAmount before any write', async (_k, lpAmount) => {
    await expect(
      activateListing('listing-1', { ...input, lpAmount }),
    ).rejects.toThrow('lpAmount must be a');
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('schema stores lpAmount with room for every u128 value', () => {
    const schema = fs.readFileSync(
      path.join(__dirname, '..', '..', 'prisma', 'schema.prisma'),
      'utf8',
    );
    for (const model of ['TokenListing', 'LiquidityLock']) {
      const body = schema.split(`model ${model} {`)[1].split('\n}')[0];
      const match = body.match(/lpAmount\s.*@db\.Decimal\((\d+),\s*(\d+)\)/);
      expect(match).not.toBeNull();
      const [precision, scale] = [Number(match![1]), Number(match![2])];
      expect(precision - scale).toBeGreaterThanOrEqual(LP_U128_MAX.length);
    }
  });

  it('re-activating an ACTIVE listing with the same proof only retries registration', async () => {
    db.tokenListing.findUnique.mockResolvedValue({
      ...pendingListing,
      status: ListingStatus.ACTIVE,
      txHash: TX,
      onChainListingId: 7,
    });
    const listing = await activateListing('listing-1', input);
    expect(listing.status).toBe(ListingStatus.ACTIVE);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(activationProofMock).not.toHaveBeenCalled();
    expect(registerTokenMock).toHaveBeenCalledWith(
      expect.objectContaining({ listingId: 'listing-1', source: 'LISTING' }),
    );
  });

  it('still refuses to activate an ACTIVE listing with a different proof', async () => {
    db.tokenListing.findUnique.mockResolvedValue({
      ...pendingListing,
      status: ListingStatus.ACTIVE,
      txHash: `0x${'cd'.repeat(32)}`,
      onChainListingId: 7,
    });
    await expect(activateListing('listing-1', input)).rejects.toThrow(
      'must be PENDING',
    );
  });
});

describe('markets-9 — unlockAt comes from the chain', () => {
  it('stores the LiquidityLocked unlock_timestamp, not now + tier duration', async () => {
    await activateListing('listing-1', input);
    const unlockAt: Date =
      tx.liquidityLock.create.mock.calls[0][0].data.unlockAt;
    expect(unlockAt.getTime()).toBe(UNLOCK_TS);
  });

  it('accepts a valid unlock proof even if the off-chain timer has not elapsed', async () => {
    db.liquidityLock.findUnique.mockResolvedValue({
      id: 'lock-1',
      ownerAddress: OWNER,
      status: 'LOCKED',
      unlockAt: new Date(Date.now() + 60 * 24 * 3600 * 1000),
      onChainLockId: 11,
      lpAmount: new Prisma.Decimal(LP_U128_MAX),
    });
    db.liquidityLock.update.mockImplementation(async ({ data }) => data);

    await withdrawLock('lock-1', OWNER, TX);

    expect(unlockProofMock).toHaveBeenCalled();
    expect(db.liquidityLock.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'WITHDRAWN' }),
      }),
    );
  });

  it('hands the unlock proof the exact integer LP amount (no exponent notation)', async () => {
    db.liquidityLock.findUnique.mockResolvedValue({
      id: 'lock-1',
      ownerAddress: OWNER,
      status: 'UNLOCKED',
      unlockAt: new Date(0),
      onChainLockId: 11,
      lpAmount: new Prisma.Decimal(LP_U128_MAX),
    });
    db.liquidityLock.update.mockImplementation(async ({ data }) => data);

    await withdrawLock('lock-1', OWNER, TX);

    expect(unlockProofMock.mock.calls[0][0].lpAmount).toBe(LP_U128_MAX);
  });

  it('matches the lock owner across SS58 prefixes', async () => {
    db.liquidityLock.findUnique.mockResolvedValue({
      id: 'lock-1',
      ownerAddress: OWNER,
      status: 'UNLOCKED',
      unlockAt: new Date(0),
      onChainLockId: 11,
      lpAmount: new Prisma.Decimal('10'),
    });
    db.liquidityLock.update.mockImplementation(async ({ data }) => data);
    const owner57 = encodeAddress(new Uint8Array(32).fill(1), 57);

    await expect(withdrawLock('lock-1', owner57, TX)).resolves.toBeDefined();
    await expect(
      withdrawLock('lock-1', encodeAddress(new Uint8Array(32).fill(2), 42), TX),
    ).rejects.toThrow('Not the lock owner');
  });
});

describe('markets-10 — rejectListing only from PENDING', () => {
  it('reports a missing listing instead of a Prisma P2025', async () => {
    db.tokenListing.findUnique.mockResolvedValue(null);
    await expect(rejectListing('nope')).rejects.toThrow('Listing not found');
    expect(db.tokenListing.update).not.toHaveBeenCalled();
  });

  it('refuses to reject an ACTIVE listing', async () => {
    db.tokenListing.findUnique.mockResolvedValue({
      ...pendingListing,
      status: ListingStatus.ACTIVE,
    });
    await expect(rejectListing('listing-1')).rejects.toThrow(
      'Listing must be PENDING before rejection',
    );
    expect(db.tokenListing.update).not.toHaveBeenCalled();
  });

  it('rejects a PENDING listing with a status-guarded update', async () => {
    db.tokenListing.update.mockImplementation(async ({ data }) => ({
      ...pendingListing,
      ...data,
    }));
    const listing = await rejectListing('listing-1');
    expect(listing.status).toBe(ListingStatus.REJECTED);
    expect(db.tokenListing.update.mock.calls[0][0].where).toEqual({
      id: 'listing-1',
      status: ListingStatus.PENDING,
    });
  });

  it('maps a lost race (P2025 on the guarded update) to the PENDING error', async () => {
    db.tokenListing.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Record not found', {
        code: 'P2025',
        clientVersion: 'test',
      }),
    );
    await expect(rejectListing('listing-1')).rejects.toThrow(
      'Listing must be PENDING before rejection',
    );
  });
});

describe('markets-13 — owner lookups are canonical', () => {
  it('finds listings stored under any SS58 prefix of the owner', async () => {
    db.tokenListing.findMany.mockResolvedValue([]);
    await getOwnerListings(OWNER);
    const where = db.tokenListing.findMany.mock.calls[0][0].where;
    expect(where.ownerAddress).toEqual({
      in: expect.arrayContaining([
        OWNER,
        encodeAddress(new Uint8Array(32).fill(1), 57),
      ]),
    });
  });
});

describe('markets-13 — token lookups are canonical', () => {
  const TOKEN = encodeAddress(new Uint8Array(32).fill(2), 42);
  const TOKEN_OTHER_PREFIX = encodeAddress(new Uint8Array(32).fill(2), 57);

  it('finds a listing stored under any SS58 prefix of the token', async () => {
    db.tokenListing.findFirst.mockResolvedValue({ id: 'listing-1' });
    await expect(getListingByToken(TOKEN)).resolves.toEqual({
      id: 'listing-1',
    });
    const where = db.tokenListing.findFirst.mock.calls[0][0].where;
    expect(where.tokenAddress).toEqual({
      in: expect.arrayContaining([TOKEN, TOKEN_OTHER_PREFIX]),
    });
  });

  it('refuses a second listing for a token stored under another prefix', async () => {
    // The exact-string lookup misses the legacy row; only the variant
    // lookup sees it.
    db.tokenListing.findUnique.mockResolvedValue(null);
    db.tokenListing.findFirst.mockImplementation(async ({ where }) =>
      where.tokenAddress?.in?.includes(TOKEN_OTHER_PREFIX)
        ? { id: 'legacy-listing' }
        : null,
    );
    await expect(
      createListing({
        ownerAddress: OWNER,
        tokenAddress: TOKEN,
        tokenName: 'Token',
        tokenSymbol: 'TOK',
        tier: 'BASIC',
        lunesLiquidity: '10000',
        tokenLiquidity: '1000000',
      }),
    ).rejects.toThrow('is already listed');
    expect(db.tokenListing.create).not.toHaveBeenCalled();
  });
});
