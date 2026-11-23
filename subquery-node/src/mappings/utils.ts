import {
  WalletSummary,
  PairStats,
  DailyProtocolStats,
  WalletTokenStats,
  DailyTokenStats,
} from '../types'

export function makeEventId(blockNumber: bigint, extrinsicIndex: number, eventIndex: number): string {
  return `${blockNumber}-${extrinsicIndex}-${eventIndex}`
}

export function dateToIsoDate(ts: Date): string {
  return ts.toISOString().slice(0, 10)
}

export function bigFloatZero(): bigint {
  return BigInt(0)
}

export function safeNum(value: unknown): bigint {
  if (value === null || value === undefined) return BigInt(0)
  try {
    const str = String(value).replace(/,/g, '').trim()
    if (!str || str === 'null' || str === 'undefined') return BigInt(0)
    const n = parseFloat(str)
    if (!isFinite(n)) return BigInt(0)
    return BigInt(Math.round(n * 1e12))
  } catch {
    return BigInt(0)
  }
}

export async function getOrCreateWalletSummary(address: string, now: Date): Promise<WalletSummary> {
  let record = await WalletSummary.get(address)
  if (!record) {
    // totalSwapVolume{In,Out} and totalLiquidity{Added,Removed} are left null:
    // they used to add raw amounts of different tokens. Per-token raw amounts
    // are kept in WalletTokenStats.
    record = WalletSummary.create({
      id: address,
      address,
      totalSwapCount: 0,
      totalVaultDeposited: BigInt(0),
      totalVaultWithdrawn: BigInt(0),
      totalTradeCount: 0,
      totalRealizedPnl: BigInt(0),
      winningTrades: 0,
      losingTrades: 0,
      lastActivityAt: now,
      firstActivityAt: now,
    })
  }
  return record
}

export type PairIdentity = {
  /** Canonical pair address (0x hex public key). */
  pairAddress: string
  pairSymbol: string
  token0?: string
  token1?: string
}

export async function getOrCreatePairStats(pair: PairIdentity, now: Date): Promise<PairStats> {
  let record = await PairStats.get(pair.pairAddress)
  if (!record) {
    record = PairStats.create({
      id: pair.pairAddress,
      pairSymbol: pair.pairSymbol,
      pairAddress: pair.pairAddress,
      token0: pair.token0,
      token1: pair.token1,
      swapCount: BigInt(0),
      volumeToken0: BigInt(0),
      volumeToken1: BigInt(0),
      liquidityAddCount: BigInt(0),
      liquidityRemoveCount: BigInt(0),
      lastSwapAt: undefined,
      firstSwapAt: now,
    })
  }
  return record
}

export async function getOrCreateDailyStats(date: string): Promise<DailyProtocolStats> {
  let record = await DailyProtocolStats.get(date)
  if (!record) {
    // swapVolumeUsd stays null: there is no price source to convert raw token
    // amounts into USD. Per-token raw amounts are kept in DailyTokenStats.
    record = DailyProtocolStats.create({
      id: date,
      date,
      swapCount: BigInt(0),
      uniqueTraders: 0,
      liquidityEvents: BigInt(0),
      vaultDeposits: BigInt(0),
      vaultWithdrawals: BigInt(0),
      newLeaders: 0,
      activeLeaders: 0,
      newListings: 0,
      totalLunesLocked: BigInt(0),
    })
  }
  return record
}

async function getOrCreateWalletTokenStats(
  address: string,
  token: string,
  now: Date,
): Promise<WalletTokenStats> {
  const id = `${address}_${token}`
  let record = await WalletTokenStats.get(id)
  if (!record) {
    record = WalletTokenStats.create({
      id,
      address,
      token,
      swapVolumeIn: BigInt(0),
      swapVolumeOut: BigInt(0),
      liquidityAdded: BigInt(0),
      liquidityRemoved: BigInt(0),
      lastActivityAt: now,
    })
  }
  return record
}

async function getOrCreateDailyTokenStats(date: string, token: string): Promise<DailyTokenStats> {
  const id = `${date}_${token}`
  let record = await DailyTokenStats.get(id)
  if (!record) {
    record = DailyTokenStats.create({
      id,
      date,
      token,
      swapVolumeIn: BigInt(0),
      swapVolumeOut: BigInt(0),
      swapCount: BigInt(0),
    })
  }
  return record
}

/** One side of a swap: a token address and the raw amount moved in that token. */
export type TokenAmount = { token: string; amount: bigint }

/**
 * Record a user-level swap against per-token stats. Each side is added only to
 * the row of its own token; amounts of different tokens are never combined.
 */
export async function recordTokenSwap(
  wallet: string,
  date: string,
  now: Date,
  ins: TokenAmount[],
  outs: TokenAmount[],
): Promise<void> {
  for (const side of ins) {
    const w = await getOrCreateWalletTokenStats(wallet, side.token, now)
    w.swapVolumeIn += side.amount
    w.lastActivityAt = now
    await w.save()

    const d = await getOrCreateDailyTokenStats(date, side.token)
    d.swapVolumeIn += side.amount
    d.swapCount += BigInt(1)
    await d.save()
  }
  for (const side of outs) {
    const w = await getOrCreateWalletTokenStats(wallet, side.token, now)
    w.swapVolumeOut += side.amount
    w.lastActivityAt = now
    await w.save()

    const d = await getOrCreateDailyTokenStats(date, side.token)
    d.swapVolumeOut += side.amount
    await d.save()
  }
}

/** Record liquidity added/removed against per-token wallet stats. */
export async function recordTokenLiquidity(
  wallet: string,
  now: Date,
  kind: 'ADD' | 'REMOVE',
  sides: TokenAmount[],
): Promise<void> {
  for (const side of sides) {
    const w = await getOrCreateWalletTokenStats(wallet, side.token, now)
    if (kind === 'ADD') w.liquidityAdded += side.amount
    else w.liquidityRemoved += side.amount
    w.lastActivityAt = now
    await w.save()
  }
}
