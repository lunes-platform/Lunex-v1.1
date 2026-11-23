import { beforeEach, describe, expect, it } from 'vitest'
import { setAllowlistForTesting, rejectionStats } from '../mappings/allowlist'
import {
  handleApyRewardsFunded,
  handleDistributionProgress,
  handleProposalCreated,
  handleProposalExecuted,
  handleProposalQueued,
  handleRewardClaimed,
  handleRewardsDistributed,
  handleStakeCreated,
  handleStakeWithdrawn,
  handleTradingRewardsFunded,
  handleVoted,
} from '../mappings/staking'
import { resetStore, rowOf, rowsOf } from './helpers/typesStub'
import {
  acct,
  apyRewardsFundedPayload,
  distributionProgressPayload,
  makeContractEvent,
  proposalCreatedPayload,
  proposalExecutedPayload,
  proposalQueuedPayload,
  stakedPayload,
  tradingRewardsDistributedPayload,
  tradingRewardsFundedPayload,
  unstakedPayload,
  votedPayload,
} from './helpers/events'

const STAKING = acct(0xd1)
const FOREIGN = acct(0xee)
const STAKER = acct(0x31)
const DAY_MS = BigInt(86_400_000)
const n = (v: number) => BigInt(v)

const ev = (label: string, payload: Uint8Array, contract = STAKING) =>
  makeContractEvent({ contract, label, payload })

beforeEach(() => {
  resetStore()
  setAllowlistForTesting(`staking=${STAKING}`)
})

describe('staking events', () => {
  it('stores the lock duration in seconds and keeps the emitted milliseconds', async () => {
    await handleStakeCreated(
      ev('StakingContract::Staked', stakedPayload({ staker: STAKER, amount: n(500), durationMs: DAY_MS * BigInt(30) })),
    )
    const row = rowsOf('StakingEvent')[0]
    expect(row).toMatchObject({
      kind: 'STAKE_CREATED',
      staker: STAKER,
      amount: n(500),
      lockPeriodSeconds: BigInt(30 * 86_400),
      lockPeriodMs: DAY_MS * BigInt(30),
    })
  })

  it('stores the early-unstake penalty', async () => {
    await handleStakeWithdrawn(
      ev('StakingContract::Unstaked', unstakedPayload({ staker: STAKER, amount: n(900), rewards: n(40), penalty: n(60) })),
    )
    expect(rowsOf('StakingEvent')[0]).toMatchObject({
      kind: 'STAKE_WITHDRAWN',
      amount: n(900),
      rewardAmount: n(40),
      penalty: n(60),
    })
  })

  it('ignores staking events emitted by any other contract', async () => {
    await handleStakeCreated(
      ev('StakingContract::Staked', stakedPayload({ staker: STAKER, amount: n(1), durationMs: DAY_MS }), FOREIGN),
    )
    await handleStakeWithdrawn(
      ev('StakingContract::Unstaked', unstakedPayload({ staker: STAKER, amount: n(1), rewards: n(0), penalty: n(0) }), FOREIGN),
    )
    await handleRewardClaimed(
      ev('StakingContract::RewardsClaimed', new Uint8Array([1]), FOREIGN),
    )
    expect(rowsOf('StakingEvent')).toHaveLength(0)
    expect(rejectionStats()['staking:StakingContract::Staked']).toBe(1)
  })

  it('does not index a truncated payload', async () => {
    await handleStakeCreated(
      ev('StakingContract::Staked', stakedPayload({ staker: STAKER, amount: n(1), durationMs: DAY_MS }).slice(0, 30)),
    )
    expect(rowsOf('StakingEvent')).toHaveLength(0)
  })
})

describe('governance events', () => {
  it('indexes proposal creation, votes, queueing and execution', async () => {
    await handleProposalCreated(
      ev('StakingContract::ProposalCreated', proposalCreatedPayload({
        proposalId: 7, proposer: STAKER, projectName: 'Acme Token', token: acct(0x77), votingDeadline: n(1_700_000_000_000),
      })),
    )
    await handleVoted(
      ev('StakingContract::Voted', votedPayload({ proposalId: 7, voter: STAKER, votePower: n(250), inFavor: false })),
    )
    await handleProposalQueued(
      ev('StakingContract::ProposalQueued', proposalQueuedPayload({ proposalId: 7, executionTime: n(1_700_000_172_800) })),
    )
    await handleProposalExecuted(
      ev('StakingContract::ProposalExecuted', proposalExecutedPayload({
        proposalId: 7, approved: true, votesFor: n(900), second: n(3),
      })),
    )

    const rows = rowsOf('GovernanceEvent')
    expect(rows.map((r) => r.kind)).toEqual(['PROPOSAL_CREATED', 'VOTED', 'PROPOSAL_QUEUED', 'PROPOSAL_EXECUTED'])
    expect(rows[0]).toMatchObject({
      proposalId: n(7), actor: STAKER, projectName: 'Acme Token', tokenAddress: acct(0x77), votingDeadline: n(1_700_000_000_000),
    })
    expect(rows[1]).toMatchObject({ proposalId: n(7), actor: STAKER, votePower: n(250), inFavor: false })
    expect(rows[2]).toMatchObject({ proposalId: n(7), executionTime: n(1_700_000_172_800) })
    expect(rows[3]).toMatchObject({ proposalId: n(7), approved: true, votesFor: n(900) })
    // only the outcome and the votes-for tally are exposed for an execution
    expect(Object.keys(rows[3])).not.toContain('votesAgainst')
  })

  it('ignores governance events from any other contract', async () => {
    await handleVoted(
      ev('StakingContract::Voted', votedPayload({ proposalId: 1, voter: STAKER, votePower: n(1), inFavor: true }), FOREIGN),
    )
    await handleProposalExecuted(
      ev('StakingContract::ProposalExecuted', proposalExecutedPayload({
        proposalId: 1, approved: true, votesFor: n(1), second: n(1),
      }), FOREIGN),
    )
    expect(rowsOf('GovernanceEvent')).toHaveLength(0)
  })

  it('rejects an invalid bool byte instead of guessing', async () => {
    const payload = votedPayload({ proposalId: 1, voter: STAKER, votePower: n(1), inFavor: true })
    payload[1 + 4 + 32 + 16] = 7
    await handleVoted(ev('StakingContract::Voted', payload))
    expect(rowsOf('GovernanceEvent')).toHaveLength(0)
  })
})

describe('staking rewards events (labels longer than 32 bytes are hashed topics)', () => {
  it('indexes pool funding and distribution', async () => {
    await handleTradingRewardsFunded(
      ev('StakingContract::TradingRewardsFunded', tradingRewardsFundedPayload(n(1_000))),
    )
    await handleApyRewardsFunded(
      ev('StakingContract::ApyRewardsFunded', apyRewardsFundedPayload(STAKER, n(250))),
    )
    await handleRewardsDistributed(
      ev('StakingContract::TradingRewardsDistributed', tradingRewardsDistributedPayload(n(800), 12)),
    )
    await handleDistributionProgress(
      ev('StakingContract::TradingRewardsDistributionProgress', distributionProgressPayload({
        processed: 10, distributed: 9, start: 0, end: 10, complete: false,
      })),
    )

    const rows = rowsOf('StakingRewardsEvent')
    expect(rows.map((r) => r.kind)).toEqual([
      'TRADING_REWARDS_FUNDED',
      'APY_REWARDS_FUNDED',
      'TRADING_REWARDS_DISTRIBUTED',
      'DISTRIBUTION_PROGRESS',
    ])
    expect(rows[0]).toMatchObject({ amount: n(1_000) })
    expect(rows[1]).toMatchObject({ funder: STAKER, amount: n(250) })
    expect(rows[2]).toMatchObject({ amount: n(800), stakersCount: n(12) })
    expect(rows[3]).toMatchObject({
      processedStakers: n(10), rewardsDistributed: n(9), startIndex: n(0), endIndex: n(10), isComplete: false,
    })
    expect(rowOf('StakingRewardsEvent', rows[0].id as string)).toBeDefined()
  })

  it('ignores funding events from any other contract', async () => {
    await handleApyRewardsFunded(
      ev('StakingContract::ApyRewardsFunded', apyRewardsFundedPayload(STAKER, n(250)), FOREIGN),
    )
    expect(rowsOf('StakingRewardsEvent')).toHaveLength(0)
  })
})
