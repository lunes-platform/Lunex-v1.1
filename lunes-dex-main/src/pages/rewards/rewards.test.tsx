// Rewards screen: only boosts the staking contract applies, and claim
// results that report what was actually paid.
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => {
  const info = (pending: string, staked = '2500000000000') => ({
    userStaked: staked,
    pendingRewards: pending
  })
  return {
    info,
    run: vi.fn(),
    claimStakingRewards: vi.fn(async () => true),
    getStakingUserInfo: vi.fn(),
    getPendingRewards: vi.fn(),
    claimTradingRewards: vi.fn(),
    flags: {} as Record<string, boolean>
  }
})
vi.mock('../../config/featureFlags', async importOriginal => {
  const real = await importOriginal<typeof import('../../config/featureFlags')>()
  return {
    ...real,
    get FEATURE_FLAGS() {
      return { ...real.FEATURE_FLAGS, ...m.flags }
    }
  }
})
const sdk = {
  walletAddress: 'addr1',
  isConnected: true,
  signMessage: vi.fn(),
  claimStakingRewards: (...a: unknown[]) => (m.claimStakingRewards as any)(...a),
  getStakingUserInfo: (...a: unknown[]) => (m.getStakingUserInfo as any)(...a),
  formatAmount: (raw: string, d: number) => String(Number(raw) / 10 ** d)
}
vi.mock('../../context/SDKContext', () => ({ useSDK: () => sdk }))
const tx = { run: (cfg: unknown) => m.run(cfg) }
vi.mock('../../context/TxContext', () => ({ useTx: () => tx }))
vi.mock('../../hooks/useReadSession', () => ({
  useReadSession: () => ({ hasSession: true, signingIn: false, signIn: vi.fn() })
}))
vi.mock('../../services/rewardsService', () => ({
  default: {
    getPendingRewards: (...a: unknown[]) => (m.getPendingRewards as any)(...a),
    claimTradingRewards: (...a: unknown[]) =>
      (m.claimTradingRewards as any)(...a),
    getRankings: async () => ({ leaders: [], traders: [] })
  }
}))
vi.mock('../../components/ui/AnimatedNumber', () => ({
  AnimatedNumber: ({ text, value, format }: any) => (
    <>{text ?? format(value)}</>
  )
}))
vi.mock('pages/header/modals/wallets', () => ({ requestWalletConnect: vi.fn() }))

import Rewards from './index'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
const mount = async () => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => root.render(<Rewards />))
}
beforeEach(async () => {
  m.flags = {}
  m.run.mockClear()
  m.getStakingUserInfo.mockReset()
  m.getStakingUserInfo.mockResolvedValue(m.info('500000000'))
  m.getPendingRewards.mockResolvedValue({
    total: 3,
    leaderRewards: 1,
    traderRewards: 2
  })
  await mount()
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})
const text = () => container.textContent ?? ''
const claimButtons = () =>
  [...container.querySelectorAll('button')].filter(b => b.textContent === 'Claim')
const click = (el: Element) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })

describe('rewards page multipliers', () => {
  it('does not show the 1.5x / 2x / 3x tier boosts', () => {
    expect(text()).not.toMatch(/1\.5\s*[×x]/)
    expect(text()).not.toMatch(/(?<![\d.])2\s*[×x]/)
    expect(text()).not.toMatch(/(?<![\d.])3\s*[×x]/)
    expect(text()).not.toMatch(/tier boost/i)
    expect(text()).not.toMatch(/multiplies the rewards/i)
  })

  it('shows the stake-size multipliers the staking contract applies', () => {
    expect(text()).toContain('×1.1')
    expect(text()).toContain('×1.2')
    expect(text()).toContain('×1.3')
    // 25,000 LUNES staked => second step (x1.1 from 10k, x1.2 from 50k)
    expect(text()).toMatch(/×1\.1/)
  })

  it('says trading rewards are not multiplied by the stake', () => {
    expect(text()).toMatch(/trading rewards[^.]*not multiplied/i)
  })
})

describe('rewards page claims', () => {
  it('staking claim summary does not state the requested amount', async () => {
    await click(claimButtons()[0])
    const cfg = m.run.mock.calls[0][0]
    expect(`${cfg.summary} ${cfg.actTitle} ${cfg.successTitle}`).not.toMatch(
      /\b5 LUNES/
    )
  })

  it('staking claim reports the amount the chain paid', async () => {
    await click(claimButtons()[0])
    const cfg = m.run.mock.calls[0][0]
    m.getStakingUserInfo
      .mockResolvedValueOnce(m.info('500000000'))
      .mockResolvedValueOnce(m.info('400000000'))
    await cfg.steps[0].run({ advance: vi.fn() })
    expect(cfg.successTitle).toBe('Rewards claimed')
    expect(cfg.summary).toContain('1 LUNES')
  })

  it('trading claim reports the total the backend paid, not the pending figure', async () => {
    await click(claimButtons()[1])
    const cfg = m.run.mock.calls[0][0]
    expect(`${cfg.summary} ${cfg.actTitle}`).not.toMatch(/\b3 LUNES/)
    m.claimTradingRewards.mockResolvedValue({ claimed: true, totalAmount: 1.25 })
    await cfg.steps[0].run({ advance: vi.fn() })
    expect(cfg.summary).toContain('1.25 LUNES')
    // The claim only marks the entries as claimed; it does not move funds.
    expect(`${cfg.summary} ${cfg.actTitle} ${cfg.successTitle}`).not.toMatch(
      /received|paid/i
    )
    expect(cfg.summary).toMatch(/marked .* as claimed/i)
    expect(cfg.summary).toMatch(/separately/i)
  })

  it('trading claim without a reported amount does not invent one', async () => {
    await click(claimButtons()[1])
    const cfg = m.run.mock.calls[0][0]
    m.claimTradingRewards.mockResolvedValue({ claimed: true })
    await cfg.steps[0].run({ advance: vi.fn() })
    expect(cfg.summary).not.toMatch(/\d/)
  })
})

describe('rewards page and a disabled STAKING mode', () => {
  it('makes no staking read and shows no staking card or stake-size ladder', async () => {
    act(() => root.unmount())
    container.remove()
    m.flags = { STAKING: false }
    m.getStakingUserInfo.mockClear()
    await mount()
    expect(m.getStakingUserInfo).not.toHaveBeenCalled()
    expect(text()).not.toMatch(/Staking rewards/)
    expect(text()).not.toMatch(/stake-size/i)
    expect(text()).toMatch(/Trading rewards/)
  })
})
