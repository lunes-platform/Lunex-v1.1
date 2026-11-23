// Quote / pair lookup / pair creation / fee estimate of contractService:
// every read fails closed (no assumed orientation, no default price impact),
// pair existence is a strict lookup (a read error is never "no pair"), and the
// router price-impact cap is read from the chain.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../wallet/activeWallet', () => ({
  getSignerFor: vi.fn(() => ({ signPayload: vi.fn() }))
}))

import { contractService } from './contractService'

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY'
const BOB = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty'
const TOK_A = '5C75w2nFNbjd8cZFSparTvQHJ52nca7EfQYBYueBiD5rzYJW'
const TOK_B = '5HDcVt1VQbkdhxd4xNKjhGzjCgWCyoCzjEY9f75YDem7oVhA'
const PAIR = '5Cnc1LKaLZdmLVYiqkUbewgZavAXxxjDR24SWbzQf7QoP4bw'
const service = contractService as any
const account = { address: ALICE, meta: { source: 'polkadot-js' } } as any

const codec = (v: bigint | number) => ({
  toBigInt: () => BigInt(v),
  toString: () => String(v)
})
const okQuery = (json: unknown) =>
  vi.fn().mockResolvedValue({
    result: { isOk: true, isErr: false },
    output: { toJSON: () => json }
  })
const failedRead = () =>
  vi.fn().mockResolvedValue({ result: { isOk: false }, output: null })

type PairFake = {
  reserves?: unknown
  token0?: unknown
  token0Query?: ReturnType<typeof vi.fn>
  reservesQuery?: ReturnType<typeof vi.fn>
}

function install(opts: {
  getPair?: ReturnType<typeof vi.fn>
  pair?: PairFake
  getAmountOut?: ReturnType<typeof vi.fn>
  maxImpact?: ReturnType<typeof vi.fn>
}) {
  const pair = {
    query: {
      getReserves:
        opts.pair?.reservesQuery ??
        okQuery(opts.pair?.reserves ?? { ok: ['1000000', '2000000', 1] }),
      token0:
        opts.pair?.token0Query ?? okQuery({ ok: opts.pair?.token0 ?? TOK_A })
    }
  }
  service.api = {
    registry: { createType: vi.fn((_t: string, v: unknown) => v) }
  }
  service.isConnected = true
  service.factoryContract = {
    query: { getPair: opts.getPair ?? okQuery({ ok: PAIR }) }
  }
  service.routerContract = {
    query: {
      getAmountOut: opts.getAmountOut ?? okQuery({ ok: { ok: '1990' } }),
      getMaxPriceImpactBps: opts.maxImpact ?? okQuery({ ok: 500 })
    }
  }
  service.ContractPromiseCtor = vi.fn(() => pair)
  service.contracts = { router: BOB, factory: BOB, wnative: BOB }
  service.routerCap = null
  return { pair }
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  service.api = null
  service.isConnected = false
  service.factoryContract = null
  service.routerContract = null
  service.contracts = null
  service.routerCap = null
})

describe('getPairStatus: strict factory lookup', () => {
  it.each([
    [{ ok: PAIR }, { status: 'exists', address: PAIR }],
    [{ ok: { ok: PAIR } }, { status: 'exists', address: PAIR }],
    [{ ok: null }, { status: 'none' }],
    [{ ok: '0x' + '00'.repeat(32) }, { status: 'none' }]
  ])('decodes %j', async (json, expected) => {
    install({ getPair: okQuery(json) })
    expect(await contractService.getPairStatus(TOK_A, TOK_B)).toEqual(expected)
  })

  it('throws when the read fails instead of reporting "no pair"', async () => {
    install({ getPair: failedRead() })
    await expect(contractService.getPairStatus(TOK_A, TOK_B)).rejects.toThrow()
  })

  it('throws when the contract query rejects', async () => {
    install({ getPair: vi.fn().mockRejectedValue(new Error('rpc down')) })
    await expect(contractService.getPairStatus(TOK_A, TOK_B)).rejects.toThrow(
      /rpc down|Pair lookup/
    )
  })

  it('throws on an Err envelope and on an unreadable value', async () => {
    install({ getPair: okQuery({ ok: { err: 'x' } }) })
    await expect(contractService.getPairStatus(TOK_A, TOK_B)).rejects.toThrow()
    install({ getPair: okQuery({ ok: 12345 }) })
    await expect(contractService.getPairStatus(TOK_A, TOK_B)).rejects.toThrow()
  })

  it('rejects an invalid token address', async () => {
    install({})
    await expect(
      contractService.getPairStatus('native', TOK_B)
    ).rejects.toThrow(/address/i)
  })
})

describe('quoteSwap: fail closed', () => {
  const quote = (amountIn = '10000') =>
    contractService.quoteSwap(amountIn, [TOK_A, TOK_B])

  it('quotes with reserves oriented to the path (token_0 = path[0])', async () => {
    const getAmountOut = okQuery({ ok: { ok: '1990' } })
    install({ getAmountOut, pair: { token0: TOK_A } })
    const q = await quote()
    expect(q).toMatchObject({ ok: true, amountOut: '1990', pairAddress: PAIR })
    expect(getAmountOut).toHaveBeenCalledWith(
      TOK_A,
      expect.anything(),
      '10000',
      '1000000',
      '2000000'
    )
  })

  it('swaps the reserves when path[0] is the pair token_1', async () => {
    const getAmountOut = okQuery({ ok: { ok: '1990' } })
    install({ getAmountOut, pair: { token0: TOK_B } })
    await quote()
    expect(getAmountOut).toHaveBeenCalledWith(
      TOK_A,
      expect.anything(),
      '10000',
      '2000000',
      '1000000'
    )
  })

  it('does not assume an orientation when token_0 cannot be read', async () => {
    const getAmountOut = okQuery({ ok: { ok: '1990' } })
    install({ getAmountOut, pair: { token0Query: failedRead() } })
    const q = await quote()
    expect(q).toMatchObject({ ok: false, reason: 'READ_FAILED' })
    expect(getAmountOut).not.toHaveBeenCalled()
  })

  it('does not assume an orientation when token_0 is not an address', async () => {
    const getAmountOut = okQuery({ ok: { ok: '1990' } })
    install({ getAmountOut, pair: { token0: '' } })
    expect(await quote()).toMatchObject({ ok: false, reason: 'READ_FAILED' })
    expect(getAmountOut).not.toHaveBeenCalled()
  })

  it('reports a failed reserves read as READ_FAILED, not as liquidity', async () => {
    install({ pair: { reservesQuery: failedRead() } })
    expect(await quote()).toMatchObject({ ok: false, reason: 'READ_FAILED' })
  })

  it('reports a failed pair lookup as READ_FAILED, a missing pair as NO_PAIR', async () => {
    install({ getPair: failedRead() })
    expect(await quote()).toMatchObject({ ok: false, reason: 'READ_FAILED' })
    install({ getPair: okQuery({ ok: null }) })
    expect(await quote()).toMatchObject({ ok: false, reason: 'NO_PAIR' })
  })

  it('reports empty reserves as NO_LIQUIDITY', async () => {
    install({ pair: { reserves: { ok: ['0', '0', 1] } } })
    expect(await quote()).toMatchObject({ ok: false, reason: 'NO_LIQUIDITY' })
  })

  it('treats a router Err as a failed quote', async () => {
    install({ getAmountOut: okQuery({ ok: { err: { overflow: null } } }) })
    expect(await quote()).toMatchObject({ ok: false, reason: 'READ_FAILED' })
    install({
      getAmountOut: okQuery({ ok: { err: { insufficientLiquidity: null } } })
    })
    expect(await quote()).toMatchObject({ ok: false, reason: 'NO_LIQUIDITY' })
  })

  it('treats a zero output as NO_LIQUIDITY', async () => {
    install({ getAmountOut: okQuery({ ok: { ok: '0' } }) })
    expect(await quote()).toMatchObject({ ok: false, reason: 'NO_LIQUIDITY' })
  })

  it('accepts a router output encoded as a hex string (values above 2^52)', async () => {
    // polkadot.js toJSON() renders a u128 above 2^52 as a 0x-prefixed string.
    install({ getAmountOut: okQuery({ ok: { ok: '0x1000000000000000' } }) })
    const q = await quote()
    expect(q).toMatchObject({ ok: true, amountOut: '1152921504606846976' })
  })

  it('accepts a decimal string output above 2^53 without losing precision', async () => {
    install({ getAmountOut: okQuery({ ok: { ok: '1152921504606846977' } }) })
    expect(await quote()).toMatchObject({
      ok: true,
      amountOut: '1152921504606846977'
    })
  })

  it('treats a zero hex output as NO_LIQUIDITY', async () => {
    install({ getAmountOut: okQuery({ ok: { ok: '0x0' } }) })
    expect(await quote()).toMatchObject({ ok: false, reason: 'NO_LIQUIDITY' })
  })

  it('treats an unreadable output as a failed read, not as liquidity', async () => {
    install({ getAmountOut: okQuery({ ok: { ok: 'abc' } }) })
    expect(await quote()).toMatchObject({ ok: false, reason: 'READ_FAILED' })
  })

  it('computes the price impact from reserves (never a fixed value)', async () => {
    // 1 000 000 / 2 000 000 reserves, 10 000 in, 1 960 out:
    // 1 - (1960 * 1e6) / (10000 * 2e6) = 90.2 %
    install({ getAmountOut: okQuery({ ok: { ok: '1960' } }) })
    const q = await quote()
    expect(q.ok && q.priceImpactPct).toBeCloseTo(90.2, 1)
  })

  it('exposes the router cap measure (amountIn / (reserveIn + amountIn))', async () => {
    install({ pair: { reserves: { ok: ['1000000', '2000000', 1] } } })
    const q = await quote('100000')
    // 100000 * 10000 / 1100000 = 909 bps
    expect(q).toMatchObject({
      ok: true,
      routerImpactBps: 909,
      maxImpactBps: 500
    })
  })

  it('reads the cap from the router and falls back to 500 when unreadable', async () => {
    install({ maxImpact: okQuery({ ok: 300 }) })
    expect(await quote()).toMatchObject({ ok: true, maxImpactBps: 300 })
    install({ maxImpact: failedRead() })
    expect(await quote()).toMatchObject({ ok: true, maxImpactBps: 500 })
  })
})

describe('getAmountsOut: no assumed orientation', () => {
  it('returns null when token_0 cannot be read', async () => {
    install({ pair: { token0Query: failedRead() } })
    expect(await contractService.getAmountsOut('10000', [TOK_A, TOK_B])).toBe(
      null
    )
  })
})

describe('createPair', () => {
  function installFactory(getPairs: unknown[]) {
    install({})
    const getPair = vi.fn()
    getPairs.forEach(j =>
      getPair.mockResolvedValueOnce({
        result: { isOk: true },
        output: { toJSON: () => j }
      })
    )
    let cb: ((r: unknown) => void) | null = null
    const signAndSend = vi.fn((_a: string, _o: unknown, c: any) => {
      cb = c
      return Promise.resolve(() => undefined)
    })
    const createPair = vi.fn(() => ({
      signAndSend,
      paymentInfo: vi.fn().mockResolvedValue({ partialFee: codec(1_000n) })
    }))
    service.factoryContract = {
      query: {
        getPair,
        createPair: okQuery({ ok: { ok: PAIR } })
      },
      tx: { createPair }
    }
    service.api.query = {
      system: {
        account: vi
          .fn()
          .mockResolvedValue({ data: { free: codec(10n ** 15n) } })
      }
    }
    service.api.consts = { balances: { existentialDeposit: codec(1_000_000n) } }
    ;(service.factoryContract.query.createPair as any).mockResolvedValue({
      result: { isOk: true, isErr: false },
      gasRequired: { refTime: codec(1_000_000), proofSize: codec(10_000) },
      output: { toJSON: () => ({ ok: { ok: PAIR } }) }
    })
    const finalize = () =>
      cb?.({
        status: { isFinalized: true, asFinalized: { toHex: () => '0xb' } },
        txHash: { toHex: () => '0xt' }
      })
    return { getPair, createPair, signAndSend, finalize }
  }

  it('sends create_pair when the factory has no pair, then verifies it exists', async () => {
    const f = installFactory([{ ok: null }, { ok: PAIR }])
    const p = contractService.createPair(TOK_A, TOK_B, account)
    await vi.waitFor(() => expect(f.signAndSend).toHaveBeenCalled())
    f.finalize()
    await expect(p).resolves.toBe(PAIR)
    expect(f.createPair).toHaveBeenCalledTimes(1)
    expect(f.getPair).toHaveBeenCalledTimes(2)
  })

  it('does not send when the pair already exists', async () => {
    const f = installFactory([{ ok: PAIR }])
    await expect(
      contractService.createPair(TOK_A, TOK_B, account)
    ).resolves.toBe(PAIR)
    expect(f.createPair).not.toHaveBeenCalled()
  })

  it('does not send when the existence check fails', async () => {
    const f = installFactory([])
    f.getPair.mockResolvedValue({ result: { isOk: false }, output: null })
    await expect(
      contractService.createPair(TOK_A, TOK_B, account)
    ).rejects.toThrow()
    expect(f.createPair).not.toHaveBeenCalled()
  })

  it('fails when the pair is still missing after the transaction finalized', async () => {
    const f = installFactory([{ ok: null }, { ok: null }])
    const p = contractService.createPair(TOK_A, TOK_B, account)
    const assertion = expect(p).rejects.toThrow(/not created|still/i)
    await vi.waitFor(() => expect(f.signAndSend).toHaveBeenCalled())
    f.finalize()
    await assertion
  })

  it('refuses identical tokens without any chain call', async () => {
    const f = installFactory([])
    await expect(
      contractService.createPair(TOK_A, TOK_A, account)
    ).rejects.toThrow(/same token/i)
    expect(f.getPair).not.toHaveBeenCalled()
  })
})

describe('fee estimate', () => {
  function installEstimate(
    freeBalance: bigint,
    dryOutput: unknown = { ok: { ok: null } }
  ) {
    install({})
    service.api.query = {
      system: {
        account: vi
          .fn()
          .mockResolvedValue({ data: { free: codec(freeBalance) } })
      }
    }
    service.api.consts = { balances: { existentialDeposit: codec(1_000_000n) } }
    const tx = vi.fn(() => ({
      paymentInfo: vi.fn().mockResolvedValue({ partialFee: codec(5_000_000n) })
    }))
    const q = vi.fn().mockResolvedValue({
      result: { isOk: true, isErr: false },
      gasRequired: { refTime: codec(1_000_000), proofSize: codec(10_000) },
      output: { toJSON: () => dryOutput }
    })
    service.routerContract = {
      query: { swapExactTokensForTokens: q, swapExactNativeForTokens: q },
      tx: { swapExactTokensForTokens: tx, swapExactNativeForTokens: tx }
    }
    vi.spyOn(contractService, 'getAllowance').mockResolvedValue('999999999999')
    return { tx, q }
  }
  const params = {
    method: 'swapExactTokensForTokens' as const,
    amountIn: '1000',
    path: [TOK_A, TOK_B],
    to: ALICE,
    deadline: 9999999999,
    address: ALICE
  }

  it('reports fee, required free balance and sufficiency', async () => {
    installEstimate(10n ** 12n)
    const r = await contractService.estimateSwapFee(params)
    expect(r.status).toBe('ok')
    if (r.status === 'ok') {
      expect(r.estimate.partialFee).toBe(5_000_000n)
      expect(r.estimate.requiredFree).toBe(6_000_000n)
      expect(r.estimate.sufficient).toBe(true)
    }
  })

  it('marks the estimate insufficient when free balance < fee + existential deposit', async () => {
    installEstimate(5_500_000n)
    const r = await contractService.estimateSwapFee(params)
    expect(r.status === 'ok' && r.estimate.sufficient).toBe(false)
  })

  it('adds the native value to the requirement for a native swap', async () => {
    installEstimate(10_000_000n)
    const r = await contractService.estimateSwapFee({
      ...params,
      method: 'swapExactNativeForTokens',
      amountIn: '9000000'
    })
    expect(r.status === 'ok' && r.estimate.requiredFree).toBe(15_000_000n)
    expect(r.status === 'ok' && r.estimate.sufficient).toBe(false)
  })

  it('is unavailable (never fabricated) when the dry-run says the call would fail', async () => {
    installEstimate(10n ** 12n, { ok: { err: { priceImpactTooHigh: null } } })
    const r = await contractService.estimateSwapFee(params)
    expect(r.status).toBe('unavailable')
  })

  it('is unavailable until the approval exists', async () => {
    installEstimate(10n ** 12n)
    vi.spyOn(contractService, 'getAllowance').mockResolvedValue('0')
    const r = await contractService.estimateSwapFee(params)
    expect(r).toMatchObject({ status: 'unavailable', reason: 'NEEDS_APPROVAL' })
  })
})

describe('getTokenDecimals', () => {
  it('reads token_decimals on-chain', async () => {
    install({})
    const token = { query: { tokenDecimals: okQuery({ ok: 6 }) } }
    service.ContractPromiseCtor = vi.fn(() => token)
    expect(await contractService.getTokenDecimals(TOK_A)).toBe(6)
  })
  it('throws when it cannot be read', async () => {
    install({})
    service.ContractPromiseCtor = vi.fn(() => ({
      query: { tokenDecimals: failedRead() }
    }))
    await expect(contractService.getTokenDecimals(TOK_A)).rejects.toThrow()
  })
  it('throws on a value that is not a sane integer', async () => {
    install({})
    service.ContractPromiseCtor = vi.fn(() => ({
      query: { tokenDecimals: okQuery({ ok: 300 }) }
    }))
    await expect(contractService.getTokenDecimals(TOK_A)).rejects.toThrow()
  })
})
