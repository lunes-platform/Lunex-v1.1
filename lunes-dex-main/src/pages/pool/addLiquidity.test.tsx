// Add liquidity on the pool page: "Create pool & add liquidity" really creates
// the pair first (every step checked, no approvals when it cannot be created),
// the pool state comes from a strict factory lookup, token precision is
// verified on-chain, and fee / APR / USD figures are honest.
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  liq: {} as any,
  cs: {} as any,
  runs: [] as any[],
  order: [] as string[],
  pools: [] as any[],
  pricesByAddress: {} as Record<string, number>
}))

vi.mock('../../context/SDKContext', () => ({
  useSDK: () => ({
    walletAddress: 'bob',
    getTokenInfo: vi.fn(),
    getNativeBalance: async () => '100000000000',
    getTokenBalance: async () => '100000000000',
    parseAmount: (a: string, d: number) =>
      String(Math.round(Number(a) * 10 ** d)),
    calculateDeadline: () => 9999999999
  })
}))
vi.mock('../../context/TxContext', () => ({
  useTx: () => ({ run: (cfg: any) => mocks.runs.push(cfg) })
}))
vi.mock('../../hooks/useLiquidity', () => ({
  default: () => mocks.liq,
  LP_DECIMALS: 8
}))
vi.mock('../../hooks/usePools', () => ({
  usePools: () => ({
    pools: mocks.pools,
    positions: {},
    prices: {},
    pricesByAddress: mocks.pricesByAddress,
    refreshPools: vi.fn(),
    refreshPositions: vi.fn()
  }),
  LIQUIDITY_TOKENS: [
    {
      address: 'wl',
      symbol: 'WLUNES',
      name: 'Wrapped',
      decimals: 8,
      icon: ''
    },
    { address: 'usd', symbol: 'LUSDT', name: 'USD', decimals: 6, icon: '' }
  ]
}))
vi.mock('../../services/contractService', () => ({
  contractService: new Proxy({}, { get: (_t, k) => mocks.cs[k as string] })
}))
vi.mock('../../wallet/activeWallet', () => ({
  getWalletAccount: () => ({ address: 'bob', meta: { source: 'x' } })
}))
vi.mock('../../components/TokenSelect', () => ({
  TokenSelectModal: () => null
}))
vi.mock('../../components/TokenIcon', () => ({ default: () => null }))
vi.mock('../header/modals/wallets', () => ({ openWalletModal: vi.fn() }))

import Pool from './index'
import { resetDecimalsCache } from '../home/modals/chooseToken/tokenDecimals'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const WL = { address: 'wl', symbol: 'WLUNES', name: 'Wrapped', decimals: 8 }
const USD = { address: 'usd', symbol: 'LUSDT', name: 'USD', decimals: 6 }
const PAIR = 'pairaddr'

/** Same semantics as TxContext: steps in order, stop on the first failure. */
async function runSteps(cfg: any) {
  for (const step of cfg.steps) {
    if (!step.run) continue
    const res = await step.run({ advance: () => undefined })
    if (res === false) throw new Error('step failed')
  }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  resetDecimalsCache()
  mocks.runs = []
  mocks.order = []
  mocks.pools = []
  mocks.pricesByAddress = { usd: 1 }
  mocks.liq = {
    tokenA: WL,
    tokenB: USD,
    amountA: '10',
    amountB: '20',
    poolInfo: null,
    isNewPool: true,
    isLoading: false,
    error: null,
    slippage: 0.5,
    setTokenA: vi.fn(),
    setTokenB: vi.fn(),
    setAmountA: vi.fn(),
    setAmountB: vi.fn(),
    setSlippage: vi.fn(),
    getMissingApprovals: vi.fn().mockResolvedValue([]),
    needsLpApproval: vi.fn().mockResolvedValue(false),
    approve: vi.fn(async () => {
      mocks.order.push('approve')
      return true
    }),
    addLiquidity: vi.fn(async () => {
      mocks.order.push('deposit')
      return true
    }),
    removeLiquidity: vi.fn().mockResolvedValue(true),
    refreshPoolInfo: vi.fn().mockResolvedValue(undefined)
  }
  mocks.cs = {
    getIsConnected: () => true,
    getPairStatus: vi.fn().mockResolvedValue({ status: 'none' }),
    createPair: vi.fn(async () => {
      mocks.order.push('create')
      return PAIR
    }),
    getTokenDecimals: vi
      .fn()
      .mockImplementation((a: string) => Promise.resolve(a === 'usd' ? 6 : 8)),
    estimateAddLiquidityFee: vi.fn().mockResolvedValue({
      status: 'unavailable',
      reason: 'ESTIMATE_FAILED',
      message: 'Could not estimate the network fee.'
    })
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function mount() {
  await act(async () =>
    root.render(
      <MemoryRouter>
        <Pool />
      </MemoryRouter>
    )
  )
  // pair lookup, decimals check and approvals settle
  await act(async () => {
    await new Promise(r => setTimeout(r, 450))
  })
}
/** Approvals (350 ms debounce) then the fee estimate (400 ms debounce). */
async function settleFee() {
  await act(async () => {
    await new Promise(r => setTimeout(r, 500))
  })
}
const buttons = () =>
  Array.from(document.body.querySelectorAll('button')) as HTMLButtonElement[]
const cta = () =>
  buttons().find(b =>
    [
      'Create pool & add liquidity',
      'Add liquidity',
      'Checking pool',
      'Pool lookup failed',
      'Verifying',
      'Token decimals',
      'Not enough LUNES',
      'Loading pool'
    ].some(l => b.textContent?.startsWith(l))
  )
const text = () => container.textContent ?? ''

const existingPool = (reserveA = '1000', reserveB = '2000') => {
  mocks.cs.getPairStatus.mockResolvedValue({ status: 'exists', address: PAIR })
  mocks.liq.poolInfo = {
    pairAddress: PAIR,
    reserve0: reserveA,
    reserve1: reserveB,
    reserveA,
    reserveB,
    totalSupply: '1000',
    rate: 2,
    token0Price: '2',
    token1Price: '0.5',
    poolShare: '0',
    lpBalance: '0'
  }
  mocks.liq.isNewPool = false
}

describe('create pool & add liquidity', () => {
  it('offers to create the pool only when the factory says the pair does not exist', async () => {
    await mount()
    expect(mocks.cs.getPairStatus).toHaveBeenCalledWith('wl', 'usd')
    expect(cta()!.textContent).toBe('Create pool & add liquidity')
    expect(cta()!.disabled).toBe(false)
  })

  it('creates the pair first, then approves, then deposits', async () => {
    mocks.liq.getMissingApprovals.mockResolvedValue([WL, USD])
    await mount()
    await act(async () => cta()!.click())
    expect(mocks.runs).toHaveLength(1)
    const labels = mocks.runs[0].steps.map((s: any) => s.label)
    expect(labels[0]).toBe('Create pool')
    expect(labels.indexOf('Create pool')).toBeLessThan(
      labels.findIndex((l: string) => l.startsWith('Approve'))
    )
    await runSteps(mocks.runs[0])
    expect(mocks.cs.createPair).toHaveBeenCalledWith(
      'wl',
      'usd',
      expect.objectContaining({ address: 'bob' })
    )
    expect(mocks.order).toEqual(['create', 'approve', 'approve', 'deposit'])
  })

  it('wastes no approval and sends no deposit when the pair cannot be created', async () => {
    mocks.liq.getMissingApprovals.mockResolvedValue([WL, USD])
    mocks.cs.createPair.mockRejectedValue(new Error('factory would reject'))
    await mount()
    await act(async () => cta()!.click())
    await expect(runSteps(mocks.runs[0])).rejects.toThrow(/factory/)
    expect(mocks.liq.approve).not.toHaveBeenCalled()
    expect(mocks.liq.addLiquidity).not.toHaveBeenCalled()
  })

  it('adds no create step when the pair already exists', async () => {
    existingPool()
    mocks.liq.getMissingApprovals.mockResolvedValue([USD])
    await mount()
    expect(cta()!.textContent).toBe('Add liquidity')
    await act(async () => cta()!.click())
    const labels = mocks.runs[0].steps.map((s: any) => s.label)
    expect(labels).not.toContain('Create pool')
    await runSteps(mocks.runs[0])
    expect(mocks.cs.createPair).not.toHaveBeenCalled()
  })

  it('never treats a failed lookup as "no pool": no create step, no approvals', async () => {
    mocks.cs.getPairStatus.mockRejectedValue(new Error('rpc down'))
    await mount()
    const c = cta()!
    expect(c.textContent).toMatch(/Pool lookup failed/)
    await act(async () => c.click())
    expect(mocks.runs).toHaveLength(0)
    expect(mocks.cs.createPair).not.toHaveBeenCalled()
    expect(mocks.liq.approve).not.toHaveBeenCalled()
  })

  it('does not trust the liquidity hook when it reports a new pool but the factory has one', async () => {
    mocks.cs.getPairStatus.mockResolvedValue({
      status: 'exists',
      address: PAIR
    })
    // hook failed to read the pair: isNewPool true, no poolInfo
    await mount()
    expect(cta()!.textContent).toMatch(/Loading pool/)
    expect(cta()!.disabled).toBe(true)
  })
})

describe('token decimals', () => {
  it('blocks the deposit when configured decimals differ from the contract', async () => {
    mocks.cs.getTokenDecimals.mockImplementation((a: string) =>
      Promise.resolve(a === 'usd' ? 18 : 8)
    )
    await mount()
    expect(cta()!.textContent).toMatch(/Token decimals/)
    expect(cta()!.disabled).toBe(true)
    expect(text()).toMatch(/LUSDT is configured with 6 decimals/)
  })

  it('blocks the deposit while the decimals cannot be read', async () => {
    mocks.cs.getTokenDecimals.mockRejectedValue(new Error('rpc'))
    await mount()
    expect(cta()!.disabled).toBe(true)
  })
})

describe('honest figures', () => {
  it('shows the pool APR as a dash with an explanation, not 0.0%', async () => {
    existingPool()
    mocks.pools = [
      {
        pairAddress: PAIR,
        token0: WL,
        token1: USD,
        apr: null,
        tvlUsd: null,
        liquidity: 0,
        volume24h: null,
        verified: true
      }
    ]
    await mount()
    expect(text()).not.toContain('0.0%')
    const row = Array.from(container.querySelectorAll('span')).find(
      s => s.textContent === 'Pool APR'
    )!.parentElement!
    expect(row.lastElementChild!.textContent).toBe('—')
    expect(row.lastElementChild!.getAttribute('title')).toMatch(/volume/i)
  })

  it('prices USD estimates by token address, never by a self-declared symbol', async () => {
    mocks.pricesByAddress = { usd: 1 }
    mocks.liq.tokenB = { ...USD, address: 'fake' }
    await mount()
    // the second box shows no "≈ $" estimate for the impostor "LUSDT"
    expect(text()).not.toMatch(/≈ \$20/)
    mocks.liq.tokenB = USD
    await act(async () =>
      root.render(
        <MemoryRouter>
          <Pool />
        </MemoryRouter>
      )
    )
    expect(text()).toMatch(/≈ \$20\.00/)
  })
})

describe('network fee', () => {
  const fee = (sufficient: boolean) => ({
    status: 'ok',
    estimate: {
      partialFee: 12345678n,
      requiredFree: 500000000n,
      freeBalance: 100000000n,
      existentialDeposit: 1000000n,
      sufficient
    }
  })

  it('shows the estimated fee before the deposit is signed', async () => {
    existingPool()
    mocks.cs.estimateAddLiquidityFee.mockResolvedValue(fee(true))
    await mount()
    await settleFee()
    expect(text()).toContain('Network fee')
    expect(text()).toContain('0.12345678 LUNES')
    expect(cta()!.textContent).toBe('Add liquidity')
  })

  it('blocks with a specific message when free LUNES cannot cover fee + existential deposit', async () => {
    existingPool()
    mocks.cs.estimateAddLiquidityFee.mockResolvedValue(fee(false))
    await mount()
    await settleFee()
    expect(cta()!.textContent).toMatch(/Not enough LUNES/)
    expect(cta()!.disabled).toBe(true)
    expect(text()).toContain(
      'Not enough LUNES to pay the network fee: needs 5 LUNES free, has 1.'
    )
  })

  it('shows a dash (not a number) while the fee cannot be estimated', async () => {
    existingPool()
    await mount()
    await settleFee()
    const row = Array.from(container.querySelectorAll('span')).find(s =>
      s.textContent?.startsWith('Network fee')
    )!.parentElement!
    expect(row.lastElementChild!.textContent).toBe('—')
  })
})

describe('pool state refresh', () => {
  it('re-reads the pool periodically while a deposit is being prepared', async () => {
    vi.useFakeTimers()
    try {
      existingPool()
      await act(async () =>
        root.render(
          <MemoryRouter>
            <Pool />
          </MemoryRouter>
        )
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      const before = mocks.liq.refreshPoolInfo.mock.calls.length
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_500)
      })
      expect(mocks.liq.refreshPoolInfo.mock.calls.length).toBeGreaterThan(
        before
      )
    } finally {
      vi.useRealTimers()
    }
  })
})
