import React, { useEffect, useMemo, useState } from 'react'
import styled from 'styled-components'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, ChevronDown, ChevronRight, Info, Zap } from 'lucide-react'
import {
  C,
  Page,
  MainCard,
  Button,
  Tabs,
  TabPanel,
  Notice,
  LinkButton,
  grotesk,
  tabular
} from '../../components/ui/kit'
import TokenIcon from '../../components/TokenIcon'
import { getTokenLogo } from '../../utils/getTokenLogo'
import { useTx, TxStep } from '../../context/TxContext'
import { useSDK } from '../../context/SDKContext'
import useLiquidity from '../../hooks/useLiquidity'
import type { FeeState } from '../../hooks/useSwap'
import { contractService } from '../../services/contractService'
import { getWalletAccount } from '../../wallet/activeWallet'
import { LP_TOKEN_DECIMALS as LP_DECIMALS } from '../../config/contracts'
import {
  usePools,
  LIQUIDITY_TOKENS,
  KnownToken,
  Pool as PoolModel
} from '../../hooks/usePools'
import {
  TokenSelectModal,
  Token as SelectToken
} from '../../components/TokenSelect'
import { openWalletModal } from '../header/modals/wallets'
import { cleanAmount, fmt, fromUnits, usd, usdFull } from './format'
import { buildPoolTokens, sameRoutedToken } from './tokens'
import { isLunes } from '../../utils/nativeToken'
import { maxSpendableNative } from '../../utils/gasReserve'
import { useVerifiedDecimals } from '../home/modals/chooseToken/tokenDecimals'
import { feeBlockReason, networkFeeRow } from '../home/networkFee'
import { routedAddress, usePairStatus } from './pairStatus'

type LiqTab = 'add' | 'remove'

/** Reserve refresh period while a deposit is being prepared. */
const POOL_REFRESH_MS = 10_000

// ─── Styled ─────────────────────────────────────────────────────

const Back = styled(LinkButton)`
  align-self: flex-start;
  color: ${C.muted};
  font-size: 14px;
  font-weight: 500;
  padding: 4px 0;
  &:hover {
    color: #fff;
  }
`

const ProBanner = styled.button`
  white-space: normal;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  padding: 12px 14px;
  border-radius: 14px;
  border: 1px solid ${C.primaryBorder};
  background: rgba(108, 56, 255, 0.1);
  color: #fff;
  text-align: left;
  transition: background-color 150ms ease;
  &:hover {
    background: rgba(108, 56, 255, 0.18);
  }
  > span {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  b {
    ${grotesk};
    display: block;
    font-weight: 600;
    font-size: 14px;
  }
  small {
    display: block;
    font-size: 12px;
    color: ${C.secondary};
    margin-top: 2px;
  }
`

const Box = styled.div<{ $error?: boolean }>`
  background: ${C.surface};
  border: 1px solid ${p => (p.$error ? 'rgba(255,93,105,0.6)' : C.border)};
  border-radius: 16px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  transition:
    border-color 150ms ease,
    box-shadow 150ms ease;
  &:focus-within {
    border-color: ${C.primary};
    box-shadow: 0 0 0 3px rgba(108, 56, 255, 0.25);
  }
`

const BoxHead = styled.div`
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
  color: ${C.muted};
  ${tabular};
`

const AmountRow = styled.div`
  display: flex;
  align-items: center;
  gap: 12px;
`

const AmountInput = styled.input`
  ${grotesk};
  ${tabular};
  flex: 1;
  min-width: 0;
  background: transparent;
  border: none;
  outline: none;
  color: #fff;
  font-size: 28px;
  font-weight: 500;
  padding: 0;
  &::placeholder {
    color: #6d6d6d;
  }
  @media (max-width: 759px) {
    font-size: 24px;
  }
`

const AmountRead = styled.div<{ $empty: boolean }>`
  ${grotesk};
  ${tabular};
  flex: 1;
  min-width: 0;
  font-size: 28px;
  font-weight: 500;
  color: ${p => (p.$empty ? '#6d6d6d' : '#fff')};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  @media (max-width: 759px) {
    font-size: 24px;
  }
`

const TokenBtn = styled.button`
  ${grotesk};
  display: flex;
  align-items: center;
  gap: 8px;
  height: 42px;
  padding: 0 10px 0 6px;
  border-radius: 999px;
  background: ${C.field};
  border: 1px solid ${C.borderStrong};
  color: #fff;
  font-weight: 600;
  font-size: 16px;
  flex-shrink: 0;
  &:hover {
    border-color: ${C.primary};
  }
`

const Hint = styled.div`
  font-size: 12px;
  color: ${C.muted};
  ${tabular};
`

const Preview = styled.div`
  border: 1px solid ${C.border};
  border-radius: 16px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  > b {
    ${grotesk};
    font-weight: 600;
    font-size: 14px;
    margin-bottom: 6px;
  }
`

const PRow = styled.div`
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 5px 0;
  font-size: 13px;
  > span:first-child {
    color: ${C.muted};
    display: flex;
    align-items: center;
    gap: 8px;
  }
  > span:last-child {
    font-weight: 500;
    text-align: right;
    ${tabular};
  }
`

const SigNote = styled.div`
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 12px;
  color: ${C.muted};
`

const PosBtn = styled.button<{ $on: boolean }>`
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 12px 14px;
  border-radius: 14px;
  border: 1px solid ${p => (p.$on ? C.primary : C.border)};
  background: ${p => (p.$on ? 'rgba(108,56,255,0.1)' : C.surface)};
  color: #fff;
  text-align: left;
  > div {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  b {
    ${grotesk};
    font-weight: 600;
  }
  small {
    font-size: 12px;
    color: ${C.muted};
    ${tabular};
  }
  > span {
    ${grotesk};
    ${tabular};
    font-weight: 600;
  }
`

const Pair = styled.span`
  display: flex;
  flex-shrink: 0;
  img + img {
    margin-left: -8px;
    border: 2px solid ${C.surface};
    box-sizing: content-box;
  }
`

const Pct = styled.span`
  ${grotesk};
  ${tabular};
  font-size: 36px;
  font-weight: 600;
`

const Range = styled.input`
  width: 100%;
  accent-color: ${C.primary};
`

const PctChip = styled.button<{ $on: boolean }>`
  ${grotesk};
  flex: 1;
  height: 36px;
  border-radius: 10px;
  border: none;
  background: ${p => (p.$on ? C.primary : C.field)};
  color: #fff;
  font-weight: 600;
  font-size: 13px;
`

const Dashed = styled.div`
  padding: 36px 20px;
  border-radius: 16px;
  border: 1px dashed ${C.borderStrong};
  text-align: center;
  font-size: 14px;
  color: ${C.muted};
  line-height: 1.5;
`

// ─── Helpers ────────────────────────────────────────────────────

const SS58_RE = /^[1-9A-HJ-NP-Za-km-z]{46,48}$/

// Native LUNES (routed via WLUNES by useLiquidity) + factory-listed tokens.
const POOL_TOKENS = buildPoolTokens(LIQUIDITY_TOKENS)

const bySymbol = (sym?: string | null): KnownToken | undefined =>
  sym
    ? POOL_TOKENS.find(t => t.symbol.toLowerCase() === sym.toLowerCase())
    : undefined

// Liquidity tokens in the shared TokenSelectModal shape
const SELECT_TOKENS: SelectToken[] = POOL_TOKENS.map((t, i) => ({
  id: i,
  icon: t.icon,
  acronym: t.symbol,
  token: t.name,
  tokenPrice: '',
  address: t.address,
  decimals: t.decimals,
  isNative: t.isNative
}))
const toSelect = (t?: { symbol: string } | null) =>
  t ? (SELECT_TOKENS.find(x => x.acronym === t.symbol) ?? null) : null

const toBig = (v: string | undefined | null) => {
  try {
    return BigInt(v || '0')
  } catch {
    return BigInt(0)
  }
}

const shareLabel = (s: number) => (s > 0 && s < 0.01 ? '<0.01' : s.toFixed(2))

// ─── Page ───────────────────────────────────────────────────────

const Pool: React.FC = () => {
  const sdk = useSDK()
  const tx = useTx()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const liquidity = useLiquidity()
  const {
    pools,
    positions,
    prices,
    pricesByAddress,
    refreshPools,
    refreshPositions
  } = usePools()

  const [tab, setTab] = useState<LiqTab>(
    params.get('tab') === 'remove' ? 'remove' : 'add'
  )
  const [picker, setPicker] = useState<'A' | 'B' | null>(null)
  const [balA, setBalA] = useState<number | null>(null)
  const [balB, setBalB] = useState<number | null>(null)
  const [approvals, setApprovals] = useState<KnownToken[] | null>(null)
  const [removeId, setRemoveId] = useState<string | null>(null)
  const [removePct, setRemovePct] = useState(50)
  const [balTick, setBalTick] = useState(0)
  const [fee, setFee] = useState<FeeState>({ status: 'idle' })

  const { tokenA, tokenB, amountA, amountB, poolInfo } = liquidity
  const connected = !!sdk.walletAddress

  // Pool existence comes from a strict factory lookup, not from the liquidity
  // hook (which reports "new pool" for any failed read). `missing` is the only
  // state in which the pool may be created.
  const pairSt = usePairStatus(tokenA, tokenB)
  const pairSettled = pairSt.state === 'exists' || pairSt.state === 'missing'
  const poolMissing = pairSt.state === 'missing'
  const poolLoaded =
    pairSt.state === 'exists' && poolInfo?.pairAddress === pairSt.pair
  // existing pair with no reserves yet: the first deposit sets the price
  const poolEmpty = poolLoaded && liquidity.isNewPool
  const isNewPool = poolMissing || poolEmpty
  const poolLive = poolLoaded && !liquidity.isNewPool

  // Configured decimals must match the contracts before any amount is scaled.
  const decimals = useVerifiedDecimals([tokenA, tokenB])

  // Initial pair from the URL (?a=SYM|ADDRESS&b=SYM|ADDRESS), default
  // WLUNES / LUSDT. A token address (e.g. from the listing wizard) that is
  // not in the known list is resolved on-chain via getTokenInfo.
  useEffect(() => {
    let cancelled = false
    const resolve = async (
      raw: string | null,
      fallback: string
    ): Promise<KnownToken | undefined> => {
      const known =
        bySymbol(raw) ??
        (raw ? POOL_TOKENS.find(t => t.address === raw) : undefined)
      if (known || !raw || !SS58_RE.test(raw))
        return known ?? bySymbol(fallback)
      try {
        const info = await sdk.getTokenInfo(raw)
        if (info?.symbol) {
          return {
            address: raw,
            symbol: info.symbol,
            name: info.name || info.symbol,
            decimals: info.decimals,
            icon: getTokenLogo(raw, info.symbol)
          }
        }
      } catch {
        /* unknown token — fall back below */
      }
      return bySymbol(fallback)
    }
    Promise.all([
      resolve(params.get('a'), 'WLUNES'),
      resolve(params.get('b'), 'LUSDT')
    ]).then(([a, b]) => {
      if (cancelled) return
      if (a) liquidity.setTokenA(a)
      if (b && b.address !== a?.address) liquidity.setTokenB(b)
    })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Wallet balances of the selected tokens
  useEffect(() => {
    const w = sdk.walletAddress
    const load = (t: KnownToken | null, set: (v: number | null) => void) => {
      if (!w || !t) return set(null)
      // Native LUNES: show what can be deposited after the gas reserve.
      const req = isLunes(t)
        ? sdk.getNativeBalance(w).then(raw => maxSpendableNative(raw))
        : sdk.getTokenBalance(t.address, w)
      req.then(raw => set(fromUnits(raw, t.decimals))).catch(() => set(null))
    }
    load(tokenA as KnownToken | null, setBalA)
    load(tokenB as KnownToken | null, setBalB)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenA, tokenB, sdk.walletAddress, balTick])

  const amtA = parseFloat(amountA) || 0
  const amtB = parseFloat(amountB) || 0

  // Which approvals the deposit needs (drives the signature note)
  useEffect(() => {
    if (!connected || amtA <= 0 || amtB <= 0) {
      setApprovals(null)
      return
    }
    let alive = true
    const t = setTimeout(() => {
      liquidity.getMissingApprovals().then(list => {
        if (alive) setApprovals(list as KnownToken[])
      })
    }, 350)
    return () => {
      alive = false
      clearTimeout(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, amountA, amountB, tokenA, tokenB])

  const poolFor = (addr?: string) =>
    addr ? pools.find(p => p.pairAddress === addr) : undefined
  const currentPool = poolFor(poolInfo?.pairAddress)

  // Network fee of the deposit: simulated by the node, shown before signing.
  // Only possible once the pair exists and no approval is pending.
  const pendingApprovals = approvals === null ? null : approvals.length
  useEffect(() => {
    const wallet = sdk.walletAddress
    if (
      !wallet ||
      !tokenA ||
      !tokenB ||
      amtA <= 0 ||
      amtB <= 0 ||
      pairSt.state === 'loading' ||
      decimals.pending ||
      !!decimals.blocking
    ) {
      setFee({ status: 'idle' })
      return
    }
    if (poolMissing) {
      setFee({
        status: 'unavailable',
        message: 'Estimated once the pool exists.'
      })
      return
    }
    if (!poolLoaded || pendingApprovals === null) {
      setFee({ status: 'idle' })
      return
    }
    let alive = true
    setFee({ status: 'loading' })
    const t = setTimeout(async () => {
      const nativeSide = isLunes(tokenA as KnownToken)
        ? 'A'
        : isLunes(tokenB as KnownToken)
          ? 'B'
          : undefined
      const r = await contractService.estimateAddLiquidityFee({
        tokenA: routedAddress(tokenA),
        tokenB: routedAddress(tokenB),
        amountA: sdk.parseAmount(amountA, tokenA.decimals),
        amountB: sdk.parseAmount(amountB, tokenB.decimals),
        nativeSide,
        to: wallet,
        deadline: sdk.calculateDeadline(20),
        address: wallet
      })
      if (!alive) return
      setFee(
        r.status === 'ok'
          ? { status: 'ok', estimate: r.estimate }
          : { status: 'unavailable', message: r.message }
      )
    }, 400)
    return () => {
      alive = false
      clearTimeout(t)
    }
    // inputs that change the call
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    sdk.walletAddress,
    amountA,
    amountB,
    tokenA,
    tokenB,
    pairSt.state,
    poolLoaded,
    poolMissing,
    pendingApprovals,
    decimals.pending,
    decimals.blocking
  ])
  const feeBlock = feeBlockReason(fee)

  // Keep the pool reserves (and therefore the paired amount and the minimums
  // derived from them) current while a deposit is being prepared.
  const preparing = poolLive && amtA > 0
  useEffect(() => {
    if (!preparing) return
    const t = setInterval(
      () => void liquidity.refreshPoolInfo(),
      POOL_REFRESH_MS
    )
    return () => clearInterval(t)
    // refreshPoolInfo is re-created with the selected tokens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preparing, tokenA, tokenB])

  const pickToken = (t: KnownToken) => {
    // LUNES and WLUNES are the same pool side (LUNES routes via WLUNES).
    if (picker === 'A') {
      if (sameRoutedToken(t, tokenB)) liquidity.setTokenB(tokenA)
      liquidity.setTokenA(t)
    } else if (picker === 'B') {
      if (sameRoutedToken(t, tokenA)) liquidity.setTokenA(tokenB)
      liquidity.setTokenB(t)
    }
    liquidity.setAmountA('')
    liquidity.setAmountB('')
    setPicker(null)
  }

  // USD estimates are keyed by the token's ADDRESS (LUNES prices as WLUNES):
  // a token that calls itself "LUSDT" gets no price.
  const priceOf = (t: KnownToken | null) =>
    t ? pricesByAddress[routedAddress(t).toLowerCase()] : undefined
  const priceA = priceOf(tokenA as KnownToken | null)
  const priceB = priceOf(tokenB as KnownToken | null)

  // ── Add: preview ─────────────────────────────────────────────
  const preview = useMemo(() => {
    if (!tokenA || !tokenB) return null
    const aWei = toBig(sdk.parseAmount(amountA || '0', tokenA.decimals))
    const bWei = toBig(sdk.parseAmount(amountB || '0', tokenB.decimals))
    let rate: number | null = null
    let share = 0
    let lp = 0
    if (poolInfo && poolLive) {
      rate = poolInfo.rate
      const rA = toBig(poolInfo.reserveA)
      const supply = toBig(poolInfo.totalSupply)
      if (aWei > BigInt(0) && rA > BigInt(0)) {
        share = (Number(aWei) / Number(rA + aWei)) * 100
        lp = fromUnits((aWei * supply) / rA, LP_DECIMALS)
      }
    } else {
      rate = amtA > 0 && amtB > 0 ? amtB / amtA : null
      share = amtA > 0 ? 100 : 0
      if (aWei > BigInt(0) && bWei > BigInt(0)) {
        // first deposit: sqrt(a·b) minus the locked minimum liquidity
        lp = Math.max(0, Math.sqrt(Number(aWei) * Number(bWei)) - 1000)
        lp = lp / Math.pow(10, LP_DECIMALS)
      }
    }
    return { rate, share, lp }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokenA, tokenB, amountA, amountB, poolInfo, poolLive, isNewPool])

  // ── Add: CTA ─────────────────────────────────────────────────
  const runAdd = async () => {
    if (!tokenA || !tokenB) return
    // Re-check at click time: a stale or failed lookup never starts a flow.
    if (
      !pairSettled ||
      pairSt.key !== `${routedAddress(tokenA)}|${routedAddress(tokenB)}`
    )
      return
    const need = (await liquidity.getMissingApprovals()) as KnownToken[]
    const a = tokenA.symbol
    const b = tokenB.symbol
    const summary = `${fmt(amtA)} ${a} + ${fmt(amtB)} ${b}`
    const createStep: TxStep[] = poolMissing
      ? [
          {
            // First step: the factory must hold the pair before anything is
            // approved or deposited. A failure stops the whole flow.
            label: 'Create pool',
            wallet: true,
            run: async () => {
              const account = sdk.walletAddress
                ? getWalletAccount(sdk.walletAddress)
                : undefined
              if (!account) throw new Error('Could not find the wallet account')
              await contractService.createPair(
                routedAddress(tokenA),
                routedAddress(tokenB),
                account
              )
              pairSt.refresh()
              await liquidity.refreshPoolInfo()
              return true
            }
          }
        ]
      : []
    const steps: TxStep[] = [
      ...createStep,
      ...need.map(t => ({
        label: `Approve ${t.symbol} spending`,
        wallet: true,
        run: () =>
          liquidity.approve(
            t.address,
            sdk.parseAmount(t.symbol === a ? amountA : amountB, t.decimals),
            t.symbol
          )
      })),
      {
        label: 'Sign deposit in your wallet',
        wallet: true,
        run: () => liquidity.addLiquidity()
      },
      { label: 'Waiting for block confirmation' }
    ]
    tx.run({
      type: 'liquidity',
      title: poolMissing ? 'Creating pool' : 'Adding liquidity',
      summary,
      actTitle: `${poolMissing ? 'Create pool' : 'Add liquidity'} · ${a}/${b}`,
      successTitle: poolMissing ? 'Pool created' : 'Liquidity added',
      steps,
      onSuccess: () => {
        setBalTick(x => x + 1)
        refreshPools()
      }
    })
  }

  let addCta: { label: string; on?: () => void; ok: boolean }
  if (!connected)
    addCta = { label: 'Connect wallet', ok: true, on: openWalletModal }
  else if (!tokenA || !tokenB) addCta = { label: 'Select a token', ok: false }
  else if (decimals.blocking)
    addCta = { label: 'Token decimals not verified', ok: false }
  else if (decimals.pending) addCta = { label: 'Verifying tokens…', ok: false }
  else if (pairSt.state === 'error')
    addCta = {
      label: 'Pool lookup failed — retry',
      ok: true,
      on: pairSt.refresh
    }
  else if (!pairSettled) addCta = { label: 'Checking pool…', ok: false }
  else if (amtA <= 0) addCta = { label: 'Enter an amount', ok: false }
  else if (isNewPool && amtB <= 0)
    addCta = { label: 'Enter the paired amount', ok: false }
  else if (!isNewPool && !poolLive)
    addCta = { label: 'Loading pool…', ok: false }
  else if (balA !== null && amtA > balA)
    addCta = { label: `Insufficient ${tokenA.symbol} balance`, ok: false }
  else if (balB !== null && amtB > balB)
    addCta = { label: `Insufficient ${tokenB.symbol} balance`, ok: false }
  else if (feeBlock)
    addCta = { label: 'Not enough LUNES for the network fee', ok: false }
  else
    addCta = {
      label: poolMissing ? 'Create pool & add liquidity' : 'Add liquidity',
      ok: true,
      on: runAdd
    }

  const sigList = approvals ?? []
  const sigSteps = [
    ...(poolMissing ? ['create pool'] : []),
    ...sigList.map(t => 'approve ' + t.symbol),
    'deposit'
  ]
  const sigN = sigSteps.length
  const sigNote = `${sigN} wallet signature${sigN > 1 ? 's' : ''}: ${sigSteps.join(' · ')}`

  // ── Remove ───────────────────────────────────────────────────
  const myPos = useMemo(
    () =>
      Object.values(positions)
        .map(p => ({ pos: p, pool: poolFor(p.pairAddress) }))
        .filter((x): x is { pos: typeof x.pos; pool: PoolModel } => !!x.pool),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [positions, pools]
  )

  // Preselect the pair from the URL, else the first position
  useEffect(() => {
    if (myPos.length === 0) return
    if (removeId && myPos.some(x => x.pos.pairAddress === removeId)) return
    const a = params.get('a')
    const b = params.get('b')
    const pair = params.get('pair')
    const fromUrl = myPos.find(
      x =>
        x.pos.pairAddress === pair ||
        (x.pool.token0.symbol === a && x.pool.token1.symbol === b) ||
        (x.pool.token0.symbol === b && x.pool.token1.symbol === a)
    )
    setRemoveId((fromUrl ?? myPos[0]).pos.pairAddress)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [myPos])

  const sel = myPos.find(x => x.pos.pairAddress === removeId)

  // The remove flow needs useLiquidity on the selected pair
  useEffect(() => {
    if (tab !== 'remove' || !sel) return
    const t0 = sel.pool.token0
    const t1 = sel.pool.token1
    if (tokenA?.address !== t0.address || tokenB?.address !== t1.address) {
      liquidity.setTokenA(t0)
      liquidity.setTokenB(t1)
      liquidity.setAmountA('')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, sel?.pos.pairAddress])

  const removeLp = sel
    ? (toBig(sel.pos.lpBalance) * BigInt(removePct)) / BigInt(100)
    : BigInt(0)
  const receive = sel
    ? (() => {
        const supply = toBig(sel.pool.totalSupply)
        if (supply <= BigInt(0)) return [0, 0]
        return [
          fromUnits(
            (removeLp * toBig(sel.pool.reserve0)) / supply,
            sel.pool.token0.decimals
          ),
          fromUnits(
            (removeLp * toBig(sel.pool.reserve1)) / supply,
            sel.pool.token1.decimals
          )
        ]
      })()
    : [0, 0]

  const runRemove = async () => {
    if (!sel) return
    const lp = removeLp.toString()
    const pair = `${sel.pool.token0.symbol}/${sel.pool.token1.symbol}`
    const pct = removePct
    const needLp = await liquidity.needsLpApproval(lp)
    const steps: TxStep[] = [
      ...(needLp
        ? [
            {
              label: 'Approve LP token spending',
              wallet: true,
              run: () => liquidity.approve(sel.pool.pairAddress, lp, 'LP token')
            }
          ]
        : []),
      {
        label: 'Sign withdrawal in your wallet',
        wallet: true,
        run: () => liquidity.removeLiquidity(lp)
      },
      { label: 'Waiting for block confirmation' }
    ]
    tx.run({
      type: 'liquidity',
      title: 'Removing liquidity',
      summary: `${pct}% of ${pair}`,
      actTitle: `Remove ${pct}% · ${pair}`,
      successTitle: 'Liquidity removed',
      steps,
      onSuccess: () => {
        setBalTick(x => x + 1)
        refreshPools()
        refreshPositions()
      }
    })
  }

  let removeCta: { label: string; on?: () => void; ok: boolean }
  if (!connected)
    removeCta = {
      label: 'Connect wallet',
      ok: true,
      on: openWalletModal
    }
  else if (!sel) removeCta = { label: 'No positions to remove', ok: false }
  else if (
    poolInfo?.pairAddress !== sel.pos.pairAddress ||
    removeLp <= BigInt(0)
  )
    removeCta = { label: 'Loading position…', ok: false }
  else removeCta = { label: 'Remove liquidity', ok: true, on: runRemove }

  const tokenButton = (t: KnownToken | null, side: 'A' | 'B') => (
    <TokenBtn
      onClick={() => setPicker(side)}
      aria-label={`Select token ${side === 'A' ? 'to deposit' : 'to pair'}`}
    >
      {t ? (
        <>
          <TokenIcon address={t.address} symbol={t.symbol} size={28} />
          {t.symbol}
        </>
      ) : (
        <span style={{ paddingLeft: 6 }}>Select</span>
      )}
      <ChevronDown size={16} color={C.muted} strokeWidth={2} />
    </TokenBtn>
  )

  return (
    <Page $max={520} style={{ gap: 12 }}>
      <Back onClick={() => navigate('/pools')}>
        <ArrowLeft size={16} strokeWidth={2} />
        All pools
      </Back>

      <MainCard style={{ background: C.bg }}>
        <ProBanner onClick={() => navigate('/pool/asymmetric')}>
          <span>
            <Zap size={18} color={C.primaryText2} strokeWidth={1.75} />
            <span>
              <b>Asymmetric liquidity — Pro mode</b>
              <small>Parametric curves, templates and AI delegation</small>
            </span>
          </span>
          <ChevronRight size={18} color={C.primaryText2} />
        </ProBanner>

        <Tabs<LiqTab>
          block
          ariaLabel="Liquidity action"
          value={tab}
          onChange={setTab}
          items={[
            { value: 'add', label: 'Add' },
            { value: 'remove', label: 'Remove' }
          ]}
        />

        {tab === 'add' ? (
          <TabPanel key="add">
            <Box $error={connected && balA !== null && amtA > balA}>
              <BoxHead>
                <span>Deposit</span>
                {connected && balA !== null && (
                  <span
                    style={{ color: amtA > balA ? C.criticalText : C.muted }}
                  >
                    Balance: {fmt(balA)}
                  </span>
                )}
              </BoxHead>
              <AmountRow>
                <AmountInput
                  value={amountA}
                  onChange={e =>
                    liquidity.setAmountA(cleanAmount(e.target.value))
                  }
                  placeholder="0"
                  inputMode="decimal"
                  aria-label="Deposit amount"
                  data-bare=""
                />
                {tokenButton(tokenA as KnownToken | null, 'A')}
              </AmountRow>
              <Hint>
                {amtA > 0 && priceA
                  ? '≈ ' + usdFull(amtA * priceA)
                  : 'Enter the amount of the first token'}
              </Hint>
            </Box>

            <Box $error={connected && balB !== null && amtB > balB}>
              <BoxHead>
                <span>
                  {isNewPool
                    ? 'Paired amount (sets the starting price)'
                    : 'Paired amount (set by pool price)'}
                </span>
                {connected && balB !== null && (
                  <span
                    style={{ color: amtB > balB ? C.criticalText : C.muted }}
                  >
                    Balance: {fmt(balB)}
                  </span>
                )}
              </BoxHead>
              <AmountRow>
                {isNewPool ? (
                  <AmountInput
                    value={amountB}
                    onChange={e =>
                      liquidity.setAmountB(cleanAmount(e.target.value))
                    }
                    placeholder="0"
                    inputMode="decimal"
                    aria-label="Paired amount"
                    data-bare=""
                  />
                ) : (
                  <AmountRead $empty={amtB <= 0} aria-live="polite">
                    {amtB > 0 ? fmt(amtB) : '0'}
                  </AmountRead>
                )}
                {tokenButton(tokenB as KnownToken | null, 'B')}
              </AmountRow>
              <Hint>
                {amtB > 0 && priceB
                  ? '≈ ' + usdFull(amtB * priceB)
                  : isNewPool
                    ? 'You choose the starting ratio'
                    : 'Calculated automatically'}
              </Hint>
            </Box>

            {poolMissing && tokenA && tokenB && (
              <Notice $tone="primary">
                No pool exists for this pair yet. Your first transaction creates
                it, then you will be the first provider and your deposit sets
                the starting price.
              </Notice>
            )}
            {poolEmpty && tokenA && tokenB && (
              <Notice $tone="primary">
                This pool has no liquidity yet. You will be the first provider
                and your deposit sets the starting price.
              </Notice>
            )}
            {pairSt.state === 'error' && tokenA && tokenB && (
              <Notice $tone="critical">
                Could not check whether this pool exists. Nothing was sent;
                retry in a moment.
              </Notice>
            )}
            {decimals.blocking && (
              <Notice $tone="critical">{decimals.blocking}</Notice>
            )}
            {liquidity.error && !poolInfo && pairSt.state !== 'missing' && (
              <Notice $tone="critical">{liquidity.error}</Notice>
            )}
            {feeBlock && <Notice $tone="critical">{feeBlock}</Notice>}

            <Preview>
              <b>Position preview</b>
              <PRow>
                <span>Rate</span>
                <span>
                  {tokenA && tokenB && preview?.rate
                    ? `1 ${tokenA.symbol} = ${fmt(preview.rate)} ${tokenB.symbol}`
                    : '—'}
                </span>
              </PRow>
              <PRow>
                <span>Share of pool</span>
                <span>
                  {amtA > 0 && preview ? shareLabel(preview.share) + '%' : '—'}
                </span>
              </PRow>
              <PRow>
                <span>LP tokens received</span>
                <span>
                  {amtA > 0 && preview && preview.lp > 0
                    ? '≈ ' + fmt(preview.lp)
                    : '—'}
                </span>
              </PRow>
              <PRow>
                <span>Pool APR</span>
                <span
                  style={{
                    color:
                      currentPool && currentPool.apr !== null && !isNewPool
                        ? C.success
                        : '#fff'
                  }}
                  title={
                    !isNewPool && (!currentPool || currentPool.apr === null)
                      ? 'APR needs a reliable 24h volume source, which does not exist yet.'
                      : undefined
                  }
                >
                  {isNewPool
                    ? 'New pool'
                    : currentPool && currentPool.apr !== null
                      ? currentPool.apr.toFixed(1) + '%'
                      : '—'}
                </span>
              </PRow>
              {(() => {
                const row = networkFeeRow(fee)
                return (
                  <PRow>
                    <span>{row.label}</span>
                    <span title={row.tip}>{row.value}</span>
                  </PRow>
                )
              })()}
            </Preview>

            {connected && amtA > 0 && approvals !== null && (
              <SigNote>
                <Info size={14} strokeWidth={2} />
                {sigNote}
              </SigNote>
            )}

            <Button size="xl" block disabled={!addCta.ok} onClick={addCta.on}>
              {addCta.label}
            </Button>
          </TabPanel>
        ) : (
          <TabPanel key="remove">
            {connected && sel ? (
              <>
                <div
                  style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
                >
                  <span style={{ fontSize: 13, color: C.muted }}>
                    Your positions
                  </span>
                  {myPos.map(({ pos, pool }) => (
                    <PosBtn
                      key={pos.pairAddress}
                      $on={pos.pairAddress === sel.pos.pairAddress}
                      aria-pressed={pos.pairAddress === sel.pos.pairAddress}
                      onClick={() => setRemoveId(pos.pairAddress)}
                    >
                      <Pair>
                        <TokenIcon
                          address={pool.token0.address}
                          symbol={pool.token0.symbol}
                          size={28}
                        />
                        <TokenIcon
                          address={pool.token1.address}
                          symbol={pool.token1.symbol}
                          size={28}
                        />
                      </Pair>
                      <div>
                        <b>
                          {pool.token0.symbol} / {pool.token1.symbol}
                        </b>
                        <small>
                          {fmt(fromUnits(pos.lpBalance, LP_DECIMALS))} LP ·{' '}
                          {shareLabel(pos.share)}% of pool
                        </small>
                      </div>
                      <span>
                        {pos.valueUsd === null ? '—' : usd(pos.valueUsd)}
                      </span>
                    </PosBtn>
                  ))}
                </div>

                <Box>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'baseline'
                    }}
                  >
                    <span style={{ fontSize: 13, color: C.muted }}>
                      Amount to remove
                    </span>
                    <Pct>{removePct}%</Pct>
                  </div>
                  <Range
                    type="range"
                    min={1}
                    max={100}
                    step={1}
                    value={removePct}
                    onChange={e => setRemovePct(+e.target.value)}
                    aria-label="Percentage to remove"
                  />
                  <div style={{ display: 'flex', gap: 6 }}>
                    {[25, 50, 75, 100].map(v => (
                      <PctChip
                        key={v}
                        $on={removePct === v}
                        onClick={() => setRemovePct(v)}
                      >
                        {v === 100 ? 'Max' : v + '%'}
                      </PctChip>
                    ))}
                  </div>
                </Box>

                <Preview>
                  <b>You will receive</b>
                  {[sel.pool.token0, sel.pool.token1].map((t, i) => (
                    <PRow key={t.address} style={{ fontSize: 14 }}>
                      <span style={{ color: '#fff' }}>
                        <TokenIcon
                          address={t.address}
                          symbol={t.symbol}
                          size={20}
                        />
                        {t.symbol}
                      </span>
                      <span>{fmt(receive[i])}</span>
                    </PRow>
                  ))}
                </Preview>
              </>
            ) : (
              <Dashed>
                {connected
                  ? 'You have no liquidity positions yet.'
                  : 'Connect your wallet to see the positions you can withdraw.'}
              </Dashed>
            )}
            <Button
              size="xl"
              block
              disabled={!removeCta.ok}
              onClick={removeCta.on}
            >
              {removeCta.label}
            </Button>
          </TabPanel>
        )}
      </MainCard>

      <TokenSelectModal
        open={picker !== null}
        onClose={() => setPicker(null)}
        onSelect={t => {
          const k = bySymbol(t.acronym)
          if (k) pickToken(k)
        }}
        selected={toSelect(picker === 'A' ? tokenA : tokenB)}
        other={toSelect(picker === 'A' ? tokenB : tokenA)}
        tokens={SELECT_TOKENS}
        prices={prices}
      />
    </Page>
  )
}

export default Pool
