// Agent dashboard honesty: labels say what the buttons really do, the success
// rate is shown once as a percentage, volume carries no currency it does not
// have.
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  toast: vi.fn(),
  summary: {} as Record<string, number>,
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
vi.mock('components/feedback/ToastProvider', () => ({
  useToast: () => ({ toast: m.toast })
}))
vi.mock('../../context/SDKContext', () => ({
  useSDK: () => ({ walletAddress: 'wallet1' })
}))
vi.mock('components/ui/AnimatedNumber', () => ({
  AnimatedNumber: ({ text }: { text: string }) => <>{text}</>
}))
vi.mock('../strategies/CreateStrategyModal', () => ({ default: () => null }))
vi.mock('pages/header/modals/wallets', () => ({ requestWalletConnect: vi.fn() }))
vi.mock('../../services/strategyService', () => ({
  default: {
    listStrategies: async () => ({
      strategies: [
        {
          id: 's1',
          name: 'Alpha',
          status: 'ACTIVE',
          strategyType: 'CUSTOM',
          riskLevel: 'LOW',
          roi30d: 1,
          followersCount: 0
        }
      ]
    })
  }
}))

import AgentDashboard from './index'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
const patched: Array<{ url: string; body: string }> = []

beforeEach(() => {
  m.toast.mockClear()
  m.flags = {}
  patched.length = 0
  m.summary = {
    totalAttempts: 20,
    executed: 19,
    rejected: 1,
    successRate: 95,
    totalVolume: 12345.5
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const ok = (body: unknown) => ({ ok: true, json: async () => body })
      if (init?.method === 'PATCH') {
        patched.push({ url, body: String(init.body) })
        return ok({})
      }
      if (url.endsWith('/agents/me'))
        return ok({
          agent: {
            id: 'agent-1',
            agentType: 'ALGO_BOT',
            walletAddress: 'wallet1',
            stakingTier: 1,
            totalTrades: 10,
            totalVolume: 5000,
            roi: 1
          }
        })
      if (url.includes('/execution/daily-summary'))
        return ok({ summary: m.summary })
      return ok({ logs: [] })
    })
  )
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const text = () => container.textContent ?? ''
const load = async () => {
  await act(async () =>
    root.render(
      <MemoryRouter>
        <AgentDashboard />
      </MemoryRouter>
    )
  )
  const input = container.querySelector('input[type="password"]') as HTMLInputElement
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )!.set!
    set.call(input, 'lnx_test')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const btn = [...container.querySelectorAll('button')].find(
    b => b.textContent === 'Register'
  )!
  await act(async () => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}
const button = (label: RegExp) =>
  [...container.querySelectorAll('button')].find(b => label.test(b.textContent ?? ''))

describe('agent dashboard stats', () => {
  it('shows the success rate once as a percentage (backend already sends 0-100)', async () => {
    await load()
    expect(text()).toContain('95%')
    expect(text()).not.toContain('9500%')
  })

  it('shows an em dash for the success rate when there were no attempts', async () => {
    m.summary = { ...m.summary, totalAttempts: 0, executed: 0, rejected: 0, successRate: 0 }
    await load()
    expect(text()).not.toContain('Success rate0%')
    expect(text()).toMatch(/Success rate—/)
  })

  it('does not label token-unit volume as US dollars', async () => {
    await load()
    expect(text()).not.toMatch(/\$12/)
    expect(text()).toMatch(/Volume 24h/)
    expect(text()).toContain('12.3K')
  })
})

describe('agent dashboard pause control', () => {
  it('does not claim to pause the agent: it pauses strategies only', async () => {
    await load()
    expect(button(/^Pause agent$/)).toBeUndefined()
    expect(button(/^Pause strategies$/)).toBeTruthy()
    expect(text()).not.toMatch(/pause it at any time/i)
    expect(text()).toMatch(/API key/i)
    expect(text()).toMatch(/revoke/i)
  })

  it('explains in the confirmation that an agent key can still place orders', async () => {
    await load()
    await act(async () => {
      button(/^Pause strategies$/)!.dispatchEvent(
        new MouseEvent('click', { bubbles: true })
      )
    })
    expect(patched.length).toBe(1)
    const calls = m.toast.mock.calls.map(c => c.join(' | ')).join('\n')
    expect(calls).not.toMatch(/Agent paused/)
    expect(calls).toMatch(/Strategies paused/)
    expect(calls).toMatch(/does not stop/i)
  })

  it('the status chip does not say the agent is running or paused', async () => {
    await load()
    expect(text()).not.toMatch(/\bRunning\b/)
    expect(text()).toMatch(/Strategies active/)
  })
})
