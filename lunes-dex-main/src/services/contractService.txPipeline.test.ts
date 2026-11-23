// Every contract write of contractService goes through the shared pipeline
// (services/txPipeline): Err-in-Ok dry-runs never reach the wallet, the gas
// limit carries the margin on both weight dimensions, every terminal status
// settles the promise, and reads / approvals fail loudly instead of being
// reported as zero / ignored.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { VAULT } = vi.hoisted(() => ({
  VAULT: '5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y'
}))

vi.mock('../wallet/activeWallet', () => ({
  getSignerFor: vi.fn(() => ({ signPayload: vi.fn() }))
}))
vi.mock('../config/contracts', async importOriginal => {
  const orig = await importOriginal<typeof import('../config/contracts')>()
  return {
    ...orig,
    CONTRACTS: { ...orig.CONTRACTS, SPOT_SETTLEMENT: VAULT }
  }
})

import { contractService } from './contractService'
import { DAY_MS } from '../utils/staking'

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY'
const BOB = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty'
const account = { address: ALICE, meta: { source: 'polkadot-js' } } as any
const service = contractService as any

const codec = (v: bigint | number) => ({
  toBigInt: () => BigInt(v),
  toString: () => String(v)
})

const METHODS = [
  'approve',
  'swapExactTokensForTokens',
  'addLiquidity',
  'removeLiquidity',
  'swapExactNativeForTokens',
  'swapExactTokensForNative',
  'addLiquidityNative',
  'removeLiquidityNative',
  'deposit',
  'withdraw',
  'stake',
  'depositNative',
  'balanceOf',
  'allowance',
  'isPaused'
]

type Fake = ReturnType<typeof installFake>

function installFake(dryOutput: unknown = { ok: { ok: null } }) {
  let cb: ((r: unknown) => void) | null = null
  const unsub = vi.fn()
  const signAndSend = vi.fn((_a: string, _o: unknown, c: any) => {
    cb = c
    return Promise.resolve(unsub)
  })
  const paymentInfo = vi.fn().mockResolvedValue({ partialFee: codec(1_000n) })
  const query: Record<string, any> = {}
  const tx: Record<string, any> = {}
  for (const m of METHODS) {
    query[m] = vi.fn().mockResolvedValue({
      result: { isOk: true, isErr: false },
      gasRequired: {
        refTime: codec(1_000_000),
        proofSize: codec(10_000)
      },
      output: { toJSON: () => dryOutput }
    })
    tx[m] = vi.fn((..._a: unknown[]) => ({ signAndSend, paymentInfo }))
  }
  const fake = { query, tx }
  const findMetaError = vi.fn(() => ({
    section: 'contracts',
    name: 'OutOfGas',
    docs: []
  }))
  service.api = {
    registry: { createType: vi.fn((_t: string, v: unknown) => v), findMetaError },
    query: {
      system: {
        account: vi
          .fn()
          .mockResolvedValue({ data: { free: codec(10n ** 15n) } })
      }
    },
    consts: { balances: { existentialDeposit: codec(1_000_000n) } }
  }
  service.isConnected = true
  service.routerContract = fake
  service.stakingContract = fake
  service.ContractPromiseCtor = vi.fn(() => fake)
  service.contracts = { router: BOB, factory: BOB, wnative: BOB, staking: BOB }
  return {
    fake,
    query,
    tx,
    signAndSend,
    unsub,
    findMetaError,
    emit: (r: unknown) => cb?.(r)
  }
}

const finalized = {
  status: {
    isFinalized: true,
    asFinalized: { toHex: () => '0xblock' }
  },
  txHash: { toHex: () => '0xtx' }
}

/** [label, tx message, call] for the 13 query→tx pairs. */
const CASES: Array<[string, string, () => Promise<unknown>]> = [
  [
    'approveToken',
    'approve',
    () => contractService.approveToken(BOB, BOB, '10', account)
  ],
  [
    'swapExactTokensForTokens',
    'swapExactTokensForTokens',
    () =>
      contractService.swapExactTokensForTokens(
        '10',
        '9',
        [BOB, ALICE],
        ALICE,
        9999999999,
        account
      )
  ],
  [
    'addLiquidity',
    'addLiquidity',
    () =>
      contractService.addLiquidity(
        BOB,
        ALICE,
        '10',
        '20',
        '9',
        '19',
        ALICE,
        9999999999,
        account
      )
  ],
  [
    'removeLiquidity',
    'removeLiquidity',
    () =>
      contractService.removeLiquidity(
        BOB,
        ALICE,
        '5',
        '1',
        '1',
        ALICE,
        9999999999,
        account
      )
  ],
  [
    'swapExactNativeForTokens',
    'swapExactNativeForTokens',
    () =>
      contractService.swapExactNativeForTokens(
        '10',
        '9',
        [BOB, ALICE],
        ALICE,
        9999999999,
        account
      )
  ],
  [
    'swapExactTokensForNative',
    'swapExactTokensForNative',
    () =>
      contractService.swapExactTokensForNative(
        '10',
        '9',
        [ALICE, BOB],
        ALICE,
        9999999999,
        account
      )
  ],
  [
    'addLiquidityNative',
    'addLiquidityNative',
    () =>
      contractService.addLiquidityNative(
        BOB,
        '10',
        '20',
        '9',
        '19',
        ALICE,
        9999999999,
        account
      )
  ],
  [
    'removeLiquidityNative',
    'removeLiquidityNative',
    () =>
      contractService.removeLiquidityNative(
        BOB,
        '5',
        '1',
        '1',
        ALICE,
        9999999999,
        account
      )
  ],
  ['wrapNative', 'deposit', () => contractService.wrapNative('10', account)],
  ['unwrapNative', 'withdraw', () => contractService.unwrapNative('10', account)],
  [
    'stake (sendStakingTx)',
    'stake',
    () => contractService.stake('100000000000', 7 * DAY_MS, account)
  ],
  [
    'depositToCopyVault (sendCopyVaultTx)',
    'deposit',
    () => contractService.depositToCopyVault(VAULT, '100', account)
  ],
  [
    'spotVaultDepositNative (dryRunAndSendFinalized)',
    'depositNative',
    () => contractService.spotVaultDepositNative(ALICE, '100')
  ]
]

beforeEach(() => {
  vi.spyOn(contractService, 'getAllowance').mockResolvedValue('999999999999')
})

afterEach(() => {
  service.api = null
  service.isConnected = false
  service.routerContract = null
  service.stakingContract = null
  service.factoryContract = null
  service.ContractPromiseCtor = null
  service.contracts = null
})

const started = async (f: Fake, method: string) => {
  await vi.waitFor(() => expect(f.signAndSend).toHaveBeenCalled(), {
    timeout: 1000
  })
  expect(f.tx[method]).toHaveBeenCalledTimes(1)
}

describe.each(CASES)('%s', (_label, method, call) => {
  it('signs with gasRequired + 20% on refTime and proofSize, resolving at finality', async () => {
    const f = installFake()
    const p = call()
    await started(f, method)
    const opts = f.tx[method].mock.calls[0][0]
    expect(opts.gasLimit).toEqual({ refTime: 1_200_000n, proofSize: 12_000n })
    f.emit(finalized)
    await expect(p).resolves.toBeTruthy()
    expect(f.unsub).toHaveBeenCalledTimes(1)
  })

  it('never asks for a signature when the dry-run carries an Err inside Ok', async () => {
    const f = installFake({ ok: { err: { expired: null } } })
    await expect(call()).rejects.toThrow()
    expect(f.tx[method]).not.toHaveBeenCalled()
    expect(f.signAndSend).not.toHaveBeenCalled()
  })

  it('settles (rejects) and unsubscribes when the extrinsic is dropped', async () => {
    const f = installFake()
    const p = call()
    p.catch(() => undefined)
    await started(f, method)
    await new Promise(r => setTimeout(r, 0))
    f.emit({ status: { isDropped: true }, txHash: { toHex: () => '0xtx' } })
    await expect(p).rejects.toThrow(/dropped/i)
    expect(f.unsub).toHaveBeenCalledTimes(1)
  })
})

describe('router errors and dispatch errors', () => {
  it('names the router error variant before signing', async () => {
    const f = installFake({ ok: { err: { protocolPaused: null } } })
    await expect(
      contractService.swapExactNativeForTokens(
        '10',
        '9',
        [BOB, ALICE],
        ALICE,
        9999999999,
        account
      )
    ).rejects.toThrow(/paused.*protocolPaused/i)
    expect(f.signAndSend).not.toHaveBeenCalled()
  })

  it('decodes a dispatchError through chain metadata', async () => {
    const f = installFake()
    const p = contractService.swapExactTokensForTokens(
      '10',
      '9',
      [BOB, ALICE],
      ALICE,
      9999999999,
      account
    )
    await started(f, 'swapExactTokensForTokens')
    const err = { isModule: true, asModule: { index: 24, error: 2 } }
    f.emit({ status: { isInBlock: true }, dispatchError: err })
    await expect(p).rejects.toThrow('contracts.OutOfGas')
    expect(f.findMetaError).toHaveBeenCalledWith(err.asModule)
  })

  it('reads the router pause flag', async () => {
    const f = installFake({ ok: true })
    await expect(contractService.isRouterPaused()).resolves.toBe(true)
    f.query.isPaused.mockResolvedValue({
      result: { isOk: true },
      output: { toJSON: () => ({ ok: false }) }
    })
    await expect(contractService.isRouterPaused()).resolves.toBe(false)
  })
})

describe('approvals in the liquidity flows', () => {
  it.each([
    [
      'addLiquidity',
      () =>
        contractService.addLiquidity(
          BOB,
          ALICE,
          '10',
          '20',
          '9',
          '19',
          ALICE,
          9999999999,
          account
        )
    ],
    [
      'addLiquidityNative',
      () =>
        contractService.addLiquidityNative(
          BOB,
          '10',
          '20',
          '9',
          '19',
          ALICE,
          9999999999,
          account
        )
    ]
  ])('%s stops when the approval fails', async (method, call) => {
    const f = installFake()
    vi.spyOn(contractService, 'getAllowance').mockResolvedValue('0')
    vi.spyOn(contractService, 'approveToken').mockResolvedValue(false)
    await expect(call()).rejects.toThrow(/approv/i)
    expect(f.query[method]).not.toHaveBeenCalled()
  })

  it('approveToken rejects (instead of resolving false) when the approval fails on-chain', async () => {
    const f = installFake()
    const p = contractService.approveToken(BOB, BOB, '10', account)
    await started(f, 'approve')
    f.emit({
      status: { isInBlock: true },
      dispatchError: { isModule: false, toString: () => 'BadOrigin' }
    })
    await expect(p).rejects.toThrow('BadOrigin')
  })
})

describe('reads fail loudly instead of reporting zero', () => {
  beforeEach(() => {
    vi.mocked(contractService.getAllowance).mockRestore()
  })

  it('getAllowance rejects on an RPC error', async () => {
    const f = installFake()
    f.query.allowance.mockRejectedValue(new Error('rpc down'))
    await expect(contractService.getAllowance(BOB, ALICE, BOB)).rejects.toThrow(
      'rpc down'
    )
  })

  it('getAllowance rejects on a contract error', async () => {
    const f = installFake()
    f.query.allowance.mockResolvedValue({
      result: { isOk: false, isErr: true },
      output: null
    })
    await expect(contractService.getAllowance(BOB, ALICE, BOB)).rejects.toThrow()
  })

  it('getTokenBalance rejects on an RPC error', async () => {
    const f = installFake()
    f.query.balanceOf.mockRejectedValue(new Error('rpc down'))
    await expect(contractService.getTokenBalance(BOB, ALICE)).rejects.toThrow(
      'rpc down'
    )
  })

  it('still decodes real balances and allowances', async () => {
    const f = installFake()
    f.query.balanceOf.mockResolvedValue({
      result: { isOk: true },
      output: { toJSON: () => ({ ok: '1,234' }) }
    })
    f.query.allowance.mockResolvedValue({
      result: { isOk: true },
      output: { toJSON: () => ({ ok: 0 }) }
    })
    await expect(contractService.getTokenBalance(BOB, ALICE)).resolves.toBe(
      '1234'
    )
    await expect(contractService.getAllowance(BOB, ALICE, BOB)).resolves.toBe(
      '0'
    )
  })
})
