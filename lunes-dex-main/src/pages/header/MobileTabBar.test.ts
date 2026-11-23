import { describe, expect, it } from 'vitest'
import { resolveFeatureFlags } from '../../config/featureFlags'
import { buildMobileTabs } from './MobileTabBar'

describe('mobile tab bar', () => {
  it('has the Stake tab only while staking is enabled', () => {
    const keys = (f: Record<string, string>) =>
      buildMobileTabs(resolveFeatureFlags(f)).map(t => t.key)
    expect(keys({})).toEqual(['swap', 'pools', 'staking', 'activity'])
    expect(keys({ REACT_APP_ENABLE_STAKING: 'false' })).toEqual([
      'swap',
      'pools',
      'activity'
    ])
  })
})
