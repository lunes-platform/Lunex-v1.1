import { config } from '../config';
import { ApiError } from '../middleware/errors';
import { toCanonicalAddress } from '../utils/validation';
import { subqueryClient, SubqueryListingEvent } from './subqueryClient';

export type ActivationProofVerificationInput = {
  ownerAddress: string;
  tokenAddress: string;
  tierNumber: number;
  onChainListingId: number;
  onChainLockId: number;
  pairAddress: string;
  lpAmount: string;
  txHash: string;
};

export type UnlockProofVerificationInput = {
  ownerAddress: string;
  onChainLockId?: number | null;
  lpAmount: string;
  txHash: string;
};

/** Source of listing events for one extrinsic (SubQuery in production). */
export type ListingEventSource = {
  getListingEventsByTxHash(txHash: string): Promise<SubqueryListingEvent[]>;
};

export type ListingProofVerifierDeps = {
  events: ListingEventSource;
  listingManagerAddress: string;
  liquidityLockAddress: string;
};

/** The matched on-chain events, so callers persist chain values. */
export type VerifiedActivationProof = {
  tokenListed: SubqueryListingEvent;
  liquidityLocked: SubqueryListingEvent;
};

export type ListingProofVerifier = {
  verifyActivation(
    input: ActivationProofVerificationInput,
  ): Promise<VerifiedActivationProof>;
  verifyUnlock(
    input: UnlockProofVerificationInput,
  ): Promise<SubqueryListingEvent>;
};

/**
 * Canonical SS58 of a 32-byte account id, or null. The indexer stores
 * AccountIds as 0x hex and contracts as SS58 while rows hold SS58 under any
 * prefix, so every comparison goes through the public key.
 */
function canonicalAccount(value: string | null | undefined) {
  return toCanonicalAddress(String(value ?? '').trim());
}

/** Fails closed: an undecodable side never matches. */
function sameAccount(
  value: string | null | undefined,
  expected: string | null,
) {
  return expected !== null && canonicalAccount(value) === expected;
}

function normalizeIntegerString(value: string | number | null | undefined) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return /^\d+$/.test(text) ? BigInt(text).toString() : null;
}

/** Fails closed: a missing or non-integer side never matches. */
function sameInteger(
  value: string | number | null | undefined,
  expected: string | number | null | undefined,
) {
  const left = normalizeIntegerString(value);
  return left !== null && left === normalizeIntegerString(expected);
}

function normalizeTxHash(value: string | null | undefined) {
  return String(value ?? '')
    .trim()
    .toLowerCase();
}

/**
 * The deployment cannot verify any proof (no SubQuery, no contract
 * addresses). A server fault, not a bad proof: 503, so it shows up in the
 * 5xx alerts instead of looking like a client error.
 */
function proofNotConfigured(message: string) {
  return new ApiError(503, 'LISTING_PROOF_NOT_CONFIGURED', message);
}

async function eventsOfExtrinsic(source: ListingEventSource, txHash: string) {
  const hash = normalizeTxHash(txHash);
  const events = await source.getListingEventsByTxHash(hash);
  return events.filter(
    (event) => normalizeTxHash(event.extrinsicHash) === hash,
  );
}

/**
 * Proof verifier bound to an event source and to the ListingManager /
 * LiquidityLock addresses: events emitted by any other contract (same ink!
 * label, same fields) are ignored.
 */
export function createListingProofVerifier(
  deps: ListingProofVerifierDeps,
): ListingProofVerifier {
  const listingManager = canonicalAccount(deps.listingManagerAddress);
  const liquidityLock = canonicalAccount(deps.liquidityLockAddress);
  if (!listingManager || !liquidityLock) {
    throw proofNotConfigured(
      'Finalized listing proof verification requires valid LISTING_MANAGER_CONTRACT_ADDRESS and LIQUIDITY_LOCK_CONTRACT_ADDRESS',
    );
  }

  return {
    async verifyActivation(input) {
      const events = await eventsOfExtrinsic(deps.events, input.txHash);
      const owner = canonicalAccount(input.ownerAddress);
      const token = canonicalAccount(input.tokenAddress);
      const pair = canonicalAccount(input.pairAddress);

      const tokenListed = events.find(
        (event) =>
          event.kind === 'TOKEN_LISTED' &&
          sameAccount(event.contractAddress, listingManager) &&
          sameInteger(event.listingId, input.onChainListingId) &&
          sameInteger(event.lockId, input.onChainLockId) &&
          sameAccount(event.owner, owner) &&
          sameAccount(event.tokenAddress, token) &&
          sameAccount(event.pairAddress, pair) &&
          event.tier === input.tierNumber,
      );
      const liquidityLocked = events.find(
        (event) =>
          event.kind === 'LIQUIDITY_LOCKED' &&
          sameAccount(event.contractAddress, liquidityLock) &&
          sameInteger(event.lockId, input.onChainLockId) &&
          sameAccount(event.owner, owner) &&
          sameAccount(event.pairAddress, pair) &&
          sameInteger(event.lpAmount, input.lpAmount) &&
          normalizeIntegerString(event.unlockTimestamp) !== null &&
          event.tier === input.tierNumber,
      );

      if (!tokenListed || !liquidityLocked) {
        throw new Error(
          'Finalized TokenListed and LiquidityLocked events were not found for the submitted activation proof',
        );
      }
      return { tokenListed, liquidityLocked };
    },

    async verifyUnlock(input) {
      const events = await eventsOfExtrinsic(deps.events, input.txHash);
      const owner = canonicalAccount(input.ownerAddress);
      const unlocked = events.find(
        (event) =>
          event.kind === 'LIQUIDITY_UNLOCKED' &&
          sameAccount(event.contractAddress, liquidityLock) &&
          sameInteger(event.lockId, input.onChainLockId) &&
          sameAccount(event.owner, owner) &&
          sameInteger(event.lpAmount, input.lpAmount),
      );

      if (!unlocked) {
        throw new Error(
          'Finalized LiquidityUnlocked event was not found for the submitted withdraw proof',
        );
      }
      return unlocked;
    },
  };
}

/** Production verifier: SubQuery + configured contracts, no env bypass. */
function defaultListingProofVerifier() {
  if (!config.subquery.enabled || !subqueryClient.isEnabled()) {
    throw proofNotConfigured(
      'Finalized listing proof verification requires SUBQUERY_ENDPOINT and SUBQUERY_ENABLED=true',
    );
  }
  return createListingProofVerifier({
    events: subqueryClient,
    listingManagerAddress: config.blockchain.listingManagerContractAddress,
    liquidityLockAddress: config.blockchain.liquidityLockContractAddress,
  });
}

export async function verifyListingActivationProof(
  input: ActivationProofVerificationInput,
) {
  return defaultListingProofVerifier().verifyActivation(input);
}

export async function verifyListingUnlockProof(
  input: UnlockProofVerificationInput,
) {
  return defaultListingProofVerifier().verifyUnlock(input);
}
