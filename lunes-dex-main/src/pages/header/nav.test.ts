import { describe, expect, it } from 'vitest'
import { resolveFeatureFlags } from '../../config/featureFlags'
import {
  activePrimary,
  buildMoreNav,
  buildPrimaryNav,
  buildSettingsGroups,
  faucetNavItems,
  MORE_NAV
} from './nav'

describe('faucet nav item', () => {
  it('is offered on testnet and hidden on mainnet', () => {
    expect(faucetNavItems('testnet').map(i => i.to)).toEqual(['/faucet'])
    expect(faucetNavItems('mainnet')).toEqual([])
  })
  it('is part of the More menu in this (non-mainnet) test build', () => {
    expect(MORE_NAV.some(i => i.key === 'faucet' && i.to === '/faucet')).toBe(true)
  })
})

describe('navigation honours the mode flags', () => {
  const off = (...modes: string[]) =>
    resolveFeatureFlags(
      Object.fromEntries(modes.map(m => [`REACT_APP_ENABLE_${m}`, 'false']))
    )
  const keys = (items: { key: string }[]) => items.map(i => i.key)

  it('shows every entry when nothing is switched off', () => {
    const all = resolveFeatureFlags({})
    expect(keys(buildPrimaryNav(all))).toEqual([
      'swap',
      'pools',
      'staking',
      'activity'
    ])
    expect(keys(buildMoreNav(all, 'testnet'))).toEqual([
      'faucet',
      'spot',
      'social',
      'strategies',
      'agent',
      'rewards',
      'affiliates',
      'governance',
      'revenue',
      'listing',
      'docs'
    ])
  })

  it('removes the entry of each disabled mode and nothing else', () => {
    const more = (m: string) => keys(buildMoreNav(off(m), 'testnet'))
    expect(more('REWARDS')).not.toContain('rewards')
    expect(more('REWARDS')).toContain('affiliates')
    expect(more('AFFILIATES')).not.toContain('affiliates')
    expect(more('GOVERNANCE')).not.toContain('governance')
    expect(more('LISTING')).not.toContain('listing')
    expect(more('SPOT')).not.toContain('spot')
    expect(more('COPYTRADE')).not.toContain('social')
    expect(more('AGENTS')).not.toEqual(
      expect.arrayContaining(['strategies'])
    )
    expect(more('AGENTS')).not.toContain('agent')
    expect(more('FAUCET')).not.toContain('faucet')
    expect(keys(buildPrimaryNav(off('STAKING')))).not.toContain('staking')
    expect(keys(buildPrimaryNav(off('STAKING')))).toContain('swap')
  })

  it('removes disabled modes from the settings menu', () => {
    const labels = (flags: ReturnType<typeof off>) =>
      buildSettingsGroups(flags).flatMap(g => g.items.map(i => i.label))
    expect(labels(resolveFeatureFlags({}))).toEqual(
      expect.arrayContaining(['Spot', 'Staking', 'Token listing', 'Agents guide'])
    )
    const l = labels(off('SPOT', 'STAKING', 'LISTING', 'AGENTS'))
    for (const gone of ['Spot', 'Staking', 'Token listing', 'Agents guide'])
      expect(l).not.toContain(gone)
    expect(l).toEqual(expect.arrayContaining(['Swap', 'Pools', 'Docs']))
  })

  it('keeps the active-route helpers working on the filtered lists', () => {
    expect(activePrimary('/swap')).toBe('swap')
  })
})
