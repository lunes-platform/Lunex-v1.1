import type { TxConfig } from '../../context/TxContext'
import { claimOutcome } from './claimOutcome'

type PendingInfo = { pendingRewards?: string } | null | undefined

/**
 * Transaction config for a staking-rewards claim. The success text is not the
 * requested amount: once the claim is final, pending rewards are read again
 * and the difference is what the contract paid (see claimOutcome). The config
 * object is completed in place before the transaction flow reads it for the
 * success state.
 */
export const buildStakingClaimConfig = (deps: {
  address: string
  getInfo: (address: string) => Promise<PendingInfo>
  claim: () => Promise<boolean>
  /** Pending (planck) the screen already had, used if the fresh read fails. */
  fallbackPending?: string
  toNum: (raw: string) => number
  fmt: (n: number) => string
  onSuccess: () => void
}): TxConfig => {
  const cfg: TxConfig = {
    type: 'staking',
    title: 'Claiming rewards',
    summary:
      'Claim pending staking rewards. The payout depends on the rewards pool.',
    actTitle: 'Claim staking rewards',
    successTitle: 'Claim finalized',
    errorText: 'The claim did not complete.',
    steps: [
      {
        label: 'Sign claim in your wallet',
        wallet: true,
        run: async ({ advance }) => {
          const before = await deps.getInfo(deps.address)
          const ok = await deps.claim()
          if (!ok) return false
          advance()
          const after = await deps.getInfo(deps.address)
          const outcome = claimOutcome(
            before?.pendingRewards ?? deps.fallbackPending,
            after?.pendingRewards,
            deps.toNum,
            deps.fmt
          )
          cfg.successTitle = outcome.title
          cfg.summary = outcome.summary
          cfg.actTitle = `Staking rewards: ${outcome.summary}`
          return ok
        }
      },
      { label: 'Waiting for finalization' }
    ],
    onSuccess: deps.onSuccess
  }
  return cfg
}
