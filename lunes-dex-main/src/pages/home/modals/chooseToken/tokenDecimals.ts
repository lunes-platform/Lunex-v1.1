/**
 * On-chain validation of the decimals a token is configured with.
 *
 * Amounts typed by the user are scaled with `token.decimals`. A configured
 * value that differs from the contract's own `token_decimals` would sign an
 * amount that is not the one shown, so a token is only tradable once the
 * chain value has been read and matches. Unreadable → unavailable (blocked),
 * never a default scale.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { contractService } from '../../../../services/contractService'
import { isLunes, toRoutingAddress } from '../../../../utils/nativeToken'

export type DecimalsCheck =
  | { status: 'ok'; decimals: number }
  | { status: 'mismatch'; configured: number; onchain: number }
  | { status: 'unavailable' }

export type DecimalsToken = {
  address: string
  acronym?: string
  symbol?: string
  decimals: number
  isNative?: boolean
}

/** Pure comparison of the configured and on-chain values. */
export const compareDecimals = (
  configured: number,
  onchain: number
): DecimalsCheck =>
  configured === onchain
    ? { status: 'ok', decimals: onchain }
    : { status: 'mismatch', configured, onchain }

const cache = new Map<string, DecimalsCheck>()

/** Test helper: forget cached checks. */
export const resetDecimalsCache = (): void => cache.clear()

const labelOf = (t: DecimalsToken): string => t.acronym || t.symbol || 'token'

export const verifyTokenDecimals = async (
  token: DecimalsToken
): Promise<DecimalsCheck> => {
  // The native coin's scale is the chain's own; the wrapped leg is a
  // registered token and is checked like any other.
  if (isLunes(token)) return { status: 'ok', decimals: token.decimals }
  const address = toRoutingAddress(token)
  if (!address) return { status: 'unavailable' }
  const key = `${address}:${token.decimals}`
  const hit = cache.get(key)
  if (hit) return hit
  try {
    const onchain = await contractService.getTokenDecimals(address)
    const check = compareDecimals(token.decimals, onchain)
    cache.set(key, check)
    return check
  } catch {
    return { status: 'unavailable' }
  }
}

export const describeDecimalsProblem = (
  token: DecimalsToken,
  check: DecimalsCheck
): string | null => {
  if (check.status === 'mismatch') {
    return `${labelOf(token)} is configured with ${check.configured} decimals but the contract reports ${check.onchain}. Trading is disabled for it.`
  }
  if (check.status === 'unavailable') {
    return `Could not verify the decimals of ${labelOf(token)} on-chain. Try again in a moment.`
  }
  return null
}

const RETRY_MS = 5000

/**
 * Verifies every given token. `blocking` is the message to show (null when
 * all are verified); `pending` is true while a read is in flight.
 */
export const useVerifiedDecimals = (
  tokens: Array<DecimalsToken | null | undefined>
): { blocking: string | null; pending: boolean } => {
  const sig = tokens
    .map(t => (t ? `${t.address}:${t.decimals}:${t.isNative ? 1 : 0}` : '-'))
    .join('|')
  const [checks, setChecks] = useState<Record<string, DecimalsCheck>>({})
  const [tick, setTick] = useState(0)
  const retry = useCallback(() => setTick(x => x + 1), [])

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const list = tokens.filter((t): t is DecimalsToken => !!t)
    Promise.all(
      list.map(
        async t =>
          [
            `${t.address}:${t.decimals}:${t.isNative ? 1 : 0}`,
            await verifyTokenDecimals(t)
          ] as const
      )
    ).then(entries => {
      if (!alive) return
      setChecks(prev => ({ ...prev, ...Object.fromEntries(entries) }))
      if (entries.some(([, c]) => c.status === 'unavailable')) {
        timer = setTimeout(retry, RETRY_MS)
      }
    })
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
    // sig captures the tokens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, tick])

  return useMemo(() => {
    for (const t of tokens) {
      if (!t) continue
      const c = checks[`${t.address}:${t.decimals}:${t.isNative ? 1 : 0}`]
      if (!c) return { blocking: null, pending: true }
      const msg = describeDecimalsProblem(t, c)
      if (msg) return { blocking: msg, pending: false }
    }
    return { blocking: null, pending: false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, checks])
}
