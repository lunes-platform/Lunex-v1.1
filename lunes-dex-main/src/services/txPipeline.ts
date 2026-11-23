/**
 * txPipeline — the single path every ink! contract write of the DEX takes.
 *
 *   1. Dry-run with ONE simulation ceiling (DEFAULT_DRY_RUN_GAS_CEILING,
 *      overridable by env).
 *   2. Fail closed before the wallet prompt: a pallet-level error, a revert
 *      flag, or an ink! `Err(..)` inside an Ok envelope rejects with a typed
 *      TxPipelineError. No valid `gasRequired` → no transaction (there is no
 *      fixed fallback limit).
 *   3. gasLimit = gasRequired × (1 + margin) on refTime AND proofSize, capped
 *      at the simulation ceiling.
 *   4. Network fee estimated by the node (`tx.paymentInfo(address)`); the
 *      send is blocked when free native balance < fee + value + storage
 *      deposit charge + existential deposit.
 *   5. signAndSend settles on every terminal status (Finalized, dispatchError
 *      in block or at finality, Dropped, Invalid, Usurped, Retracted,
 *      FinalityTimeout) and always unsubscribes. Success = Finalized only.
 *   6. dispatchError is decoded from chain metadata (registry.findMetaError).
 *
 * Env (build-time, REACT_APP_*):
 *   REACT_APP_TX_GAS_MARGIN_PCT        integer 0..100, default 20
 *   REACT_APP_TX_DRY_RUN_REF_TIME      positive integer, default 500000000000
 *   REACT_APP_TX_DRY_RUN_PROOF_SIZE    positive integer, default 5000000
 */
import type { ApiPromise } from '@polkadot/api'
import { compactAddLength } from '@polkadot/util'
import { randomAsU8a } from '@polkadot/util-crypto'
import { getSignerFor } from '../wallet/activeWallet'
import { readEnv } from '../utils/env'

export type Weight = { refTime: bigint; proofSize: bigint }

export type TxErrorCode =
  | 'DRY_RUN_FAILED'
  | 'CONTRACT_ERROR'
  | 'NO_GAS_ESTIMATE'
  | 'GAS_ABOVE_CEILING'
  | 'FEE_ESTIMATE_FAILED'
  | 'INSUFFICIENT_FEE_BALANCE'
  | 'DISPATCH_ERROR'
  | 'DROPPED'
  | 'INVALID'
  | 'USURPED'
  | 'RETRACTED'
  | 'FINALITY_TIMEOUT'

/** Typed failure of the pipeline. `outcomeUnknown` = the extrinsic may still
 *  land on-chain; the UI must tell the user to check before retrying. */
export class TxPipelineError extends Error {
  readonly code: TxErrorCode
  readonly variant?: string
  readonly outcomeUnknown: boolean

  constructor(
    code: TxErrorCode,
    message: string,
    opts: { variant?: string; outcomeUnknown?: boolean } = {}
  ) {
    super(message)
    this.name = 'TxPipelineError'
    this.code = code
    this.variant = opts.variant
    this.outcomeUnknown = opts.outcomeUnknown ?? false
  }
}

export const isTxPipelineError = (e: unknown): e is TxPipelineError =>
  e instanceof TxPipelineError

// ── Gas ──────────────────────────────────────────────────────────

/** Dry-run gas limit. proofSize must be generous: swaps go through nested
 *  cross-contract calls (router → factory → pair → psp22). */
export const DEFAULT_DRY_RUN_GAS_CEILING: Weight = {
  refTime: BigInt('500000000000'),
  proofSize: BigInt('5000000')
}
export const DEFAULT_GAS_MARGIN_PCT = 20
const MAX_GAS_MARGIN_PCT = 100

const positiveBigint = (raw: string): bigint | null => {
  const v = raw.trim()
  if (!/^\d+$/.test(v)) return null
  const n = BigInt(v)
  return n > BigInt(0) ? n : null
}

export const dryRunGasCeiling = (): Weight => ({
  refTime:
    positiveBigint(readEnv(() => process.env.REACT_APP_TX_DRY_RUN_REF_TIME)) ??
    DEFAULT_DRY_RUN_GAS_CEILING.refTime,
  proofSize:
    positiveBigint(
      readEnv(() => process.env.REACT_APP_TX_DRY_RUN_PROOF_SIZE)
    ) ?? DEFAULT_DRY_RUN_GAS_CEILING.proofSize
})

export const gasMarginPct = (): number => {
  const raw = readEnv(() => process.env.REACT_APP_TX_GAS_MARGIN_PCT).trim()
  if (!/^\d+$/.test(raw)) return DEFAULT_GAS_MARGIN_PCT
  const n = Number(raw)
  return n <= MAX_GAS_MARGIN_PCT ? n : DEFAULT_GAS_MARGIN_PCT
}

/** WeightV2 codec for a dry-run at the shared ceiling. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const makeDryRunGas = (api: ApiPromise): any =>
  api.registry.createType('WeightV2', dryRunGasCeiling())

/** Codec / bigint / number / digit string → bigint, or null. */
const toBigint = (v: unknown): bigint | null => {
  try {
    if (typeof v === 'bigint') return v
    if (typeof v === 'number')
      return Number.isSafeInteger(v) ? BigInt(v) : null
    if (typeof v === 'string')
      return /^\d+$/.test(v.trim()) ? BigInt(v.trim()) : null
    if (v && typeof v === 'object') {
      const o = v as { toBigInt?: () => bigint; toString?: () => string }
      if (typeof o.toBigInt === 'function') return o.toBigInt()
      if (typeof o.toString === 'function') {
        const s = o.toString().replace(/,/g, '')
        return /^\d+$/.test(s) ? BigInt(s) : null
      }
    }
  } catch {
    // fall through
  }
  return null
}

/** Full WeightV2 (refTime AND proofSize, both > 0), or null. */
export const readWeight = (w: unknown): Weight | null => {
  if (!w || typeof w !== 'object') return null
  const o = w as Record<string, unknown>
  const refTime = toBigint(o.refTime)
  const proofSize = toBigint(o.proofSize)
  if (refTime === null || proofSize === null) return null
  if (refTime <= BigInt(0) || proofSize <= BigInt(0)) return null
  return { refTime, proofSize }
}

const ceilPct = (v: bigint, pct: number): bigint => {
  const num = v * BigInt(100 + pct)
  const hundred = BigInt(100)
  return (num + hundred - BigInt(1)) / hundred
}

/** gasRequired × (1 + pct%) per dimension, capped at the ceiling. A
 *  requirement already above the ceiling is refused (never under-funded). */
export const withGasMargin = (
  required: Weight,
  pct: number = gasMarginPct(),
  ceiling: Weight = dryRunGasCeiling()
): Weight => {
  if (
    required.refTime > ceiling.refTime ||
    required.proofSize > ceiling.proofSize
  ) {
    throw new TxPipelineError(
      'GAS_ABOVE_CEILING',
      'This operation needs more gas than the simulation ceiling allows.'
    )
  }
  const refTime = ceilPct(required.refTime, pct)
  const proofSize = ceilPct(required.proofSize, pct)
  return {
    refTime: refTime < ceiling.refTime ? refTime : ceiling.refTime,
    proofSize: proofSize < ceiling.proofSize ? proofSize : ceiling.proofSize
  }
}

const gasLimitFrom = (gasRequired: unknown): Weight => {
  const required = readWeight(gasRequired)
  if (!required) {
    throw new TxPipelineError(
      'NO_GAS_ESTIMATE',
      'The network did not return a gas estimate — nothing was sent.'
    )
  }
  return withGasMargin(required)
}

// ── ink! Result inspection ───────────────────────────────────────

/** Walks ink! `Result` envelopes (`{ok:{ok:v}}`, LangError at the outer
 *  layer) and returns the first `Err` payload, or null when Ok. */
export const findInkErr = (json: unknown): { err: unknown } | null => {
  let v = json
  for (let depth = 0; depth < 8 && v && typeof v === 'object'; depth++) {
    const o = v as Record<string, unknown>
    if ('err' in o || 'Err' in o) return { err: 'err' in o ? o.err : o.Err }
    if ('ok' in o || 'Ok' in o) {
      v = 'ok' in o ? o.ok : o.Ok
      continue
    }
    break
  }
  return null
}

/** Variant path of an Err payload: `{psp22:{insufficientBalance:null}}` →
 *  'psp22.insufficientBalance'. */
export const inkErrVariant = (found: { err: unknown } | null): string | null => {
  if (!found) return null
  const parts: string[] = []
  let e = found.err
  for (let depth = 0; depth < 4; depth++) {
    if (typeof e === 'string') {
      parts.push(e)
      break
    }
    if (e && typeof e === 'object') {
      const key = Object.keys(e as object)[0]
      if (!key) break
      parts.push(key)
      e = (e as Record<string, unknown>)[key]
      continue
    }
    if (e !== null && e !== undefined) parts.push(String(e))
    break
  }
  return parts.length ? parts.join('.') : 'Unknown'
}

export type DescribeContractError = (err: unknown, variant: string) => string

const defaultDescribe: DescribeContractError = (_err, variant) =>
  `The contract would reject this call (${variant}).`

// ── Dispatch errors ──────────────────────────────────────────────

const MODULE_ERROR_MESSAGES: Record<string, string> = {
  'contracts.ContractReverted':
    'The contract reverted. Check token balances and approvals.',
  'contracts.ContractTrapped': 'The contract trapped while executing.',
  'contracts.OutOfGas': 'The transaction ran out of gas.',
  'contracts.StorageDepositNotEnoughFunds':
    'Not enough LUNES for the storage deposit.',
  'contracts.StorageDepositLimitExhausted':
    'Not enough LUNES for the storage deposit.',
  'balances.InsufficientBalance': 'Insufficient LUNES balance.'
}

/** Human message for a DispatchError, resolved from chain metadata. The
 *  `section.name` token is always kept so callers can still match on it. */
export const decodeDispatchError = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  dispatchError: any // eslint-disable-line @typescript-eslint/no-explicit-any
): string => {
  try {
    if (dispatchError?.isModule && api?.registry?.findMetaError) {
      const meta = api.registry.findMetaError(dispatchError.asModule) as {
        section: string
        name: string
      }
      const key = `${meta.section}.${meta.name}`
      const msg = MODULE_ERROR_MESSAGES[key]
      return msg ? `${msg} (${key})` : key
    }
  } catch {
    // metadata could not resolve it — fall back to the raw error
  }
  return String(dispatchError?.toString?.() ?? dispatchError)
}

// ── Dry-run inspection ───────────────────────────────────────────

type DryRunLike = {
  result?: {
    isErr?: boolean
    asErr?: unknown
    asOk?: { flags?: { isRevert?: boolean } }
  }
  output?: { toJSON?: () => unknown } | null
}

/** Throws a typed error when the simulation says the call would fail. */
export const assertDryRunOk = (
  api: ApiPromise,
  dry: DryRunLike,
  describeError: DescribeContractError = defaultDescribe
): void => {
  const result = dry?.result
  if (!result) {
    throw new TxPipelineError(
      'DRY_RUN_FAILED',
      'The network did not return a simulation result — nothing was sent.'
    )
  }
  if (result.isErr) {
    throw new TxPipelineError(
      'DRY_RUN_FAILED',
      decodeDispatchError(api, result.asErr)
    )
  }
  const found = findInkErr(dry.output?.toJSON?.())
  if (found) {
    const variant = inkErrVariant(found) ?? 'Unknown'
    throw new TxPipelineError(
      'CONTRACT_ERROR',
      describeError(found.err, variant),
      { variant }
    )
  }
  if (result.asOk?.flags?.isRevert) {
    throw new TxPipelineError(
      'CONTRACT_ERROR',
      'The contract would revert this call — nothing was sent.'
    )
  }
}

// ── Fee estimate + balance guard ─────────────────────────────────

export type TxEstimate = {
  gasLimit: Weight
  /** Network fee estimated by the node (planck). */
  partialFee: bigint
  /** fee + value + storage deposit charge + existential deposit (planck). */
  requiredFree: bigint
  freeBalance: bigint
}

const formatLunes = (planck: bigint): string => {
  const s = planck.toString().padStart(9, '0')
  const int = s.slice(0, -8)
  const frac = s.slice(-8).replace(/0+$/, '')
  return frac ? `${int}.${frac}` : int
}

const storageCharge = (storageDeposit: unknown): bigint => {
  const sd = storageDeposit as { isCharge?: boolean; asCharge?: unknown }
  if (sd?.isCharge) return toBigint(sd.asCharge) ?? BigInt(0)
  return BigInt(0)
}

const estimateAndGuard = async (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  address: string,
  gasLimit: Weight,
  value: string | undefined,
  storageDeposit: unknown
): Promise<TxEstimate> => {
  let partialFee: bigint | null = null
  let freeBalance: bigint | null = null
  let ed: bigint | null = null
  try {
    const [info, account] = await Promise.all([
      tx.paymentInfo(address),
      api.query.system.account(address)
    ])
    partialFee = toBigint(info?.partialFee)
    freeBalance = toBigint(account?.data?.free)
    ed = toBigint(api.consts?.balances?.existentialDeposit)
  } catch {
    // handled below (fail closed)
  }
  if (partialFee === null || freeBalance === null || ed === null) {
    throw new TxPipelineError(
      'FEE_ESTIMATE_FAILED',
      'Could not estimate the network fee — nothing was sent. Try again.'
    )
  }
  const val = value !== undefined ? (toBigint(value) ?? null) : BigInt(0)
  if (val === null) {
    throw new TxPipelineError('FEE_ESTIMATE_FAILED', 'Invalid call value.')
  }
  const requiredFree = partialFee + val + storageCharge(storageDeposit) + ed
  if (freeBalance < requiredFree) {
    throw new TxPipelineError(
      'INSUFFICIENT_FEE_BALANCE',
      `Not enough LUNES to pay the network fee: needs ${formatLunes(
        requiredFree
      )} LUNES free (fee ≈ ${formatLunes(partialFee)}), has ${formatLunes(
        freeBalance
      )}.`
    )
  }
  return { gasLimit, partialFee, requiredFree, freeBalance }
}

// ── Submission ───────────────────────────────────────────────────

export type TxOutcome = {
  txHash: string
  /** Finalized block hash (proof for the API). */
  blockHash: string
  partialFee: bigint
  events: unknown[]
}

const TERMINAL: Array<{
  flag: string
  code: TxErrorCode
  message: string
  outcomeUnknown: boolean
}> = [
  {
    flag: 'isDropped',
    code: 'DROPPED',
    message: 'The network dropped the transaction — it was not included.',
    outcomeUnknown: false
  },
  {
    flag: 'isInvalid',
    code: 'INVALID',
    message: 'The network rejected the transaction as invalid.',
    outcomeUnknown: false
  },
  {
    flag: 'isUsurped',
    code: 'USURPED',
    message: 'Another transaction with the same nonce replaced this one.',
    outcomeUnknown: false
  },
  {
    flag: 'isRetracted',
    code: 'RETRACTED',
    message:
      'The block holding the transaction was retracted. Check your history before retrying.',
    outcomeUnknown: true
  },
  {
    flag: 'isFinalityTimeout',
    code: 'FINALITY_TIMEOUT',
    message:
      'Finality was not reached in time. Check your history before retrying.',
    outcomeUnknown: true
  }
]

const hex = (v: unknown): string => {
  const o = v as { toHex?: () => string } | undefined
  return typeof o?.toHex === 'function' ? o.toHex() : ''
}

/** Signs and sends; settles on every terminal status, always unsubscribes. */
export const watchUntilFinalized = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  address: string,
  partialFee: bigint,
  onBroadcast?: () => void
): Promise<TxOutcome> => {
  const signer = getSignerFor(address)
  return new Promise<TxOutcome>((resolve, reject) => {
    let done = false
    let unsub: (() => void) | null = null
    let broadcast = false
    const settle = (fn: () => void) => {
      if (done) return
      done = true
      fn()
      if (unsub) {
        try {
          unsub()
        } catch {
          // already closed
        }
      }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const onStatus = (res: any) => {
      if (done) return
      const status = res?.status ?? {}
      if (!broadcast && status.isFuture !== true) {
        broadcast = true
        onBroadcast?.()
      }
      if (res?.dispatchError) {
        settle(() =>
          reject(
            new TxPipelineError(
              'DISPATCH_ERROR',
              decodeDispatchError(api, res.dispatchError)
            )
          )
        )
        return
      }
      if (status.isFinalized) {
        settle(() =>
          resolve({
            txHash: hex(res.txHash),
            blockHash: hex(status.asFinalized),
            partialFee,
            events: Array.isArray(res.events) ? res.events : []
          })
        )
        return
      }
      const terminal = TERMINAL.find(t => status[t.flag] === true)
      if (terminal) {
        settle(() =>
          reject(
            new TxPipelineError(terminal.code, terminal.message, {
              outcomeUnknown: terminal.outcomeUnknown
            })
          )
        )
      }
      // Future / Ready / Broadcast / InBlock without error → keep waiting.
    }

    let sent: Promise<() => void>
    try {
      sent = tx.signAndSend(address, { signer }, onStatus)
    } catch (err) {
      settle(() => reject(err))
      return
    }
    Promise.resolve(sent)
      .then(u => {
        if (typeof u !== 'function') return
        if (done) {
          try {
            u()
          } catch {
            // already closed
          }
        } else {
          unsub = u
        }
      })
      .catch((err: unknown) => settle(() => reject(err)))
  })
}

// ── Public entry points ──────────────────────────────────────────

export type SendContractTxParams = {
  api: ApiPromise
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  contract: any
  method: string
  /** Signer and dry-run origin. */
  address: string
  args: unknown[]
  /** Native amount (planck) for payable messages. */
  value?: string
  describeError?: DescribeContractError
  /** Called with the gas limit and node fee estimate before the wallet opens. */
  onEstimate?: (estimate: TxEstimate) => void
  onBroadcast?: () => void
}

/** Dry-run → checks → fee estimate → sign/send → settle (Finalized only). */
export const sendContractTx = async (
  p: SendContractTxParams
): Promise<TxOutcome> => {
  if (
    typeof p.contract?.query?.[p.method] !== 'function' ||
    typeof p.contract?.tx?.[p.method] !== 'function'
  ) {
    throw new Error(`Contract message ${p.method} not found in ABI`)
  }
  const valueOpt = p.value !== undefined ? { value: p.value } : {}

  const dry = await p.contract.query[p.method](
    p.address,
    {
      gasLimit: makeDryRunGas(p.api),
      storageDepositLimit: null,
      ...valueOpt
    },
    ...p.args
  )
  assertDryRunOk(p.api, dry, p.describeError)
  const gasLimit = gasLimitFrom(dry?.gasRequired)

  const tx = p.contract.tx[p.method](
    {
      gasLimit: p.api.registry.createType('WeightV2', gasLimit),
      storageDepositLimit: null,
      ...valueOpt
    },
    ...p.args
  )
  const estimate = await estimateAndGuard(
    p.api,
    tx,
    p.address,
    gasLimit,
    p.value,
    dry?.storageDeposit
  )
  p.onEstimate?.(estimate)
  return watchUntilFinalized(
    p.api,
    tx,
    p.address,
    estimate.partialFee,
    p.onBroadcast
  )
}

export type SendInstantiateTxParams = {
  api: ApiPromise
  /** @polkadot/api-contract CodePromise (wasm + abi). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  code: any
  constructorName: string
  address: string
  args: unknown[]
  value?: string
  onEstimate?: (estimate: TxEstimate) => void
  onBroadcast?: () => void
}

/** Simulates the constructor (contractsApi.instantiate) with the same salt
 *  that is then sent; never sends when the simulation fails. Resolves with
 *  the finalized events so the caller can read `Instantiated`. */
export const sendInstantiateTx = async (
  p: SendInstantiateTxParams
): Promise<TxOutcome> => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = p.api as any
  const instantiate = api?.call?.contractsApi?.instantiate
  if (typeof instantiate !== 'function') {
    throw new TxPipelineError(
      'DRY_RUN_FAILED',
      'This node cannot simulate contract deployment — nothing was sent.'
    )
  }
  if (typeof p.code?.tx?.[p.constructorName] !== 'function') {
    throw new Error(`Constructor ${p.constructorName} not found in ABI`)
  }
  const salt = randomAsU8a()
  const data = p.code.abi.findConstructor(p.constructorName).toU8a(p.args)

  const dry = await instantiate(
    p.address,
    p.value ?? 0,
    makeDryRunGas(p.api),
    null,
    { Upload: compactAddLength(p.code.code) },
    data,
    compactAddLength(salt)
  )
  if (!dry?.result) {
    throw new TxPipelineError(
      'DRY_RUN_FAILED',
      'The network did not return a simulation result — nothing was sent.'
    )
  }
  if (dry.result.isErr) {
    throw new TxPipelineError(
      'DRY_RUN_FAILED',
      decodeDispatchError(p.api, dry.result.asErr)
    )
  }
  if (dry.result.asOk?.result?.flags?.isRevert) {
    throw new TxPipelineError(
      'CONTRACT_ERROR',
      'The contract constructor would revert — nothing was sent.'
    )
  }
  const gasLimit = gasLimitFrom(dry.gasRequired)

  const valueOpt = p.value !== undefined ? { value: p.value } : {}
  const tx = p.code.tx[p.constructorName](
    {
      gasLimit: p.api.registry.createType('WeightV2', gasLimit),
      storageDepositLimit: null,
      salt,
      ...valueOpt
    },
    ...p.args
  )
  const estimate = await estimateAndGuard(
    p.api,
    tx,
    p.address,
    gasLimit,
    p.value,
    dry.storageDeposit
  )
  p.onEstimate?.(estimate)
  return watchUntilFinalized(
    p.api,
    tx,
    p.address,
    estimate.partialFee,
    p.onBroadcast
  )
}
