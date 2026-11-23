// The shared contract-write pipeline: dry-run with one simulation ceiling,
// fail closed before the wallet prompt, gas margin on both weight
// dimensions, network fee from the node, and a promise that settles on every
// terminal extrinsic status (always unsubscribing).
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../wallet/activeWallet', () => ({
  getSignerFor: vi.fn(() => ({ signPayload: vi.fn() }))
}))

import {
  DEFAULT_DRY_RUN_GAS_CEILING,
  DEFAULT_GAS_MARGIN_PCT,
  TxPipelineError,
  decodeDispatchError,
  dryRunGasCeiling,
  findInkErr,
  gasMarginPct,
  inkErrVariant,
  readWeight,
  sendContractTx,
  sendInstantiateTx,
  withGasMargin
} from './txPipeline'

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY'

/** u64/u128 codec stand-in (what @polkadot/types hands back). */
const codec = (v: bigint | number) => ({
  toBigInt: () => BigInt(v),
  toString: () => String(v)
})
const weight = (refTime: bigint | number, proofSize: bigint | number) => ({
  refTime: codec(refTime),
  proofSize: codec(proofSize)
})

const flush = () => new Promise(r => setTimeout(r, 0))

type Status = Record<string, unknown>
const result = (status: Status, extra: Record<string, unknown> = {}) => ({
  status: {
    isFuture: false,
    isReady: false,
    isBroadcast: false,
    isInBlock: false,
    isFinalized: false,
    isDropped: false,
    isInvalid: false,
    isUsurped: false,
    isRetracted: false,
    isFinalityTimeout: false,
    ...status
  },
  txHash: { toHex: () => '0xtx' },
  ...extra
})

function makeApi(opts: { free?: bigint; ed?: bigint } = {}) {
  const findMetaError = vi.fn((mod: { index: number; error: number }) => {
    const table: Record<string, [string, string]> = {
      '24:2': ['contracts', 'OutOfGas'],
      '24:11': ['contracts', 'ContractTrapped'],
      '24:12': ['contracts', 'ContractReverted']
    }
    const hit = table[`${mod.index}:${mod.error}`]
    if (!hit) throw new Error('unknown module error')
    return { section: hit[0], name: hit[1], docs: [] }
  })
  const account = vi.fn().mockResolvedValue({
    data: { free: codec(opts.free ?? 1_000_000_000_000n) }
  })
  return {
    findMetaError,
    account,
    api: {
      registry: {
        // Echo the value so tests can assert the exact weight sent.
        createType: vi.fn((_t: string, v: unknown) => v),
        findMetaError
      },
      query: { system: { account } },
      consts: { balances: { existentialDeposit: codec(1_000_000n) } }
    } as any
  }
}

const moduleError = (index: number, error: number) => ({
  isModule: true,
  asModule: { index, error },
  toString: () => `{"module":{"index":${index},"error":${error}}}`
})

function makeContract(dry: Record<string, unknown>, fee: bigint = 5_000n) {
  let cb: ((r: unknown) => void) | null = null
  const unsub = vi.fn()
  const signAndSend = vi.fn((_a: string, _o: unknown, c: any) => {
    cb = c
    return Promise.resolve(unsub)
  })
  const paymentInfo = vi.fn().mockResolvedValue({ partialFee: codec(fee) })
  const builder = vi.fn((..._args: unknown[]) => ({ signAndSend, paymentInfo }))
  const query = vi.fn().mockResolvedValue({
    result: { isOk: true, isErr: false },
    gasRequired: weight(1_000_000, 10_000),
    output: { toJSON: () => ({ ok: { ok: null } }) },
    ...dry
  })
  return {
    contract: { query: { doIt: query }, tx: { doIt: builder } } as any,
    query,
    builder,
    signAndSend,
    paymentInfo,
    unsub,
    emit: (r: unknown) => cb?.(r)
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('gas margin', () => {
  it('applies the default 20% margin to refTime AND proofSize (rounded up)', () => {
    expect(DEFAULT_GAS_MARGIN_PCT).toBe(20)
    expect(withGasMargin({ refTime: 1000n, proofSize: 500n })).toEqual({
      refTime: 1200n,
      proofSize: 600n
    })
    expect(withGasMargin({ refTime: 1001n, proofSize: 1n })).toEqual({
      refTime: 1202n,
      proofSize: 2n
    })
  })

  it('caps each dimension at the simulation ceiling', () => {
    const c = DEFAULT_DRY_RUN_GAS_CEILING
    const near = { refTime: c.refTime - 1n, proofSize: c.proofSize - 1n }
    expect(withGasMargin(near)).toEqual(c)
  })

  it('refuses a requirement above the ceiling instead of under-funding it', () => {
    const c = DEFAULT_DRY_RUN_GAS_CEILING
    expect(() =>
      withGasMargin({ refTime: c.refTime + 1n, proofSize: 1n })
    ).toThrow(TxPipelineError)
  })

  it('reads the margin and the ceiling from env, ignoring invalid values', () => {
    vi.stubEnv('REACT_APP_TX_GAS_MARGIN_PCT', '50')
    vi.stubEnv('REACT_APP_TX_DRY_RUN_REF_TIME', '2000')
    vi.stubEnv('REACT_APP_TX_DRY_RUN_PROOF_SIZE', 'abc')
    expect(gasMarginPct()).toBe(50)
    expect(dryRunGasCeiling()).toEqual({
      refTime: 2000n,
      proofSize: DEFAULT_DRY_RUN_GAS_CEILING.proofSize
    })
    expect(withGasMargin({ refTime: 1000n, proofSize: 10n })).toEqual({
      refTime: 1500n,
      proofSize: 15n
    })
    vi.stubEnv('REACT_APP_TX_GAS_MARGIN_PCT', '-5')
    expect(gasMarginPct()).toBe(DEFAULT_GAS_MARGIN_PCT)
  })
})

describe('readWeight (fail closed on anything but a full WeightV2)', () => {
  it.each([
    [undefined],
    [null],
    [{}],
    [{ refTime: codec(5) }],
    [weight(0, 5)],
    [weight(5, 0)],
    [{ refTime: 'x', proofSize: 1 }]
  ])('rejects %j', w => {
    expect(readWeight(w)).toBeNull()
  })

  it('accepts codecs, bigints, numbers and digit strings', () => {
    expect(readWeight(weight(7, 9))).toEqual({ refTime: 7n, proofSize: 9n })
    expect(readWeight({ refTime: 7, proofSize: '9' })).toEqual({
      refTime: 7n,
      proofSize: 9n
    })
  })
})

describe('ink! Result inspection', () => {
  it.each([
    [{ ok: { ok: 5 } }, null],
    [{ ok: null }, null],
    [{ ok: { err: { expired: null } } }, 'expired'],
    [{ err: 'CouldNotReadInput' }, 'CouldNotReadInput'],
    [
      { ok: { err: { psp22: { insufficientAllowance: null } } } },
      'psp22.insufficientAllowance'
    ],
    [{ Ok: { Err: 'Paused' } }, 'Paused']
  ])('%j → %s', (json, variant) => {
    expect(inkErrVariant(findInkErr(json))).toBe(variant)
  })
})

describe('decodeDispatchError', () => {
  it('resolves module errors through registry.findMetaError (no fixed index table)', () => {
    const { api, findMetaError } = makeApi()
    expect(decodeDispatchError(api, moduleError(24, 2))).toMatch(
      /contracts\.OutOfGas/
    )
    expect(findMetaError).toHaveBeenCalledWith({ index: 24, error: 2 })
    expect(decodeDispatchError(api, moduleError(24, 11))).toMatch(
      /contracts\.ContractTrapped/
    )
  })

  it('falls back to the raw error when metadata cannot resolve it', () => {
    const { api } = makeApi()
    expect(
      decodeDispatchError(api, { isModule: false, toString: () => 'BadOrigin' })
    ).toBe('BadOrigin')
  })
})

describe('sendContractTx — before signing', () => {
  it('rejects an Err returned inside an Ok dry-run without building or signing', async () => {
    const { api } = makeApi()
    const c = makeContract({
      output: { toJSON: () => ({ ok: { err: { expired: null } } }) }
    })
    const p = sendContractTx({
      api,
      contract: c.contract,
      method: 'doIt',
      address: ALICE,
      args: [1]
    })
    await expect(p).rejects.toMatchObject({
      code: 'CONTRACT_ERROR',
      variant: 'expired'
    })
    expect(c.builder).not.toHaveBeenCalled()
    expect(c.signAndSend).not.toHaveBeenCalled()
  })

  it('uses the caller describer for the contract error message', async () => {
    const { api } = makeApi()
    const c = makeContract({
      output: { toJSON: () => ({ ok: { err: 'ProtocolPaused' } }) }
    })
    await expect(
      sendContractTx({
        api,
        contract: c.contract,
        method: 'doIt',
        address: ALICE,
        args: [],
        describeError: (_e, v) => `paused! (${v})`
      })
    ).rejects.toThrow('paused! (ProtocolPaused)')
  })

  it('rejects a reverted dry-run even when the output is not decodable', async () => {
    const { api } = makeApi()
    const c = makeContract({
      result: {
        isOk: true,
        isErr: false,
        asOk: { flags: { isRevert: true } }
      },
      output: null
    })
    await expect(
      sendContractTx({
        api,
        contract: c.contract,
        method: 'doIt',
        address: ALICE,
        args: []
      })
    ).rejects.toMatchObject({ code: 'CONTRACT_ERROR' })
    expect(c.signAndSend).not.toHaveBeenCalled()
  })

  it('rejects a pallet-level dry-run error decoded through metadata', async () => {
    const { api } = makeApi()
    const c = makeContract({
      result: { isOk: false, isErr: true, asErr: moduleError(24, 11) }
    })
    await expect(
      sendContractTx({
        api,
        contract: c.contract,
        method: 'doIt',
        address: ALICE,
        args: []
      })
    ).rejects.toMatchObject({
      code: 'DRY_RUN_FAILED',
      message: expect.stringContaining('contracts.ContractTrapped')
    })
    expect(c.builder).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', undefined],
    ['without proofSize', { refTime: codec(10) }],
    ['zero', weight(0, 0)]
  ])('fails closed when gasRequired is %s (no fixed fallback limit)', async (_n, gas) => {
    const { api } = makeApi()
    const c = makeContract({ gasRequired: gas })
    await expect(
      sendContractTx({
        api,
        contract: c.contract,
        method: 'doIt',
        address: ALICE,
        args: []
      })
    ).rejects.toMatchObject({ code: 'NO_GAS_ESTIMATE' })
    expect(c.builder).not.toHaveBeenCalled()
    expect(c.signAndSend).not.toHaveBeenCalled()
  })

  it('dry-runs at the shared ceiling and signs with gasRequired + margin on both dimensions', async () => {
    const { api } = makeApi()
    const c = makeContract({ gasRequired: weight(1_000_000, 10_000) })
    const p = sendContractTx({
      api,
      contract: c.contract,
      method: 'doIt',
      address: ALICE,
      args: ['a', 'b'],
      value: '42'
    })
    await vi.waitFor(() => expect(c.signAndSend).toHaveBeenCalled())
    expect(c.query).toHaveBeenCalledWith(
      ALICE,
      expect.objectContaining({
        gasLimit: DEFAULT_DRY_RUN_GAS_CEILING,
        value: '42'
      }),
      'a',
      'b'
    )
    expect(c.builder).toHaveBeenCalledWith(
      expect.objectContaining({
        gasLimit: { refTime: 1_200_000n, proofSize: 12_000n },
        value: '42'
      }),
      'a',
      'b'
    )
    c.emit(result({ isFinalized: true, asFinalized: { toHex: () => '0xb' } }))
    await expect(p).resolves.toMatchObject({ txHash: '0xtx', blockHash: '0xb' })
  })

  it('reports the node fee estimate before signing and returns it', async () => {
    const { api } = makeApi()
    const c = makeContract({}, 7_777n)
    const onEstimate = vi.fn()
    const p = sendContractTx({
      api,
      contract: c.contract,
      method: 'doIt',
      address: ALICE,
      args: [],
      onEstimate
    })
    await vi.waitFor(() => expect(c.signAndSend).toHaveBeenCalled())
    expect(c.paymentInfo).toHaveBeenCalledWith(ALICE)
    expect(onEstimate).toHaveBeenCalledWith(
      expect.objectContaining({ partialFee: 7_777n })
    )
    expect(onEstimate.mock.invocationCallOrder[0]).toBeLessThan(
      c.signAndSend.mock.invocationCallOrder[0]
    )
    c.emit(result({ isFinalized: true, asFinalized: { toHex: () => '0xb' } }))
    await expect(p).resolves.toMatchObject({ partialFee: 7_777n })
  })

  it('blocks when free native balance < fee + value + existential deposit', async () => {
    // free 1_005_000 = fee 5_000 + ED 1_000_000 + value 1 − 1
    const { api } = makeApi({ free: 1_005_000n })
    const c = makeContract({}, 5_000n)
    await expect(
      sendContractTx({
        api,
        contract: c.contract,
        method: 'doIt',
        address: ALICE,
        args: [],
        value: '1'
      })
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_FEE_BALANCE' })
    expect(c.signAndSend).not.toHaveBeenCalled()
  })

  it('counts a storage-deposit charge from the dry-run in the balance check', async () => {
    const { api } = makeApi({ free: 1_010_000n })
    const c = makeContract(
      {
        storageDeposit: { isCharge: true, asCharge: codec(10_000n) }
      },
      5_000n
    )
    await expect(
      sendContractTx({
        api,
        contract: c.contract,
        method: 'doIt',
        address: ALICE,
        args: []
      })
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_FEE_BALANCE' })
  })

  it('fails closed when the node cannot estimate the fee', async () => {
    const { api } = makeApi()
    const c = makeContract({})
    c.paymentInfo.mockRejectedValue(new Error('rpc down'))
    await expect(
      sendContractTx({
        api,
        contract: c.contract,
        method: 'doIt',
        address: ALICE,
        args: []
      })
    ).rejects.toMatchObject({ code: 'FEE_ESTIMATE_FAILED' })
    expect(c.signAndSend).not.toHaveBeenCalled()
  })
})

describe('sendContractTx — terminal statuses', () => {
  const start = async () => {
    const { api } = makeApi()
    const c = makeContract({})
    const p = sendContractTx({
      api,
      contract: c.contract,
      method: 'doIt',
      address: ALICE,
      args: []
    })
    await vi.waitFor(() => expect(c.signAndSend).toHaveBeenCalled())
    await flush() // unsub handed back
    return { p, c }
  }

  it.each([
    ['isDropped', 'DROPPED', false],
    ['isInvalid', 'INVALID', false],
    ['isUsurped', 'USURPED', false],
    ['isRetracted', 'RETRACTED', true],
    ['isFinalityTimeout', 'FINALITY_TIMEOUT', true]
  ])('%s rejects (%s) and unsubscribes', async (flag, code, unknown) => {
    const { p, c } = await start()
    c.emit(result({ isReady: true }))
    c.emit(result({ [flag]: true }))
    await expect(p).rejects.toMatchObject({ code, outcomeUnknown: unknown })
    expect(c.unsub).toHaveBeenCalledTimes(1)
  })

  it('rejects a dispatchError in block, decoded via findMetaError, and unsubscribes', async () => {
    const { p, c } = await start()
    c.emit(
      result({ isInBlock: true }, { dispatchError: moduleError(24, 12) })
    )
    await expect(p).rejects.toMatchObject({
      code: 'DISPATCH_ERROR',
      message: expect.stringContaining('contracts.ContractReverted')
    })
    expect(c.unsub).toHaveBeenCalledTimes(1)
  })

  it('rejects a dispatchError reported at finality', async () => {
    const { p, c } = await start()
    c.emit(
      result(
        { isFinalized: true, asFinalized: { toHex: () => '0xb' } },
        { dispatchError: moduleError(24, 2) }
      )
    )
    await expect(p).rejects.toMatchObject({ code: 'DISPATCH_ERROR' })
    expect(c.unsub).toHaveBeenCalledTimes(1)
  })

  it('stays pending at InBlock and resolves only at Finalized, then unsubscribes', async () => {
    const { p, c } = await start()
    let settled = false
    p.then(
      () => (settled = true),
      () => (settled = true)
    )
    c.emit(result({ isBroadcast: true }))
    c.emit(result({ isInBlock: true }))
    await flush()
    expect(settled).toBe(false)
    expect(c.unsub).not.toHaveBeenCalled()
    c.emit(
      result(
        { isFinalized: true, asFinalized: { toHex: () => '0xblock' } },
        { events: [{ event: { method: 'X' } }] }
      )
    )
    await expect(p).resolves.toEqual({
      txHash: '0xtx',
      blockHash: '0xblock',
      partialFee: 5_000n,
      events: [{ event: { method: 'X' } }]
    })
    expect(c.unsub).toHaveBeenCalledTimes(1)
    // late status updates are ignored
    c.emit(result({ isDropped: true }))
    expect(c.unsub).toHaveBeenCalledTimes(1)
  })

  it('unsubscribes even when the terminal status arrives before signAndSend resolves', async () => {
    const { api } = makeApi()
    const c = makeContract({})
    c.signAndSend.mockImplementation((_a: string, _o: unknown, cb: any) => {
      cb(result({ isUsurped: true }))
      return Promise.resolve(c.unsub)
    })
    await expect(
      sendContractTx({
        api,
        contract: c.contract,
        method: 'doIt',
        address: ALICE,
        args: []
      })
    ).rejects.toMatchObject({ code: 'USURPED' })
    await flush()
    expect(c.unsub).toHaveBeenCalledTimes(1)
  })

  it('rejects when the wallet refuses to sign', async () => {
    const { api } = makeApi()
    const c = makeContract({})
    c.signAndSend.mockRejectedValue(new Error('Cancelled'))
    await expect(
      sendContractTx({
        api,
        contract: c.contract,
        method: 'doIt',
        address: ALICE,
        args: []
      })
    ).rejects.toThrow('Cancelled')
  })

  it('calls onBroadcast once the extrinsic leaves the future queue', async () => {
    const { api } = makeApi()
    const c = makeContract({})
    const onBroadcast = vi.fn()
    const p = sendContractTx({
      api,
      contract: c.contract,
      method: 'doIt',
      address: ALICE,
      args: [],
      onBroadcast
    })
    await vi.waitFor(() => expect(c.signAndSend).toHaveBeenCalled())
    c.emit(result({ isFuture: true }))
    expect(onBroadcast).not.toHaveBeenCalled()
    c.emit(result({ isReady: true }))
    c.emit(result({ isInBlock: true }))
    expect(onBroadcast).toHaveBeenCalledTimes(1)
    c.emit(result({ isFinalized: true, asFinalized: { toHex: () => '0xb' } }))
    await p
  })
})

describe('sendInstantiateTx', () => {
  function makeCode(dry: Record<string, unknown>) {
    let cb: ((r: unknown) => void) | null = null
    const unsub = vi.fn()
    const signAndSend = vi.fn((_a: string, _o: unknown, c: any) => {
      cb = c
      return Promise.resolve(unsub)
    })
    const paymentInfo = vi.fn().mockResolvedValue({ partialFee: codec(1n) })
    const ctorTx = vi.fn((..._a: unknown[]) => ({ signAndSend, paymentInfo }))
    const toU8a = vi.fn(() => new Uint8Array([4, 1]))
    const code = {
      code: new Uint8Array([0, 97, 115, 109]),
      abi: { findConstructor: vi.fn(() => ({ toU8a })) },
      tx: { new: ctorTx }
    }
    const instantiate = vi.fn().mockResolvedValue({
      gasRequired: weight(2_000, 300),
      storageDeposit: { isCharge: false },
      result: {
        isOk: true,
        isErr: false,
        asOk: { result: { flags: { isRevert: false } } }
      },
      ...dry
    })
    return {
      code,
      ctorTx,
      instantiate,
      signAndSend,
      unsub,
      emit: (r: unknown) => cb?.(r)
    }
  }

  const run = (k: ReturnType<typeof makeCode>) => {
    const { api } = makeApi()
    api.call = { contractsApi: { instantiate: k.instantiate } }
    return sendInstantiateTx({
      api,
      code: k.code as any,
      constructorName: 'new',
      address: ALICE,
      args: ['base', 7]
    })
  }

  it('simulates the constructor and never sends when it reverts', async () => {
    const k = makeCode({
      result: {
        isOk: true,
        isErr: false,
        asOk: { result: { flags: { isRevert: true } } }
      }
    })
    await expect(run(k)).rejects.toMatchObject({ code: 'CONTRACT_ERROR' })
    expect(k.ctorTx).not.toHaveBeenCalled()
  })

  it('never sends when the simulation fails at pallet level', async () => {
    const k = makeCode({
      result: { isOk: false, isErr: true, asErr: moduleError(24, 2) }
    })
    await expect(run(k)).rejects.toMatchObject({ code: 'DRY_RUN_FAILED' })
    expect(k.ctorTx).not.toHaveBeenCalled()
  })

  it('never sends without a gas estimate (no fixed instantiate gas)', async () => {
    const k = makeCode({ gasRequired: undefined })
    await expect(run(k)).rejects.toMatchObject({ code: 'NO_GAS_ESTIMATE' })
    expect(k.ctorTx).not.toHaveBeenCalled()
  })

  it('sends with gasRequired + margin and the same salt it simulated', async () => {
    const k = makeCode({})
    const p = run(k)
    await vi.waitFor(() => expect(k.signAndSend).toHaveBeenCalled())
    const dryArgs = k.instantiate.mock.calls[0]
    expect(dryArgs[0]).toBe(ALICE)
    expect(dryArgs[2]).toEqual(DEFAULT_DRY_RUN_GAS_CEILING)
    const [opts, ...ctorArgs] = k.ctorTx.mock.calls[0] as any[]
    expect(ctorArgs).toEqual(['base', 7])
    expect(opts.gasLimit).toEqual({ refTime: 2_400n, proofSize: 360n })
    // dry-run salt is SCALE Bytes (compact length prefix + raw salt)
    const drySalt = dryArgs[6] as Uint8Array
    expect(Array.from(drySalt.slice(1))).toEqual(Array.from(opts.salt))
    k.emit(
      result(
        { isFinalized: true, asFinalized: { toHex: () => '0xb' } },
        { events: ['e'] }
      )
    )
    await expect(p).resolves.toMatchObject({ events: ['e'] })
  })
})
