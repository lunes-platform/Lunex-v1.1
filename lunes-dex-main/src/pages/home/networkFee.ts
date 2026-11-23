/**
 * Display helpers for the estimated network fee (swap review and the
 * add-liquidity preview): the node's estimate, or an em dash; and the reason
 * the wallet cannot pay when free LUNES < fee + value + deposits + ED.
 */
import type { FeeState } from 'hooks/useSwap'
import { formatPlanck } from 'utils/nativeToken'

export type FeeRow = { label: string; value: string; tip?: string }

/** "Network fee" row of the review: the node's estimate, or an em dash. */
export const networkFeeRow = (fee: FeeState): FeeRow => {
  if (fee.status === 'ok') {
    return {
      label: 'Network fee (est.)',
      value: `≈ ${formatPlanck(fee.estimate.partialFee)} LUNES`,
      tip: 'Estimated by the network for this transaction. Paid in LUNES.'
    }
  }
  return {
    label: 'Network fee (est.)',
    value: fee.status === 'loading' ? 'Estimating…' : '—',
    tip:
      fee.status === 'unavailable'
        ? fee.message
        : 'Shown once the network has simulated the transaction.'
  }
}

/** Why the wallet cannot pay: free LUNES < fee + value + deposits + ED. */
export const feeBlockReason = (fee: FeeState): string | null =>
  fee.status === 'ok' && !fee.estimate.sufficient
    ? `Not enough LUNES to pay the network fee: needs ${formatPlanck(
        fee.estimate.requiredFree
      )} LUNES free, has ${formatPlanck(fee.estimate.freeBalance)}.`
    : null
