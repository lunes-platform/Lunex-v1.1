/**
 * Display helpers for the agent dashboard stats.
 *
 * `successRate` comes from spot-api already as a percentage (0-100,
 * executed / attempts), so it is shown as is, never multiplied again.
 * Volume is a sum of requested base-token amounts across pairs: it has no
 * currency, so it is formatted as a plain number.
 */
import { fmtCount } from '../strategies/shared'

export const successRateText = (
  ratePct: number | null | undefined,
  attempts: number
): string =>
  attempts > 0 && Number.isFinite(Number(ratePct))
    ? `${Number(ratePct).toFixed(0)}%`
    : '—'

export type RateTone = 'good' | 'warn' | 'bad' | null

export const successRateTone = (
  ratePct: number | null | undefined,
  attempts: number
): RateTone => {
  if (attempts <= 0 || !Number.isFinite(Number(ratePct))) return null
  const r = Number(ratePct)
  return r >= 90 ? 'good' : r >= 70 ? 'warn' : 'bad'
}

export const volumeUnitsText = (v: number | string | null | undefined): string => {
  const n = Number(v)
  return Number.isFinite(n) ? fmtCount(n) : '—'
}
