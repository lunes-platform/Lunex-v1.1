import { beforeEach, describe, expect, it } from 'vitest'
import { setAllowlistForTesting, rejectionStats } from '../mappings/allowlist'
import { handlePairCreated } from '../mappings/factory'
import {
  handlePairSwap,
  handleRouterLiquidityAdded,
  handleRouterLiquidityRemoved,
  handleRouterSwap,
} from '../mappings/router'
import { resetStore, rowOf, rowsOf } from './helpers/typesStub'
import {
  acct,
  makeContractEvent,
  pairCreatedPayload,
  pairSwapPayload,
  routerLiquidityPayload,
  routerSwapPayload,
} from './helpers/events'

const FACTORY = acct(0xf1)
const ROUTER = acct(0xa1)
const PAIR_AB = acct(0xb1)
const PAIR_BC = acct(0xb2)
const TOKEN_A = acct(0x11)
const TOKEN_B = acct(0x22)
const TOKEN_C = acct(0x33)
const USER = acct(0x44)
const OTHER_USER = acct(0x55)
const FOREIGN = acct(0xee)
const DAY = '2026-11-01'

const n = (v: number) => BigInt(v)

async function registerPair(pair: string, token0: string, token1: string, index = 1) {
  await handlePairCreated(
    makeContractEvent({
      contract: FACTORY,
      label: 'FactoryContract::PairCreated',
      payload: pairCreatedPayload({ token0, token1, pair, length: n(index) }),
    }),
  )
}

const routerSwap = (o: {
  amountIn: number
  amountOut: number
  path: string[]
  sender?: string
  contract?: string
}) =>
  handleRouterSwap(
    makeContractEvent({
      contract: o.contract ?? ROUTER,
      label: 'RouterContract::Swap',
      payload: routerSwapPayload({
        sender: o.sender ?? USER,
        amountIn: n(o.amountIn),
        amountOut: n(o.amountOut),
        path: o.path,
        to: o.sender ?? USER,
      }),
    }),
  )

const pairSwap = (o: {
  pair: string
  sender: string
  amount0In?: number
  amount1In?: number
  amount0Out?: number
  amount1Out?: number
}) =>
  handlePairSwap(
    makeContractEvent({
      contract: o.pair,
      label: 'PairContract::Swap',
      payload: pairSwapPayload({
        sender: o.sender,
        to: o.sender,
        amount0In: n(o.amount0In ?? 0),
        amount1In: n(o.amount1In ?? 0),
        amount0Out: n(o.amount0Out ?? 0),
        amount1Out: n(o.amount1Out ?? 0),
      }),
    }),
  )

beforeEach(() => {
  resetStore()
  setAllowlistForTesting(`factory=${FACTORY};router=${ROUTER}`)
})

describe('pair registry (handlePairCreated)', () => {
  it('registers a pair announced by the allowlisted factory', async () => {
    await registerPair(PAIR_AB, TOKEN_A, TOKEN_B, 7)
    const pair = rowOf('Pair', PAIR_AB)
    expect(pair).toMatchObject({
      id: PAIR_AB,
      factoryAddress: FACTORY,
      token0: TOKEN_A,
      token1: TOKEN_B,
      pairIndex: n(7),
      createdAtBlock: n(100),
    })
  })

  it('ignores PairCreated from any other contract', async () => {
    await handlePairCreated(
      makeContractEvent({
        contract: FOREIGN,
        label: 'FactoryContract::PairCreated',
        payload: pairCreatedPayload({ token0: TOKEN_A, token1: TOKEN_B, pair: PAIR_AB, length: n(1) }),
      }),
    )
    expect(rowsOf('Pair')).toHaveLength(0)
    expect(rejectionStats()).toEqual({ 'factory:FactoryContract::PairCreated': 1 })
  })

  it('never rewrites an already registered pair', async () => {
    await registerPair(PAIR_AB, TOKEN_A, TOKEN_B, 1)
    await registerPair(PAIR_AB, TOKEN_A, TOKEN_C, 2)
    expect(rowsOf('Pair')).toHaveLength(1)
    expect(rowOf('Pair', PAIR_AB)?.token1).toBe(TOKEN_B)
  })

  it('does not let the factory hand the pair role to another configured contract', async () => {
    await registerPair(ROUTER, TOKEN_A, TOKEN_B)
    expect(rowsOf('Pair')).toHaveLength(0)
  })
})

describe('router swaps', () => {
  it('records a swap from the allowlisted router and keeps raw amounts per token', async () => {
    await routerSwap({ amountIn: 100, amountOut: 90, path: [TOKEN_A, TOKEN_B] })

    expect(rowsOf('SwapEvent')).toHaveLength(1)
    expect(rowsOf('SwapEvent')[0]).toMatchObject({
      contractKind: 'router',
      trader: USER,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      amountIn: n(100),
      amountOut: n(90),
    })
    expect(rowOf('WalletSummary', USER)?.totalSwapCount).toBe(1)
    expect(rowOf('WalletTokenStats', `${USER}_${TOKEN_A}`)).toMatchObject({
      swapVolumeIn: n(100),
      swapVolumeOut: n(0),
    })
    expect(rowOf('WalletTokenStats', `${USER}_${TOKEN_B}`)).toMatchObject({
      swapVolumeIn: n(0),
      swapVolumeOut: n(90),
    })
    expect(rowOf('DailyProtocolStats', DAY)?.swapCount).toBe(n(1))
  })

  it('ignores a swap emitted by any contract other than the router', async () => {
    await routerSwap({ contract: FOREIGN, amountIn: 5, amountOut: 5, path: [TOKEN_A, TOKEN_B] })
    expect(rowsOf('SwapEvent')).toHaveLength(0)
    expect(rowsOf('WalletSummary')).toHaveLength(0)
    expect(rowsOf('DailyProtocolStats')).toHaveLength(0)
    expect(rejectionStats()).toEqual({ 'router:RouterContract::Swap': 1 })
  })

  it('ignores everything when no router is configured (fail closed)', async () => {
    setAllowlistForTesting(undefined)
    await routerSwap({ amountIn: 5, amountOut: 5, path: [TOKEN_A, TOKEN_B] })
    expect(rowsOf('SwapEvent')).toHaveLength(0)
  })

  it('never adds raw amounts of different tokens together', async () => {
    await routerSwap({ amountIn: 100, amountOut: 90, path: [TOKEN_A, TOKEN_B] })
    await routerSwap({ amountIn: 7, amountOut: 3, path: [TOKEN_C, TOKEN_A] })

    const wallet = rowOf('WalletSummary', USER)!
    expect(wallet.totalSwapCount).toBe(2)
    expect(wallet.totalSwapVolumeIn ?? null).toBeNull()
    expect(wallet.totalSwapVolumeOut ?? null).toBeNull()
    expect(rowOf('DailyProtocolStats', DAY)?.swapVolumeUsd ?? null).toBeNull()

    // token A: 100 swapped in, 3 swapped out; amounts stay in their own rows
    expect(rowOf('DailyTokenStats', `${DAY}_${TOKEN_A}`)).toMatchObject({
      swapVolumeIn: n(100),
      swapVolumeOut: n(3),
      swapCount: n(1),
    })
    expect(rowOf('DailyTokenStats', `${DAY}_${TOKEN_B}`)).toMatchObject({ swapVolumeOut: n(90) })
    expect(rowOf('DailyTokenStats', `${DAY}_${TOKEN_C}`)).toMatchObject({ swapVolumeIn: n(7) })
    expect(rowOf('DailyTokenStats', `${DAY}_${TOKEN_A}`)?.volumeUsd ?? null).toBeNull()
  })

  it('uses the same pair symbol for both directions', async () => {
    await routerSwap({ amountIn: 1, amountOut: 1, path: [TOKEN_A, TOKEN_B] })
    await routerSwap({ amountIn: 1, amountOut: 1, path: [TOKEN_B, TOKEN_A] })
    const symbols = new Set(rowsOf('SwapEvent').map((r) => r.pairSymbol))
    expect(symbols.size).toBe(1)
  })

  it('does not index a truncated payload', async () => {
    await handleRouterSwap(
      makeContractEvent({
        contract: ROUTER,
        label: 'RouterContract::Swap',
        payload: routerSwapPayload({
          sender: USER, amountIn: n(1), amountOut: n(1), path: [TOKEN_A, TOKEN_B], to: USER,
        }).slice(0, 60),
      }),
    )
    expect(rowsOf('SwapEvent')).toHaveLength(0)
  })
})

describe('pair swaps', () => {
  beforeEach(async () => {
    await registerPair(PAIR_AB, TOKEN_A, TOKEN_B, 1)
    await registerPair(PAIR_BC, TOKEN_B, TOKEN_C, 2)
  })

  it('ignores swaps from a pair the factory never announced', async () => {
    await pairSwap({ pair: acct(0xcc), sender: USER, amount0In: 5, amount1Out: 4 })
    expect(rowsOf('SwapEvent')).toHaveLength(0)
    expect(rowsOf('PairStats')).toHaveLength(0)
  })

  it('counts a routed swap once: the router event counts, the hop only feeds pair stats', async () => {
    // one routed swap A -> B -> C = router event + one Swap event per hop
    await routerSwap({ amountIn: 100, amountOut: 80, path: [TOKEN_A, TOKEN_B, TOKEN_C] })
    await pairSwap({ pair: PAIR_AB, sender: ROUTER, amount0In: 100, amount1Out: 90 })
    await pairSwap({ pair: PAIR_BC, sender: ROUTER, amount0In: 90, amount1Out: 80 })

    expect(rowsOf('SwapEvent')).toHaveLength(1)
    expect(rowOf('WalletSummary', USER)?.totalSwapCount).toBe(1)
    expect(rowOf('WalletSummary', ROUTER)).toBeUndefined()
    expect(rowOf('DailyProtocolStats', DAY)?.swapCount).toBe(n(1))
    // user-level token volume only reflects the endpoints
    expect(rowOf('DailyTokenStats', `${DAY}_${TOKEN_B}`)).toBeUndefined()

    // pair level: each hop counted once on its own pair
    expect(rowOf('PairStats', PAIR_AB)).toMatchObject({
      swapCount: n(1), volumeToken0: n(100), volumeToken1: n(90),
    })
    expect(rowOf('PairStats', PAIR_BC)).toMatchObject({
      swapCount: n(1), volumeToken0: n(90), volumeToken1: n(80),
    })
  })

  it('counts a direct pair swap once, attributed to its sender, with tokens by direction', async () => {
    await pairSwap({ pair: PAIR_AB, sender: OTHER_USER, amount1In: 40, amount0Out: 30 })

    expect(rowsOf('SwapEvent')).toHaveLength(1)
    expect(rowsOf('SwapEvent')[0]).toMatchObject({
      contractKind: 'pair',
      trader: OTHER_USER,
      tokenIn: TOKEN_B,
      tokenOut: TOKEN_A,
      amountIn: n(40),
      amountOut: n(30),
    })
    expect(rowOf('WalletSummary', OTHER_USER)?.totalSwapCount).toBe(1)
    expect(rowOf('DailyProtocolStats', DAY)?.swapCount).toBe(n(1))
    expect(rowOf('WalletTokenStats', `${OTHER_USER}_${TOKEN_B}`)).toMatchObject({ swapVolumeIn: n(40) })
    expect(rowOf('WalletTokenStats', `${OTHER_USER}_${TOKEN_A}`)).toMatchObject({ swapVolumeOut: n(30) })
  })

  it('shares one PairStats row between A->B and B->A swaps without mixing token axes', async () => {
    await pairSwap({ pair: PAIR_AB, sender: USER, amount0In: 10, amount1Out: 9 })
    await pairSwap({ pair: PAIR_AB, sender: USER, amount1In: 4, amount0Out: 5 })

    expect(rowsOf('PairStats')).toHaveLength(1)
    expect(rowOf('PairStats', PAIR_AB)).toMatchObject({
      pairAddress: PAIR_AB,
      token0: TOKEN_A,
      token1: TOKEN_B,
      swapCount: n(2),
      volumeToken0: n(15), // 10 in + 5 out, all token A
      volumeToken1: n(13), // 9 out + 4 in, all token B
    })
  })

  it('does not index a truncated payload', async () => {
    await handlePairSwap(
      makeContractEvent({
        contract: PAIR_AB,
        label: 'PairContract::Swap',
        payload: pairSwapPayload({ sender: USER, to: USER, amount0In: n(1), amount1Out: n(1) }).slice(0, 50),
      }),
    )
    expect(rowsOf('SwapEvent')).toHaveLength(0)
    expect(rowsOf('PairStats')).toHaveLength(0)
  })
})

describe('router liquidity', () => {
  const liquidity = (contract: string, label: string, handler: typeof handleRouterLiquidityAdded) =>
    handler(
      makeContractEvent({
        contract,
        label,
        payload: routerLiquidityPayload({
          tokenA: TOKEN_B, tokenB: TOKEN_A, amountA: n(50), amountB: n(20), liquidity: n(30), to: USER,
        }),
      }),
    )

  beforeEach(async () => {
    await registerPair(PAIR_AB, TOKEN_A, TOKEN_B)
  })

  it('keeps liquidity per token and updates the registered pair regardless of token order', async () => {
    await liquidity(ROUTER, 'RouterContract::LiquidityAdded', handleRouterLiquidityAdded)
    await liquidity(ROUTER, 'RouterContract::LiquidityRemoved', handleRouterLiquidityRemoved)

    expect(rowsOf('LiquidityEvent').map((r) => r.kind)).toEqual(['ADD', 'REMOVE'])
    expect(rowOf('WalletTokenStats', `${USER}_${TOKEN_B}`)).toMatchObject({
      liquidityAdded: n(50), liquidityRemoved: n(50),
    })
    expect(rowOf('WalletTokenStats', `${USER}_${TOKEN_A}`)).toMatchObject({
      liquidityAdded: n(20), liquidityRemoved: n(20),
    })
    const wallet = rowOf('WalletSummary', USER)!
    expect(wallet.totalLiquidityAdded ?? null).toBeNull()
    expect(wallet.totalLiquidityRemoved ?? null).toBeNull()
    expect(rowOf('PairStats', PAIR_AB)).toMatchObject({ liquidityAddCount: n(1), liquidityRemoveCount: n(1) })
    expect(rowOf('DailyProtocolStats', DAY)?.liquidityEvents).toBe(n(2))
  })

  it('ignores liquidity events from any other contract', async () => {
    await liquidity(FOREIGN, 'RouterContract::LiquidityAdded', handleRouterLiquidityAdded)
    await liquidity(FOREIGN, 'RouterContract::LiquidityRemoved', handleRouterLiquidityRemoved)
    expect(rowsOf('LiquidityEvent')).toHaveLength(0)
    expect(rowsOf('WalletTokenStats')).toHaveLength(0)
  })
})

describe('hashed event labels', () => {
  it('registers nothing for a hashed topic that is not the factory label', async () => {
    await handlePairCreated(
      makeContractEvent({
        contract: FACTORY,
        label: 'SomeOtherLabelThatIsLongerThanThirtyTwoBytes',
        payload: pairCreatedPayload({ token0: TOKEN_A, token1: TOKEN_B, pair: PAIR_AB, length: n(1) }),
      }),
    )
    expect(rowsOf('Pair')).toHaveLength(0)
  })
})
