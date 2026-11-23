// usePools reports only what it can prove: no volume/APR without a source,
// TVL priced through curated token addresses (never self-declared symbols),
// token precision read on-chain.
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { derivePricesByAddress, usePools } from './usePools'

type FakePair = {
  addr: string
  t0: string
  t1: string
  r0: string
  r1: string
}
const mocks = vi.hoisted(() => ({
  pairs: [] as FakePair[],
  info: {} as Record<string, { symbol: string; name: string; decimals: number }>
}))
vi.mock('../context/SDKContext', () => ({
  useSDK: () => ({ walletAddress: null })
}))
vi.mock('../config/contracts', () => ({
  CONTRACTS: { FACTORY: 'factory', ROUTER: 'router', WNATIVE: 'wl' },
  TOKENS: { WLUNES: 'wl', LUSDT: 'usd', LBTC: 'btc' },
  NETWORK: { name: 'testnet' }
}))
vi.mock('../services/contractService', () => ({
  contractService: {
    getIsConnected: () => true,
    setContracts: vi.fn(),
    allPairsLength: async () => mocks.pairs.length,
    allPairs: async (i: number) => mocks.pairs[i].addr,
    getReserves: async (a: string) => {
      const p = mocks.pairs.find(x => x.addr === a)!
      return { reserve0: p.r0, reserve1: p.r1 }
    },
    getPairToken0: async (a: string) => mocks.pairs.find(x => x.addr === a)!.t0,
    getPairToken1: async (a: string) => mocks.pairs.find(x => x.addr === a)!.t1,
    getPairTotalSupply: async () => '1000000',
    getTokenInfo: async (address: string) => mocks.info[address] ?? null
  }
}))
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement
let state: ReturnType<typeof usePools>
function Consumer() {
  state = usePools()
  return null
}
async function load() {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root.render(<Consumer />))
}
const poolOf = (addr: string) => state.pools.find(p => p.pairAddress === addr)!

beforeEach(() => {
  mocks.info = {
    wl: { symbol: 'WLUNES', name: 'Wrapped', decimals: 8 },
    usd: { symbol: 'LUSDT', name: 'USD', decimals: 6 },
    btc: { symbol: 'LBTC', name: 'BTC', decimals: 8 },
    fake: { symbol: 'LUSDT', name: 'Fake USD', decimals: 6 },
    other: { symbol: 'OTHER', name: 'Other', decimals: 8 }
  }
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [{ symbol: 'WLUNES/LUSDT', volume24h: 1000 }]
    })
  )
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

it('has no volume, fees or APR without a reliable source (never 0) and does not query the spot pair list', async () => {
  mocks.pairs = [
    { addr: 'p1', t0: 'wl', t1: 'usd', r0: '10000000000', r1: '300000000' }
  ]
  await load()
  const p = poolOf('p1')
  expect(p.volume24h).toBeNull()
  expect(p.fees24h).toBeNull()
  expect(p.apr).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
})

it('prices TVL through the USD token and reads its precision on-chain', async () => {
  // 100 WLUNES (8 dec) vs 300 LUSDT (6 dec) -> TVL 600
  mocks.pairs = [
    { addr: 'p1', t0: 'wl', t1: 'usd', r0: '10000000000', r1: '300000000' }
  ]
  await load()
  expect(poolOf('p1').tvlUsd).toBe(600)
  expect(poolOf('p1').liquidity).toBe(600)
})

it('uses the on-chain decimals of the USD token, not an assumed 6', async () => {
  mocks.info.usd = { symbol: 'LUSDT', name: 'USD', decimals: 8 }
  mocks.pairs = [
    { addr: 'p1', t0: 'wl', t1: 'usd', r0: '10000000000', r1: '30000000000' }
  ]
  await load()
  expect(poolOf('p1').tvlUsd).toBe(600)
})

it('prices a pool without LUSDT through a priced curated token (two passes)', async () => {
  mocks.pairs = [
    // LBTC/WLUNES listed first: needs the WLUNES price from the next pool
    { addr: 'p2', t0: 'btc', t1: 'wl', r0: '100000000', r1: '5000000000000' },
    { addr: 'p1', t0: 'wl', t1: 'usd', r0: '10000000000', r1: '300000000' }
  ]
  await load()
  // WLUNES = 3 LUSDT; the WLUNES side holds 50 000 -> TVL = 2 * 150 000
  expect(poolOf('p2').tvlUsd).toBe(300000)
  expect(state.pricesByAddress.btc).toBeCloseTo(150000, 6)
})

it('shows no TVL (null, not 0) and an unverified flag for a pool without any priced side', async () => {
  mocks.pairs = [
    { addr: 'p3', t0: 'other', t1: 'btc', r0: '100000000', r1: '100000000' }
  ]
  await load()
  const p = poolOf('p3')
  expect(p.tvlUsd).toBeNull()
  expect(p.verified).toBe(false)
  expect(state.positions).toEqual({})
})

it('indexes USD prices by curated address: a token calling itself LUSDT cannot reprice WLUNES', async () => {
  mocks.pairs = [
    { addr: 'p1', t0: 'wl', t1: 'usd', r0: '10000000000', r1: '300000000' },
    // third-party pool: unlisted token with the symbol LUSDT
    { addr: 'px', t0: 'wl', t1: 'fake', r0: '10000000000', r1: '9000000000' }
  ]
  await load()
  expect(state.pricesByAddress.wl).toBe(3)
  expect(state.pricesByAddress.fake).toBeUndefined()
  expect(state.prices.WLUNES).toBe(3)
  expect(state.prices.LUSDT).toBe(1)
  expect(poolOf('px').verified).toBe(false)
  expect(poolOf('p1').verified).toBe(true)
})

it('derivePricesByAddress ignores pools with empty reserves', () => {
  const t = (address: string, decimals: number) => ({ address, decimals })
  const out = derivePricesByAddress(
    [
      {
        token0: t('wl', 8),
        token1: t('usd', 6),
        reserve0: '0',
        reserve1: '0'
      }
    ],
    new Set(['wl', 'usd']),
    'usd'
  )
  expect(out).toEqual({ usd: 1 })
})
