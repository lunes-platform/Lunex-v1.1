import { SubstrateEvent } from '@subql/types'
import { StakingEvent, GovernanceEvent, StakingRewardsEvent } from '../types'
import { makeEventId } from './utils'
import {
  decodeStaked,
  decodeUnstaked,
  decodeRewardsClaimed,
  decodeProposalCreated,
  decodeVoted,
  decodeProposalQueued,
  decodeProposalExecuted,
  decodeTradingRewardsFunded,
  decodeApyRewardsFunded,
  decodeTradingRewardsDistributed,
  decodeDistributionProgress,
} from './contractEvents'
import { acceptContractEvent } from './allowlist'

const MS_PER_SECOND = BigInt(1000)

type EventMeta = {
  id: string
  blockNumber: bigint
  timestamp: Date
  extrinsicHash: string | undefined
}

function eventMeta(event: SubstrateEvent): EventMeta {
  const { block, extrinsic, idx } = event
  const blockNumber = BigInt(block.block.header.number.toString())
  return {
    id: makeEventId(blockNumber, extrinsic?.idx ?? 0, idx),
    blockNumber,
    timestamp: block.timestamp ?? new Date(),
    extrinsicHash: extrinsic?.extrinsic.hash.toString() ?? undefined,
  }
}

// ─── staking: StakeCreated ─────────────────────────────────────────────────
export async function handleStakeCreated(event: SubstrateEvent): Promise<void> {
  const raw = await acceptContractEvent(event, 'staking', ['StakingContract::Staked'])
  if (!raw) return

  const decoded = decodeStaked(raw.payload)
  if (!decoded) return

  const ev = StakingEvent.create({
    ...eventMeta(event),
    contractAddress: raw.contract,
    kind: 'STAKE_CREATED',
    staker: decoded.staker,
    amount: decoded.amount,
    rewardAmount: undefined,
    // The contract emits the lock duration in milliseconds.
    lockPeriodSeconds: decoded.duration / MS_PER_SECOND,
    lockPeriodMs: decoded.duration,
    penalty: undefined,
    pendingRewardsBefore: undefined,
  })
  await ev.save()
}

// ─── staking: StakeWithdrawn ───────────────────────────────────────────────
export async function handleStakeWithdrawn(event: SubstrateEvent): Promise<void> {
  const raw = await acceptContractEvent(event, 'staking', ['StakingContract::Unstaked'])
  if (!raw) return

  const decoded = decodeUnstaked(raw.payload)
  if (!decoded) return

  const ev = StakingEvent.create({
    ...eventMeta(event),
    contractAddress: raw.contract,
    kind: 'STAKE_WITHDRAWN',
    staker: decoded.staker,
    amount: decoded.amount,
    rewardAmount: decoded.rewards,
    lockPeriodSeconds: undefined,
    lockPeriodMs: undefined,
    penalty: decoded.penalty,
    pendingRewardsBefore: undefined,
  })
  await ev.save()
}

// ─── staking: RewardClaimed ────────────────────────────────────────────────
export async function handleRewardClaimed(event: SubstrateEvent): Promise<void> {
  const raw = await acceptContractEvent(event, 'staking', ['StakingContract::RewardsClaimed'])
  if (!raw) return

  const decoded = decodeRewardsClaimed(raw.payload)
  if (!decoded) return

  const ev = StakingEvent.create({
    ...eventMeta(event),
    contractAddress: raw.contract,
    kind: 'REWARD_CLAIMED',
    staker: decoded.staker,
    amount: undefined,
    rewardAmount: decoded.amount,
    lockPeriodSeconds: undefined,
    lockPeriodMs: undefined,
    penalty: undefined,
    pendingRewardsBefore: undefined,
  })
  await ev.save()
}

// ─── governance: ProposalCreated ───────────────────────────────────────────
export async function handleProposalCreated(event: SubstrateEvent): Promise<void> {
  const raw = await acceptContractEvent(event, 'staking', ['StakingContract::ProposalCreated'])
  if (!raw) return

  const decoded = decodeProposalCreated(raw.payload)
  if (!decoded) return

  await GovernanceEvent.create({
    ...eventMeta(event),
    contractAddress: raw.contract,
    kind: 'PROPOSAL_CREATED',
    proposalId: decoded.proposalId,
    actor: decoded.proposer,
    projectName: decoded.projectName,
    tokenAddress: decoded.tokenAddress,
    votingDeadline: decoded.votingDeadline,
    votePower: undefined,
    inFavor: undefined,
    executionTime: undefined,
    approved: undefined,
    votesFor: undefined,
  }).save()
}

// ─── governance: Voted ─────────────────────────────────────────────────────
export async function handleVoted(event: SubstrateEvent): Promise<void> {
  const raw = await acceptContractEvent(event, 'staking', ['StakingContract::Voted'])
  if (!raw) return

  const decoded = decodeVoted(raw.payload)
  if (!decoded) return

  await GovernanceEvent.create({
    ...eventMeta(event),
    contractAddress: raw.contract,
    kind: 'VOTED',
    proposalId: decoded.proposalId,
    actor: decoded.voter,
    projectName: undefined,
    tokenAddress: undefined,
    votingDeadline: undefined,
    votePower: decoded.votePower,
    inFavor: decoded.inFavor,
    executionTime: undefined,
    approved: undefined,
    votesFor: undefined,
  }).save()
}

// ─── governance: ProposalQueued ────────────────────────────────────────────
export async function handleProposalQueued(event: SubstrateEvent): Promise<void> {
  const raw = await acceptContractEvent(event, 'staking', ['StakingContract::ProposalQueued'])
  if (!raw) return

  const decoded = decodeProposalQueued(raw.payload)
  if (!decoded) return

  await GovernanceEvent.create({
    ...eventMeta(event),
    contractAddress: raw.contract,
    kind: 'PROPOSAL_QUEUED',
    proposalId: decoded.proposalId,
    actor: undefined,
    projectName: undefined,
    tokenAddress: undefined,
    votingDeadline: undefined,
    votePower: undefined,
    inFavor: undefined,
    executionTime: decoded.executionTime,
    approved: undefined,
    votesFor: undefined,
  }).save()
}

// ─── governance: ProposalExecuted ──────────────────────────────────────────
export async function handleProposalExecuted(event: SubstrateEvent): Promise<void> {
  const raw = await acceptContractEvent(event, 'staking', ['StakingContract::ProposalExecuted'])
  if (!raw) return

  const decoded = decodeProposalExecuted(raw.payload)
  if (!decoded) return

  await GovernanceEvent.create({
    ...eventMeta(event),
    contractAddress: raw.contract,
    kind: 'PROPOSAL_EXECUTED',
    proposalId: decoded.proposalId,
    actor: undefined,
    projectName: undefined,
    tokenAddress: undefined,
    votingDeadline: undefined,
    votePower: undefined,
    inFavor: undefined,
    executionTime: undefined,
    approved: decoded.approved,
    votesFor: decoded.votesFor,
  }).save()
}

function rewardsEvent(
  event: SubstrateEvent,
  contractAddress: string,
  kind: string,
  fields: Partial<{
    funder: string
    amount: bigint
    stakersCount: bigint
    processedStakers: bigint
    rewardsDistributed: bigint
    startIndex: bigint
    endIndex: bigint
    isComplete: boolean
  }>,
): StakingRewardsEvent {
  return StakingRewardsEvent.create({
    ...eventMeta(event),
    contractAddress,
    kind,
    funder: undefined,
    amount: undefined,
    stakersCount: undefined,
    processedStakers: undefined,
    rewardsDistributed: undefined,
    startIndex: undefined,
    endIndex: undefined,
    isComplete: undefined,
    ...fields,
  })
}

// ─── rewards: pool funding ─────────────────────────────────────────────────
export async function handleTradingRewardsFunded(event: SubstrateEvent): Promise<void> {
  const raw = await acceptContractEvent(event, 'staking', [
    'StakingContract::TradingRewardsFunded',
  ])
  if (!raw) return

  const decoded = decodeTradingRewardsFunded(raw.payload)
  if (!decoded) return

  await rewardsEvent(event, raw.contract, 'TRADING_REWARDS_FUNDED', {
    amount: decoded.amount,
  }).save()
}

export async function handleApyRewardsFunded(event: SubstrateEvent): Promise<void> {
  const raw = await acceptContractEvent(event, 'staking', ['StakingContract::ApyRewardsFunded'])
  if (!raw) return

  const decoded = decodeApyRewardsFunded(raw.payload)
  if (!decoded) return

  await rewardsEvent(event, raw.contract, 'APY_REWARDS_FUNDED', {
    funder: decoded.funder,
    amount: decoded.amount,
  }).save()
}

// ─── rewards: distribution ─────────────────────────────────────────────────
export async function handleRewardsDistributed(event: SubstrateEvent): Promise<void> {
  const raw = await acceptContractEvent(event, 'staking', [
    'StakingContract::TradingRewardsDistributed',
  ])
  if (!raw) return

  const decoded = decodeTradingRewardsDistributed(raw.payload)
  if (!decoded) return

  await rewardsEvent(event, raw.contract, 'TRADING_REWARDS_DISTRIBUTED', {
    amount: decoded.totalAmount,
    stakersCount: decoded.stakersCount,
  }).save()
}

export async function handleDistributionProgress(event: SubstrateEvent): Promise<void> {
  const raw = await acceptContractEvent(event, 'staking', [
    'StakingContract::TradingRewardsDistributionProgress',
  ])
  if (!raw) return

  const decoded = decodeDistributionProgress(raw.payload)
  if (!decoded) return

  await rewardsEvent(event, raw.contract, 'DISTRIBUTION_PROGRESS', {
    processedStakers: decoded.processedStakers,
    rewardsDistributed: decoded.rewardsDistributed,
    startIndex: decoded.startIndex,
    endIndex: decoded.endIndex,
    isComplete: decoded.isComplete,
  }).save()
}
