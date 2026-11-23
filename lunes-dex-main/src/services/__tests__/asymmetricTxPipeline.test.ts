// @vitest-environment node
// AsymmetricPair writes go through the shared pipeline like every other
// contract write: the constructor is simulated before anything is sent (no
// fixed gas), and message writes carry gasRequired + margin, never sending
// when the dry-run returns an ink! Err.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY'
const PAIR = '5FhMi6TN1XZyM8kEsz31Lv1Za8e1i5JmYVwWQcYLDQLefP6J'

const h = vi.hoisted(() => ({
  ctorTx: null as any,
  contract: null as any
}))

vi.mock('@polkadot/api-contract', () => ({
  ContractPromise: vi.fn(() => h.contract),
  CodePromise: class {
    code = new Uint8Array([0, 97, 115, 109])
    abi = { findConstructor: () => ({ toU8a: () => new Uint8Array([4, 1]) }) }
    get tx() {
      return { new: h.ctorTx }
    }
  }
}))
vi.mock('../../wallet/activeWallet', () => ({ getSignerFor: () => ({}) }))

import { asymmetricContractService } from '../asymmetricContractService'

const codec = (v: bigint | number) => ({
  toBigInt: () => BigInt(v),
  toString: () => String(v)
})

function makeTx() {
  let cb: ((r: unknown) => void) | null = null
  const signAndSend = vi.fn((_a: string, _o: unknown, c: any) => {
    cb = c
    return Promise.resolve(() => undefined)
  })
  const paymentInfo = vi.fn().mockResolvedValue({ partialFee: codec(1n) })
  return {
    builder: vi.fn((..._a: unknown[]) => ({ signAndSend, paymentInfo })),
    signAndSend,
    emit: (r: unknown) => cb?.(r)
  }
}

const instantiateDry = vi.fn()

beforeEach(() => {
  instantiateDry.mockReset()
  asymmetricContractService.setApi({
    registry: { createType: (_t: string, v: unknown) => v },
    call: { contractsApi: { instantiate: instantiateDry } },
    query: {
      system: {
        account: vi.fn().mockResolvedValue({ data: { free: codec(10n ** 18n) } })
      }
    },
    consts: { balances: { existentialDeposit: codec(1n) } }
  } as any)
})

const instantiate = () =>
  asymmetricContractService.instantiate(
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

describe('instantiate', () => {
  it('simulates the constructor and does not send when the simulation reverts', async () => {
    const t = makeTx()
    h.ctorTx = t.builder
    instantiateDry.mockResolvedValue({
      gasRequired: { refTime: codec(10), proofSize: codec(10) },
      result: {
        isOk: true,
        isErr: false,
        asOk: { result: { flags: { isRevert: true } } }
      }
    })
    await expect(instantiate()).rejects.toThrow(/Instantiation failed/)
    expect(instantiateDry).toHaveBeenCalled()
    expect(t.builder).not.toHaveBeenCalled()
  })

  it('sends with the simulated gas + margin (no fixed instantiate gas)', async () => {
    const t = makeTx()
    h.ctorTx = t.builder
    instantiateDry.mockResolvedValue({
      gasRequired: { refTime: codec(1_000), proofSize: codec(100) },
      result: {
        isOk: true,
        isErr: false,
        asOk: { result: { flags: { isRevert: false } } }
      }
    })
    const p = instantiate()
    await vi.waitFor(() => expect(t.signAndSend).toHaveBeenCalled())
    expect((t.builder.mock.calls[0][0] as any).gasLimit).toEqual({
      refTime: 1_200n,
      proofSize: 120n
    })
    t.emit({
      status: { isFinalized: true, asFinalized: { toHex: () => '0xb' } },
      txHash: { toHex: () => '0xtx' },
      events: [
        {
          event: {
            section: 'contracts',
            method: 'Instantiated',
            data: [{ toString: () => ALICE }, { toString: () => PAIR }]
          }
        }
      ]
    })
    await expect(p).resolves.toBe(PAIR)
  })
})

describe('message writes', () => {
  const install = (output: unknown) => {
    const t = makeTx()
    const dry = {
      result: { isOk: true, isErr: false },
      gasRequired: { refTime: codec(1_000), proofSize: codec(100) },
      output: { toJSON: () => output }
    }
    h.contract = {
      query: {
        deployLiquidity: vi.fn().mockResolvedValue(dry),
        updateCurveParameters: vi.fn().mockResolvedValue(dry),
        setManager: vi.fn().mockResolvedValue(dry),
        asymmetricSwap: vi.fn().mockResolvedValue(dry),
        getOwner: vi.fn().mockResolvedValue({ output: { toString: () => ALICE } })
      },
      tx: {
        deployLiquidity: t.builder,
        updateCurveParameters: t.builder,
        setManager: t.builder,
        asymmetricSwap: t.builder
      }
    }
    return t
  }
  const account = { address: ALICE, meta: {} } as any

  it.each([
    ['deployLiquidity', () => asymmetricContractService.deployLiquidity(PAIR, '1', '2', account)],
    [
      'updateCurveParameters',
      () =>
        asymmetricContractService.updateCurveParameters(PAIR, true, 3, null, null, account)
    ],
    [
      'setManager',
      () =>
        asymmetricContractService.setManager(
          PAIR,
          null,
          { gammaMin: 1, gammaMax: 5, canChangeCapacity: false },
          account
        )
    ],
    ['asymmetricSwap', () => asymmetricContractService.asymmetricSwap(PAIR, '10', true, account)]
  ])('%s: gasRequired + 20% and resolves at finality', async (_m, call) => {
    const t = install({ ok: { ok: null } })
    const p = call()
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

  it.each([
    ['updateCurveParameters', () =>
      asymmetricContractService.updateCurveParameters(PAIR, true, 3, null, null, account)],
    ['asymmetricSwap', () => asymmetricContractService.asymmetricSwap(PAIR, '10', true, account)],
    ['deployLiquidity', () => asymmetricContractService.deployLiquidity(PAIR, '1', '2', account)]
  ])('%s: never signs when the dry-run carries an Err inside Ok', async (_m, call) => {
    const t = install({ ok: { err: 'Unauthorized' } })
    await expect(call()).rejects.toThrow(/Unauthorized/)
    expect(t.builder).not.toHaveBeenCalled()
  })

  it('settles when the extrinsic is dropped', async () => {
    const t = install({ ok: { ok: null } })
    const p = asymmetricContractService.asymmetricSwap(PAIR, '10', true, account)
    await vi.waitFor(() => expect(t.signAndSend).toHaveBeenCalled())
    t.emit({ status: { isDropped: true } })
    await expect(p).rejects.toThrow(/dropped/i)
  })
})
