/**
 * What a staking claim really paid.
 *
 * `claim_rewards` pays credited trading rewards plus staking rewards capped by
 * the funded rewards pool, and returns Ok without any transfer when nothing is
 * payable. The amount requested in the UI is therefore not the amount paid.
 * The paid amount is derived from chain state: pending rewards before the
 * claim minus pending rewards read again after finalization (the remainder the
 * pool could not cover stays in pending as "owed").
 */

export type ClaimOutcome = {
  /** Planck paid, or null when it could not be determined. */
  paid: bigint | null
  title: string
  summary: string
}

const toBig = (raw: string | null | undefined): bigint | null => {
  if (raw == null || raw === '') return null
  try {
    return BigInt(raw)
  } catch {
    return null
  }
}

export const claimOutcome = (
  pendingBefore: string | null | undefined,
  pendingAfter: string | null | undefined,
  toNum: (raw: string) => number,
  fmt: (n: number) => string
): ClaimOutcome => {
  const before = toBig(pendingBefore)
  const after = toBig(pendingAfter)
  if (before === null || after === null) {
    return {
      paid: null,
      title: 'Claim finalized',
      summary:
        'The claim was finalized. Check your balance for the amount paid.'
    }
  }
  const paid = before > after ? before - after : 0n
  if (paid === 0n) {
    return {
      paid,
      title: 'Nothing was paid out',
      summary:
        'The claim finalized but no LUNES was paid: the rewards pool cannot cover it right now. Your rewards stay owed until the pool is refilled.'
    }
  }
  return {
    paid,
    title: 'Rewards claimed',
    summary: `Received ≈ ${fmt(toNum(paid.toString()))} LUNES`
  }
}

/**
 * Lower bound of what a claim pays now: staking rewards are capped by the
 * rewards pool (credited trading rewards, when any, are paid on top).
 */
export const atLeastPayable = (pending: number, pool: number | null): number => {
  const p = Math.max(0, pending)
  return pool === null ? p : Math.min(p, Math.max(0, pool))
}
