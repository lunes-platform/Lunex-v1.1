// Staking screen honesty: no promised APR, no unbacked claims, the claim
// result reports what the chain actually paid.
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const FAR = Date.now() + 90 * 24 * 3600 * 1000
const m = vi.hoisted(() => {
  const info = (pending: string, pool: string | null) => ({
    totalStaked: '1000000000000',
    userStaked: '100000000000',
    pendingRewards: pending,
    apr: '8',
    lockPeriod: 31,
    rewardsPool: pool,
    position: {
      amount: '100000000000',
      startTime: 1,
      durationMs: 31 * 86400000,
      unlockAt: 4102444800000,
      lastClaim: 1,
      active: true,
      tier: 'Silver',
      earlyAdopterTier: 'None',
      governanceParticipation: 0
    }
  })
  return {
    info,
    infos: [] as any[],
    run: vi.fn(),
    flags: { GOVERNANCE: true } as Record<string, boolean>,
    claimStakingRewards: vi.fn(async () => true),
    getStakingUserInfo: vi.fn()
  }
})
void FAR

vi.mock('../../config/contracts', () => ({
  CONTRACTS: { STAKING: 'x'.repeat(48) }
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
const sdk = {
  walletAddress: 'addr1',
  isConnected: true,
  getNativeBalance: async () => '100000000000',
  formatAmount: (raw: string, d: number) => String(Number(raw) / 10 ** d),
  parseAmount: (v: string, d: number) => String(Math.round(Number(v) * 10 ** d)),
  stake: vi.fn(),
  unstake: vi.fn(),
  claimStakingRewards: (...a: unknown[]) => (m.claimStakingRewards as any)(...a),
  getStakingUserInfo: (...a: unknown[]) => (m.getStakingUserInfo as any)(...a)
}
vi.mock('../../context/SDKContext', () => ({ useSDK: () => sdk }))
const tx = { run: (cfg: unknown) => m.run(cfg) }
vi.mock('../../context/TxContext', () => ({ useTx: () => tx }))
vi.mock('components/ui/AnimatedNumber', () => ({
  AnimatedNumber: ({ text }: { text: string }) => <>{text}</>,
  default: ({ text }: { text: string }) => <>{text}</>
}))
vi.mock('pages/header/modals/wallets', () => ({ requestWalletConnect: vi.fn() }))

import Staking from './index'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  m.run.mockClear()
  m.claimStakingRewards.mockClear()
  m.getStakingUserInfo.mockReset()
  m.flags = { GOVERNANCE: true }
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
        <Staking />
      </MemoryRouter>
    )
  )
const text = () => container.textContent ?? ''
const clickClaim = async () => {
  const btn = [...container.querySelectorAll('button')].find(
    b => b.textContent === 'Claim'
  )!
  expect(btn).toBeTruthy()
  await act(async () => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

describe('staking page does not promise unbacked yield', () => {
  beforeEach(async () => {
    m.getStakingUserInfo.mockResolvedValue(m.info('500000000', '0'))
    await render()
  })

  it('shows no APR range and no per-duration percentage', () => {
    expect(text()).not.toMatch(/APR/)
    for (const pct of ['8%', '10%', '12%', '15%', '8–15%'])
      expect(text()).not.toContain(pct)
  })

  it('does not call the stake a voting power', () => {
    expect(text()).not.toMatch(/voting power/i)
    expect(text()).toMatch(/one vote/i)
  })

  it('shows the funded rewards pool instead of a rate', () => {
    expect(text()).toMatch(/Rewards pool/)
  })

  it('unstake estimate is a lower bound that respects the pool', async () => {
    const tab = [...container.querySelectorAll('[role="tab"]')].find(
      t => t.textContent === 'Unstake'
    )!
    await act(async () => {
      tab.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // staked 1000, penalty 50, rewards 5 but pool 0 => at least 950, not 955
    expect(text()).toMatch(/at least/i)
    expect(text()).toContain('950 LUNES')
    expect(text()).not.toContain('955 LUNES')
  })
})

describe('claim reports what was paid', () => {
  it('does not put the requested amount in the claim summary', async () => {
    m.getStakingUserInfo.mockResolvedValue(m.info('500000000', '0'))
    await render()
    await clickClaim()
    const cfg = m.run.mock.calls[0][0]
    expect(`${cfg.summary} ${cfg.actTitle} ${cfg.successTitle}`).not.toMatch(
      /\b5(\.\d+)? LUNES/
    )
  })

  it('after finalization the success text shows the amount paid', async () => {
    m.getStakingUserInfo.mockResolvedValue(m.info('500000000', '200000000'))
    await render()
    await clickClaim()
    const cfg = m.run.mock.calls[0][0]
    // fresh read before the claim, then the read after it
    m.getStakingUserInfo
      .mockResolvedValueOnce(m.info('500000000', '200000000'))
      .mockResolvedValueOnce(m.info('300000000', '0'))
    const advance = vi.fn()
    await cfg.steps[0].run({ advance })
    expect(m.claimStakingRewards).toHaveBeenCalled()
    expect(cfg.successTitle).toBe('Rewards claimed')
    expect(cfg.summary).toContain('2 LUNES')
  })

  it('a claim that moved nothing is reported as nothing paid', async () => {
    m.getStakingUserInfo.mockResolvedValue(m.info('500000000', '0'))
    await render()
    await clickClaim()
    const cfg = m.run.mock.calls[0][0]
    m.getStakingUserInfo
      .mockResolvedValueOnce(m.info('500000000', '0'))
      .mockResolvedValueOnce(m.info('500000000', '0'))
    await cfg.steps[0].run({ advance: vi.fn() })
    expect(cfg.successTitle).toBe('Nothing was paid out')
    expect(cfg.summary).toMatch(/stay owed/i)
  })
})

describe('governance link follows the GOVERNANCE flag', () => {
  it('is shown when enabled', async () => {
    m.getStakingUserInfo.mockResolvedValue(m.info('0', '0'))
    await render()
    expect(text()).toMatch(/governance/i)
  })
  it('disappears when GOVERNANCE is off', async () => {
    m.flags = { GOVERNANCE: false }
    m.getStakingUserInfo.mockResolvedValue(m.info('0', '0'))
    await render()
    expect(text()).not.toMatch(/governance/i)
  })
})
