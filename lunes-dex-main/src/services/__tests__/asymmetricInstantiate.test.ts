// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY'
const NEW_CONTRACT = '5FhMi6TN1XZyM8kEsz31Lv1Za8e1i5JmYVwWQcYLDQLefP6J'

let statusCallback: ((r: any) => void) | null = null

vi.mock('@polkadot/api-contract', () => ({
  ContractPromise: vi.fn(),
  CodePromise: class {
    // wasm + constructor encoder used by the constructor simulation
    code = new Uint8Array([0, 97, 115, 109])
    abi = { findConstructor: () => ({ toU8a: () => new Uint8Array([0]) }) }
    tx = {
      new: () => ({
        signAndSend: (_addr: string, _opts: unknown, cb: (r: any) => void) => {
          statusCallback = cb
          return Promise.resolve(() => undefined)
        },
        // network fee estimate read before signing (txPipeline)
        paymentInfo: async () => ({ partialFee: 1n })
      })
    }
  }
}))
vi.mock('../../wallet/activeWallet', () => ({ getSignerFor: () => ({}) }))

import { asymmetricContractService } from '../asymmetricContractService'

const instantiatedEvents = [
  {
    event: {
      section: 'contracts',
      method: 'Instantiated',
      data: [{ toString: () => ALICE }, { toString: () => NEW_CONTRACT }]
    }
  }
]

describe('asymmetricContractService.instantiate', () => {
  it('resolves the new address only once the block is finalized', async () => {
    asymmetricContractService.setApi({
      registry: { createType: () => ({}) },
      // constructor simulation + fee preflight (txPipeline)
      call: {
        contractsApi: {
          instantiate: async () => ({
            gasRequired: { refTime: 1, proofSize: 1 },
            result: {
              isOk: true,
              isErr: false,
              asOk: { result: { flags: { isRevert: false } } }
            }
          })
        }
      },
      query: {
        system: { account: async () => ({ data: { free: 10n ** 18n } }) }
      },
      consts: { balances: { existentialDeposit: 1n } }
    } as any)
    const p = asymmetricContractService.instantiate(
      { source: { wasm: '0x00' } },
      'base',
      'quote',
      1,
      '1',
      30,
      1,
      '1',
      30,
      { address: ALICE, meta: {} } as any
    )
    let settled = false
    p.then(() => (settled = true))
    // the constructor is simulated before the wallet is asked to sign
    await vi.waitFor(() => expect(statusCallback).not.toBeNull())

    // In-block only: a reorg could still drop the instantiation, and the
    // caller funds this address right after — must not resolve yet.
    statusCallback!({
      status: { isInBlock: true, isFinalized: false },
      events: instantiatedEvents
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(settled).toBe(false)

    statusCallback!({
      status: { isInBlock: false, isFinalized: true },
      events: instantiatedEvents
    })
    await expect(p).resolves.toBe(NEW_CONTRACT)
  })
})
