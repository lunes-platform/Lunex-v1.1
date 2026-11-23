// @vitest-environment node
import { readFileSync } from 'node:fs'
import { transformWithEsbuild } from 'vite'
import { describe, expect, it } from 'vitest'
import {
  FEATURE_MODES,
  flagEnvName,
  isModeEnabled,
  resolveFeatureFlags
} from './featureFlags'

describe('resolveFeatureFlags', () => {
  it('turns every mode on when nothing is set', () => {
    const flags = resolveFeatureFlags({})
    for (const mode of FEATURE_MODES) expect(flags[mode]).toBe(true)
  })

  it('lists the modes of the shared flag contract, and no others', () => {
    expect([...FEATURE_MODES].sort()).toEqual(
      [
        'AFFILIATES',
        'AGENTS',
        'ASYMMETRIC',
        'COPYTRADE',
        'FAUCET',
        'GOVERNANCE',
        'LISTING',
        'MARGIN',
        'REWARDS',
        'SPOT',
        'STAKING'
      ].sort()
    )
    expect(flagEnvName('REWARDS')).toBe('REACT_APP_ENABLE_REWARDS')
  })

  it('"false" switches only that mode off', () => {
    const flags = resolveFeatureFlags({ REACT_APP_ENABLE_REWARDS: 'false' })
    expect(flags.REWARDS).toBe(false)
    for (const mode of FEATURE_MODES.filter(m => m !== 'REWARDS'))
      expect(flags[mode]).toBe(true)
  })

  it('an explicit "true" and "false" always win, ignoring case and spaces', () => {
    const flags = resolveFeatureFlags({
      REACT_APP_ENABLE_STAKING: ' TRUE ',
      REACT_APP_ENABLE_SPOT: 'False',
      REACT_APP_ENABLE_AGENTS: ' false'
    })
    expect(flags.STAKING).toBe(true)
    expect(flags.SPOT).toBe(false)
    expect(flags.AGENTS).toBe(false)
  })

  it('treats empty or unrecognised values as unset (mode stays on)', () => {
    const flags = resolveFeatureFlags({
      REACT_APP_ENABLE_STAKING: '',
      REACT_APP_ENABLE_SPOT: 'maybe',
      REACT_APP_ENABLE_LISTING: undefined
    })
    expect(flags.STAKING).toBe(true)
    expect(flags.SPOT).toBe(true)
    expect(flags.LISTING).toBe(true)
  })

  it('isModeEnabled reads from the given flag set', () => {
    const flags = resolveFeatureFlags({ REACT_APP_ENABLE_GOVERNANCE: 'false' })
    expect(isModeEnabled('GOVERNANCE', flags)).toBe(false)
    expect(isModeEnabled('STAKING', flags)).toBe(true)
  })
})

// The flags must reach the browser bundle. vite.config.ts only inlines
// literal `process.env.REACT_APP_X` accesses whose variable is set, so every
// mode needs its own literal read and an unset one must not throw.
describe('build-time injection', () => {
  const source = readFileSync(
    new URL('./featureFlags.ts', import.meta.url),
    'utf8'
  )
  type Loaded = {
    FEATURE_FLAGS: Record<string, boolean>
  }
  const load = async (
    define: Record<string, string>,
    processValue: unknown = {}
  ): Promise<Loaded> => {
    const result = await transformWithEsbuild(source, 'featureFlags.ts', {
      format: 'cjs',
      define
    })
    const module = { exports: {} as Loaded }
    new Function('module', 'process', result.code)(module, processValue)
    return module.exports
  }

  it('inlines an explicit false for each mode individually', async () => {
    for (const mode of FEATURE_MODES) {
      const loaded = await load({
        [`process.env.REACT_APP_ENABLE_${mode}`]: '"false"'
      })
      expect(loaded.FEATURE_FLAGS[mode], mode).toBe(false)
      for (const other of FEATURE_MODES.filter(m => m !== mode))
        expect(loaded.FEATURE_FLAGS[other], `${mode}/${other}`).toBe(true)
    }
  })

  it('stays on, without throwing, when `process` does not exist (unset in a browser bundle)', async () => {
    const loaded = await load({}, undefined)
    for (const mode of FEATURE_MODES)
      expect(loaded.FEATURE_FLAGS[mode], mode).toBe(true)
  })
})
