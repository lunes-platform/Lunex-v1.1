/**
 * AsymmetricContractService
 *
 * Provides typed methods for interacting with the deployed AsymmetricPair ink! 4.x contract.
 * Every write (including the constructor) goes through the shared pipeline
 * (services/txPipeline): dry-run → fail closed on errors → gasRequired +
 * margin → network fee check → sign → resolve on finality.
 *
 * ABI selectors are defined in AsymmetricPair.json.
 * Method naming: ink! snake_case → @polkadot/api-contract camelCase automatically.
 */

import { ApiPromise } from '@polkadot/api'
import { CodePromise, ContractPromise } from '@polkadot/api-contract'
import type { InjectedAccountWithMeta } from '@polkadot/extension-inject/types'
import { decodeAddress } from '@polkadot/util-crypto'
import { u8aEq } from '@polkadot/util'
import AsymmetricPairABI from '../abis/AsymmetricPair.json'
import {
  isTxPipelineError,
  makeDryRunGas,
  sendContractTx,
  sendInstantiateTx
} from './txPipeline'

export interface CurveSide {
  k: string
  gamma: number
  maxCapacityX0: string
  feeBps: number
  currentVolume: string
}

export interface Guardrails {
  gammaMin: number
  gammaMax: number
  canChangeCapacity: boolean
}

class AsymmetricContractService {
  private api: ApiPromise | null = null

  setApi(api: ApiPromise) {
    this.api = api
  }

  private makeDryGas() {
    if (!this.api) throw new Error('API not connected')
    return makeDryRunGas(this.api)
  }

  /** Contract write through the shared pipeline; resolves the tx hash once
   *  finalized. */
  private async send(
    c: ContractPromise,
    method: string,
    account: InjectedAccountWithMeta,
    args: unknown[]
  ): Promise<string> {
    if (!this.api) throw new Error('API not connected')
    const { txHash } = await sendContractTx({
      api: this.api,
      contract: c,
      method,
      address: account.address,
      args,
      describeError: (_err, variant) =>
        `${method} would revert on-chain: ${variant}`
    })
    return txHash
  }

  private getContract(contractAddress: string): ContractPromise {
    if (!this.api) throw new Error('API not connected')
    return new ContractPromise(
      this.api,
      AsymmetricPairABI as any,
      contractAddress
    )
  }

  // ── Instantiation ─────────────────────────────────────────────

  /**
   * Instantiate a new AsymmetricPair contract on-chain.
   * The signing account becomes the owner (no manual address needed).
   *
   * @param bundle  — the .contract JSON (wasm + metadata) fetched from the backend
   * @returns the deployed contract address
   */
  async instantiate(
    bundle: Record<string, unknown>,
    baseToken: string,
    quoteToken: string,
    buyGamma: number,
    buyMaxCapacity: string,
    buyFeeBps: number,
    sellGamma: number,
    sellMaxCapacity: string,
    sellFeeBps: number,
    account: InjectedAccountWithMeta
  ): Promise<string> {
    if (!this.api) throw new Error('API not connected')

    const code = new CodePromise(
      this.api,
      bundle as any,
      (bundle.source as any)?.wasm
    )

    // The constructor is simulated first (no fixed gas limit); a failed
    // simulation never reaches the wallet. Finalized only: the caller funds
    // this address right after, so an in-block instantiation that gets
    // reorged out would strand the funds.
    let events: unknown[]
    try {
      ;({ events } = await sendInstantiateTx({
        api: this.api,
        code,
        constructorName: 'new',
        address: account.address,
        args: [
          baseToken,
          quoteToken,
          buyGamma,
          BigInt(buyMaxCapacity),
          buyFeeBps,
          sellGamma,
          BigInt(sellMaxCapacity),
          sellFeeBps
        ]
      }))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error('Instantiation failed: ' + msg)
    }

    // Match only the Instantiated event where deployer == our account
    // (guards against picking up events from other contracts in the same block)
    const deployerBytes = decodeAddress(account.address)
    const instantiatedEvent = (events as any[]).find(
      ({ event }: any) =>
        event?.section === 'contracts' &&
        event?.method === 'Instantiated' &&
        u8aEq(decodeAddress(event.data[0].toString()), deployerBytes)
    )
    if (!instantiatedEvent) {
      throw new Error(
        'Contract instantiated but Instantiated event not found for this account'
      )
    }
    const contractAddress = instantiatedEvent.event.data[1].toString()
    if (process.env.NODE_ENV !== 'production') {
      console.log('[instantiate] deployed contract:', contractAddress)
    }
    return contractAddress
  }

  // ── Queries ───────────────────────────────────────────────────

  /**
   * Get the buy curve state from a deployed contract.
   */
  async getBuyCurve(
    contractAddress: string,
    caller: string
  ): Promise<CurveSide | null> {
    try {
      const c = this.getContract(contractAddress)
      const { result, output } = await c.query.getBuyCurve(caller, {
        gasLimit: this.makeDryGas()
      })
      if (result.isOk && output) {
        const j = output.toJSON() as any
        const d = j?.ok ?? j
        return {
          k: String(d.k ?? '0').replace(/,/g, ''),
          gamma: Number(d.gamma ?? 3),
          maxCapacityX0: String(d.maxCapacityX0 ?? '0').replace(/,/g, ''),
          feeBps: Number(d.feeBps ?? 30),
          currentVolume: String(d.currentVolume ?? '0').replace(/,/g, '')
        }
      }
    } catch (e) {
      console.error('getBuyCurve error:', e)
    }
    return null
  }

  /**
   * Simulate amountOut from the contract without executing.
   */
  async getQuote(
    contractAddress: string,
    caller: string,
    amountIn: string,
    isBuy: boolean
  ): Promise<string> {
    try {
      const c = this.getContract(contractAddress)
      const { result, output } = await c.query.getQuote(
        caller,
        { gasLimit: this.makeDryGas() },
        amountIn,
        isBuy
      )
      if (result.isOk && output) {
        const j = output.toJSON() as any
        return String(j?.ok ?? j ?? '0').replace(/,/g, '')
      }
    } catch (e) {
      console.error('getQuote error:', e)
    }
    return '0'
  }

  // ── Transactions ──────────────────────────────────────────────

  /**
   * Query the stored owner of a deployed contract.
   */
  async getOwner(
    contractAddress: string,
    caller: string
  ): Promise<string | null> {
    try {
      const c = this.getContract(contractAddress)
      const { output } = await c.query.getOwner(caller, {
        gasLimit: this.makeDryGas()
      })
      if (output) return output.toString()
    } catch (e) {
      console.error('getOwner query error:', e)
    }
    return null
  }

  /**
   * Deploy initial liquidity to a contract (owner only).
   * This is called after contract instantiation to set the initial k values.
   */
  async deployLiquidity(
    contractAddress: string,
    buyK: string,
    sellK: string,
    account: InjectedAccountWithMeta
  ): Promise<string> {
    const c = this.getContract(contractAddress)
    try {
      return await this.send(c, 'deployLiquidity', account, [buyK, sellK])
    } catch (err) {
      // A contract-level rejection is most often an owner mismatch: query the
      // stored owner to give a clear diagnosis (still nothing was sent).
      if (isTxPipelineError(err) && err.code === 'CONTRACT_ERROR') {
        const storedOwner = await this.getOwner(
          contractAddress,
          account.address
        )
        const ownerMismatch =
          storedOwner && storedOwner !== account.address
            ? ` (owner is ${storedOwner.slice(0, 10)}…, caller is ${account.address.slice(0, 10)}…)`
            : ''
        throw new Error(
          `deployLiquidity reverted: ${err.variant ?? 'Unknown'}${ownerMismatch}`
        )
      }
      throw err
    }
  }

  /**
   * Update curve parameters (owner or manager within guardrails).
   */
  async updateCurveParameters(
    contractAddress: string,
    isBuy: boolean,
    newGamma: number | null,
    newCapacity: string | null,
    newFeeBps: number | null,
    account: InjectedAccountWithMeta
  ): Promise<string> {
    const c = this.getContract(contractAddress)

    const args = [
      isBuy,
      newGamma !== null ? newGamma : null,
      newCapacity !== null ? newCapacity : null,
      newFeeBps !== null ? newFeeBps : null
    ]

    return this.send(c, 'updateCurveParameters', account, args)
  }

  /**
   * Set the manager address and guardrails (owner only).
   */
  async setManager(
    contractAddress: string,
    newManager: string | null,
    guardrails: Guardrails,
    account: InjectedAccountWithMeta
  ): Promise<string> {
    const c = this.getContract(contractAddress)
    return this.send(c, 'setManager', account, [newManager, guardrails])
  }

  /**
   * Execute an asymmetric swap directly against the contract.
   */
  async asymmetricSwap(
    contractAddress: string,
    amountIn: string,
    isBuy: boolean,
    account: InjectedAccountWithMeta
  ): Promise<string> {
    const c = this.getContract(contractAddress)
    return this.send(c, 'asymmetricSwap', account, [amountIn, isBuy])
  }
}

export const asymmetricContractService = new AsymmetricContractService()
