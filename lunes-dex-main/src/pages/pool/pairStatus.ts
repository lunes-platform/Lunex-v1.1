/**
 * Strict factory lookup for the selected pair. `missing` only when the
 * factory itself answered that no pair exists; a failed read is `error`
 * (never "no pool"), so a flaky node cannot make the page offer to create
 * a pool that is already there.
 */
import { useCallback, useEffect, useState } from 'react'
import { contractService } from '../../services/contractService'
import { NETWORK } from '../../config/contracts'
import { toRoutingAddress } from '../../utils/nativeToken'

export type PairState = {
  state: 'idle' | 'loading' | 'exists' | 'missing' | 'error'
  pair: string | null
  /** Routed addresses this state belongs to. */
  key: string
}

type PairToken = { address: string; symbol: string; isNative?: boolean }

export const routedAddress = (t: PairToken): string =>
  toRoutingAddress({ ...t, acronym: t.symbol })

export const usePairStatus = (
  a: PairToken | null,
  b: PairToken | null
): PairState & { refresh: () => void } => {
  const ra = a ? routedAddress(a) : ''
  const rb = b ? routedAddress(b) : ''
  const key = `${ra}|${rb}`
  const [tick, setTick] = useState(0)
  const [st, setSt] = useState<PairState>({
    state: 'idle',
    pair: null,
    key: ''
  })
  const refresh = useCallback(() => setTick(x => x + 1), [])

  useEffect(() => {
    if (!a || !b || ra === rb) {
      setSt({ state: 'idle', pair: null, key })
      return
    }
    if (!ra || !rb) {
      setSt({ state: 'error', pair: null, key })
      return
    }
    let alive = true
    setSt({ state: 'loading', pair: null, key })
    ;(async () => {
      if (!contractService.getIsConnected()) {
        await contractService.connect(NETWORK.name)
      }
      return contractService.getPairStatus(ra, rb)
    })()
      .then(r => {
        if (!alive) return
        setSt(
          r.status === 'exists'
            ? { state: 'exists', pair: r.address, key }
            : { state: 'missing', pair: null, key }
        )
      })
      .catch(() => {
        if (alive) setSt({ state: 'error', pair: null, key })
      })
    return () => {
      alive = false
    }
    // key captures both routed addresses
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick])

  return { ...st, refresh }
}
