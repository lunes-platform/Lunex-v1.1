import { describe, expect, it } from 'vitest'
import { atLeastPayable, claimOutcome } from './claimOutcome'

const fmt = (n: number) => String(n)
const toNum = (raw: string) => Number(raw) / 1e8

describe('claimOutcome', () => {
  it('reports what the chain says was paid (pending before minus pending after)', () => {
    const o = claimOutcome('500000000', '200000000', toNum, fmt)
    expect(o.paid).toBe(300000000n)
    expect(o.title).toBe('Rewards claimed')
    expect(o.summary).toContain('3')
    expect(o.summary).not.toContain('5 LUNES')
  })

  it('says nothing was paid when pending did not move (pool empty), never the requested amount', () => {
    const o = claimOutcome('500000000', '500000000', toNum, fmt)
    expect(o.paid).toBe(0n)
    expect(o.title).toBe('Nothing was paid out')
    expect(o.summary).toMatch(/stay owed/i)
    expect(o.summary).not.toContain('5')
  })

  it('a partial payout shows only the part paid', () => {
    const o = claimOutcome('1000000000', '900000000', toNum, fmt)
    expect(o.paid).toBe(100000000n)
    expect(o.summary).toContain('1 LUNES')
  })

  it('does not invent a number when the post-claim read is unavailable', () => {
    const o = claimOutcome('500000000', null, toNum, fmt)
    expect(o.paid).toBeNull()
    expect(o.title).toBe('Claim finalized')
    expect(o.summary).not.toMatch(/\d/)
  })

  it('never reports a negative payout when new accrual outgrew the payout', () => {
    const o = claimOutcome('100', '150', toNum, fmt)
    expect(o.paid).toBe(0n)
  })

  it('treats unparsable inputs as unknown', () => {
    expect(claimOutcome('abc', '1', toNum, fmt).paid).toBeNull()
  })
})

describe('atLeastPayable', () => {
  it('is capped by the rewards pool', () => {
    expect(atLeastPayable(10, 4)).toBe(4)
    expect(atLeastPayable(3, 4)).toBe(3)
  })
  it('is the pending amount when the pool is unknown', () => {
    expect(atLeastPayable(10, null)).toBe(10)
  })
  it('is never negative', () => {
    expect(atLeastPayable(-1, 4)).toBe(0)
  })
})
