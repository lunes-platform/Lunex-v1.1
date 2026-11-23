import { randomInt } from 'crypto';

const U64_MAX = 18446744073709551615n;
const CANONICAL_U64 = /^(0|[1-9]\d{0,19})$/;

/**
 * SpotSettlement keys order nonces by (maker, u64). Only the canonical
 * decimal form is accepted, so one on-chain nonce is one stored string.
 */
export function isCanonicalOrderNonce(nonce: string): boolean {
  return CANONICAL_U64.test(nonce) && BigInt(nonce) <= U64_MAX;
}

let lastGeneratedNonce = 0n;

/**
 * Canonical u64 nonce for orders the server builds itself (agent API):
 * millisecond timestamp * 1e6 plus a random component, strictly increasing
 * within the process so two orders in the same millisecond never collide.
 */
export function generateOrderNonce(): string {
  let nonce = BigInt(Date.now()) * 1_000_000n + BigInt(randomInt(1_000_000));
  if (nonce <= lastGeneratedNonce) nonce = lastGeneratedNonce + 1n;
  lastGeneratedNonce = nonce;
  return nonce.toString();
}
