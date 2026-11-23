/**
 * Contract Service for Lunex DEX
 * Handles real blockchain interactions with Ink! smart contracts
 *
 * Method name reference (ink! 4.x + @polkadot/api-contract):
 * - snake_case labels in ABI are exposed as camelCase in JS
 * - NO namespace prefixes (not 'factory::getPair', just 'getPair')
 * - PSP22 selectors override: balance_of=0x6568382f, transfer_from=0x54b3c76e, etc.
 * - Router deadline MUST be in milliseconds (chain uses ms timestamps)
 */

// Heavy @polkadot/* runtime is loaded lazily (dynamic import) so the
// ~388 KB gzip polkadot chunk is NOT pulled into the eager app bundle.
// Only TYPE imports are static (erased at build time, zero runtime cost).
import type { ApiPromise } from '@polkadot/api'
import type { ContractPromise } from '@polkadot/api-contract'
import type { InjectedAccountWithMeta } from '@polkadot/extension-inject/types'

// Cached lazily-imported constructors / functions.
type PolkadotApiModule = typeof import('@polkadot/api')
type PolkadotContractModule = typeof import('@polkadot/api-contract')

let apiModulePromise: Promise<PolkadotApiModule> | null = null
let contractModulePromise: Promise<PolkadotContractModule> | null = null

const loadApiModule = (): Promise<PolkadotApiModule> => {
  if (!apiModulePromise) apiModulePromise = import('@polkadot/api')
  return apiModulePromise
}

const loadContractModule = (): Promise<PolkadotContractModule> => {
  if (!contractModulePromise)
    contractModulePromise = import('@polkadot/api-contract')
  return contractModulePromise
}

import RouterABI from '../abis/Router.json'
import FactoryABI from '../abis/Factory.json'
import PairABI from '../abis/Pair.json'
import WNativeABI from '../abis/WNative.json'
import StakingABI from '../abis/Staking.json'
import CopyVaultABI from '../abis/CopyVault.json'

/** CopyVault COOLDOWN_PERIOD_MS (Lunex/contracts/copy_vault/lib.rs). */
const COPY_VAULT_COOLDOWN_MS = 24 * 60 * 60 * 1000
import SpotSettlementABI from '../abis/SpotSettlement.json'
import { CONTRACTS, NETWORK } from '../config/contracts'
import { setSigningChainGenesis } from '../utils/signing'
import { isValidSubstrateAddress } from '../utils/address'
import { normalizeReservesForPath } from '../utils/reserveUtils'
import {
  DAY_MS,
  DEFAULT_PROPOSAL_FEE_PLANCK,
  VOTE_COST_PLANCK,
  decodeListingStats,
  decodeProposal,
  decodeStakePosition,
  describeStakingError,
  estimateAprBps,
  inkError,
  toPlanckString,
  unwrapInk
} from '../utils/staking'
import type {
  GovernanceProposal,
  ListingStats,
  StakePositionView
} from '../utils/staking'
import {
  assertDryRunOk,
  findInkErr,
  inkErrVariant,
  makeDryRunGas,
  readWeight,
  sendContractTx,
  withGasMargin
} from './txPipeline'
import type { DescribeContractError, TxOutcome } from './txPipeline'

// Network configuration — env vars override defaults so local dev node is used automatically
const NETWORKS = {
  testnet: process.env.REACT_APP_RPC_TESTNET || 'wss://ws-test.lunes.io',
  mainnet: process.env.REACT_APP_RPC_MAINNET || 'wss://ws.lunes.io',
  mainnet2: 'wss://ws-lunes-main-01.lunes.io',
  mainnet3: 'wss://ws-lunes-main-02.lunes.io',
  archive: 'wss://ws-archive.lunes.io',
  local: 'ws://127.0.0.1:9944'
}

export interface ContractAddresses {
  factory: string
  router: string
  wnative: string
  staking?: string
  rewards?: string
}

export interface TokenInfo {
  address: string
  name: string
  symbol: string
  decimals: number
  totalSupply: string
}

export interface PairInfo {
  address: string
  token0: string
  token1: string
  reserve0: string
  reserve1: string
  totalSupply: string
}

/** Strict result of a factory lookup: `none` only when the factory itself
 *  answered that the pair does not exist. */
export type PairLookup =
  | { status: 'exists'; address: string }
  | { status: 'none' }

export type SwapQuoteFailure =
  | 'INVALID_PATH'
  | 'NO_PAIR'
  | 'NO_LIQUIDITY'
  | 'READ_FAILED'

export type SwapQuoteResult =
  | {
      ok: true
      amountIn: string
      amountOut: string
      /** Fee-inclusive execution impact in percent (display). */
      priceImpactPct: number
      /** amountIn * 10000 / (reserveIn + amountIn): the measure the router's
       *  price-impact cap is applied to. */
      routerImpactBps: number
      /** Router cap in bps (read from the chain; default when unreadable). */
      maxImpactBps: number
      pairAddress: string
      reserveIn: string
      reserveOut: string
    }
  | { ok: false; reason: SwapQuoteFailure; message: string }

export type FeeEstimate = {
  /** Network fee estimated by the node (planck). */
  partialFee: bigint
  /** fee + native value + storage deposit charge + existential deposit. */
  requiredFree: bigint
  freeBalance: bigint
  existentialDeposit: bigint
  /** freeBalance >= requiredFree */
  sufficient: boolean
}

export type FeeEstimateResult =
  | { status: 'ok'; estimate: FeeEstimate }
  | { status: 'unavailable'; reason: string; message: string }

export type SwapFeeParams = {
  method:
    | 'swapExactNativeForTokens'
    | 'swapExactTokensForNative'
    | 'swapExactTokensForTokens'
  amountIn: string
  path: string[]
  to: string
  deadline: number
  address: string
}

export type AddLiquidityFeeParams = {
  tokenA: string
  tokenB: string
  amountA: string
  amountB: string
  /** Which side is native LUNES (rides as call value), if any. */
  nativeSide?: 'A' | 'B'
  to: string
  deadline: number
  address: string
}

/** Router price-impact cap used when the chain value cannot be read. */
export const DEFAULT_MAX_PRICE_IMPACT_BPS = 500
const ROUTER_CAP_TTL_MS = 60_000
const ZERO_ACCOUNT_HEX =
  '0x0000000000000000000000000000000000000000000000000000000000000000'
const ZERO_ACCOUNT_SS58 = '5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuYmJFpN'

/** Human message for a Router `RouterError` (variant path from the dry-run),
 *  always keeping the variant name for support/debugging. */
export const describeRouterError: DescribeContractError = (_err, variant) => {
  const [head, inner] = variant.split('.')
  const key = (head || '').toLowerCase()
  const messages: Record<string, string> = {
    expired: 'The transaction deadline has passed. Refresh and try again.',
    insufficientaamount:
      'The pool price moved past your slippage for the first token.',
    insufficientbamount:
      'The pool price moved past your slippage for the second token.',
    insufficientoutputamount:
      'The price moved past your slippage tolerance. Refresh the quote.',
    insufficientliquidity: 'Not enough liquidity in the pool for this trade.',
    invalidpath: 'Invalid swap route.',
    identicaladdresses: 'Both sides of the trade are the same token.',
    zeroaddress: 'Invalid token address.',
    excessiveinputamount: 'The trade needs more input than allowed.',
    pairnotexists: 'This pair does not exist on Lunex.',
    locked: 'The pool is busy. Try again in a moment.',
    pathtoolong: 'The swap route is too long.',
    protocolpaused: 'Trading is paused on-chain right now.',
    priceimpacttoohigh: 'Price impact is too high for this trade.',
    unauthorized: 'This account is not allowed to perform this action.',
    overflow: 'The amounts are too large for this pool.',
    couldnotreadinput: 'The contract could not decode this call.'
  }
  if (key === 'psp22') {
    const i = (inner || '').toLowerCase()
    if (i === 'insufficientbalance')
      return `Insufficient token balance (${variant}).`
    if (i === 'insufficientallowance')
      return `Token approval is too low. Approve again (${variant}).`
    return `Token transfer failed. Check balance and approval (${variant}).`
  }
  const msg = messages[key]
  return msg
    ? `${msg} (${variant})`
    : `The router would reject this call (${variant}).`
}

/** Human message for a Factory `FactoryError` (variant kept for support). */
export const describeFactoryError: DescribeContractError = (_err, variant) => {
  const key = (variant.split('.')[0] || '').toLowerCase()
  const messages: Record<string, string> = {
    pairexists: 'This pool already exists.',
    identicaladdresses: 'Both sides of the pool are the same token.',
    zeroaddress: 'Invalid token address.'
  }
  const msg = messages[key]
  return msg
    ? `${msg} (${variant})`
    : `The factory would reject this call (${variant}).`
}

const deadlineToMs = (deadline: number): number =>
  deadline > 1e12 ? deadline : deadline * 1000

/** Integer amount from a decoded PSP22 read; throws on anything else. */
const readAmount = (json: unknown, what: string): string => {
  if (findInkErr(json)) {
    throw new Error(`${what} read failed: ${inkErrVariant(findInkErr(json))}`)
  }
  let v: unknown = json
  while (v && typeof v === 'object' && ('ok' in v || 'Ok' in v)) {
    const o = v as Record<string, unknown>
    v = 'ok' in o ? o.ok : o.Ok
  }
  const s = String(v ?? '').replace(/,/g, '')
  if (/^\d+$/.test(s)) return BigInt(s).toString()
  if (/^0x[0-9a-fA-F]+$/.test(s)) return BigInt(s).toString()
  throw new Error(`${what} read returned an unreadable value`)
}

class ContractService {
  private api: ApiPromise | null = null
  private isConnected = false
  private contracts: ContractAddresses | null = null

  // Lazily-resolved @polkadot/api-contract ContractPromise constructor.
  // Populated during connect() (after the dynamic import resolves) so that
  // the synchronous this.newContract(...) call sites keep working.
  private ContractPromiseCtor:
    | PolkadotContractModule['ContractPromise']
    | null = null

  // Contract Instances
  private routerContract: ContractPromise | null = null
  private factoryContract: ContractPromise | null = null
  private stakingContract: ContractPromise | null = null

  // Router price-impact cap, cached briefly (a chain read per quote is waste).
  private routerCap: { bps: number; at: number } | null = null

  /**
   * Build a ContractPromise using the lazily-imported constructor.
   * Safe to call after connect() has resolved (ctor is cached).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private newContract(api: ApiPromise, abi: any, address: string) {
    if (!this.ContractPromiseCtor) {
      throw new Error('Polkadot contract module not loaded yet')
    }
    return new this.ContractPromiseCtor(api, abi, address)
  }

  /**
   * Initialize connection to the blockchain
   */
  async connect(network: keyof typeof NETWORKS = 'testnet'): Promise<boolean> {
    if (this.isConnected && this.api) {
      return true
    }

    try {
      const [{ ApiPromise, WsProvider }, { ContractPromise }] =
        await Promise.all([loadApiModule(), loadContractModule()])
      this.ContractPromiseCtor = ContractPromise

      const wsProvider = new WsProvider(NETWORKS[network])
      this.api = await ApiPromise.create({ provider: wsProvider })

      await this.api.isReady
      this.isConnected = true
      // Bind every wallet-signed message to this chain (REACT_APP_LUNES_GENESIS_HASH,
      // when set, still takes precedence inside utils/signing).
      setSigningChainGenesis(this.api.genesisHash.toHex())

      // Contract addresses may have been registered (via setContracts) before
      // connect() ran — e.g. at SDK boot, where connect() is now deferred until
      // first real use. The ContractPromise instances can only be built once
      // this.api exists, so (re)build them here from the stored addresses.
      if (this.contracts) {
        this.setContracts(this.contracts)
      }

      console.log(`Connected to ${network}: ${NETWORKS[network]}`)
      return true
    } catch (error) {
      console.error('Failed to connect to blockchain:', error)
      this.isConnected = false
      return false
    }
  }

  /**
   * Disconnect from blockchain
   */
  async disconnect(): Promise<void> {
    if (this.api) {
      await this.api.disconnect()
      this.api = null
      this.isConnected = false
    }
  }

  /**
   * Set contract addresses and initialize ContractPromise instances
   */
  setContracts(addresses: ContractAddresses): void {
    this.contracts = addresses
    if (this.api) {
      if (this.isValidAddress(addresses.router)) {
        this.routerContract = this.newContract(
          this.api,
          RouterABI as any,
          addresses.router
        )
      }
      if (this.isValidAddress(addresses.factory)) {
        this.factoryContract = this.newContract(
          this.api,
          FactoryABI as any,
          addresses.factory
        )
      }
      if (this.isValidAddress(addresses.staking)) {
        this.stakingContract = this.newContract(
          this.api,
          StakingABI as any,
          addresses.staking!
        )
      }
    }
  }

  getApi(): ApiPromise | null {
    return this.api
  }

  getIsConnected(): boolean {
    return this.isConnected
  }

  private isValidAddress(addr: string | undefined | null): addr is string {
    return typeof addr === 'string' && addr.length >= 10
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private makeDryGas(): any {
    if (!this.api) throw new Error('Not connected')
    return makeDryRunGas(this.api)
  }

  /** Every contract write goes through the shared pipeline (txPipeline). */
  private sendTx(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    contract: any,
    method: string,
    address: string,
    args: unknown[],
    opts: { value?: string; describeError?: DescribeContractError } = {}
  ): Promise<TxOutcome> {
    if (!this.api) throw new Error('Not connected to blockchain')
    return sendContractTx({
      api: this.api,
      contract,
      method,
      address,
      args,
      value: opts.value,
      describeError: opts.describeError
    })
  }

  /** Router write: shared pipeline + RouterError messages; resolves the tx
   *  hash once finalized. */
  private async sendRouterTx(
    method: string,
    account: InjectedAccountWithMeta,
    args: unknown[],
    value?: string
  ): Promise<string> {
    if (!this.routerContract) throw new Error('Router not initialized')
    const { txHash } = await this.sendTx(
      this.routerContract,
      method,
      account.address,
      args,
      { value, describeError: describeRouterError }
    )
    return txHash
  }

  /** Router pause flag (is_paused). Throws when it cannot be read. */
  async isRouterPaused(): Promise<boolean> {
    if (!this.api || !this.routerContract) {
      throw new Error('Not connected or contracts not set')
    }
    const caller = this.contracts?.router || ''
    const { result, output } = await this.routerContract.query.isPaused(
      caller,
      { gasLimit: this.makeDryGas() }
    )
    if (!result.isOk || !output) {
      throw new Error('Could not read the router pause flag')
    }
    const v = this.unwrapResult(output.toJSON())
    if (typeof v !== 'boolean') {
      throw new Error('Could not read the router pause flag')
    }
    return v
  }

  /**
   * Unwrap nested ink Result envelopes from output.toJSON().
   * Messages that return `Result<T, E>` produce two layers:
   * `{ ok: { ok: <value> } }` (MessageResult wraps the function Result).
   * Returns the innermost scalar, or null if any layer is `Err`.
   */
  private unwrapResult(json: unknown): unknown {
    let v: unknown = json
    while (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      if ('err' in o || 'Err' in o) return null
      if ('ok' in o) {
        v = o.ok
        continue
      }
      if ('Ok' in o) {
        v = o.Ok
        continue
      }
      break
    }
    return v
  }

  /**
   * Get native balance (LUNES) for an account
   */
  async getNativeBalance(accountAddress: string): Promise<string> {
    if (!this.api) throw new Error('Not connected to blockchain')
    try {
      const {
        data: { free }
      } = (await this.api.query.system.account(accountAddress)) as any
      return free.toString()
    } catch (error) {
      console.error('Error getting native balance:', error)
      return '0'
    }
  }

  // ========================================
  // PSP22 Token Methods
  // ========================================

  private getTokenContract(tokenAddress: string): ContractPromise | null {
    if (!this.api || !this.isValidAddress(tokenAddress)) return null
    // Use PairABI — it contains all PSP22 methods with correct selectors
    return this.newContract(this.api, PairABI as any, tokenAddress)
  }

  private getWNativeContract(address: string): ContractPromise | null {
    if (!this.api || !this.isValidAddress(address)) return null
    return this.newContract(this.api, WNativeABI as any, address)
  }

  /**
   * Get token balance for an account
   * ABI label: balance_of → JS: balanceOf   selector: 0x6568382f
   */
  async getTokenBalance(
    tokenAddress: string,
    accountAddress: string
  ): Promise<string> {
    if (!this.api) throw new Error('Not connected to blockchain')

    const contract = this.getTokenContract(tokenAddress)
    if (!contract) return '0'

    // A failed read is an error, never a zero balance.
    const { result, output } = await contract.query.balanceOf(
      accountAddress,
      { gasLimit: this.makeDryGas() },
      accountAddress
    )
    if (!result.isOk || !output) {
      throw new Error(`Token balance read failed for ${tokenAddress}`)
    }
    return readAmount(output.toJSON(), 'Token balance')
  }

  /**
   * Get token allowance
   * ABI label: allowance → JS: allowance   selector: 0x4d47d921
   */
  async getAllowance(
    tokenAddress: string,
    owner: string,
    spender: string
  ): Promise<string> {
    if (!this.api) throw new Error('Not connected to blockchain')

    const contract = this.getTokenContract(tokenAddress)
    if (!contract) return '0'

    // A failed read is an error, never a zero allowance.
    const { result, output } = await contract.query.allowance(
      owner,
      { gasLimit: this.makeDryGas() },
      owner,
      spender
    )
    if (!result.isOk || !output) {
      throw new Error(`Allowance read failed for ${tokenAddress}`)
    }
    return readAmount(output.toJSON(), 'Allowance')
  }

  /**
   * Get token info (name, symbol, decimals, totalSupply)
   * WNative ABI labels: token_name/token_symbol/token_decimals/total_supply
   */
  async getTokenInfo(tokenAddress: string): Promise<TokenInfo | null> {
    if (!this.api) return null

    // Use WNative ABI for metadata (has token_name/symbol/decimals)
    const contract =
      this.getWNativeContract(tokenAddress) ||
      this.getTokenContract(tokenAddress)
    if (!contract) return null

    const caller = tokenAddress // any valid address works for query

    try {
      const [nameQ, symbolQ, decimalsQ, supplyQ] = await Promise.all([
        contract.query.tokenName(caller, { gasLimit: this.makeDryGas() }),
        contract.query.tokenSymbol(caller, { gasLimit: this.makeDryGas() }),
        contract.query.tokenDecimals(caller, { gasLimit: this.makeDryGas() }),
        contract.query.totalSupply(caller, { gasLimit: this.makeDryGas() })
      ])

      const extract = (q: any) => {
        const j = q.output?.toJSON()
        return j?.ok ?? j
      }

      // decimals errado distorce todos os valores do token em ordens de
      // magnitude — nunca fabricar um default; sem decimals, não há TokenInfo.
      const rawDecimals = Number(extract(decimalsQ))
      if (!Number.isFinite(rawDecimals) || rawDecimals < 0) {
        console.error(
          `Token decimals unavailable for ${tokenAddress} — refusing to fabricate metadata`
        )
        return null
      }

      return {
        address: tokenAddress,
        name: String(extract(nameQ) ?? 'Unknown'),
        symbol: String(extract(symbolQ) ?? '???'),
        decimals: rawDecimals,
        totalSupply: String(extract(supplyQ) ?? '0').replace(/,/g, '')
      }
    } catch (error) {
      console.error('Error getting token info:', error)
      return null
    }
  }

  /**
   * Approve token spending
   * ABI label: approve → JS: approve   selector: 0xb20f1bbd
   *
   * Resolves `true` once the approval is FINALIZED (so its nonce is committed
   * before the next signAndSend reads accountNextIndex). Any failure rejects
   * with the cause — callers can never continue past a failed approval.
   */
  async approveToken(
    tokenAddress: string,
    spenderAddress: string,
    amount: string,
    account: InjectedAccountWithMeta
  ): Promise<boolean> {
    if (!this.api) throw new Error('Not connected to blockchain')

    const contract = this.getTokenContract(tokenAddress)
    if (!contract) throw new Error(`Invalid token address: ${tokenAddress}`)

    try {
      await this.sendTx(contract, 'approve', account.address, [
        spenderAddress,
        amount
      ])
      return true
    } catch (error) {
      console.error('Error approving token:', error)
      throw error
    }
  }

  /** Approve `spender` for `amount` unless the allowance already covers it;
   *  throws when the approval does not go through. */
  private async ensureAllowance(
    token: string,
    spender: string,
    amount: string,
    account: InjectedAccountWithMeta
  ): Promise<void> {
    const allowance = await this.getAllowance(token, account.address, spender)
    if (BigInt(allowance) >= BigInt(amount)) return
    const approved = await this.approveToken(token, spender, amount, account)
    if (!approved) throw new Error('Failed to approve token')
  }

  // ========================================
  // Factory Methods
  // ========================================

  /**
   * Get pair address for two tokens
   * ABI label: get_pair → JS: getPair
   */
  async getPair(tokenA: string, tokenB: string): Promise<string | null> {
    if (!this.api || !this.factoryContract) {
      throw new Error('Not connected or contracts not set')
    }
    // Both legs must be valid AccountIds before they hit the contract layer,
    // otherwise createType throws "Invalid base58" instead of returning "no pair".
    if (!isValidSubstrateAddress(tokenA) || !isValidSubstrateAddress(tokenB)) {
      return null
    }

    try {
      const caller = tokenA // any valid address
      const { result, output } = await this.factoryContract.query.getPair(
        caller,
        { gasLimit: this.makeDryGas() },
        tokenA,
        tokenB
      )

      if (result.isOk && output) {
        const addr = this.unwrapResult(output.toJSON())
        return typeof addr === 'string' &&
          isValidSubstrateAddress(addr) &&
          addr !==
            '0x0000000000000000000000000000000000000000000000000000000000000000' &&
          addr !== '5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuYmJFpN'
          ? addr
          : null
      }
      return null
    } catch (error) {
      console.error('Error getting pair:', error)
      return null
    }
  }

  /**
   * Strict factory lookup. Unlike `getPair`, a failed read throws: only an
   * answer from the factory itself counts as "no pair".
   */
  async getPairStatus(tokenA: string, tokenB: string): Promise<PairLookup> {
    if (!this.api || !this.factoryContract) {
      throw new Error('Not connected or contracts not set')
    }
    if (!isValidSubstrateAddress(tokenA) || !isValidSubstrateAddress(tokenB)) {
      throw new Error('Invalid token address')
    }
    const { result, output } = await this.factoryContract.query.getPair(
      tokenA,
      { gasLimit: this.makeDryGas() },
      tokenA,
      tokenB
    )
    if (!result.isOk || !output) throw new Error('Pair lookup failed')
    const json = output.toJSON()
    if (findInkErr(json)) throw new Error('Pair lookup failed')
    const v = this.unwrapResult(json)
    if (v === null || v === undefined) return { status: 'none' }
    if (typeof v === 'string') {
      if (v === ZERO_ACCOUNT_HEX || v === ZERO_ACCOUNT_SS58) {
        return { status: 'none' }
      }
      if (isValidSubstrateAddress(v)) return { status: 'exists', address: v }
    }
    throw new Error('Pair lookup returned an unreadable value')
  }

  /**
   * Create the pair in the factory (permissionless) when it does not exist.
   * Idempotent: an existing pair is returned without sending anything. The
   * pair must be visible in the factory once the transaction is finalized.
   */
  async createPair(
    tokenA: string,
    tokenB: string,
    account: InjectedAccountWithMeta
  ): Promise<string> {
    if (!this.api || !this.factoryContract) {
      throw new Error('Not connected or contracts not set')
    }
    if (tokenA === tokenB) {
      throw new Error('Both sides of the pool are the same token')
    }
    const before = await this.getPairStatus(tokenA, tokenB)
    if (before.status === 'exists') return before.address

    await this.sendTx(
      this.factoryContract,
      'createPair',
      account.address,
      [tokenA, tokenB],
      { describeError: describeFactoryError }
    )

    const after = await this.getPairStatus(tokenA, tokenB)
    if (after.status !== 'exists') {
      throw new Error(
        'The pool was not created: the factory still has no pair for these tokens.'
      )
    }
    return after.address
  }

  /**
   * Total number of deployed pairs from factory
   * ABI label: all_pairs_length → JS: allPairsLength
   */
  async allPairsLength(): Promise<number> {
    if (!this.api || !this.factoryContract) return 0
    try {
      const FACTORY_ADDR = CONTRACTS.FACTORY
      if (!FACTORY_ADDR) return 0
      const { result, output } =
        await this.factoryContract.query.allPairsLength(FACTORY_ADDR, {
          gasLimit: this.makeDryGas()
        })
      if (result.isOk && output) {
        const j = output.toJSON() as any
        return Number(j?.ok ?? j ?? 0)
      }
      return 0
    } catch {
      return 0
    }
  }

  /**
   * Get pair address at index from factory
   * ABI label: all_pairs → JS: allPairs   param: pid: u64
   */
  async allPairs(index: number): Promise<string | null> {
    if (!this.api || !this.factoryContract) return null
    try {
      const FACTORY_ADDR = CONTRACTS.FACTORY
      if (!FACTORY_ADDR) return null
      const { result, output } = await this.factoryContract.query.allPairs(
        FACTORY_ADDR,
        { gasLimit: this.makeDryGas() },
        index
      )
      if (result.isOk && output) {
        const j = output.toJSON() as any
        const addr = j?.ok ?? j
        return addr && addr !== null ? String(addr) : null
      }
      return null
    } catch {
      return null
    }
  }

  // ========================================
  // Pair Methods
  // ========================================

  /**
   * Get reserves from a pair
   * ABI label: get_reserves → JS: getReserves
   */
  async getReserves(
    pairAddress: string
  ): Promise<{ reserve0: string; reserve1: string; timestamp: number } | null> {
    if (!this.api) throw new Error('Not connected to blockchain')
    if (!this.isValidAddress(pairAddress)) return null

    const contract = this.newContract(this.api, PairABI as any, pairAddress)

    try {
      const caller = pairAddress
      const { result, output } = await contract.query.getReserves(caller, {
        gasLimit: this.makeDryGas()
      })

      if (result.isOk && output) {
        const decoded = output.toJSON() as any
        const data = decoded?.ok ?? decoded
        if (data && Array.isArray(data)) {
          return {
            reserve0: data[0].toString().replace(/,/g, ''),
            reserve1: data[1].toString().replace(/,/g, ''),
            timestamp: Number(data[2] ?? 0)
          }
        }
        if (data) {
          return {
            reserve0: (data.reserve0 ?? data[0] ?? '0')
              .toString()
              .replace(/,/g, ''),
            reserve1: (data.reserve1 ?? data[1] ?? '0')
              .toString()
              .replace(/,/g, ''),
            timestamp: Number(data.blockTimestampLast ?? data[2] ?? 0)
          }
        }
      }
      return null
    } catch (error) {
      console.error('Error getting reserves:', error)
      return null
    }
  }

  /**
   * Get token0 address from a pair contract
   * ABI label: token_0 → JS: token0
   */
  async getPairToken0(pairAddress: string): Promise<string | null> {
    if (!this.api || !this.isValidAddress(pairAddress)) return null
    const contract = this.newContract(this.api, PairABI as any, pairAddress)
    try {
      const { result, output } = await contract.query.token0(pairAddress, {
        gasLimit: this.makeDryGas()
      })
      if (result.isOk && output) {
        const j = output.toJSON() as any
        return String(j?.ok ?? j ?? '')
      }
      return null
    } catch {
      return null
    }
  }

  /**
   * Get token1 address from a pair contract
   * ABI label: token_1 → JS: token1
   */
  async getPairToken1(pairAddress: string): Promise<string | null> {
    if (!this.api || !this.isValidAddress(pairAddress)) return null
    const contract = this.newContract(this.api, PairABI as any, pairAddress)
    try {
      const { result, output } = await contract.query.token1(pairAddress, {
        gasLimit: this.makeDryGas()
      })
      if (result.isOk && output) {
        const j = output.toJSON() as any
        return String(j?.ok ?? j ?? '')
      }
      return null
    } catch {
      return null
    }
  }

  /**
   * Get LP token total supply from a pair contract
   * ABI label: total_supply → JS: totalSupply
   */
  async getPairTotalSupply(pairAddress: string): Promise<string> {
    if (!this.api || !this.isValidAddress(pairAddress)) return '0'
    const contract = this.newContract(this.api, PairABI as any, pairAddress)
    try {
      const { result, output } = await contract.query.totalSupply(pairAddress, {
        gasLimit: this.makeDryGas()
      })
      if (result.isOk && output) {
        const j = output.toJSON() as any
        return String(j?.ok ?? j ?? '0').replace(/,/g, '')
      }
      return '0'
    } catch {
      return '0'
    }
  }

  /**
   * Get pair info (pair address + reserves + totalSupply)
   */
  async getPairInfo(tokenA: string, tokenB: string): Promise<PairInfo | null> {
    const pairAddress = await this.getPair(tokenA, tokenB)
    if (!pairAddress) return null

    const reserves = await this.getReserves(pairAddress)
    if (!reserves) return null

    if (!this.api || !this.isValidAddress(pairAddress)) return null
    const contract = this.newContract(this.api, PairABI as any, pairAddress)
    const { output } = await contract.query.totalSupply(pairAddress, {
      gasLimit: this.makeDryGas()
    })
    const json = output?.toJSON() as any
    const actualSupply = (json?.ok ?? json ?? '0').toString().replace(/,/g, '')

    return {
      address: pairAddress,
      token0: tokenA,
      token1: tokenB,
      reserve0: reserves.reserve0,
      reserve1: reserves.reserve1,
      totalSupply: actualSupply
    }
  }

  // ========================================
  // Router Methods
  // ========================================

  /**
   * Get output amount for a swap using router.get_amount_out
   * ABI label: get_amount_out → JS: getAmountOut
   * Args: amount_in: u128, reserve_in: u128, reserve_out: u128
   */
  async getAmountsOut(
    amountIn: string,
    path: string[]
  ): Promise<string[] | null> {
    if (!this.api || !this.routerContract) {
      throw new Error('Not connected or contracts not set')
    }
    if (path.length < 2) return null
    // Guard against the native sentinel / unconfigured token addresses reaching
    // createType('AccountId', …), which throws "Invalid base58". A bad address
    // means there is simply no pair → surface as null (insufficient liquidity).
    if (!path.every(addr => isValidSubstrateAddress(addr))) return null

    try {
      const caller = path[0]
      // Single-hop path: reserves come from the pair itself.
      const pairAddress = await this.getPair(path[0], path[1])
      if (!pairAddress) return null

      const reserves = await this.getReserves(pairAddress)
      if (!reserves) return null

      // Pair stores reserves in canonical order (token0 < token1 by address):
      // swap them when path[0] is the canonical token_1 so reserve_in is the
      // token being sold. If token_0 cannot be read there is no safe
      // orientation, so there is no quote.
      const pairToken0 = await this.getPairToken0(pairAddress)
      if (!pairToken0 || !isValidSubstrateAddress(pairToken0)) return null
      const { reserveIn, reserveOut } = normalizeReservesForPath(
        pairToken0,
        path[0],
        reserves.reserve0,
        reserves.reserve1
      )

      // Use router.get_amount_out(amount_in, reserve_in, reserve_out)
      const { result, output } = await this.routerContract.query.getAmountOut(
        caller,
        { gasLimit: this.makeDryGas() },
        amountIn,
        reserveIn.toString(),
        reserveOut.toString()
      )

      if (result.isOk && output) {
        // get_amount_out retorna Result<Balance,RouterError> → dupla camada
        // de Result no toJSON; unwrapResult desce até o Balance (ou null em Err).
        const inner = this.unwrapResult(output.toJSON())
        if (inner === null || inner === undefined) return null
        const amountOut = inner.toString().replace(/,/g, '')
        return [amountIn, amountOut]
      }
      return null
    } catch (error) {
      console.error('Error getting amounts out:', error)
      return null
    }
  }

  /**
   * Router price-impact cap (`get_max_price_impact_bps`). Read from the chain
   * and cached briefly; the default is used only when the read fails.
   */
  async getRouterMaxPriceImpactBps(): Promise<number> {
    const now = Date.now()
    if (this.routerCap && now - this.routerCap.at < ROUTER_CAP_TTL_MS) {
      return this.routerCap.bps
    }
    try {
      if (!this.api || !this.routerContract) throw new Error('not connected')
      const caller = this.contracts?.router || ''
      const { result, output } =
        await this.routerContract.query.getMaxPriceImpactBps(caller, {
          gasLimit: this.makeDryGas()
        })
      if (!result.isOk || !output) throw new Error('read failed')
      const json = output.toJSON()
      if (findInkErr(json)) throw new Error('read failed')
      const v = Number(this.unwrapResult(json))
      if (!Number.isInteger(v) || v <= 0 || v > 10_000) {
        throw new Error('unreadable cap')
      }
      this.routerCap = { bps: v, at: now }
      return v
    } catch {
      return DEFAULT_MAX_PRICE_IMPACT_BPS
    }
  }

  /**
   * Fail-closed swap quote for a single-hop path. Every input of the result
   * comes from a successful chain read: a failed lookup, reserves read,
   * token_0 read or router read yields `ok: false` (never a guessed
   * orientation, never a default price impact).
   */
  async quoteSwap(amountIn: string, path: string[]): Promise<SwapQuoteResult> {
    const fail = (
      reason: SwapQuoteFailure,
      message: string
    ): SwapQuoteResult => ({ ok: false, reason, message })

    if (path.length !== 2 || !path.every(a => isValidSubstrateAddress(a))) {
      return fail('INVALID_PATH', 'This token pair cannot be routed.')
    }
    try {
      if (!this.isConnected || !this.api) {
        if (!(await this.connect(NETWORK.name))) {
          return fail('READ_FAILED', 'Could not reach the network.')
        }
      }
      if (!this.api || !this.routerContract || !this.factoryContract) {
        return fail('READ_FAILED', 'Contracts are not configured.')
      }
      const pair = await this.getPairStatus(path[0], path[1])
      if (pair.status === 'none') {
        return fail('NO_PAIR', 'There is no pool for this pair.')
      }
      const pairContract = this.newContract(
        this.api,
        PairABI as any,
        pair.address
      )
      const [reservesQ, token0Q] = await Promise.all([
        pairContract.query.getReserves(pair.address, {
          gasLimit: this.makeDryGas()
        }),
        pairContract.query.token0(pair.address, {
          gasLimit: this.makeDryGas()
        })
      ])
      if (!reservesQ.result.isOk || !reservesQ.output) {
        return fail('READ_FAILED', 'Could not read the pool reserves.')
      }
      if (!token0Q.result.isOk || !token0Q.output) {
        return fail('READ_FAILED', 'Could not read the pool token order.')
      }
      const rj = reservesQ.output.toJSON() as any
      const rdata = rj?.ok ?? rj
      if (findInkErr(rj) || !Array.isArray(rdata) || rdata.length < 2) {
        return fail('READ_FAILED', 'Could not read the pool reserves.')
      }
      const token0 = this.unwrapResult(token0Q.output.toJSON())
      if (
        findInkErr(token0Q.output.toJSON()) ||
        typeof token0 !== 'string' ||
        !isValidSubstrateAddress(token0)
      ) {
        return fail('READ_FAILED', 'Could not read the pool token order.')
      }
      const r0 = BigInt(String(rdata[0]).replace(/,/g, ''))
      const r1 = BigInt(String(rdata[1]).replace(/,/g, ''))
      const { reserveIn, reserveOut } = normalizeReservesForPath(
        token0,
        path[0],
        r0.toString(),
        r1.toString()
      )
      const ZERO = BigInt(0)
      if (reserveIn <= ZERO || reserveOut <= ZERO) {
        return fail('NO_LIQUIDITY', 'This pool has no liquidity yet.')
      }

      const { result, output } = await this.routerContract.query.getAmountOut(
        path[0],
        { gasLimit: this.makeDryGas() },
        amountIn,
        reserveIn.toString(),
        reserveOut.toString()
      )
      if (!result.isOk || !output) {
        return fail('READ_FAILED', 'Could not read the router quote.')
      }
      const oj = output.toJSON()
      const routerErr = findInkErr(oj)
      if (routerErr) {
        const variant = (inkErrVariant(routerErr) || '').toLowerCase()
        return variant.startsWith('insufficient')
          ? fail('NO_LIQUIDITY', 'Not enough liquidity for this trade.')
          : fail('READ_FAILED', 'The router could not quote this trade.')
      }
      const raw = String(this.unwrapResult(oj) ?? '').replace(/,/g, '')
      // polkadot.js renders a u128 above 2^52 as a 0x-prefixed hex string.
      if (!/^\d+$/.test(raw) && !/^0x[0-9a-fA-F]+$/.test(raw)) {
        return fail('READ_FAILED', 'The router could not quote this trade.')
      }
      const aOut = BigInt(raw)
      if (aOut === ZERO) {
        return fail('NO_LIQUIDITY', 'Not enough liquidity for this trade.')
      }
      const aIn = BigInt(amountIn)
      const BPS = BigInt(10000)
      const den = aIn * reserveOut
      const num = aOut * reserveIn
      const impactBps = den > num ? ((den - num) * BPS) / den : ZERO
      const routerImpactBps = Number((aIn * BPS) / (reserveIn + aIn))
      const maxImpactBps = await this.getRouterMaxPriceImpactBps()
      return {
        ok: true,
        amountIn,
        amountOut: aOut.toString(),
        priceImpactPct: Number(impactBps) / 100,
        routerImpactBps,
        maxImpactBps,
        pairAddress: pair.address,
        reserveIn: reserveIn.toString(),
        reserveOut: reserveOut.toString()
      }
    } catch (error) {
      console.error('Error quoting swap:', error)
      return fail('READ_FAILED', 'Could not read the pool. Try again.')
    }
  }

  /**
   * Token decimals read on-chain (`token_decimals`). Throws when unreadable
   * or not a sane integer: callers must not substitute a default scale.
   */
  async getTokenDecimals(tokenAddress: string): Promise<number> {
    if (!this.api) throw new Error('Not connected to blockchain')
    const contract =
      this.getWNativeContract(tokenAddress) ||
      this.getTokenContract(tokenAddress)
    if (!contract) throw new Error(`Invalid token address: ${tokenAddress}`)
    const { result, output } = await contract.query.tokenDecimals(
      tokenAddress,
      { gasLimit: this.makeDryGas() }
    )
    if (!result.isOk || !output) {
      throw new Error(`Token decimals read failed for ${tokenAddress}`)
    }
    const json = output.toJSON()
    if (findInkErr(json)) {
      throw new Error(`Token decimals read failed for ${tokenAddress}`)
    }
    const n = Number(this.unwrapResult(json))
    if (!Number.isInteger(n) || n < 0 || n > 36) {
      throw new Error(`Token decimals unreadable for ${tokenAddress}`)
    }
    return n
  }

  /**
   * Dry-run + node fee estimate of a router call, without sending anything.
   * Mirrors the pipeline's guard: free balance must cover fee + native value
   * + storage deposit charge + existential deposit.
   */
  private async estimateRouterFee(
    method: string,
    address: string,
    args: unknown[],
    value?: string
  ): Promise<FeeEstimateResult> {
    const unavailable = (reason: string, message: string): FeeEstimateResult => ({
      status: 'unavailable',
      reason,
      message
    })
    try {
      if (!this.api || !this.routerContract) {
        return unavailable('NOT_READY', 'Not connected.')
      }
      const contract = this.routerContract as any
      const valueOpt = value !== undefined ? { value } : {}
      const dry = await contract.query[method](
        address,
        { gasLimit: this.makeDryGas(), storageDepositLimit: null, ...valueOpt },
        ...args
      )
      try {
        assertDryRunOk(this.api, dry, describeRouterError)
      } catch (err) {
        return unavailable(
          'WOULD_FAIL',
          err instanceof Error ? err.message : 'The call would fail.'
        )
      }
      const required = readWeight(dry?.gasRequired)
      if (!required) return unavailable('NO_GAS', 'No gas estimate.')
      const gasLimit = withGasMargin(required)
      const tx = contract.tx[method](
        {
          gasLimit: this.api.registry.createType('WeightV2', gasLimit),
          storageDepositLimit: null,
          ...valueOpt
        },
        ...args
      )
      const [info, account] = await Promise.all([
        tx.paymentInfo(address),
        (this.api.query as any).system.account(address)
      ])
      const big = (v: any): bigint => BigInt(String(v?.toString?.() ?? v).replace(/,/g, ''))
      const partialFee = big(info?.partialFee)
      const freeBalance = big(account?.data?.free)
      const existentialDeposit = big(
        (this.api.consts as any)?.balances?.existentialDeposit
      )
      const sd = dry?.storageDeposit
      const storage = sd?.isCharge ? big(sd.asCharge) : BigInt(0)
      const requiredFree =
        partialFee + BigInt(value ?? '0') + storage + existentialDeposit
      return {
        status: 'ok',
        estimate: {
          partialFee,
          requiredFree,
          freeBalance,
          existentialDeposit,
          sufficient: freeBalance >= requiredFree
        }
      }
    } catch {
      return unavailable('ESTIMATE_FAILED', 'Could not estimate the network fee.')
    }
  }

  /** Network fee of a swap (min output 0: only the cost is being measured). */
  async estimateSwapFee(p: SwapFeeParams): Promise<FeeEstimateResult> {
    try {
      const router = this.contracts?.router
      if (p.method !== 'swapExactNativeForTokens') {
        if (!router) throw new Error('no router')
        const allowance = await this.getAllowance(
          p.path[0],
          p.address,
          router
        )
        if (BigInt(allowance) < BigInt(p.amountIn)) {
          return {
            status: 'unavailable',
            reason: 'NEEDS_APPROVAL',
            message: 'The fee is estimated once the approval is in place.'
          }
        }
      }
    } catch {
      return {
        status: 'unavailable',
        reason: 'ESTIMATE_FAILED',
        message: 'Could not estimate the network fee.'
      }
    }
    const dl = deadlineToMs(p.deadline)
    return p.method === 'swapExactNativeForTokens'
      ? this.estimateRouterFee(
          p.method,
          p.address,
          ['0', p.path, p.to, dl],
          p.amountIn
        )
      : this.estimateRouterFee(p.method, p.address, [
          p.amountIn,
          '0',
          p.path,
          p.to,
          dl
        ])
  }

  /** Network fee of an add-liquidity call (minimums 0: cost only). */
  async estimateAddLiquidityFee(
    p: AddLiquidityFeeParams
  ): Promise<FeeEstimateResult> {
    const router = this.contracts?.router
    const tokenLegs: Array<[string, string]> = p.nativeSide
      ? [
          p.nativeSide === 'A'
            ? [p.tokenB, p.amountB]
            : [p.tokenA, p.amountA]
        ]
      : [
          [p.tokenA, p.amountA],
          [p.tokenB, p.amountB]
        ]
    try {
      if (!router) throw new Error('no router')
      for (const [token, amount] of tokenLegs) {
        const allowance = await this.getAllowance(token, p.address, router)
        if (BigInt(allowance) < BigInt(amount)) {
          return {
            status: 'unavailable',
            reason: 'NEEDS_APPROVAL',
            message: 'The fee is estimated once the approvals are in place.'
          }
        }
      }
    } catch {
      return {
        status: 'unavailable',
        reason: 'ESTIMATE_FAILED',
        message: 'Could not estimate the network fee.'
      }
    }
    const dl = deadlineToMs(p.deadline)
    if (p.nativeSide) {
      const token = p.nativeSide === 'A' ? p.tokenB : p.tokenA
      const tokenAmt = p.nativeSide === 'A' ? p.amountB : p.amountA
      const nativeAmt = p.nativeSide === 'A' ? p.amountA : p.amountB
      return this.estimateRouterFee(
        'addLiquidityNative',
        p.address,
        [token, tokenAmt, '0', '0', p.to, dl],
        nativeAmt
      )
    }
    return this.estimateRouterFee('addLiquidity', p.address, [
      p.tokenA,
      p.tokenB,
      p.amountA,
      p.amountB,
      '0',
      '0',
      p.to,
      dl
    ])
  }

  /**
   * Execute swap
   * ABI label: swap_exact_tokens_for_tokens → JS: swapExactTokensForTokens
   * Deadline MUST be in milliseconds (chain uses ms timestamps)
   */
  async swapExactTokensForTokens(
    amountIn: string,
    amountOutMin: string,
    path: string[],
    to: string,
    deadline: number,
    account: InjectedAccountWithMeta
  ): Promise<string | null> {
    if (!this.api || !this.routerContract) {
      throw new Error('Not connected or contracts not set')
    }

    try {
      const contracts = this.contracts
      if (!contracts) throw new Error('Contracts not initialized')

      // Approve input token only if allowance is insufficient
      await this.ensureAllowance(path[0], contracts.router, amountIn, account)

      return await this.sendRouterTx('swapExactTokensForTokens', account, [
        amountIn,
        amountOutMin,
        path,
        to,
        deadlineToMs(deadline)
      ])
    } catch (error) {
      console.error('Error executing swap:', error)
      throw error
    }
  }

  /**
   * Add liquidity
   * ABI label: add_liquidity → JS: addLiquidity
   */
  async addLiquidity(
    tokenA: string,
    tokenB: string,
    amountADesired: string,
    amountBDesired: string,
    amountAMin: string,
    amountBMin: string,
    to: string,
    deadline: number,
    account: InjectedAccountWithMeta
  ): Promise<string | null> {
    if (!this.api || !this.routerContract) {
      throw new Error('Not connected or contracts not set')
    }

    try {
      const contracts = this.contracts
      if (!contracts) throw new Error('Contracts not initialized')

      // Only approve if current allowance is insufficient (avoids redundant
      // signatures). Sequential: each approval finalizes before the next.
      await this.ensureAllowance(
        tokenA,
        contracts.router,
        amountADesired,
        account
      )
      await this.ensureAllowance(
        tokenB,
        contracts.router,
        amountBDesired,
        account
      )

      return await this.sendRouterTx('addLiquidity', account, [
        tokenA,
        tokenB,
        amountADesired,
        amountBDesired,
        amountAMin,
        amountBMin,
        to,
        deadlineToMs(deadline)
      ])
    } catch (error) {
      console.error('Error adding liquidity:', error)
      throw error
    }
  }

  /**
   * Remove liquidity
   * ABI label: remove_liquidity → JS: removeLiquidity
   */
  async removeLiquidity(
    tokenA: string,
    tokenB: string,
    liquidity: string,
    amountAMin: string,
    amountBMin: string,
    to: string,
    deadline: number,
    account: InjectedAccountWithMeta
  ): Promise<string | null> {
    if (!this.api || !this.routerContract) {
      throw new Error('Not connected or contracts not set')
    }

    try {
      const contracts = this.contracts
      if (!contracts) throw new Error('Contracts not initialized')

      // NOTE: approve is intentionally NOT performed here.
      // SDKContext.removeLiquidity already handles the allowance check and
      // calls approveToken before invoking this method. Doing a second approve
      // here would (a) waste gas, (b) consume an extra nonce immediately before
      // the removeLiquidity signAndSend, producing a nonce race that causes
      // "1010: Invalid Transaction: bad signature" on repeated remove calls.
      return await this.sendRouterTx('removeLiquidity', account, [
        tokenA,
        tokenB,
        liquidity,
        amountAMin,
        amountBMin,
        to,
        deadlineToMs(deadline)
      ])
    } catch (error) {
      console.error('Error removing liquidity:', error)
      throw error
    }
  }

  // ========================================
  // Native (LUNES) Router Methods
  // ========================================
  //
  // LUNES is the native coin; pools trade the WLUNES wrapper. These methods let
  // the user transact in native LUNES directly — the Router wraps/unwraps
  // internally. The native amount rides as the call `value` on payable methods
  // (no PSP22 approval for the native leg).

  /**
   * Swap an exact amount of native LUNES for tokens.
   * ABI label: swap_exact_native_for_tokens → JS: swapExactNativeForTokens
   * The native amount is the call value (not a positional arg). No approval.
   */
  async swapExactNativeForTokens(
    amountIn: string,
    amountOutMin: string,
    path: string[],
    to: string,
    deadline: number,
    account: InjectedAccountWithMeta
  ): Promise<string | null> {
    if (!this.api || !this.routerContract) {
      throw new Error('Not connected or contracts not set')
    }

    try {
      return await this.sendRouterTx(
        'swapExactNativeForTokens',
        account,
        [amountOutMin, path, to, deadlineToMs(deadline)],
        amountIn
      )
    } catch (error) {
      console.error('Error executing native swap:', error)
      throw error
    }
  }

  /**
   * Swap an exact amount of tokens for native LUNES.
   * ABI label: swap_exact_tokens_for_native → JS: swapExactTokensForNative
   * Approves the input token (path[0]) before swapping.
   */
  async swapExactTokensForNative(
    amountIn: string,
    amountOutMin: string,
    path: string[],
    to: string,
    deadline: number,
    account: InjectedAccountWithMeta
  ): Promise<string | null> {
    if (!this.api || !this.routerContract) {
      throw new Error('Not connected or contracts not set')
    }

    try {
      const contracts = this.contracts
      if (!contracts) throw new Error('Contracts not initialized')

      await this.ensureAllowance(path[0], contracts.router, amountIn, account)

      return await this.sendRouterTx('swapExactTokensForNative', account, [
        amountIn,
        amountOutMin,
        path,
        to,
        deadlineToMs(deadline)
      ])
    } catch (error) {
      console.error('Error executing tokens-for-native swap:', error)
      throw error
    }
  }

  /**
   * Add liquidity with native LUNES + a token.
   * ABI label: add_liquidity_native → JS: addLiquidityNative
   * The native amount is the call value. Approves the token leg only.
   */
  async addLiquidityNative(
    token: string,
    amountTokenDesired: string,
    amountNativeDesired: string,
    amountTokenMin: string,
    amountNativeMin: string,
    to: string,
    deadline: number,
    account: InjectedAccountWithMeta
  ): Promise<string | null> {
    if (!this.api || !this.routerContract) {
      throw new Error('Not connected or contracts not set')
    }

    try {
      const contracts = this.contracts
      if (!contracts) throw new Error('Contracts not initialized')

      await this.ensureAllowance(
        token,
        contracts.router,
        amountTokenDesired,
        account
      )

      return await this.sendRouterTx(
        'addLiquidityNative',
        account,
        [
          token,
          amountTokenDesired,
          amountTokenMin,
          amountNativeMin,
          to,
          deadlineToMs(deadline)
        ],
        amountNativeDesired
      )
    } catch (error) {
      console.error('Error adding native liquidity:', error)
      throw error
    }
  }

  /**
   * Remove liquidity from a native (WLUNES/token) pair, receiving native LUNES.
   * ABI label: remove_liquidity_native → JS: removeLiquidityNative
   * Like removeLiquidity, the LP-token approval is handled by the caller
   * (SDKContext) to avoid a nonce race from a second signAndSend here.
   */
  async removeLiquidityNative(
    token: string,
    liquidity: string,
    amountTokenMin: string,
    amountNativeMin: string,
    to: string,
    deadline: number,
    account: InjectedAccountWithMeta
  ): Promise<string | null> {
    if (!this.api || !this.routerContract) {
      throw new Error('Not connected or contracts not set')
    }

    try {
      return await this.sendRouterTx('removeLiquidityNative', account, [
        token,
        liquidity,
        amountTokenMin,
        amountNativeMin,
        to,
        deadlineToMs(deadline)
      ])
    } catch (error) {
      console.error('Error removing native liquidity:', error)
      throw error
    }
  }

  // ========================================
  // WNative Wrap / Unwrap (1:1, no fee)
  // ========================================

  /** Wrap native LUNES into WLUNES 1:1 (WNative.deposit, value = amount). */
  async wrapNative(
    amount: string,
    account: InjectedAccountWithMeta
  ): Promise<string | null> {
    if (!this.api) throw new Error('Not connected to blockchain')
    const waddr = this.contracts?.wnative || ''
    const contract = this.getWNativeContract(waddr)
    if (!contract) throw new Error('WNative contract not available')

    try {
      const { txHash } = await this.sendTx(
        contract,
        'deposit',
        account.address,
        [],
        { value: amount }
      )
      return txHash
    } catch (error) {
      console.error('Error wrapping native:', error)
      throw error
    }
  }

  /** Unwrap WLUNES back to native LUNES 1:1 (WNative.withdraw(amount)). */
  async unwrapNative(
    amount: string,
    account: InjectedAccountWithMeta
  ): Promise<string | null> {
    if (!this.api) throw new Error('Not connected to blockchain')
    const waddr = this.contracts?.wnative || ''
    const contract = this.getWNativeContract(waddr)
    if (!contract) throw new Error('WNative contract not available')

    try {
      const { txHash } = await this.sendTx(
        contract,
        'withdraw',
        account.address,
        [amount]
      )
      return txHash
    } catch (error) {
      console.error('Error unwrapping native:', error)
      throw error
    }
  }

  // ========================================
  // Staking Methods
  // (Lunex/contracts/staking/lib.rs — stakes NATIVE LUNES, one position per
  //  account; durations/timestamps in ms. Every tx below dry-runs first,
  //  then resolves ONLY on isFinalized — see sendStakingTx.)
  // ========================================

  /**
   * Staking write through the shared pipeline (dry-run surfaces contract
   * errors before the wallet prompt; resolves the tx hash only once the
   * block is FINALIZED; every terminal status settles).
   */
  private async sendStakingTx(
    method: string,
    account: InjectedAccountWithMeta,
    args: unknown[],
    value?: string
  ): Promise<string> {
    const contract = this.stakingContract
    if (!this.api || !contract) {
      throw new Error('Staking contract not connected')
    }
    const { txHash } = await this.sendTx(
      contract,
      method,
      account.address,
      args,
      {
        value,
        describeError: (_err, variant) =>
          describeStakingError(variant.split('.')[0])
      }
    )
    return txHash
  }

  /**
   * Get the account's stake position + contract totals.
   * ABI: get_stake(account) -> Option<StakePosition>,
   *      get_stats() -> (total_staked, total_rewards_distributed, stakers),
   *      get_pending_rewards(account) -> Result<Balance>.
   * `lockPeriod` is the position's lock in days; `apr` is the base APR % for
   * its tier × quantity multiplier (excludes the early-adopter bonus).
   */
  async getStakingUserInfo(accountAddress: string): Promise<{
    totalStaked: string
    userStaked: string
    pendingRewards: string
    apr: string
    lockPeriod: number
    position: StakePositionView | null
    /** Funded APY pool (planck) — caps what claim/unstake can pay now. */
    rewardsPool: string | null
  } | null> {
    if (!this.api || !this.stakingContract) return null
    try {
      const dry = { gasLimit: this.makeDryGas() }
      const [stakeResult, statsResult, pendingResult, pools] = await Promise.all([
        this.stakingContract.query.getStake(accountAddress, dry, accountAddress),
        this.stakingContract.query.getStats(accountAddress, dry),
        this.stakingContract.query
          .getPendingRewards(accountAddress, dry, accountAddress)
          .catch(() => null),
        this.getRewardPools()
      ])

      let totalStaked = '0'
      const stats = statsResult.result.isOk
        ? unwrapInk(statsResult.output?.toJSON())
        : null
      if (Array.isArray(stats)) totalStaked = toPlanckString(stats[0])

      const decoded =
        stakeResult.result.isOk && stakeResult.output
          ? decodeStakePosition(stakeResult.output.toJSON())
          : null
      const position = decoded?.active ? decoded : null

      let pendingRewards = '0'
      // get_pending_rewards also returns APY still OWED after an unstake
      // (pool was short) — keep it visible/claimable without a position.
      if (pendingResult?.result?.isOk && pendingResult.output) {
        const json = pendingResult.output.toJSON()
        if (!inkError(json)) pendingRewards = toPlanckString(unwrapInk(json))
      }

      const aprBps = position
        ? estimateAprBps(position.tier, BigInt(position.amount))
        : 0
      return {
        totalStaked,
        userStaked: position ? position.amount : '0',
        pendingRewards,
        apr: String(aprBps / 100),
        lockPeriod: position ? Math.round(position.durationMs / DAY_MS) : 0,
        position,
        rewardsPool: pools?.apyPool ?? null
      }
    } catch {
      console.warn(
        'getStakingUserInfo: Query failed (contract not deployed or ABI mismatch).'
      )
    }

    return null
  }

  /**
   * Stake native LUNES. `amount` is planck (8 decimals) sent as the call
   * `value`; `durationMs` is the lock (7..365 days, in ms) — the contract's
   * only argument. One active position per account.
   */
  async stake(
    amount: string,
    durationMs: number,
    account: InjectedAccountWithMeta
  ): Promise<string | null> {
    try {
      return await this.sendStakingTx('stake', account, [durationMs], amount)
    } catch (error) {
      console.error('Error staking:', error)
      throw error
    }
  }

  /**
   * Unstake the whole position (contract `unstake()` takes no args). Pays
   * principal + rewards, minus a 5% penalty before the lock ends.
   */
  async unstake(account: InjectedAccountWithMeta): Promise<string | null> {
    try {
      return await this.sendStakingTx('unstake', account, [])
    } catch (error) {
      console.error('Error unstaking:', error)
      throw error
    }
  }

  /** Claim staking rewards without unstaking. */
  async claimRewards(account: InjectedAccountWithMeta): Promise<string | null> {
    try {
      return await this.sendStakingTx('claimRewards', account, [])
    } catch (error) {
      console.error('Error claiming rewards:', error)
      throw error
    }
  }

  /**
   * Get proposal details from the Staking/Governance contract.
   * YES votes = `vote_count`, NO votes = `votes_against` (see decodeProposal).
   */
  async getProposal(proposalId: number): Promise<GovernanceProposal | null> {
    if (!this.api || !this.stakingContract) return null
    try {
      const { result, output } = await this.stakingContract.query.getProposal(
        this.contracts?.staking || '',
        { gasLimit: this.makeDryGas() },
        proposalId
      )
      if (result.isOk && output) {
        return decodeProposal(output.toJSON(), proposalId)
      }
    } catch (err) {
      console.warn(`getProposal(${proposalId}): Query failed`, err)
    }
    return null
  }

  /**
   * Funded reward pools: get_reward_pools() -> (apy_rewards_pool,
   * trading_rewards_pool, total_credited_rewards). APY/bonus payouts are
   * capped by `apyPool`; the rest stays owed (never paid from principal).
   */
  async getRewardPools(): Promise<{
    apyPool: string
    tradingPool: string
    credited: string
  } | null> {
    if (!this.api || !this.stakingContract) return null
    try {
      const { result, output } =
        await this.stakingContract.query.getRewardPools(
          this.contracts?.staking || '',
          { gasLimit: this.makeDryGas() }
        )
      const v = result?.isOk && output ? unwrapInk(output.toJSON()) : null
      if (Array.isArray(v)) {
        return {
          apyPool: toPlanckString(v[0]),
          tradingPool: toPlanckString(v[1]),
          credited: toPlanckString(v[2])
        }
      }
    } catch (err) {
      console.warn('getRewardPools: Query failed', err)
    }
    return null
  }

  /** Live proposal fee (planck) from get_current_proposal_fee(). */
  async getProposalFee(): Promise<string> {
    const fallback = DEFAULT_PROPOSAL_FEE_PLANCK.toString()
    if (!this.api || !this.stakingContract) return fallback
    try {
      const { result, output } =
        await this.stakingContract.query.getCurrentProposalFee(
          this.contracts?.staking || '',
          { gasLimit: this.makeDryGas() }
        )
      if (result?.isOk && output) {
        const fee = toPlanckString(unwrapInk(output.toJSON()))
        if (fee !== '0') return fee
      }
    } catch (err) {
      console.warn('getProposalFee: Query failed', err)
    }
    return fallback
  }

  /**
   * Get voting power for an address (based on staked amount)
   */
  async getVotingPower(accountAddress: string): Promise<string> {
    if (!this.api || !this.stakingContract) return '0'
    try {
      const { result, output } =
        await this.stakingContract.query.getVotingPower(
          accountAddress,
          { gasLimit: this.makeDryGas() },
          accountAddress
        )

      if (result.isOk && output) {
        const json = output.toJSON()
        if (inkError(json)) return '0'
        return toPlanckString(unwrapInk(json))
      }
    } catch (err) {
      console.warn('getVotingPower: Query failed', err)
    }
    return '0'
  }

  /**
   * Vote on a governance proposal. The contract charges VOTE_COST
   * (10 LUNES) per vote, sent as the call value; one vote per proposal.
   */
  async vote(
    proposalId: number,
    approve: boolean,
    account: InjectedAccountWithMeta
  ): Promise<string | null> {
    try {
      return await this.sendStakingTx(
        'vote',
        account,
        [proposalId, approve],
        VOTE_COST_PLANCK.toString()
      )
    } catch (error) {
      console.error('Error voting:', error)
      throw error
    }
  }

  /**
   * Create a listing proposal. Pays the live proposal fee (native LUNES) as
   * the call value; requires ≥ 10,000 LUNES staked.
   */
  async createProposal(
    name: string,
    description: string,
    tokenAddress: string,
    account: InjectedAccountWithMeta
  ): Promise<string | null> {
    try {
      const fee = await this.getProposalFee()
      return await this.sendStakingTx(
        'createProposal',
        account,
        [name, description, tokenAddress],
        fee
      )
    } catch (error) {
      console.error('Error creating proposal:', error)
      throw error
    }
  }

  // ─── CopyVault (copy trading) ─────────────────────────────────
  // The follower's OWN wallet signs deposit/withdraw on the vault contract
  // (the contract credits/pays `caller`). The backend never moves vault funds;
  // it only journals the finalized tx proven by { txHash, blockHash }.

  /**
   * Deposit native LUNES into a CopyVault. `amountPlancks` is the payable
   * call value (8-decimal plancks). Resolves only when finalized.
   */
  async depositToCopyVault(
    vaultAddress: string,
    amountPlancks: string,
    account: InjectedAccountWithMeta
  ): Promise<{ txHash: string; blockHash: string }> {
    return this.sendCopyVaultTx('deposit', vaultAddress, account, {
      value: amountPlancks,
      args: []
    })
  }

  /** Burn `sharesPlancks` vault shares; the contract pays the caller. */
  async withdrawFromCopyVault(
    vaultAddress: string,
    sharesPlancks: string,
    account: InjectedAccountWithMeta
  ): Promise<{ txHash: string; blockHash: string }> {
    return this.sendCopyVaultTx('withdraw', vaultAddress, account, {
      args: [sharesPlancks]
    })
  }

  /**
   * Start the 24h cooldown required by the contract for a withdrawal larger
   * than 10% of the vault shares (no funds move). Resolves on finality.
   */
  async requestCopyVaultWithdrawal(
    vaultAddress: string,
    sharesPlancks: string,
    account: InjectedAccountWithMeta
  ): Promise<{ txHash: string; blockHash: string }> {
    return this.sendCopyVaultTx('requestWithdrawal', vaultAddress, account, {
      args: [sharesPlancks]
    })
  }

  /** Pending large-withdrawal request of `follower`, or null. */
  async getCopyVaultWithdrawalRequest(
    vaultAddress: string,
    follower: string
  ): Promise<{ shares: string; unlockAt: number } | null> {
    if (!this.api) throw new Error('Not connected to blockchain')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const vault: any = this.newContract(
      this.api,
      CopyVaultABI as any,
      vaultAddress
    )
    const { result, output } = await vault.query.getWithdrawalRequest(
      follower,
      { gasLimit: this.makeDryGas(), storageDepositLimit: null },
      follower
    )
    if (!result.isOk || !output) return null
    let json = output.toJSON() as any
    if (json && typeof json === 'object' && ('ok' in json || 'Ok' in json)) {
      json = 'ok' in json ? json.ok : json.Ok
    }
    if (!json || typeof json !== 'object') return null
    const shares = BigInt(json.shares).toString()
    const requestedAt = Number(json.requestedAt ?? json.requested_at)
    return { shares, unlockAt: requestedAt + COPY_VAULT_COOLDOWN_MS }
  }

  private async sendCopyVaultTx(
    method: 'deposit' | 'withdraw' | 'requestWithdrawal',
    vaultAddress: string,
    account: InjectedAccountWithMeta,
    call: { value?: string; args: string[] }
  ): Promise<{ txHash: string; blockHash: string }> {
    if (!this.api) throw new Error('Not connected to blockchain')
    if (!this.isValidAddress(vaultAddress)) {
      throw new Error('Copy vault is not deployed on-chain')
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const vault: any = this.newContract(
      this.api,
      CopyVaultABI as any,
      vaultAddress
    )
    // Fund-moving: resolves ONLY on finality. The finalized block hash is
    // part of the proof the API verifies before crediting.
    const { txHash, blockHash } = await this.sendTx(
      vault,
      method,
      account.address,
      call.args,
      {
        value: call.value,
        describeError: (_err, variant) =>
          `CopyVault.${method} would revert on-chain: ${variant}`
      }
    )
    return { txHash, blockHash }
  }

  /**
   * get_listing_stats() -> (u32 proposals, u32 active_stakers, u32 approved).
   * Proposal ids are 1..=totalProposals.
   */
  async getListingStats(): Promise<ListingStats | null> {
    if (!this.api || !this.stakingContract) return null
    try {
      const { result, output } =
        await this.stakingContract.query.getListingStats(
          this.contracts?.staking || '',
          { gasLimit: this.makeDryGas() }
        )
      if (result.isOk && output) return decodeListingStats(output.toJSON())
    } catch (err) {
      console.warn('getListingStats: Query failed', err)
    }
    return null
  }

  // ════════════════════════════════════════════════════════════════
  // SPOT SETTLEMENT VAULT (spot orderbook custody) — P0-5
  // ════════════════════════════════════════════════════════════════
  // The user's OWN wallet funds and drains the spot_settlement vault
  // (CONTRACTS.SPOT_SETTLEMENT). The contract credits/pays `caller`; spot-api
  // reads the vault balance on-chain, it never moves vault funds itself.
  // Every call is dry-run first (no broadcast on a SpotError) and resolves
  // ONLY on isFinalized. Amounts are raw token units as decimal strings.

  /** deposit_native (payable): `amountUnits` is the call value. */
  async spotVaultDepositNative(
    address: string,
    amountUnits: string
  ): Promise<{ txHash: string; blockHash: string }> {
    return this.sendSpotVaultTx('depositNative', address, {
      value: amountUnits,
      args: []
    })
  }

  /** deposit_psp22(token, amount). Requires an allowance ≥ amount first. */
  async spotVaultDepositPsp22(
    address: string,
    token: string,
    amountUnits: string
  ): Promise<{ txHash: string; blockHash: string }> {
    return this.sendSpotVaultTx('depositPsp22', address, {
      args: [token, amountUnits]
    })
  }

  async spotVaultWithdrawNative(
    address: string,
    amountUnits: string
  ): Promise<{ txHash: string; blockHash: string }> {
    return this.sendSpotVaultTx('withdrawNative', address, {
      args: [amountUnits]
    })
  }

  async spotVaultWithdrawPsp22(
    address: string,
    token: string,
    amountUnits: string
  ): Promise<{ txHash: string; blockHash: string }> {
    return this.sendSpotVaultTx('withdrawPsp22', address, {
      args: [token, amountUnits]
    })
  }

  /**
   * PSP22 approve(vault, amount) — EXACT amount, never infinite. PSP22
   * approve sets (not adds) the allowance, and deposit_psp22 consumes it.
   */
  async spotVaultApprove(
    address: string,
    token: string,
    amountUnits: string
  ): Promise<{ txHash: string; blockHash: string }> {
    const vault = this.requireSpotVault()
    await this.ensureSpotVaultApi()
    // Pair ABI carries the PSP22 messages with the repo's selectors.
    const contract = this.newContract(this.api!, PairABI as any, token)
    return this.dryRunAndSendFinalized(contract, 'approve', address, {
      args: [vault, amountUnits]
    })
  }

  /** Current allowance of the vault on `token` (raw units). */
  async spotVaultAllowance(address: string, token: string): Promise<bigint> {
    const vault = this.requireSpotVault()
    await this.ensureSpotVaultApi()
    return BigInt((await this.getAllowance(token, address, vault)) || '0')
  }

  private requireSpotVault(): string {
    const vault = CONTRACTS.SPOT_SETTLEMENT
    if (!this.isValidAddress(vault)) {
      throw new Error('Spot settlement vault is not configured')
    }
    return vault
  }

  private async ensureSpotVaultApi(): Promise<void> {
    if (!this.api || !this.isConnected) await this.connect(NETWORK.name)
    if (!this.api) throw new Error('Not connected to blockchain')
  }

  private async sendSpotVaultTx(
    method: 'depositNative' | 'depositPsp22' | 'withdrawNative' | 'withdrawPsp22',
    address: string,
    call: { value?: string; args: string[] }
  ): Promise<{ txHash: string; blockHash: string }> {
    const vault = this.requireSpotVault()
    await this.ensureSpotVaultApi()
    const contract = this.newContract(this.api!, SpotSettlementABI as any, vault)
    return this.dryRunAndSendFinalized(contract, method, address, call)
  }

  private async dryRunAndSendFinalized(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    contract: any,
    method: string,
    address: string,
    call: { value?: string; args: string[] }
  ): Promise<{ txHash: string; blockHash: string }> {
    // Fund-moving: resolves ONLY on finality (never isInBlock).
    const { txHash, blockHash } = await this.sendTx(
      contract,
      method,
      address,
      call.args,
      {
        value: call.value,
        describeError: err => describeSpotVaultError(err)
      }
    )
    return { txHash, blockHash }
  }
  // ═══════════════════════ end SPOT SETTLEMENT VAULT ═══════════════
}

/** Human message for a spot_settlement `SpotError` / PSP22Error dry-run. */
function describeSpotVaultError(err: unknown): string {
  const name =
    typeof err === 'string'
      ? err
      : err && typeof err === 'object'
        ? Object.keys(err as Record<string, unknown>)[0]
        : String(err)
  const key = (name || '').charAt(0).toLowerCase() + (name || '').slice(1)
  const messages: Record<string, string> = {
    depositTooSmall: 'Below the vault minimum deposit.',
    zeroAmount: 'Enter an amount.',
    withdrawExceedsBalance: 'Exceeds your available vault balance.',
    contractPaused: 'The spot vault is paused.',
    pSP22TransferFailed:
      'Token transfer failed — check your token balance and allowance.',
    psp22TransferFailed:
      'Token transfer failed — check your token balance and allowance.',
    nativeTransferFailed: 'The vault could not send LUNES.',
    reentrancy: 'Vault busy — try again.',
    insufficientBalance: 'Insufficient balance.',
    insufficientAllowance: 'Allowance too low — approve again.'
  }
  return messages[key] ?? `Spot vault call would revert on-chain: ${name}`
}

// Export singleton instance
export const contractService = new ContractService()
export default contractService
