import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ getTokenDecimals: vi.fn() }))
vi.mock('../../../../services/contractService', () => ({
  contractService: { getTokenDecimals: mocks.getTokenDecimals }
}))

import {
  compareDecimals,
  resetDecimalsCache,
  useVerifiedDecimals,
  verifyTokenDecimals
} from './tokenDecimals'

const usd = { address: 'usd', acronym: 'LUSDT', decimals: 6 }
const native = {
  address: 'native',
  acronym: 'LUNES',
  decimals: 8,
  isNative: true
}

beforeEach(() => {
  resetDecimalsCache()
  mocks.getTokenDecimals.mockReset()
})

describe('compareDecimals', () => {
  it('accepts equal values and reports a mismatch otherwise', () => {
    expect(compareDecimals(6, 6)).toEqual({ status: 'ok', decimals: 6 })
    expect(compareDecimals(8, 6)).toEqual({
      status: 'mismatch',
      configured: 8,
      onchain: 6
    })
  })
})

describe('verifyTokenDecimals', () => {
  it('is ok when the chain agrees', async () => {
    mocks.getTokenDecimals.mockResolvedValue(6)
    expect(await verifyTokenDecimals(usd)).toEqual({
      status: 'ok',
      decimals: 6
    })
  })
  it('reports a mismatch', async () => {
    mocks.getTokenDecimals.mockResolvedValue(8)
    expect(await verifyTokenDecimals(usd)).toMatchObject({
      status: 'mismatch',
      configured: 6,
      onchain: 8
    })
  })
  it('is unavailable (not ok) when the read fails, and is not cached', async () => {
    mocks.getTokenDecimals.mockRejectedValueOnce(new Error('rpc'))
    expect(await verifyTokenDecimals(usd)).toEqual({ status: 'unavailable' })
    mocks.getTokenDecimals.mockResolvedValueOnce(6)
    expect(await verifyTokenDecimals(usd)).toMatchObject({ status: 'ok' })
  })
  it('caches a verified result', async () => {
    mocks.getTokenDecimals.mockResolvedValue(6)
    await verifyTokenDecimals(usd)
    await verifyTokenDecimals(usd)
    expect(mocks.getTokenDecimals).toHaveBeenCalledTimes(1)
  })
  it('does not read the chain for the native coin', async () => {
    expect(await verifyTokenDecimals(native)).toMatchObject({ status: 'ok' })
    expect(mocks.getTokenDecimals).not.toHaveBeenCalled()
  })
})

describe('useVerifiedDecimals', () => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  let container: HTMLDivElement
  let root: Root
  let state: ReturnType<typeof useVerifiedDecimals>
  function Probe({ tokens }: { tokens: any[] }) {
    state = useVerifiedDecimals(tokens)
    return null
  }
  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('is pending, then clear once every token is verified', async () => {
    mocks.getTokenDecimals.mockResolvedValue(6)
    await act(async () => root.render(<Probe tokens={[native, usd]} />))
    expect(state).toEqual({ blocking: null, pending: false })
  })

  it('blocks with a specific message on a mismatch', async () => {
    mocks.getTokenDecimals.mockResolvedValue(18)
    await act(async () => root.render(<Probe tokens={[native, usd]} />))
    expect(state.blocking).toMatch(/LUSDT.*6 decimals.*18/)
  })

  it('blocks while the chain value is unreadable', async () => {
    mocks.getTokenDecimals.mockRejectedValue(new Error('rpc'))
    await act(async () => root.render(<Probe tokens={[usd]} />))
    expect(state.blocking).toMatch(/Could not verify.*LUSDT/)
  })
})
