/**
 * markets-2 — listing proofs compare accounts canonically, only accept events
 * emitted by the configured ListingManager / LiquidityLock contracts and have
 * no NODE_ENV=test bypass.
 */
jest.mock('../config', () => {
  const actual = jest.requireActual('../config');
  return {
    ...actual,
    config: {
      ...actual.config,
      subquery: { endpoint: '', enabled: false },
    },
  };
});

import { encodeAddress } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import type { SubqueryListingEvent } from '../services/subqueryClient';
import {
  createListingProofVerifier,
  verifyListingActivationProof,
  verifyListingUnlockProof,
} from '../services/listingProofService';

const key = (byte: number) => new Uint8Array(32).fill(byte);
const hex = (byte: number) => u8aToHex(key(byte));
const ss58 = (byte: number, prefix = 42) => encodeAddress(key(byte), prefix);

const OWNER = 1;
const TOKEN = 2;
const PAIR = 3;
const LISTING_MANAGER = 4;
const LIQUIDITY_LOCK = 5;
const ATTACKER_CONTRACT = 6;

const TX = `0x${'ab'.repeat(32)}`;
const LP_U128_MAX = '340282366920938463463374607431768211455';
const UNLOCK_TS = '1790000000000';

function event(overrides: Partial<SubqueryListingEvent>): SubqueryListingEvent {
  return {
    id: 'ev',
    blockNumber: '10',
    timestamp: '2026-11-10T00:00:00.000Z',
    extrinsicHash: TX,
    contractAddress: ss58(LISTING_MANAGER, 57),
    kind: 'TOKEN_LISTED',
    listingId: null,
    lockId: null,
    owner: hex(OWNER),
    tokenAddress: null,
    pairAddress: null,
    lpTokenAddress: null,
    lpAmount: null,
    lunesAmount: null,
    tokenAmount: null,
    unlockTimestamp: null,
    tier: null,
    listingFee: null,
    ...overrides,
  };
}

// Shape the indexer really stores: AccountIds as 0x hex, contract as SS58.
const tokenListed = event({
  kind: 'TOKEN_LISTED',
  contractAddress: ss58(LISTING_MANAGER, 57),
  listingId: '7',
  lockId: '11',
  tokenAddress: hex(TOKEN),
  pairAddress: hex(PAIR),
  tier: 1,
});
const liquidityLocked = event({
  kind: 'LIQUIDITY_LOCKED',
  contractAddress: ss58(LIQUIDITY_LOCK, 57),
  lockId: '11',
  pairAddress: hex(PAIR),
  lpAmount: LP_U128_MAX,
  unlockTimestamp: UNLOCK_TS,
  tier: 1,
});
const liquidityUnlocked = event({
  kind: 'LIQUIDITY_UNLOCKED',
  contractAddress: ss58(LIQUIDITY_LOCK, 57),
  lockId: '11',
  lpAmount: LP_U128_MAX,
});

function verifierWith(events: SubqueryListingEvent[]) {
  const getListingEventsByTxHash = jest.fn(async () => events);
  const verifier = createListingProofVerifier({
    events: { getListingEventsByTxHash },
    listingManagerAddress: ss58(LISTING_MANAGER),
    liquidityLockAddress: ss58(LIQUIDITY_LOCK),
  });
  return { verifier, getListingEventsByTxHash };
}

// Listing row as the frontend creates it: SS58 addresses.
const activation = {
  ownerAddress: ss58(OWNER),
  tokenAddress: ss58(TOKEN),
  tierNumber: 1,
  onChainListingId: 7,
  onChainLockId: 11,
  pairAddress: ss58(PAIR),
  lpAmount: LP_U128_MAX,
  txHash: TX,
};

const unlock = {
  ownerAddress: ss58(OWNER),
  onChainLockId: 11,
  lpAmount: LP_U128_MAX,
  txHash: TX,
};

describe('listing activation proof (markets-2)', () => {
  it('accepts indexer hex accounts against SS58 listing addresses', async () => {
    const { verifier, getListingEventsByTxHash } = verifierWith([
      tokenListed,
      liquidityLocked,
    ]);
    const proof = await verifier.verifyActivation(activation);
    expect(proof.tokenListed).toBe(tokenListed);
    expect(proof.liquidityLocked).toBe(liquidityLocked);
    expect(getListingEventsByTxHash).toHaveBeenCalledWith(TX);
  });

  it('accepts SS58 rows written under another network prefix', async () => {
    const { verifier } = verifierWith([tokenListed, liquidityLocked]);
    await expect(
      verifier.verifyActivation({
        ...activation,
        ownerAddress: ss58(OWNER, 57),
        tokenAddress: ss58(TOKEN, 57),
      }),
    ).resolves.toBeDefined();
  });

  it('queries the indexer with the lowercase extrinsic hash', async () => {
    const { verifier, getListingEventsByTxHash } = verifierWith([
      tokenListed,
      liquidityLocked,
    ]);
    await verifier.verifyActivation({
      ...activation,
      txHash: TX.toUpperCase().replace('0X', '0x'),
    });
    expect(getListingEventsByTxHash).toHaveBeenCalledWith(TX);
  });

  it('rejects TokenListed emitted by a contract other than the ListingManager', async () => {
    const { verifier } = verifierWith([
      { ...tokenListed, contractAddress: ss58(ATTACKER_CONTRACT) },
      liquidityLocked,
    ]);
    await expect(verifier.verifyActivation(activation)).rejects.toThrow(
      'Finalized TokenListed and LiquidityLocked events were not found',
    );
  });

  it('rejects LiquidityLocked emitted by a contract other than the LiquidityLock', async () => {
    const { verifier } = verifierWith([
      tokenListed,
      { ...liquidityLocked, contractAddress: ss58(LISTING_MANAGER) },
    ]);
    await expect(verifier.verifyActivation(activation)).rejects.toThrow(
      'Finalized TokenListed and LiquidityLocked events were not found',
    );
  });

  it.each([
    ['owner', { owner: hex(9) }],
    ['token', { tokenAddress: hex(9) }],
    ['pair', { pairAddress: hex(9) }],
    ['tier', { tier: 2 }],
    ['listing id', { listingId: '8' }],
    ['lock id', { lockId: '12' }],
  ])('rejects a TokenListed event with a different %s', async (_f, patch) => {
    const { verifier } = verifierWith([
      { ...tokenListed, ...patch },
      liquidityLocked,
    ]);
    await expect(verifier.verifyActivation(activation)).rejects.toThrow(
      'Finalized TokenListed and LiquidityLocked events were not found',
    );
  });

  it.each([
    ['owner', { owner: hex(9) }],
    ['pair', { pairAddress: hex(9) }],
    ['lp amount', { lpAmount: '1' }],
    ['lock id', { lockId: '12' }],
    ['tier', { tier: 3 }],
    ['missing unlock timestamp', { unlockTimestamp: null }],
  ])(
    'rejects a LiquidityLocked event with a different %s',
    async (_f, patch) => {
      const { verifier } = verifierWith([
        tokenListed,
        { ...liquidityLocked, ...patch },
      ]);
      await expect(verifier.verifyActivation(activation)).rejects.toThrow(
        'Finalized TokenListed and LiquidityLocked events were not found',
      );
    },
  );

  it('rejects events from another extrinsic', async () => {
    const other = `0x${'cd'.repeat(32)}`;
    const { verifier } = verifierWith([
      { ...tokenListed, extrinsicHash: other },
      { ...liquidityLocked, extrinsicHash: other },
    ]);
    await expect(verifier.verifyActivation(activation)).rejects.toThrow(
      'Finalized TokenListed and LiquidityLocked events were not found',
    );
  });

  it('fails closed when the listing addresses are not decodable', async () => {
    const { verifier } = verifierWith([
      { ...tokenListed, owner: 'not-an-account' },
      { ...liquidityLocked, owner: 'not-an-account' },
    ]);
    await expect(
      verifier.verifyActivation({
        ...activation,
        ownerAddress: 'not-an-account',
      }),
    ).rejects.toThrow('Finalized TokenListed and LiquidityLocked events');
  });

  it('refuses to build a verifier without valid contract addresses', () => {
    expect(() =>
      createListingProofVerifier({
        events: { getListingEventsByTxHash: jest.fn() },
        listingManagerAddress: '',
        liquidityLockAddress: ss58(LIQUIDITY_LOCK),
      }),
    ).toThrow('LISTING_MANAGER_CONTRACT_ADDRESS');
  });
});

describe('listing unlock proof (markets-2)', () => {
  it('accepts the LiquidityUnlocked event of the configured lock contract', async () => {
    const { verifier } = verifierWith([liquidityUnlocked]);
    await expect(verifier.verifyUnlock(unlock)).resolves.toBe(
      liquidityUnlocked,
    );
  });

  it('rejects a LiquidityUnlocked event emitted by another contract', async () => {
    const { verifier } = verifierWith([
      { ...liquidityUnlocked, contractAddress: ss58(ATTACKER_CONTRACT) },
    ]);
    await expect(verifier.verifyUnlock(unlock)).rejects.toThrow(
      'Finalized LiquidityUnlocked event was not found',
    );
  });

  it.each([
    ['owner', { owner: hex(9) }],
    ['lock id', { lockId: '12' }],
    ['lp amount', { lpAmount: '1' }],
  ])(
    'rejects a LiquidityUnlocked event with a different %s',
    async (_f, patch) => {
      const { verifier } = verifierWith([{ ...liquidityUnlocked, ...patch }]);
      await expect(verifier.verifyUnlock(unlock)).rejects.toThrow(
        'Finalized LiquidityUnlocked event was not found',
      );
    },
  );

  it('fails closed when the lock has no on-chain lock id', async () => {
    const { verifier } = verifierWith([liquidityUnlocked]);
    await expect(
      verifier.verifyUnlock({ ...unlock, onChainLockId: null }),
    ).rejects.toThrow('Finalized LiquidityUnlocked event was not found');
  });
});

describe('default listing proof verifier', () => {
  it('has no NODE_ENV=test bypass: without SubQuery it fails closed', async () => {
    await expect(verifyListingActivationProof(activation)).rejects.toThrow(
      'requires SUBQUERY_ENDPOINT',
    );
    await expect(verifyListingUnlockProof(unlock)).rejects.toThrow(
      'requires SUBQUERY_ENDPOINT',
    );
  });

  // A stack deployed without SubQuery or without the two contract addresses
  // is a server misconfiguration, not a bad proof: it must surface as a 5xx
  // (error-rate alert) instead of hiding behind a 400.
  it('reports a missing SubQuery as 503 LISTING_PROOF_NOT_CONFIGURED', async () => {
    await expect(
      verifyListingActivationProof(activation),
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'LISTING_PROOF_NOT_CONFIGURED',
    });
    await expect(verifyListingUnlockProof(unlock)).rejects.toMatchObject({
      statusCode: 503,
      code: 'LISTING_PROOF_NOT_CONFIGURED',
    });
  });

  it.each([
    ['LISTING_MANAGER_CONTRACT_ADDRESS', '', ss58(LIQUIDITY_LOCK)],
    ['LIQUIDITY_LOCK_CONTRACT_ADDRESS', ss58(LISTING_MANAGER), ''],
  ])(
    'reports a missing %s as 503 LISTING_PROOF_NOT_CONFIGURED',
    (_name, listingManagerAddress, liquidityLockAddress) => {
      let thrown: unknown;
      try {
        createListingProofVerifier({
          events: { getListingEventsByTxHash: jest.fn() },
          listingManagerAddress,
          liquidityLockAddress,
        });
      } catch (err: unknown) {
        thrown = err;
      }
      expect(thrown).toMatchObject({
        statusCode: 503,
        code: 'LISTING_PROOF_NOT_CONFIGURED',
      });
    },
  );
});
