// Pools list: figures without a reliable source are an em dash with an
// explanation, never $0 / 0.0%.
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ pools: [] as any[], positions: {} as any }))
vi.mock('../../hooks/usePools', () => ({
  usePools: () => ({
    pools: mocks.pools,
    isLoading: false,
    positions: mocks.positions,
    positionsLoading: false
  })
}))
vi.mock('../../context/SDKContext', () => ({
  useSDK: () => ({ walletAddress: mocks.positions.wallet ?? null })
}))
vi.mock('../../hooks/useMediaQuery', () => ({ useIsMobile: () => false }))
vi.mock('../../components/TokenIcon', () => ({ default: () => null }))
vi.mock('../header/modals/wallets', () => ({ openWalletModal: vi.fn() }))

import Pools from './index'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const pool = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  pairAddress: `pair${id}`,
  token0: { address: 'a', symbol: 'AAA', name: 'A', decimals: 8, icon: '' },
  token1: { address: 'b', symbol: 'BBB', name: 'B', decimals: 8, icon: '' },
  reserve0: '1',
  reserve1: '1',
  totalSupply: '1',
  fee: '0.5%',
  liquidity: 0,
  tvlUsd: null,
  volume24h: null,
  fees24h: null,
  apr: null,
  verified: true,
  ...over
})

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  mocks.positions = {}
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})
const render = async () =>
  act(async () =>
    root.render(
      <MemoryRouter>
        <Pools />
      </MemoryRouter>
    )
  )
const text = () => container.textContent ?? ''

describe('pools page honesty', () => {
  it('renders volume, APR and an unpriced TVL as an em dash, never $0 or 0.0%', async () => {
    mocks.pools = [pool('1')]
    await render()
    expect(text()).not.toContain('$0.00')
    expect(text()).not.toContain('0.0%')
    expect(text()).toContain('—')
    // explanation, not a bare dash
    const titles = Array.from(container.querySelectorAll('[title]')).map(e =>
      e.getAttribute('title')
    )
    expect(titles.join(' ')).toMatch(/volume/i)
    expect(titles.join(' ')).toMatch(/APR/)
  })

  it('totals only the pools with a USD price and says how many are excluded', async () => {
    mocks.pools = [
      pool('1', { tvlUsd: 1500, liquidity: 1500 }),
      pool('2', { tvlUsd: null })
    ]
    await render()
    expect(text()).toContain('$1.5K')
    const titles = Array.from(container.querySelectorAll('[title]')).map(e =>
      e.getAttribute('title')
    )
    expect(titles.join(' ')).toMatch(/excludes 1 pool/i)
  })

  it('shows real figures when they exist', async () => {
    mocks.pools = [
      pool('1', {
        tvlUsd: 2000,
        liquidity: 2000,
        volume24h: 500,
        fees24h: 1.5,
        apr: 12.34
      })
    ]
    await render()
    expect(text()).toContain('12.3%')
    expect(text()).toContain('$500.00')
  })

  it('marks pools with an unlisted token', async () => {
    mocks.pools = [pool('1', { verified: false })]
    await render()
    expect(text()).toMatch(/unlisted token/i)
  })

  it('does not count an unpriced position as $0', async () => {
    mocks.positions = {
      wallet: 'bob',
      pair1: {
        pairAddress: 'pair1',
        lpBalance: '10',
        share: 5,
        valueUsd: null
      }
    }
    mocks.pools = [pool('1')]
    await render()
    expect(text()).not.toContain('Your position · $0')
  })
})
