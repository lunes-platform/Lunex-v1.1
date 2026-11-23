import { describe, expect, it } from 'vitest'
import { resolveFeatureFlags } from '../../config/featureFlags'
import {
  BENEFITS,
  MODES,
  STEPS,
  STEP_CAPTIONS,
  footerLinks,
  visibleBenefits,
  visibleModes
} from './data'

const off = (...modes: string[]) =>
  resolveFeatureFlags(
    Object.fromEntries(modes.map(m => [`REACT_APP_ENABLE_${m}`, 'false']))
  )

describe('landing cards follow the mode flags', () => {
  it('shows every card when nothing is switched off', () => {
    const all = resolveFeatureFlags({})
    expect(visibleModes(all)).toHaveLength(MODES.length)
    expect(visibleBenefits(all)).toHaveLength(BENEFITS.length)
  })

  it('drops the mode cards of disabled modes', () => {
    const kickers = (f: ReturnType<typeof off>) =>
      visibleModes(f).map(m => m.kicker)
    expect(kickers(off('AGENTS'))).not.toContain('Agents')
    expect(kickers(off('COPYTRADE'))).not.toContain('Copy')
    expect(kickers(off('SPOT'))).not.toContain('Spot')
    expect(kickers(off('AGENTS'))).toContain('Swap')
  })

  it('drops the benefit cards that advertise a disabled mode', () => {
    const titles = (f: ReturnType<typeof off>) =>
      visibleBenefits(f).map(b => b.title)
    expect(titles(off('STAKING'))).toHaveLength(BENEFITS.length - 1)
    expect(titles(off('AGENTS'))).toHaveLength(BENEFITS.length - 1)
    expect(titles(off('COPYTRADE'))).toHaveLength(BENEFITS.length - 1)
    expect(titles(off('STAKING', 'AGENTS', 'COPYTRADE'))).toEqual(
      expect.arrayContaining(['Non-custodial', 'Transparent fees'])
    )
  })

  it('footer links of disabled modes disappear', () => {
    const labels = (f: ReturnType<typeof off>) =>
      footerLinks(f).map(l => l.label)
    expect(labels(resolveFeatureFlags({}))).toEqual([
      'App',
      'Docs',
      'Pools',
      'Staking',
      'Governance',
      'Revenue'
    ])
    expect(labels(off('STAKING', 'GOVERNANCE'))).toEqual([
      'App',
      'Docs',
      'Pools',
      'Revenue'
    ])
  })
})

describe('landing copy does not promise multipliers the contracts do not apply', () => {
  it('has no 3x boost or Bronze-to-Platinum multiplier ladder', () => {
    const copy = JSON.stringify([BENEFITS, MODES, STEPS, STEP_CAPTIONS])
    expect(copy).not.toMatch(/3\s*[×x]/)
    expect(copy).not.toMatch(/Platinum/)
    expect(copy).not.toMatch(/max boost/i)
  })
})
