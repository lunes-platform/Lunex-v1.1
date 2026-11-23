import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppProvider } from '../../context/useContext'
import Home from './index'
import { resetDecimalsCache } from './modals/chooseToken/tokenDecimals'

// Swap quote state on the redesigned Swap screen (pages/home + hooks/useSwap).
// Real AppProvider (token selection / amount), real useSwap, real token picker
// and review dialog. Mocked boundaries only: the SDK (chain), the tx runner
// (TxProvider → runs the steps in order), the token registry (env-driven) and
// the spot price API.

const mocks = vi.hoisted(() => {
  const native = {
    id: -1,
    icon: '',
    tokenPrice: '',
    address: 'native',
    acronym: 'LUNES',
    token: 'Lunes',
    decimals: 8,
    isNative: true
  }
  const wrapped = {
    id: 0,
    icon: '',
    tokenPrice: '',
    address: 'wrapped',
    acronym: 'WLUNES',
    token: 'Wrapped Lunes',
    decimals: 8
  }
  const usd = {
    id: 1,
    icon: '',
    tokenPrice: '',
    address: 'usd',
    acronym: 'LUSDT',
    token: 'Lunes USD',
    decimals: 6
  }
  const btc = {
    id: 2,
    icon: '',
    tokenPrice: '',
    address: 'btc',
    acronym: 'LBTC',
    token: 'Bitcoin',
    decimals: 8
  }
  return {
    tokens: [native, usd, btc],
    all: [native, usd, btc, wrapped],
    sdk: {} as any,
    cs: {} as any,
    txRuns: [] as any[]
  }
})

/** A successful chain quote as contractService.quoteSwap returns it. */
const okQuote = (amountOut = '2000000', over: Record<string, unknown> = {}) => ({
  ok: true,
  amountIn: '100000000',
  amountOut,
  priceImpactPct: 0.5,
  routerImpactBps: 100,
  maxImpactBps: 500,
  pairAddress: 'pair',
  reserveIn: '1000000000',
  reserveOut: '2000000000',
  ...over
})

vi.mock('../../context/SDKContext', () => ({ useSDK: () => mocks.sdk }))
// The chain boundary of the quote (fail-closed reads) — see
// services/contractService.quote.test.ts for its own behaviour.
vi.mock('../../services/contractService', () => ({
  contractService: new Proxy(
    {},
    { get: (_t, k) => mocks.cs[k as string] }
  )
}))
vi.mock('../../context/TxContext', () => ({
  useTx: () => ({
    run: async (cfg: any) => {
      mocks.txRuns.push(cfg)
      for (const step of cfg.steps) await step.run?.({ advance: () => {} })
      cfg.onSuccess?.()
    }
  })
}))
vi.mock('./modals/chooseToken/tokenRegistry', () => ({
  default: mocks.tokens,
  searchableTokens: mocks.all
}))
vi.mock('services/spotService', async importOriginal => ({
  ...(await importOriginal<typeof import('services/spotService')>()),
  spotApi: {
    getPairs: async () => [],
    getTicker: async () => null
  }
}))
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
let container: HTMLDivElement
let root: Root

function format(raw: string, decimals: number) {
  return String(Number(raw) / 10 ** decimals)
}

beforeEach(() => {
  vi.useFakeTimers()
  try {
    localStorage.clear() // persisted slippage / deadline
  } catch {
    /* storage unavailable */
  }
  mocks.txRuns = []
  resetDecimalsCache()
  Object.assign(mocks.sdk, {
    isConnected: true,
    isLoading: false,
    walletAddress: 'bob',
    error: null,
    parseAmount: (amount: string, decimals: number) =>
      String(Math.round(Number(amount) * 10 ** decimals)),
    formatAmount: format,
    calculateMinAmount: (amount: string, slippage: number) =>
      String(
        (BigInt(amount) * BigInt(Math.floor((100 - slippage) * 100))) / 10000n
      ),
    calculateDeadline: () => 9999999999,
    getNativeBalance: vi.fn().mockResolvedValue('10000000000'),
    getTokenBalance: vi
      .fn()
      .mockImplementation((address: string) =>
        Promise.resolve(address === 'wrapped' ? '500000000' : '10000000')
      ),
    executeSwap: vi.fn().mockResolvedValue(true)
  })
  Object.assign(mocks.cs, {
    quoteSwap: vi.fn().mockResolvedValue(okQuote()),
    getAllowance: vi.fn().mockResolvedValue('0'),
    // configured decimals of the mocked registry (usd 6, others 8)
    getTokenDecimals: vi
      .fn()
      .mockImplementation((address: string) =>
        Promise.resolve(address === 'usd' ? 6 : 8)
      ),
    estimateSwapFee: vi.fn().mockResolvedValue({
      status: 'unavailable',
      reason: 'ESTIMATE_FAILED',
      message: 'Could not estimate the network fee.'
    })
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

async function mount() {
  await act(async () =>
    root.render(
      <MemoryRouter>
        <AppProvider>
          <Home />
        </AppProvider>
      </MemoryRouter>
    )
  )
}
/** Buttons of the page and of portalled dialogs (token picker, review). */
const buttons = () =>
  Array.from(document.body.querySelectorAll('button')) as HTMLButtonElement[]
async function press(button: HTMLButtonElement | undefined, name: string) {
  expect(button, name).toBeDefined()
  await act(async () => button!.click())
}
async function click(text: string) {
  await press(
    buttons().find(b => b.textContent === text),
    text
  )
}
/** Pick the output token: open the "to" pill, then the token row. */
async function choose(symbol: string, current?: string) {
  const pill = current ? `Change token, ${current}` : 'Select a token'
  await press(
    buttons().find(b => b.getAttribute('aria-label') === pill),
    pill
  )
  await press(
    buttons().find(
      b =>
        b.getAttribute('role') === 'option' &&
        b.textContent?.startsWith(symbol)
    ),
    `token row ${symbol}`
  )
}
async function setValue(el: Element, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function input(value: string) {
  await setValue(
    container.querySelector('input[aria-label="Amount to pay"]')!,
    value
  )
}
async function debounce() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500)
  })
}
/** Estimated output shown in "You receive" ('0' when there is no quote). */
function output() {
  return container.querySelector('[aria-live="polite"]')!.textContent
}
function swapEnabled() {
  return buttons().some(
    b => b.textContent?.startsWith('Review swap') && !b.disabled
  )
}
function detail(label: string) {
  const row = Array.from(container.querySelectorAll('span')).find(
    s => s.textContent === label
  )?.parentElement
  return row?.lastElementChild?.textContent
}

describe('Swap quote state', () => {
  it('clears the estimated output when the amount is cleared', async () => {
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    expect(output()).toBe('2')
    expect(swapEnabled()).toBe(true)
    await input('')
    await debounce()
    expect(output()).toBe('0')
    expect(detail('Minimum received')).toBeUndefined()
    expect(swapEnabled()).toBe(false)
  })

  it('invalidates the old quote immediately and keeps it cleared if the next pair has no quote', async () => {
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    expect(output()).toBe('2')
    mocks.cs.quoteSwap.mockResolvedValue({
      ok: false,
      reason: 'NO_LIQUIDITY',
      message: 'This pool has no liquidity yet.'
    })
    await choose('LBTC', 'LUSDT')
    expect(swapEnabled()).toBe(false)
    expect(output()).toBe('0')
    await debounce()
    expect(output()).toBe('0')
    expect(swapEnabled()).toBe(false)
  })

  it('ignores an earlier quote that resolves after the current quote', async () => {
    let resolveOld!: (value: any) => void
    mocks.cs.quoteSwap.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveOld = resolve
        })
    )
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    await input('2')
    await debounce()
    expect(output()).toBe('2')
    await act(async () => resolveOld(okQuote('99000000')))
    expect(output()).toBe('2')
  })

  it('loads the wrapped token balance even though it is only shown by search', async () => {
    await mount()
    await choose('WLUNES')
    expect(mocks.sdk.getTokenBalance).toHaveBeenCalledWith('wrapped', 'bob')
    expect(container.textContent).toContain('Balance: 5')
  })

  it('uses the selected slippage for both preview and the transaction minimum', async () => {
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    await press(
      buttons().find(b => b.getAttribute('aria-label') === 'Swap settings'),
      'Swap settings'
    )
    await setValue(
      container.querySelector('input[aria-label="Custom slippage"]')!,
      '2'
    )
    // preview: 2 LUSDT out, 2% slippage → at least 1.96 LUSDT
    expect(detail('Slippage tolerance')).toBe('2%')
    expect(detail('Minimum received')).toBe('1.96 LUSDT')
    await click('Review swap')
    expect(document.body.textContent).toContain('at least 1.96 LUSDT')
    await click('Confirm swap')
    expect(mocks.txRuns).toHaveLength(1)
    expect(mocks.sdk.executeSwap).toHaveBeenCalledTimes(1)
    expect(mocks.sdk.executeSwap).toHaveBeenCalledWith(
      expect.objectContaining({ amountIn: '100000000', amountOutMin: '1960000' })
    )
  })

  it('blocks a typed native amount that leaves no LUNES for the network fee', async () => {
    // 100 LUNES balance, default reserve 1.01 LUNES → 98.99 spendable
    await mount()
    await choose('LUSDT')
    await input('99.5')
    await debounce()
    expect(swapEnabled()).toBe(false)
    expect(
      buttons().some(b => b.textContent === 'Insufficient LUNES balance')
    ).toBe(true)
    expect(container.textContent).toContain('Max 98.99 LUNES')
    await input('98.99')
    await debounce()
    expect(swapEnabled()).toBe(true)
  })

  const ctaLabel = () =>
    buttons().find(b =>
      [
        'Price impact too high',
        'Quote unavailable',
        'Insufficient liquidity',
        'Review swap'
      ].some(l => b.textContent?.startsWith(l))
    )

  it('blocks a swap above the router price-impact cap read from the chain', async () => {
    mocks.cs.quoteSwap.mockResolvedValue(
      okQuote('2000000', { routerImpactBps: 600, maxImpactBps: 500 })
    )
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    const cta = ctaLabel()!
    expect(cta.textContent).toBe('Price impact too high')
    expect(cta.disabled).toBe(true)
    expect(container.textContent).toContain('5% router limit')
    expect(swapEnabled()).toBe(false)
  })

  it('applies the same cap to token -> LUNES', async () => {
    mocks.cs.quoteSwap.mockResolvedValue(
      okQuote('2000000', { routerImpactBps: 501, maxImpactBps: 500 })
    )
    await mount()
    await choose('LUSDT')
    await press(
      buttons().find(b => b.getAttribute('aria-label') === 'Switch tokens'),
      'Switch tokens'
    )
    await input('1')
    await debounce()
    expect(ctaLabel()!.textContent).toBe('Price impact too high')
    expect(swapEnabled()).toBe(false)
  })

  it('allows a swap exactly at the cap', async () => {
    mocks.cs.quoteSwap.mockResolvedValue(
      okQuote('2000000', { routerImpactBps: 500, maxImpactBps: 500 })
    )
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    expect(swapEnabled()).toBe(true)
  })

  it('fails closed when the quote read fails: no output, action disabled', async () => {
    mocks.cs.quoteSwap.mockResolvedValue({
      ok: false,
      reason: 'READ_FAILED',
      message: 'Could not read the pool reserves.'
    })
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    expect(output()).toBe('0')
    expect(ctaLabel()!.textContent).toBe('Quote unavailable')
    expect(ctaLabel()!.disabled).toBe(true)
    expect(container.textContent).toContain('Could not read the pool reserves.')
    expect(detail('Price impact')).toBeUndefined()
  })

  it('fails closed when the quote call itself throws', async () => {
    mocks.cs.quoteSwap.mockRejectedValue(new Error('rpc down'))
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    expect(output()).toBe('0')
    expect(swapEnabled()).toBe(false)
  })

  it('refreshes the quote periodically and drops it when a refresh fails', async () => {
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    expect(output()).toBe('2')
    const calls = mocks.cs.quoteSwap.mock.calls.length
    mocks.cs.quoteSwap.mockResolvedValue(okQuote('2500000'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(mocks.cs.quoteSwap.mock.calls.length).toBeGreaterThan(calls)
    expect(output()).toBe('2.5')
    mocks.cs.quoteSwap.mockResolvedValue({
      ok: false,
      reason: 'READ_FAILED',
      message: 'Could not read the pool reserves.'
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(output()).toBe('0')
    expect(swapEnabled()).toBe(false)
  })

  it('re-quotes on confirm and aborts when the minimum received no longer holds', async () => {
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    await click('Review swap')
    mocks.cs.quoteSwap.mockResolvedValue(okQuote('1900000'))
    await click('Confirm swap')
    expect(mocks.txRuns).toHaveLength(0)
    expect(mocks.sdk.executeSwap).not.toHaveBeenCalled()
    expect(document.body.textContent).toMatch(/price moved/i)
    // the screen now shows the fresh quote
    expect(output()).toBe('1.9')
  })

  it('re-quotes on confirm and signs with the fresh (tighter) minimum when the price improved', async () => {
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    await click('Review swap')
    mocks.cs.quoteSwap.mockResolvedValue(okQuote('2100000'))
    await click('Confirm swap')
    expect(mocks.txRuns).toHaveLength(1)
    // 2.1 LUSDT out at 0.5% slippage
    expect(mocks.sdk.executeSwap).toHaveBeenCalledWith(
      expect.objectContaining({ amountOutMin: '2089500' })
    )
  })

  it('does not sign when the confirm re-quote cannot be obtained', async () => {
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    await click('Review swap')
    mocks.cs.quoteSwap.mockResolvedValue({
      ok: false,
      reason: 'READ_FAILED',
      message: 'Could not read the pool reserves.'
    })
    await click('Confirm swap')
    expect(mocks.txRuns).toHaveLength(0)
    expect(mocks.sdk.executeSwap).not.toHaveBeenCalled()
  })

  it('does not sign when the confirm re-quote exceeds the router cap', async () => {
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    await click('Review swap')
    mocks.cs.quoteSwap.mockResolvedValue(
      okQuote('2000000', { routerImpactBps: 800, maxImpactBps: 500 })
    )
    await click('Confirm swap')
    expect(mocks.txRuns).toHaveLength(0)
  })

  it('refuses a token whose configured decimals differ from the contract', async () => {
    mocks.cs.getTokenDecimals.mockImplementation((address: string) =>
      Promise.resolve(address === 'usd' ? 18 : 8)
    )
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    expect(output()).toBe('0')
    expect(swapEnabled()).toBe(false)
    expect(mocks.cs.quoteSwap).not.toHaveBeenCalled()
    expect(container.textContent).toMatch(/LUSDT is configured with 6 decimals/)
  })

  it('refuses a token whose decimals cannot be read', async () => {
    mocks.cs.getTokenDecimals.mockRejectedValue(new Error('rpc'))
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    expect(swapEnabled()).toBe(false)
    expect(mocks.cs.quoteSwap).not.toHaveBeenCalled()
  })

  it('shows the estimated network fee in the review before signing', async () => {
    mocks.cs.estimateSwapFee.mockResolvedValue({
      status: 'ok',
      estimate: {
        partialFee: 12345678n,
        requiredFree: 22345678n,
        freeBalance: 10000000000n,
        existentialDeposit: 1000000n,
        sufficient: true
      }
    })
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    await click('Review swap')
    expect(document.body.textContent).toContain('Network fee')
    expect(document.body.textContent).toContain('0.12345678 LUNES')
    const confirmBtn = buttons().find(b => b.textContent === 'Confirm swap')!
    expect(confirmBtn.disabled).toBe(false)
  })

  it('blocks the swap with a specific message when free LUNES cannot cover fee + existential deposit', async () => {
    mocks.cs.estimateSwapFee.mockResolvedValue({
      status: 'ok',
      estimate: {
        partialFee: 12345678n,
        requiredFree: 500000000n,
        freeBalance: 100000000n,
        existentialDeposit: 1000000n,
        sufficient: false
      }
    })
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    await click('Review swap')
    const confirmBtn = buttons().find(b => b.textContent === 'Confirm swap')!
    expect(confirmBtn.disabled).toBe(true)
    expect(document.body.textContent).toContain(
      'Not enough LUNES to pay the network fee: needs 5 LUNES free, has 1.'
    )
  })

  it('says so when the fee cannot be estimated yet instead of showing a number', async () => {
    await mount()
    await choose('LUSDT')
    await input('1')
    await debounce()
    await click('Review swap')
    expect(document.body.textContent).toContain('Network fee')
    expect(document.body.textContent).toContain('—')
  })
})
