// Builders for fake `contracts.ContractEmitted` SubstrateEvents and the ink!
// payload byte layouts the mappings decode.

import { createHash } from 'node:crypto'
import { blake2AsHex } from '@polkadot/util-crypto'

export const ALICE_SS58 = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY'
export const ALICE_HEX = '0xd43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d'
export const BOB_SS58 = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty'
export const BOB_HEX = '0x8eaf04151687736326c9fea17e25fc5287613693c912909cb226aa4794f26a48'
export const CHARLIE_SS58 = '5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y'
export const CHARLIE_HEX = '0x90b5ab205c6974c9ea841be688864633dc9ca8a357843eeacf2314649965fe22'

/** Deterministic 32-byte account (as 0x hex) for a small integer seed. */
export function acct(seed: number): string {
  return '0x' + seed.toString(16).padStart(2, '0').repeat(32)
}

export function le(n: bigint | number, bytes: number): Buffer {
  const buf = Buffer.alloc(bytes)
  let v = BigInt(n)
  for (let i = 0; i < bytes; i++) {
    buf[i] = Number(v & BigInt(0xff))
    v >>= BigInt(8)
  }
  return buf
}

export function accountBytes(hex: string): Buffer {
  const b = Buffer.from(hex.replace(/^0x/, ''), 'hex')
  if (b.length !== 32) throw new Error(`account must be 32 bytes: ${hex}`)
  return b
}

export function scaleString(text: string): Buffer {
  const body = Buffer.from(text, 'ascii')
  if (body.length >= 64) throw new Error('test helper only supports short strings')
  return Buffer.concat([Buffer.from([body.length << 2]), body])
}

export function payload(variant: number, ...parts: Buffer[]): Uint8Array {
  return new Uint8Array(Buffer.concat([Buffer.from([variant]), ...parts]))
}

// ── payload layouts ────────────────────────────────────────────

export function routerSwapPayload(a: {
  sender: string
  amountIn: bigint
  amountOut: bigint
  path: string[]
  to: string
}): Uint8Array {
  return payload(
    0x02,
    accountBytes(a.sender),
    le(a.amountIn, 16),
    le(a.amountOut, 16),
    Buffer.from([a.path.length << 2]),
    ...a.path.map(accountBytes),
    accountBytes(a.to),
  )
}

export function pairSwapPayload(a: {
  sender: string
  to: string
  amount0In?: bigint
  amount1In?: bigint
  amount0Out?: bigint
  amount1Out?: bigint
}): Uint8Array {
  return payload(
    0x02,
    accountBytes(a.sender),
    accountBytes(a.to),
    le(a.amount0In ?? BigInt(0), 16),
    le(a.amount1In ?? BigInt(0), 16),
    le(a.amount0Out ?? BigInt(0), 16),
    le(a.amount1Out ?? BigInt(0), 16),
  )
}

export function pairCreatedPayload(a: {
  token0: string
  token1: string
  pair: string
  length: bigint
}): Uint8Array {
  return payload(
    0x00,
    accountBytes(a.token0),
    accountBytes(a.token1),
    accountBytes(a.pair),
    le(a.length, 8),
  )
}

export function routerLiquidityPayload(a: {
  tokenA: string
  tokenB: string
  amountA: bigint
  amountB: bigint
  liquidity: bigint
  to: string
}): Uint8Array {
  return payload(
    0x00,
    accountBytes(a.tokenA),
    accountBytes(a.tokenB),
    le(a.amountA, 16),
    le(a.amountB, 16),
    le(a.liquidity, 16),
    accountBytes(a.to),
  )
}

export function stakedPayload(a: {
  staker: string
  amount: bigint
  durationMs: bigint
  timestamp?: bigint
}): Uint8Array {
  return payload(
    0x00,
    accountBytes(a.staker),
    le(a.amount, 16),
    le(a.durationMs, 8),
    le(a.timestamp ?? BigInt(0), 8),
  )
}

export function unstakedPayload(a: {
  staker: string
  amount: bigint
  rewards: bigint
  penalty: bigint
  timestamp?: bigint
}): Uint8Array {
  return payload(
    0x01,
    accountBytes(a.staker),
    le(a.amount, 16),
    le(a.rewards, 16),
    le(a.penalty, 16),
    le(a.timestamp ?? BigInt(0), 8),
  )
}

export function vaultDepositedPayload(a: {
  depositor: string
  amount: bigint
  shares: bigint
  sharePrice: bigint
}): Uint8Array {
  return payload(
    0x00,
    accountBytes(a.depositor),
    le(a.amount, 16),
    le(a.shares, 16),
    le(a.sharePrice, 16),
    le(0, 8),
  )
}

export function vaultTradePayload(a: {
  leader: string
  pair: string
  sell: boolean
  amount: bigint
  equityAfter: bigint
}): Uint8Array {
  return payload(
    0x02,
    accountBytes(a.leader),
    scaleString(a.pair),
    Buffer.from([a.sell ? 1 : 0]),
    le(a.amount, 16),
    le(a.equityAfter, 16),
  )
}

export function tokenListedPayload(a: {
  listingId: bigint
  owner: string
  token: string
  pair: string
  tier: number
  lockId: bigint
}): Uint8Array {
  return payload(
    0x00,
    le(a.listingId, 8),
    accountBytes(a.owner),
    accountBytes(a.token),
    accountBytes(a.pair),
    Buffer.from([a.tier]),
    le(a.lockId, 8),
  )
}

export function spotDepositPayload(a: {
  user: string
  token?: string
  amount: bigint
}): Uint8Array {
  return payload(
    0x00,
    accountBytes(a.user),
    ...(a.token ? [accountBytes(a.token)] : []),
    le(a.amount, 16),
  )
}

export function proposalCreatedPayload(a: {
  proposalId: number
  proposer: string
  projectName: string
  token: string
  votingDeadline: bigint
}): Uint8Array {
  return payload(
    0x03,
    le(a.proposalId, 4),
    accountBytes(a.proposer),
    scaleString(a.projectName),
    accountBytes(a.token),
    le(a.votingDeadline, 8),
  )
}

export function votedPayload(a: {
  proposalId: number
  voter: string
  votePower: bigint
  inFavor: boolean
}): Uint8Array {
  return payload(
    0x04,
    le(a.proposalId, 4),
    accountBytes(a.voter),
    le(a.votePower, 16),
    Buffer.from([a.inFavor ? 1 : 0]),
    le(0, 8),
  )
}

export function proposalExecutedPayload(a: {
  proposalId: number
  approved: boolean
  votesFor: bigint
  second: bigint
}): Uint8Array {
  return payload(
    0x05,
    le(a.proposalId, 4),
    Buffer.from([a.approved ? 1 : 0]),
    le(a.votesFor, 16),
    le(a.second, 16),
    le(0, 8),
  )
}

export function proposalQueuedPayload(a: {
  proposalId: number
  executionTime: bigint
}): Uint8Array {
  return payload(0x06, le(a.proposalId, 4), le(a.executionTime, 8), le(0, 8))
}

export function tradingRewardsFundedPayload(amount: bigint): Uint8Array {
  return payload(0x07, le(amount, 16), le(0, 8))
}

export function apyRewardsFundedPayload(funder: string, amount: bigint): Uint8Array {
  return payload(0x08, accountBytes(funder), le(amount, 16), le(0, 8))
}

export function tradingRewardsDistributedPayload(total: bigint, stakers: number): Uint8Array {
  return payload(0x09, le(total, 16), le(stakers, 4), le(0, 8))
}

export function distributionProgressPayload(a: {
  processed: number
  distributed: number
  start: number
  end: number
  complete: boolean
}): Uint8Array {
  return payload(
    0x0a,
    le(a.processed, 4),
    le(a.distributed, 4),
    le(a.start, 4),
    le(a.end, 4),
    Buffer.from([a.complete ? 1 : 0]),
    le(0, 8),
  )
}

// ── fake SubstrateEvent ────────────────────────────────────────

/**
 * Independent fixture for the ink! event signature topic (ink 4.3: the topic
 * value is the SCALE encoding of an empty `&[u8]` prefix followed by the label
 * bytes, i.e. 0x00 || label). When that encoding is at most 32 bytes it is
 * right-padded with zeros to 32 bytes; otherwise the topic is its BLAKE2b-256
 * hash. This deliberately does NOT use anything from `src/mappings`, so the
 * matcher is checked against a separately computed value.
 */
export function topicFor(label: string): string {
  const encoded = Buffer.concat([Buffer.from([0x00]), Buffer.from(label, 'ascii')])
  if (encoded.length <= 32) return '0x' + encoded.toString('hex').padEnd(64, '0')
  return blake2AsHex(encoded, 256)
}

let nextIdx = 0

export type FakeEventOptions = {
  contract: string
  /** When set, the fake AccountId codec also exposes toHex() returning this. */
  contractKey?: string
  label: string
  payload: Uint8Array
  block?: number
  timestamp?: Date
  extrinsicIdx?: number
  signer?: string
  extrinsicHash?: string
  idx?: number
}

// Typed loosely on purpose: the mappings only touch a small part of the shape.
export function makeContractEvent(o: FakeEventOptions): any {
  const idx = o.idx ?? nextIdx++
  const topic = topicFor(o.label)
  const payloadHex = '0x' + Buffer.from(o.payload).toString('hex')
  return {
    idx,
    block: {
      block: { header: { number: { toString: () => String(o.block ?? 100) } } },
      timestamp: o.timestamp ?? new Date('2026-11-01T12:00:00Z'),
    },
    extrinsic: {
      idx: o.extrinsicIdx ?? 1,
      extrinsic: {
        hash: { toString: () => o.extrinsicHash ?? '0xfeed' },
        signer: { toString: () => o.signer ?? ALICE_SS58 },
      },
    },
    event: {
      section: 'contracts',
      method: 'ContractEmitted',
      data: [
        {
          toString: () => o.contract,
          ...(o.contractKey ? { toHex: () => o.contractKey } : {}),
        },
        { toHex: () => payloadHex },
        [{ toString: () => topic }],
      ],
    },
  }
}

/** Not a real hash: only for tests that never match hashed labels. */
export function fakeSha(label: string): string {
  return '0x' + createHash('sha256').update(label).digest('hex')
}
