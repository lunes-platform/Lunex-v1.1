import { describe, expect, it, vi } from 'vitest'
import { resolveFeatureFlags } from '../config/featureFlags'

const loaded = vi.hoisted(() => ({ rewards: 0, swap: 0 }))
vi.mock('pages/rewards', () => {
  loaded.rewards++
  return { default: () => null }
})
vi.mock('pages/home', () => {
  loaded.swap++
  return { default: () => null }
})

import { prefetchRoute } from './prefetch'

const tick = () => new Promise(r => setTimeout(r, 20))

describe('prefetchRoute', () => {
  it('does not fetch the chunk of a disabled mode', async () => {
    const flags = resolveFeatureFlags({ REACT_APP_ENABLE_REWARDS: 'false' })
    prefetchRoute('/rewards', flags)
    await tick()
    expect(loaded.rewards).toBe(0)
  })

  it('still prefetches always-on and enabled routes', async () => {
    const flags = resolveFeatureFlags({ REACT_APP_ENABLE_REWARDS: 'false' })
    prefetchRoute('/swap', flags)
    await tick()
    expect(loaded.swap).toBe(1)
    prefetchRoute('/rewards', resolveFeatureFlags({}))
    await tick()
    expect(loaded.rewards).toBe(1)
  })
})
