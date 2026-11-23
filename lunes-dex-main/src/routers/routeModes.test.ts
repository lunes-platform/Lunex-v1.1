import { describe, expect, it } from 'vitest'
import { FEATURE_MODES, resolveFeatureFlags } from '../config/featureFlags'
import {
  ROUTE_DEFS,
  enabledRoutePaths,
  isPathEnabled,
  modeForPath
} from './routeModes'

const off = (...modes: string[]) =>
  resolveFeatureFlags(
    Object.fromEntries(modes.map(m => [`REACT_APP_ENABLE_${m}`, 'false']))
  )

describe('route -> mode table', () => {
  it('registers every path exactly once', () => {
    const paths = ROUTE_DEFS.map(r => r.path)
    expect(new Set(paths).size).toBe(paths.length)
  })

  it('every mode of the flag contract owns at least one route', () => {
    // MARGIN lives inside the spot order form, it has no page of its own.
    for (const mode of FEATURE_MODES.filter(m => m !== 'MARGIN'))
      expect(
        ROUTE_DEFS.some(r => r.mode === mode),
        mode
      ).toBe(true)
  })

  it('maps the mode pages to their flag', () => {
    expect(modeForPath('/staking')).toBe('STAKING')
    expect(modeForPath('/stake')).toBe('STAKING')
    expect(modeForPath('/rewards')).toBe('REWARDS')
    expect(modeForPath('/community')).toBe('REWARDS')
    expect(modeForPath('/affiliates')).toBe('AFFILIATES')
    expect(modeForPath('/referral')).toBe('AFFILIATES')
    expect(modeForPath('/governance')).toBe('GOVERNANCE')
    expect(modeForPath('/listing')).toBe('LISTING')
    expect(modeForPath('/spot')).toBe('SPOT')
    expect(modeForPath('/pool/asymmetric')).toBe('ASYMMETRIC')
    expect(modeForPath('/faucet')).toBe('FAUCET')
    for (const p of [
      '/spot/copytrade',
      '/social',
      '/social/profile/abc',
      '/social/settings',
      '/social/bots'
    ])
      expect(modeForPath(p), p).toBe('COPYTRADE')
    for (const p of [
      '/strategies',
      '/strategies/42',
      '/agent',
      '/agents/get-started'
    ])
      expect(modeForPath(p), p).toBe('AGENTS')
  })

  it('swap, pools and the always-on pages have no mode', () => {
    for (const p of [
      '/',
      '/swap',
      '/trade',
      '/pool',
      '/pools',
      '/liquidity',
      '/docs',
      '/activity',
      '/protocol-stats',
      '/something-unknown'
    ])
      expect(modeForPath(p), p).toBeUndefined()
  })
})

describe('enabledRoutePaths / isPathEnabled', () => {
  it('registers all routes when nothing is set', () => {
    const all = resolveFeatureFlags({})
    expect(enabledRoutePaths(all)).toEqual(ROUTE_DEFS.map(r => r.path))
  })

  it('drops only the routes of the disabled mode (and aliases)', () => {
    const flags = off('REWARDS')
    const paths = enabledRoutePaths(flags)
    expect(paths).not.toContain('/rewards')
    expect(paths).not.toContain('/community')
    expect(paths).toContain('/affiliates')
    expect(paths).toContain('/staking')
    expect(paths).toContain('/swap')
  })

  it('drops every page of a multi-page mode', () => {
    const paths = enabledRoutePaths(off('AGENTS', 'COPYTRADE'))
    for (const p of [
      '/strategies',
      '/strategies/:id',
      '/agent',
      '/agents/get-started',
      '/spot/copytrade',
      '/social',
      '/social/profile/:id',
      '/social/settings',
      '/social/bots'
    ])
      expect(paths, p).not.toContain(p)
  })

  it('isPathEnabled resolves params and unknown paths', () => {
    const flags = off('AGENTS')
    expect(isPathEnabled('/strategies/7', flags)).toBe(false)
    expect(isPathEnabled('/agent', flags)).toBe(false)
    expect(isPathEnabled('/swap', flags)).toBe(true)
    expect(isPathEnabled('/nowhere', flags)).toBe(true)
  })
})
