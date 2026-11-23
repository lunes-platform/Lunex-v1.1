import { SubstrateEvent } from '@subql/types'
import { SwapEvent, LiquidityEvent, Pair } from '../types'
import {
  makeEventId,
  getOrCreateWalletSummary,
  getOrCreatePairStats,
  getOrCreateDailyStats,
  dateToIsoDate,
  recordTokenSwap,
  recordTokenLiquidity,
  TokenAmount,
} from './utils'
import {
  decodeRouterSwap,
  decodePairSwap,
  decodeRouterLiquidity,
  canonicalPairSymbol,
  tokenKey,
} from './contractEvents'
import { acceptContractEvent, canonicalAddress, isAllowedEmitter } from './allowlist'

// Counting rules (each swap is counted exactly once per level):
//   * user level (SwapEvent rows, WalletSummary, DailyProtocolStats,
//     WalletTokenStats, DailyTokenStats): one entry per router `Swap` event, or
//     per pair `Swap` event that did NOT come through an allowlisted router
//     (a direct pair swap). The per-hop pair events of a routed swap are not
//     counted again at this level.
//   * pair level (PairStats): one entry per pair `Swap` event, i.e. per hop.
// Raw amounts of different tokens are never added into one field; they are kept
// per token address (WalletTokenStats / DailyTokenStats / PairStats.volumeTokenN).

async function findPairByTokens(tokenA: string, tokenB: string): Promise<Pair | undefined> {
  const hits = await Pair.getByFields([['tokenKey', '=', tokenKey(tokenA, tokenB)]], { limit: 1 })
  return hits[0]
}

// ── Router: Swap ───────────────────────────────────────────────
export async function handleRouterSwap(event: SubstrateEvent): Promise<void> {
  const { block, extrinsic, idx } = event
  const blockNumber = BigInt(block.block.header.number.toString())
  const timestamp = block.timestamp ?? new Date()
  const extrinsicHash = extrinsic?.extrinsic.hash.toString() ?? undefined
  const signer = extrinsic?.extrinsic.signer?.toString() ?? undefined

  // Only the allowlisted router may emit this event.
  const raw = await acceptContractEvent(event, 'router', ['RouterContract::Swap'])
  if (!raw) return

  const decoded = decodeRouterSwap(raw.payload)
  if (!decoded) return

  const trader = decoded.sender || signer || ''
  const recipient = decoded.to || undefined
  const path = decoded.path.length > 0 ? JSON.stringify(decoded.path) : undefined
  const amountIn = decoded.amountIn
  const amountOut = decoded.amountOut

  const tokenIn = decoded.path[0]
  const tokenOut = decoded.path[decoded.path.length - 1]
  const pairSymbol = canonicalPairSymbol(tokenIn, tokenOut)

  const id = makeEventId(blockNumber, extrinsic?.idx ?? 0, idx)

  const swapEvent = SwapEvent.create({
    id,
    blockNumber,
    timestamp,
    extrinsicHash,
    contractAddress: raw.contract,
    contractKind: 'router',
    trader,
    recipient,
    pairSymbol,
    amountIn,
    amountOut,
    tokenIn,
    tokenOut,
    path,
  })

  await swapEvent.save()

  const day = dateToIsoDate(timestamp)

  const wallet = await getOrCreateWalletSummary(trader, timestamp)
  wallet.totalSwapCount += 1
  wallet.lastActivityAt = timestamp
  await wallet.save()

  if (tokenIn && tokenOut) {
    await recordTokenSwap(
      trader,
      day,
      timestamp,
      [{ token: tokenIn, amount: amountIn }],
      [{ token: tokenOut, amount: amountOut }],
    )
  }

  const daily = await getOrCreateDailyStats(day)
  daily.swapCount += BigInt(1)
  await daily.save()
}

async function handleRouterLiquidity(
  event: SubstrateEvent,
  label: string,
  kind: 'ADD' | 'REMOVE',
): Promise<void> {
  const { block, extrinsic, idx } = event
  const blockNumber = BigInt(block.block.header.number.toString())
  const timestamp = block.timestamp ?? new Date()
  const extrinsicHash = extrinsic?.extrinsic.hash.toString() ?? undefined
  const signer = extrinsic?.extrinsic.signer?.toString() ?? undefined

  const raw = await acceptContractEvent(event, 'router', [label])
  if (!raw) return

  const decoded = decodeRouterLiquidity(raw.payload)
  if (!decoded) return
  const provider = decoded.to || signer || ''
  const amount0 = decoded.amountA
  const amount1 = decoded.amountB
  const pairSymbol = canonicalPairSymbol(decoded.tokenA, decoded.tokenB)

  const id = makeEventId(blockNumber, extrinsic?.idx ?? 0, idx)

  const ev = LiquidityEvent.create({
    id,
    blockNumber,
    timestamp,
    extrinsicHash,
    contractAddress: raw.contract,
    kind,
    provider,
    pairSymbol,
    amount0,
    amount1,
    lpTokens: decoded.liquidity,
  })

  await ev.save()

  const wallet = await getOrCreateWalletSummary(provider, timestamp)
  wallet.lastActivityAt = timestamp
  await wallet.save()

  const sides: TokenAmount[] = [
    { token: decoded.tokenA, amount: amount0 },
    { token: decoded.tokenB, amount: amount1 },
  ]
  await recordTokenLiquidity(provider, timestamp, kind, sides)

  // Pair-level counters only for pairs registered by the allowlisted factory.
  const known = await findPairByTokens(decoded.tokenA, decoded.tokenB)
  if (known) {
    const stats = await getOrCreatePairStats(
      {
        pairAddress: known.id,
        pairSymbol: known.pairSymbol,
        token0: known.token0,
        token1: known.token1,
      },
      timestamp,
    )
    if (kind === 'ADD') stats.liquidityAddCount += BigInt(1)
    else stats.liquidityRemoveCount += BigInt(1)
    await stats.save()
  }

  const daily = await getOrCreateDailyStats(dateToIsoDate(timestamp))
  daily.liquidityEvents += BigInt(1)
  await daily.save()
}

// ── Router: LiquidityAdded ─────────────────────────────────────
export async function handleRouterLiquidityAdded(event: SubstrateEvent): Promise<void> {
  await handleRouterLiquidity(event, 'RouterContract::LiquidityAdded', 'ADD')
}

// ── Router: LiquidityRemoved ───────────────────────────────────
export async function handleRouterLiquidityRemoved(event: SubstrateEvent): Promise<void> {
  await handleRouterLiquidity(event, 'RouterContract::LiquidityRemoved', 'REMOVE')
}

// ── Pair: Swap (AMM pair contract — Uniswap V2 Swap event) ─────
// Emitted by each Pair contract:
//   Swap { sender, to, amount0In, amount1In, amount0Out, amount1Out }
// Only pairs registered by the allowlisted factory (PairCreated) are accepted.
// Every accepted event updates the pair's own stats; it feeds the user-level
// tables only when it is a direct pair swap (the sender is not an allowlisted
// router), because a routed swap is already counted by the router's own event.
export async function handlePairSwap(event: SubstrateEvent): Promise<void> {
  const { block, extrinsic, idx } = event
  const blockNumber = BigInt(block.block.header.number.toString())
  const timestamp = block.timestamp ?? new Date()
  const extrinsicHash = extrinsic?.extrinsic.hash.toString() ?? undefined
  const signer = extrinsic?.extrinsic.signer?.toString() ?? undefined

  const raw = await acceptContractEvent(event, 'pair', ['PairContract::Swap'])
  if (!raw || !raw.pair) return
  const pair = raw.pair

  const decoded = decodePairSwap(raw.payload)
  if (!decoded) return

  // ── pair level: one entry per Swap event emitted by the pair ──
  const stats = await getOrCreatePairStats(
    {
      pairAddress: pair.id,
      pairSymbol: pair.pairSymbol,
      token0: pair.token0,
      token1: pair.token1,
    },
    timestamp,
  )
  stats.swapCount += BigInt(1)
  stats.volumeToken0 += decoded.amount0In + decoded.amount0Out
  stats.volumeToken1 += decoded.amount1In + decoded.amount1Out
  stats.lastSwapAt = timestamp
  await stats.save()

  // ── user level: skip hops of a swap the router event already counted ──
  const senderKey = canonicalAddress(decoded.sender)
  if (senderKey && isAllowedEmitter('router', senderKey)) return

  const sender = decoded.sender || signer || ''
  if (!sender) return

  const zero = BigInt(0)
  const ins: TokenAmount[] = []
  if (decoded.amount0In > zero) ins.push({ token: pair.token0, amount: decoded.amount0In })
  if (decoded.amount1In > zero) ins.push({ token: pair.token1, amount: decoded.amount1In })
  const outs: TokenAmount[] = []
  if (decoded.amount0Out > zero) outs.push({ token: pair.token0, amount: decoded.amount0Out })
  if (decoded.amount1Out > zero) outs.push({ token: pair.token1, amount: decoded.amount1Out })

  const id = makeEventId(blockNumber, extrinsic?.idx ?? 0, idx)

  const swapEvent = SwapEvent.create({
    id,
    blockNumber,
    timestamp,
    extrinsicHash,
    contractAddress: raw.contract,
    contractKind: 'pair',
    trader: sender,
    recipient: decoded.to || undefined,
    pairSymbol: pair.pairSymbol,
    amountIn: decoded.amountIn,
    amountOut: decoded.amountOut,
    tokenIn: ins.length === 1 ? ins[0].token : undefined,
    tokenOut: outs.length === 1 ? outs[0].token : undefined,
    path: undefined,
  })
  await swapEvent.save()

  const day = dateToIsoDate(timestamp)

  const wallet = await getOrCreateWalletSummary(sender, timestamp)
  wallet.totalSwapCount += 1
  wallet.lastActivityAt = timestamp
  await wallet.save()

  await recordTokenSwap(sender, day, timestamp, ins, outs)

  const daily = await getOrCreateDailyStats(day)
  daily.swapCount += BigInt(1)
  await daily.save()
}
