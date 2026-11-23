// @vitest-environment node
// Listing writes (approve + list_token) go through the shared pipeline:
// gasRequired + margin, ink! Err rejected before signing, every terminal
// status settles, dispatch errors decoded from chain metadata.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  MANAGER: '5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y',
  contract: null as any,
  api: null as any
}))

vi.mock('@polkadot/api-contract', () => ({
  ContractPromise: vi.fn(() => h.contract)
}))
vi.mock('../../wallet/activeWallet', () => ({ getSignerFor: () => ({}) }))
vi.mock('../../config/contracts', async importOriginal => {
  const orig = await importOriginal<typeof import('../../config/contracts')>()
  return {
    ...orig,
    CONTRACTS: { ...orig.CONTRACTS, LISTING_MANAGER: h.MANAGER }
  }
})
vi.mock('../contractService', () => ({
  default: { getApi: () => h.api, connect: vi.fn(), getAllowance: vi.fn() }
}))

import { approveForListing } from '../listingContractService'

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY'
const TOKEN = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty'

const codec = (v: bigint | number) => ({
  toBigInt: () => BigInt(v),
  toString: () => String(v)
})

function install(output: unknown = { ok: { ok: null } }) {
  let cb: ((r: unknown) => void) | null = null
  const unsub = vi.fn()
  const signAndSend = vi.fn((_a: string, _o: unknown, c: any) => {
    cb = c
    return Promise.resolve(unsub)
  })
  const paymentInfo = vi.fn().mockResolvedValue({ partialFee: codec(1n) })
  const builder = vi.fn((..._a: unknown[]) => ({ signAndSend, paymentInfo }))
  h.contract = {
    query: {
      approve: vi.fn().mockResolvedValue({
        result: { isOk: true, isErr: false },
        gasRequired: { refTime: codec(1_000), proofSize: codec(100) },
        output: { toJSON: () => output }
      })
    },
    tx: { approve: builder }
  }
  const findMetaError = vi.fn(() => ({
    section: 'contracts',
    name: 'ContractTrapped'
  }))
  h.api = {
    registry: { createType: (_t: string, v: unknown) => v, findMetaError },
    query: {
      system: {
        account: vi.fn().mockResolvedValue({ data: { free: codec(10n ** 18n) } })
      }
    },
    consts: { balances: { existentialDeposit: codec(1n) } }
  }
  return { builder, signAndSend, unsub, findMetaError, emit: (r: unknown) => cb?.(r) }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('listing writes', () => {
  it('signs with gasRequired + 20% on both dimensions and resolves at finality', async () => {
    const t = install()
    const p = approveForListing(TOKEN, 5n, ALICE)
    await vi.waitFor(() => expect(t.signAndSend).toHaveBeenCalled())
    expect((t.builder.mock.calls[0][0] as any).gasLimit).toEqual({
      refTime: 1_200n,
      proofSize: 120n
    })
    t.emit({
      status: { isFinalized: true, asFinalized: { toHex: () => '0xb' } },
      txHash: { toHex: () => '0xtx' }
    })
    await expect(p).resolves.toBe('0xtx')
  })

  it('never signs when the dry-run carries an Err inside Ok', async () => {
    const t = install({ ok: { err: 'ContractPaused' } })
    await expect(approveForListing(TOKEN, 5n, ALICE)).rejects.toThrow(
      /paused on-chain/
    )
    expect(t.builder).not.toHaveBeenCalled()
  })

  it('settles and unsubscribes when the block is retracted', async () => {
    const t = install()
    const p = approveForListing(TOKEN, 5n, ALICE)
    await vi.waitFor(() => expect(t.signAndSend).toHaveBeenCalled())
    await new Promise(r => setTimeout(r, 0))
    t.emit({ status: { isRetracted: true } })
    await expect(p).rejects.toThrow(/retracted/i)
    expect(t.unsub).toHaveBeenCalledTimes(1)
  })

  it('decodes a dispatchError through chain metadata', async () => {
    const t = install()
    const p = approveForListing(TOKEN, 5n, ALICE)
    await vi.waitFor(() => expect(t.signAndSend).toHaveBeenCalled())
    t.emit({
      status: { isInBlock: true },
      dispatchError: { isModule: true, asModule: { index: 24, error: 11 } }
    })
    await expect(p).rejects.toThrow('contracts.ContractTrapped')
  })
})
