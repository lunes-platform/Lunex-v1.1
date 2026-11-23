// A disabled mode must not fire background requests from the account panel
// and must not show its earnings lines / referral link.
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveFeatureFlags } from '../../../config/featureFlags'

const m = vi.hoisted(() => ({
  flags: {} as Record<string, boolean>,
  getStakingUserInfo: vi.fn(async () => ({ userStaked: '0', pendingRewards: '0' })),
  readSessionFetch: vi.fn(async () => ({ dashboard: {} })),
  getPendingRewards: vi.fn(async () => ({ total: 0 })),
  // stable references: the panel effects depend on them
  pools: { pools: [], isLoading: false, getUserLiquidity: vi.fn() },
  sdk: { walletAddress: 'addr1', balance: '0', disconnectWallet: vi.fn() }
}))
vi.mock('../../../config/featureFlags', async importOriginal => {
  const real = await importOriginal<typeof import('../../../config/featureFlags')>()
  return {
    ...real,
    get FEATURE_FLAGS() {
      return m.flags
    }
  }
})
vi.mock('context/SDKContext', () => ({
  useSDK: () => ({ ...m.sdk, getStakingUserInfo: m.getStakingUserInfo })
}))
vi.mock('hooks/usePools', () => ({
  default: () => m.pools
}))
vi.mock('hooks/useReadSession', () => ({
  useReadSession: () => ({ hasSession: true })
}))
vi.mock('services/sessionService', () => ({
  hasReadSession: () => true,
  readSessionFetch: m.readSessionFetch
}))
vi.mock('services/rewardsService', () => ({
  default: { getPendingRewards: m.getPendingRewards }
}))
vi.mock('components/feedback/ToastProvider', () => ({
  useToast: () => ({ toast: vi.fn() })
}))

import AccountPanel from './AccountPanel'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  m.getStakingUserInfo.mockClear()
  m.readSessionFetch.mockClear()
  m.getPendingRewards.mockClear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})
const render = async (off: string[]) => {
  m.flags = resolveFeatureFlags(
    Object.fromEntries(off.map(x => [`REACT_APP_ENABLE_${x}`, 'false']))
  ) as Record<string, boolean>
  await act(async () =>
    root.render(
      <MemoryRouter>
        <AccountPanel onClose={() => undefined} />
      </MemoryRouter>
    )
  )
}
const text = () => container.textContent ?? ''

describe('AccountPanel and disabled modes', () => {
  it('queries staking, affiliates and rewards when all are on', async () => {
    await render([])
    expect(m.getStakingUserInfo).toHaveBeenCalled()
    expect(m.readSessionFetch).toHaveBeenCalled()
    expect(m.getPendingRewards).toHaveBeenCalled()
    expect(text()).toContain('Your referral link')
    expect(text()).toContain('Affiliate commissions')
  })

  it('fires no staking request when STAKING is off', async () => {
    await render(['STAKING'])
    expect(m.getStakingUserInfo).not.toHaveBeenCalled()
    expect(text()).not.toContain('Staking rewards')
  })

  it('fires no rewards request when REWARDS is off', async () => {
    await render(['REWARDS'])
    expect(m.getPendingRewards).not.toHaveBeenCalled()
    expect(text()).not.toContain('Trading rewards')
    expect(m.readSessionFetch).toHaveBeenCalled()
  })

  it('fires no affiliate request and hides the referral link when AFFILIATES is off', async () => {
    await render(['AFFILIATES'])
    expect(m.readSessionFetch).not.toHaveBeenCalled()
    expect(text()).not.toContain('Affiliate commissions')
    expect(text()).not.toContain('Your referral link')
    expect(m.getPendingRewards).toHaveBeenCalled()
  })

  it('drops the whole earnings section when all three are off', async () => {
    await render(['STAKING', 'REWARDS', 'AFFILIATES'])
    expect(text()).not.toContain('Earnings')
    expect(m.getStakingUserInfo).not.toHaveBeenCalled()
    expect(m.readSessionFetch).not.toHaveBeenCalled()
    expect(m.getPendingRewards).not.toHaveBeenCalled()
  })
})
