/**
 * useSwap — quote + execution engine for the Swap screen.
 *
 * Token selection and the typed amount live in AppContext (useSelectOptions);
 * this hook only derives the router quote and builds the tx steps.
 *
 * - Quote: `contractService.quoteSwap`, debounced 350ms and refreshed every
 *   QUOTE_REFRESH_MS while an amount is typed. It fails closed: any failed
 *   read clears the quote and sets an error (the CTA is disabled), nothing is
 *   assumed. `requote()` gives the confirm step a fresh quote.
 * - Router cap: the price-impact limit read from the router; a quote above it
 *   is flagged (`exceedsRouterCap`) and the screen blocks the swap.
 * - Decimals: both tokens' configured decimals are verified against the
 *   contracts before any quote (see tokenDecimals).
 * - Execution: `useSDK().executeSwap` (it approves the router itself when the
 *   allowance is short). `needsApproval()` reads the allowance up-front so the
 *   tx flow only shows "Approve X spending" when it is really missing.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useSDK } from '../context/SDKContext'
import { contractService } from '../services/contractService'
import type { FeeEstimate, SwapFeeParams } from '../services/contractService'
import { CONTRACTS } from '../config/contracts'
import type { TxStep } from '../context/TxContext'
import type { Option } from '../context/useContext'
import { useVerifiedDecimals } from '../pages/home/modals/chooseToken/tokenDecimals'
import { classifyTrade, isLunes, toRoutingAddress } from '../utils/nativeToken'

export const SWAP_FEE_PCT = 0.5
export const QUOTE_DEBOUNCE_MS = 350
/** Periodic re-quote while an amount is typed (reserves move every block). */
export const QUOTE_REFRESH_MS = 10_000

export type SwapQuote = {
  /** Raw integer output (smallest unit of tokenOut). */
  amountOutRaw: string
  amountOut: number
  amountOutFormatted: string
  /** Raw input the quote was computed for. */
  amountInRaw: string
  /** tokenOut per 1 tokenIn, in human units. */
  rate: number
  /** Price impact in percent (e.g. 0.42). */
  priceImpact: number
  /** Router cap measure (amountIn / (reserveIn + amountIn)) in bps. */
  routerImpactBps: number
  /** Router cap in bps (0 for wrap/unwrap, which has no router). */
  maxImpactBps: number
  /** True when the router would reject this size (never swappable). */
  exceedsRouterCap: boolean
  route: string[]
  key: string
}

export type FeeState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ok'; estimate: FeeEstimate }
  | { status: 'unavailable'; message: string }

type Params = {
  tokenIn: Option | null
  tokenOut: Option | null
  amountIn: string
  slippage: number
  deadlineMin: number
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

type QuoteOutcome =
  | { quote: SwapQuote; error: null; kind: null }
  | { quote: null; error: string; kind: 'liquidity' | 'read' }

const useSwap = ({
  tokenIn,
  tokenOut,
  amountIn,
  slippage,
  deadlineMin
}: Params) => {
  const sdk = useSDK()
  const sdkRef = useRef(sdk)
  sdkRef.current = sdk
  const errRef = useRef<string | null>(sdk.error)
  errRef.current = sdk.error

  const [quote, setQuote] = useState<SwapQuote | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorKind, setErrorKind] = useState<'liquidity' | 'read' | null>(null)
  const [fee, setFee] = useState<FeeState>({ status: 'idle' })
  const reqId = useRef(0)

  const decimals = useVerifiedDecimals([tokenIn, tokenOut])
  const decimalsOk = !decimals.blocking && !decimals.pending

  const amountNum = Number(amountIn)
  const valid =
    !!tokenIn?.address &&
    !!tokenOut?.address &&
    tokenIn.acronym !== tokenOut.acronym &&
    Number.isFinite(amountNum) &&
    amountNum > 0
  const key = valid
    ? `${tokenIn!.address}>${tokenOut!.address}:${amountIn}`
    : ''

  /** One quote for the current inputs; touches no state. */
  const computeQuote = useCallback(async (): Promise<QuoteOutcome | null> => {
    if (!valid || !tokenIn || !tokenOut) return null
    const s = sdkRef.current
    const inRaw = s.parseAmount(amountIn, tokenIn.decimals)
    // LUNES <-> WLUNES is a 1:1 wrap/unwrap on WNative (no Router, no pool).
    if (classifyTrade(tokenIn, tokenOut).kind !== 'swap') {
      return {
        quote: {
          amountOutRaw: inRaw,
          amountOut: amountNum,
          amountOutFormatted: amountIn,
          amountInRaw: inRaw,
          rate: 1,
          priceImpact: 0,
          routerImpactBps: 0,
          maxImpactBps: 0,
          exceedsRouterCap: false,
          route: [tokenIn.acronym, tokenOut.acronym],
          key
        },
        error: null,
        kind: null
      }
    }
    // Pools are WLUNES/X: route the native sentinel to the WLUNES address.
    const res = await contractService.quoteSwap(inRaw, [
      toRoutingAddress(tokenIn),
      toRoutingAddress(tokenOut)
    ])
    if (!res.ok) {
      return {
        quote: null,
        error: res.message,
        kind:
          res.reason === 'NO_PAIR' || res.reason === 'NO_LIQUIDITY'
            ? 'liquidity'
            : 'read'
      }
    }
    const outFmt = s.formatAmount(res.amountOut, tokenOut.decimals)
    const out = Number(outFmt) || 0
    return {
      quote: {
        amountOutRaw: res.amountOut,
        amountOut: out,
        amountOutFormatted: outFmt,
        amountInRaw: inRaw,
        rate: amountNum > 0 ? out / amountNum : 0,
        priceImpact: res.priceImpactPct,
        routerImpactBps: res.routerImpactBps,
        maxImpactBps: res.maxImpactBps,
        exceedsRouterCap: res.routerImpactBps > res.maxImpactBps,
        route: [tokenIn.acronym, tokenOut.acronym],
        key
      },
      error: null,
      kind: null
    }
    // key captures tokenIn / tokenOut / amountIn
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  const apply = (out: QuoteOutcome) => {
    setQuote(out.quote)
    setError(out.error)
    setErrorKind(out.kind)
  }

  const fetchQuote = useCallback(
    async (opts: { silent?: boolean } = {}) => {
      if (!valid) return
      const id = ++reqId.current
      if (!opts.silent) setLoading(true)
      try {
        const out = await computeQuote()
        if (id !== reqId.current || !out) return
        apply(out)
      } catch (err: unknown) {
        if (id !== reqId.current) return
        // fail closed: no usable quote after a failure
        apply({
          quote: null,
          error: err instanceof Error ? err.message : 'Could not get a quote',
          kind: 'read'
        })
      } finally {
        if (id === reqId.current) setLoading(false)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, computeQuote]
  )

  /** Fresh quote for the confirm step: updates the screen and returns it
   *  (null when it cannot be obtained — callers must not sign then). */
  const requote = useCallback(async (): Promise<SwapQuote | null> => {
    const id = ++reqId.current
    try {
      const out = await computeQuote()
      if (id !== reqId.current || !out) return null
      apply(out)
      return out.quote
    } catch {
      if (id === reqId.current) {
        apply({
          quote: null,
          error: 'Could not refresh the price. Nothing was sent.',
          kind: 'read'
        })
      }
      return null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [computeQuote])

  useEffect(() => {
    // invalidate any in-flight quote for the previous inputs
    reqId.current++
    if (!valid) {
      setQuote(null)
      setError(null)
      setErrorKind(null)
      setLoading(false)
      return
    }
    if (decimals.blocking) {
      setQuote(null)
      setError(decimals.blocking)
      setErrorKind('read')
      setLoading(false)
      return
    }
    setLoading(true)
    if (decimals.pending) return
    const t = setTimeout(fetchQuote, QUOTE_DEBOUNCE_MS)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, decimalsOk, decimals.blocking])

  // Keep the quote current while an amount is typed (silent: no dimming).
  useEffect(() => {
    if (!valid || !decimalsOk) return
    const t = setInterval(() => fetchQuote({ silent: true }), QUOTE_REFRESH_MS)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, decimalsOk, fetchQuote])

  // Drop the previous quote when the pair changes (only amounts keep it).
  const pairKey = `${tokenIn?.acronym}>${tokenOut?.acronym}`
  useEffect(() => {
    setQuote(null)
    setFee({ status: 'idle' })
  }, [pairKey])

  const isWrapOrUnwrap =
    !!tokenIn && !!tokenOut && classifyTrade(tokenIn, tokenOut).kind !== 'swap'

  /** Raw minimum received for a quote at the current slippage. */
  const minRawFor = useCallback(
    (q: SwapQuote | null): string =>
      q
        ? isWrapOrUnwrap
          ? q.amountOutRaw
          : sdkRef.current.calculateMinAmount(q.amountOutRaw, slippage)
        : '0',
    [isWrapOrUnwrap, slippage]
  )
  const minReceivedRaw = minRawFor(quote)
  const minReceived = quote
    ? Number(sdk.formatAmount(minReceivedRaw, tokenOut?.decimals ?? 8)) || 0
    : 0

  /** True when the router allowance for tokenIn is below the input amount. */
  const needsApproval = useCallback(async (): Promise<boolean> => {
    const s = sdkRef.current
    if (!tokenIn?.address || !s.walletAddress) return false
    // Native input rides as call value; wrap/unwrap never touch the Router.
    if (isLunes(tokenIn) || !tokenOut) return false
    if (classifyTrade(tokenIn, tokenOut).kind !== 'swap') return false
    try {
      const inRaw = s.parseAmount(amountIn, tokenIn.decimals)
      const allowance = await contractService.getAllowance(
        tokenIn.address,
        s.walletAddress,
        CONTRACTS.ROUTER
      )
      return BigInt(allowance || '0') < BigInt(inRaw || '0')
    } catch {
      // unknown → assume approval may be asked (the SDK checks again)
      return true
    }
  }, [tokenIn, tokenOut, amountIn])

  /** Network fee estimate for the swap itself (review modal). Unavailable
   *  (never invented) when it cannot be simulated, e.g. before an approval. */
  const estimateFee = useCallback(
    async (q: SwapQuote | null = quote): Promise<void> => {
      const s = sdkRef.current
      const wallet = s.walletAddress
      if (!q || !tokenIn || !tokenOut || !wallet) {
        setFee({ status: 'idle' })
        return
      }
      const trade = classifyTrade(tokenIn, tokenOut)
      if (trade.kind !== 'swap') {
        setFee({ status: 'idle' })
        return
      }
      setFee({ status: 'loading' })
      const p: SwapFeeParams = {
        method: trade.method,
        amountIn: q.amountInRaw,
        path: [toRoutingAddress(tokenIn), toRoutingAddress(tokenOut)],
        to: wallet,
        deadline: s.calculateDeadline(deadlineMin),
        address: wallet
      }
      const r = await contractService.estimateSwapFee(p)
      setFee(
        r.status === 'ok'
          ? { status: 'ok', estimate: r.estimate }
          : { status: 'unavailable', message: r.message }
      )
    },
    [quote, tokenIn, tokenOut, deadlineMin]
  )

  /**
   * Tx steps for `useTx().run`. The SDK call does approve + swap in one go;
   * when an approval is pending we watch the allowance to advance the
   * "Approve" step as soon as it lands. `q` defaults to the displayed quote;
   * the confirm step passes the freshly re-quoted one.
   */
  const buildSteps = useCallback(
    (withApproval: boolean, q: SwapQuote | null = quote): TxStep[] => {
      if (!tokenIn || !tokenOut || !q) return []
      const s = sdkRef.current
      const wallet = s.walletAddress || ''
      const inRaw = q.amountInRaw
      const params = {
        amountIn: inRaw,
        amountOutMin: minRawFor(q),
        path: [toRoutingAddress(tokenIn), toRoutingAddress(tokenOut)],
        to: wallet,
        deadline: s.calculateDeadline(deadlineMin),
        // Display tokens let the SDK pick native swap / wrap / unwrap.
        fromToken: tokenIn,
        toToken: tokenOut
      }

      let swapP: Promise<boolean> | null = null
      const start = () => {
        if (!swapP) swapP = s.executeSwap(params)
        return swapP
      }
      // executeSwap swallows errors and returns false → surface its message
      // (so wallet cancellations show as "Request rejected").
      const settle = async () => {
        const ok = await start()
        if (ok) return true
        await sleep(60)
        throw new Error(errRef.current || 'The swap did not complete.')
      }

      const steps: TxStep[] = []
      if (withApproval) {
        steps.push({
          label: `Approve ${tokenIn.acronym} spending`,
          wallet: true,
          run: async () => {
            const p = start()
            let done = false
            const poll = (async () => {
              while (!done) {
                await sleep(1500)
                try {
                  const a = await contractService.getAllowance(
                    tokenIn.address,
                    wallet,
                    CONTRACTS.ROUTER
                  )
                  if (BigInt(a || '0') >= BigInt(inRaw)) return true
                } catch {
                  /* keep polling */
                }
              }
              return true
            })()
            try {
              await Promise.race([p.then(() => undefined), poll])
            } finally {
              done = true
            }
            return true
          }
        })
      }
      steps.push(
        { label: 'Sign swap in your wallet', wallet: true, run: settle },
        { label: 'Waiting for block confirmation' }
      )
      return steps
    },
    [tokenIn, tokenOut, quote, minRawFor, deadlineMin]
  )

  return {
    quote,
    /** True while a (re)quote is pending — keep showing `quote` dimmed. */
    loading: valid && loading,
    error: valid ? error : null,
    /** 'liquidity' = no pool / no depth; 'read' = a chain read failed. */
    errorKind: valid ? errorKind : null,
    minReceived,
    minReceivedRaw,
    minRawFor,
    /** LUNES⇄WLUNES: 1:1 via the WLUNES contract, no router fee. */
    isWrapOrUnwrap,
    feeAmount: valid && !isWrapOrUnwrap ? (amountNum * SWAP_FEE_PCT) / 100 : 0,
    needsApproval,
    buildSteps,
    refresh: fetchQuote,
    requote,
    fee,
    estimateFee
  }
}

export default useSwap
