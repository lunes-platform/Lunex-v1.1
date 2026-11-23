// A payload that ends early must never decode into zero-filled fields.
import { describe, expect, it } from 'vitest'
import * as d from '../mappings/contractEvents'
import {
  acct,
  accountBytes,
  apyRewardsFundedPayload,
  distributionProgressPayload,
  le,
  pairCreatedPayload,
  pairSwapPayload,
  payload,
  proposalCreatedPayload,
  proposalExecutedPayload,
  proposalQueuedPayload,
  routerLiquidityPayload,
  routerSwapPayload,
  spotDepositPayload,
  stakedPayload,
  tokenListedPayload,
  tradingRewardsDistributedPayload,
  tradingRewardsFundedPayload,
  unstakedPayload,
  vaultDepositedPayload,
  vaultTradePayload,
  votedPayload,
} from './helpers/events'

const n = (v: number) => BigInt(v)

type Case = {
  name: string
  decode: (p: Uint8Array) => unknown
  payload: Uint8Array
  /** trailing bytes of the payload the decoder does not read (event timestamps) */
  ignoredTail?: number
}

const cases: Case[] = [
  {
    name: 'decodeRouterSwap',
    decode: d.decodeRouterSwap,
    payload: routerSwapPayload({ sender: acct(1), amountIn: n(5), amountOut: n(4), path: [acct(2), acct(3)], to: acct(1) }),
  },
  {
    name: 'decodePairSwap',
    decode: d.decodePairSwap,
    payload: pairSwapPayload({ sender: acct(1), to: acct(2), amount0In: n(1), amount1Out: n(1) }),
  },
  {
    name: 'decodePairCreated',
    decode: d.decodePairCreated,
    payload: pairCreatedPayload({ token0: acct(1), token1: acct(2), pair: acct(3), length: n(1) }),
  },
  {
    name: 'decodeRouterLiquidity',
    decode: d.decodeRouterLiquidity,
    payload: routerLiquidityPayload({ tokenA: acct(1), tokenB: acct(2), amountA: n(1), amountB: n(1), liquidity: n(1), to: acct(3) }),
  },
  {
    name: 'decodeStaked',
    decode: d.decodeStaked,
    payload: stakedPayload({ staker: acct(1), amount: n(1), durationMs: n(1) }),
    ignoredTail: 8,
  },
  {
    name: 'decodeUnstaked',
    decode: d.decodeUnstaked,
    payload: unstakedPayload({ staker: acct(1), amount: n(1), rewards: n(1), penalty: n(1) }),
    ignoredTail: 8,
  },
  {
    name: 'decodeVaultDeposited',
    decode: d.decodeVaultDeposited,
    payload: vaultDepositedPayload({ depositor: acct(1), amount: n(1), shares: n(1), sharePrice: n(1) }),
  },
  {
    name: 'decodeVaultTrade',
    decode: d.decodeVaultTrade,
    payload: vaultTradePayload({ leader: acct(1), pair: 'AAA/BBB', sell: true, amount: n(1), equityAfter: n(1) }),
  },
  {
    name: 'decodeTokenListed',
    decode: d.decodeTokenListed,
    payload: tokenListedPayload({ listingId: n(1), owner: acct(1), token: acct(2), pair: acct(3), tier: 1, lockId: n(1) }),
  },
  {
    name: 'decodeSpotTransfer (PSP22)',
    decode: (p) => d.decodeSpotTransfer(p, true),
    payload: spotDepositPayload({ user: acct(1), token: acct(2), amount: n(1) }),
  },
  {
    name: 'decodeProposalCreated',
    decode: d.decodeProposalCreated,
    payload: proposalCreatedPayload({ proposalId: 1, proposer: acct(1), projectName: 'Acme', token: acct(2), votingDeadline: n(1) }),
  },
  {
    name: 'decodeVoted',
    decode: d.decodeVoted,
    payload: votedPayload({ proposalId: 1, voter: acct(1), votePower: n(1), inFavor: true }),
    ignoredTail: 8,
  },
  {
    name: 'decodeProposalExecuted',
    decode: d.decodeProposalExecuted,
    payload: proposalExecutedPayload({ proposalId: 1, approved: true, votesFor: n(1), second: n(1) }),
    ignoredTail: 8,
  },
  {
    name: 'decodeProposalQueued',
    decode: d.decodeProposalQueued,
    payload: proposalQueuedPayload({ proposalId: 1, executionTime: n(1) }),
    ignoredTail: 8,
  },
  {
    name: 'decodeTradingRewardsFunded',
    decode: d.decodeTradingRewardsFunded,
    payload: tradingRewardsFundedPayload(n(1)),
    ignoredTail: 8,
  },
  {
    name: 'decodeApyRewardsFunded',
    decode: d.decodeApyRewardsFunded,
    payload: apyRewardsFundedPayload(acct(1), n(1)),
    ignoredTail: 8,
  },
  {
    name: 'decodeTradingRewardsDistributed',
    decode: d.decodeTradingRewardsDistributed,
    payload: tradingRewardsDistributedPayload(n(1), 1),
    ignoredTail: 8,
  },
  {
    name: 'decodeDistributionProgress',
    decode: d.decodeDistributionProgress,
    payload: distributionProgressPayload({ processed: 1, distributed: 1, start: 0, end: 1, complete: true }),
    ignoredTail: 8,
  },
]

describe('payload bounds', () => {
  for (const c of cases) {
    it(`${c.name}: decodes the complete payload, rejects any shorter one`, () => {
      const needed = c.payload.length - (c.ignoredTail ?? 0)
      expect(c.decode(c.payload)).toBeDefined()
      expect(c.decode(c.payload.slice(0, needed))).toBeDefined()
      for (const cut of [0, 1, needed - 1]) {
        expect(c.decode(c.payload.slice(0, cut))).toBeUndefined()
      }
    })
  }

  it('decodeRouterSwap rejects a path length that overruns the payload', () => {
    const p = payload(
      0x02,
      accountBytes(acct(1)),
      le(1, 16),
      le(1, 16),
      Buffer.from([20 << 2]), // claims 20 path entries
      accountBytes(acct(2)),
      accountBytes(acct(3)),
    )
    expect(d.decodeRouterSwap(p)).toBeUndefined()
  })

  it('decodeVaultTrade rejects a pair name that overruns the payload', () => {
    const p = payload(0x02, accountBytes(acct(1)), Buffer.from([40 << 2]), Buffer.from('short'))
    expect(d.decodeVaultTrade(p)).toBeUndefined()
  })
})
