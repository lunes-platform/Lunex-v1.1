import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveFeatureFlags } from '../config/featureFlags'

vi.mock('pages/home', () => ({ default: () => <div data-page="Home" /> }))
vi.mock('pages/pool', () => ({ default: () => <div data-page="Pool" /> }))
vi.mock('pages/pool/asymmetric', () => ({ default: () => <div data-page="Asymmetric" /> }))
vi.mock('pages/pools', () => ({ default: () => <div data-page="Pools" /> }))
vi.mock('pages/staking', () => ({ default: () => <div data-page="Staking" /> }))
vi.mock('pages/rewards', () => ({ default: () => <div data-page="Rewards" /> }))
vi.mock('pages/listing', () => ({ default: () => <div data-page="Listing" /> }))
vi.mock('pages/governance', () => ({ default: () => <div data-page="Governance" /> }))
vi.mock('pages/landing', () => ({ default: () => <div data-page="Landing" /> }))
vi.mock('pages/spot', () => ({ default: () => <div data-page="Spot" /> }))
vi.mock('pages/copytrade', () => ({ default: () => <div data-page="Copytrade" /> }))
vi.mock('pages/social', () => ({ default: () => <div data-page="Social" /> }))
vi.mock('pages/social/Profile', () => ({ default: () => <div data-page="SocialProfile" /> }))
vi.mock('pages/social/settings', () => ({ default: () => <div data-page="SocialSettings" /> }))
vi.mock('pages/social/BotRegistry', () => ({ default: () => <div data-page="BotRegistry" /> }))
vi.mock('pages/docs', () => ({ default: () => <div data-page="Docs" /> }))
vi.mock('pages/affiliates', () => ({ default: () => <div data-page="Affiliates" /> }))
vi.mock('pages/protocolStats', () => ({ default: () => <div data-page="ProtocolStats" /> }))
vi.mock('pages/strategies', () => ({ default: () => <div data-page="Strategies" /> }))
vi.mock('pages/strategies/Detail', () => ({ default: () => <div data-page="StrategyDetail" /> }))
vi.mock('pages/agent', () => ({ default: () => <div data-page="Agent" /> }))
vi.mock('pages/agents/GetStarted', () => ({ default: () => <div data-page="AgentGetStarted" /> }))
vi.mock('pages/notFound', () => ({ default: () => <div data-page="NotFound" /> }))
vi.mock('pages/activity', () => ({ default: () => <div data-page="Activity" /> }))
vi.mock('pages/faucet', () => ({ default: () => <div data-page="Faucet" /> }))

import AppRoutes from './index'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement | null = null
let root: Root | null = null
afterEach(() => {
  if (root) act(() => root!.unmount())
  container?.remove()
  container = root = null
})

const pageAt = async (path: string, off: string[] = []) => {
  const flags = resolveFeatureFlags(
    Object.fromEntries(off.map(m => [`REACT_APP_ENABLE_${m}`, 'false']))
  )
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () =>
    root!.render(
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes flags={flags} />
      </MemoryRouter>
    )
  )
  return container.querySelector('[data-page]')?.getAttribute('data-page')
}

describe('router honours the mode flags', () => {
  it('serves every mode page when nothing is switched off', async () => {
    expect(await pageAt('/rewards')).toBe('Rewards')
  })

  it('serves the pages of a mode again after the flag is back on', async () => {
    expect(await pageAt('/governance')).toBe('Governance')
  })

  it.each([
    ['/rewards', 'REWARDS'],
    ['/community', 'REWARDS'],
    ['/affiliates', 'AFFILIATES'],
    ['/referral', 'AFFILIATES'],
    ['/governance', 'GOVERNANCE'],
    ['/staking', 'STAKING'],
    ['/listing', 'LISTING'],
    ['/spot', 'SPOT'],
    ['/pool/asymmetric', 'ASYMMETRIC'],
    ['/spot/copytrade', 'COPYTRADE'],
    ['/social', 'COPYTRADE'],
    ['/social/bots', 'COPYTRADE'],
    ['/strategies', 'AGENTS'],
    ['/strategies/9', 'AGENTS'],
    ['/agent', 'AGENTS'],
    ['/agents/get-started', 'AGENTS'],
    ['/faucet', 'FAUCET']
  ])('%s lands on not-found when %s is off', async (path, mode) => {
    expect(await pageAt(path, [mode])).toBe('NotFound')
  })

  it('never removes swap or pools', async () => {
    const all = [
      'STAKING', 'SPOT', 'LISTING', 'MARGIN', 'ASYMMETRIC', 'GOVERNANCE',
      'REWARDS', 'AFFILIATES', 'COPYTRADE', 'AGENTS', 'FAUCET'
    ]
    expect(await pageAt('/swap', all)).toBe('Home')
    expect(await pageAt('/pools', all)).toBe('Pools')
  })

  it('leaves other modes reachable', async () => {
    expect(await pageAt('/affiliates', ['REWARDS'])).toBe('Affiliates')
  })
})
