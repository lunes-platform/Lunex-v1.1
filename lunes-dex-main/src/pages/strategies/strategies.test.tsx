// A vault address typed by a strategy owner is shown as reported, not as a
// verified on-chain vault, and is never offered as a one-click copy target.
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const VAULT = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty'
const m = vi.hoisted(() => ({
  vault: undefined as string | undefined,
  leader: undefined as unknown,
  flags: {} as Record<string, boolean>
}))
vi.mock('../../config/featureFlags', async importOriginal => {
  const real = await importOriginal<typeof import('../../config/featureFlags')>()
  return {
    ...real,
    get FEATURE_FLAGS() {
      return { ...real.FEATURE_FLAGS, ...m.flags }
    }
  }
})
vi.mock('../../services/strategyService', () => ({
  default: {
    getStrategy: async () => ({
      id: 's1',
      agentId: 'a1',
      name: 'Alpha',
      strategyType: 'CUSTOM',
      riskLevel: 'LOW',
      status: 'ACTIVE',
      isPublic: true,
      roi30d: 0.1,
      roi7d: 0,
      roi1d: 0,
      sharpeRatio: 1,
      maxDrawdown: 0.1,
      winRate: 0.5,
      totalTrades: 3,
      followersCount: 0,
      totalVolume: 10,
      vaultEquity: 10,
      createdAt: '2026-01-01T00:00:00Z',
      vaultAddress: m.vault,
      leader: m.leader
    }),
    getPerformanceHistory: async () => [],
    getFollowedStrategies: async () => []
  }
}))
vi.mock('../../context/SDKContext', () => ({
  useSDK: () => ({ walletAddress: null, signMessage: vi.fn() })
}))
vi.mock('../../hooks/useReadSession', () => ({
  useReadSession: () => ({ hasSession: false })
}))
vi.mock('components/feedback/ToastProvider', () => ({
  useToast: () => ({ toast: vi.fn() })
}))
vi.mock('components/ui/AnimatedNumber', () => ({
  AnimatedNumber: ({ text }: { text: string }) => <>{text}</>
}))
vi.mock('recharts', () => {
  const Nop = () => null
  return {
    Area: Nop,
    AreaChart: Nop,
    CartesianGrid: Nop,
    ResponsiveContainer: Nop,
    Tooltip: Nop,
    XAxis: Nop,
    YAxis: Nop
  }
})

import StrategyDetail from './Detail'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  m.flags = {}
  m.leader = undefined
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
      <MemoryRouter initialEntries={['/strategies/s1']}>
        <Routes>
          <Route path="/strategies/:id" element={<StrategyDetail />} />
        </Routes>
      </MemoryRouter>
    )
  )
const text = () => container.textContent ?? ''

describe('strategy detail vault card', () => {
  it('labels an owner-supplied address as reported and unverified', async () => {
    m.vault = VAULT
    await render()
    expect(text()).not.toMatch(/On-chain vault/i)
    expect(text()).not.toMatch(/Vault contract/i)
    expect(text()).toMatch(/reported by the strategy owner/i)
    expect(text()).toMatch(/not verified/i)
  })

  it('does not offer a copy button for the unverified address', async () => {
    m.vault = VAULT
    await render()
    expect(container.querySelector('[aria-label="Copy vault address"]')).toBeNull()
  })

  it('still shows the address for reference', async () => {
    m.vault = VAULT
    await render()
    expect(text()).toContain(VAULT.slice(0, 6))
  })

  it('says nothing is reported when there is no address', async () => {
    m.vault = undefined
    await render()
    expect(text()).toMatch(/None reported/i)
  })
})

describe('strategy detail leader profile link', () => {
  const leader = { id: 'l1', name: 'Lead', username: 'lead', isAi: false, isVerified: false }
  it('is shown while COPYTRADE is on', async () => {
    m.leader = leader
    await render()
    expect(text()).toMatch(/View profile/)
  })
  it('is hidden when COPYTRADE is off (the profile page is not registered)', async () => {
    m.leader = leader
    m.flags = { COPYTRADE: false }
    await render()
    expect(text()).not.toMatch(/View profile/)
  })
})
