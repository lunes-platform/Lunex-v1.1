import { describe, expect, it } from 'vitest'
import { SPOT_FEE_SPLIT, calcFeeBreakdown } from '../spotService'

// The settlement contract credits every trade fee to a single fee account
// (`collected_fees`, later withdrawn to the treasury). Nothing splits a trade's
// fee between team / stakers / affiliates at execution time, so the screens
// must not show such a split.
describe('spot fee breakdown shown to the user', () => {
  it('attributes the whole fee to the single fee account', () => {
    for (const isMaker of [true, false]) {
      const b = calcFeeBreakdown(0.02, isMaker)
      expect(b.total).toBe(0.02)
      expect(b.treasury).toBeCloseTo(0.02, 12)
      expect(b.team).toBe(0)
      expect(b.stakers).toBe(0)
      expect(b.affiliates).toBe(0)
    }
  })

  it('has shares that add up to the whole fee', () => {
    for (const split of [SPOT_FEE_SPLIT.maker, SPOT_FEE_SPLIT.taker]) {
      const sum = split.team + split.stakers + split.affiliates + split.treasury
      expect(sum).toBeCloseTo(1, 12)
    }
  })
})
