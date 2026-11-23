import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ flags: {} as Record<string, boolean> }))
vi.mock('../../../config/featureFlags', async importOriginal => {
  const real = await importOriginal<typeof import('../../../config/featureFlags')>()
  return {
    ...real,
    get FEATURE_FLAGS() {
      return { ...real.FEATURE_FLAGS, ...m.flags }
    }
  }
})
vi.mock('components/feedback/ToastProvider', () => ({
  useToast: () => ({ toast: vi.fn() })
}))

import AgentGetStarted from './index'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
beforeEach(async () => {
  m.flags = {}
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})
const render = async () =>
  act(async () =>
    root.render(
      <MemoryRouter>
        <AgentGetStarted />
      </MemoryRouter>
    )
  )
const text = () => container.textContent ?? ''

describe('agents get-started guide', () => {
  it('documents the real key-authenticated order endpoint and fields', async () => {
    await render()
    expect(text()).toContain('/api/v1/trade/limit')
    expect(text()).toContain('X-API-Key')
    expect(text()).toContain('pairSymbol')
    expect(text()).toContain('"price"')
    expect(text()).toContain('"amount"')
  })

  it('does not show the call that does not exist', async () => {
    await render()
    expect(text()).not.toContain('/api/v1/orders')
    expect(text()).not.toContain('"pair":')
    expect(text()).not.toContain('"type":"LIMIT"')
  })

  it('notes that key-based ordering may be switched off', async () => {
    await render()
    expect(text()).toMatch(/409/)
  })

  it('does not promise capital through verified CopyVault contracts', async () => {
    await render()
    expect(text()).not.toMatch(/allocate capital through CopyVault/i)
    expect(text()).toMatch(/not verified on-chain/i)
  })

  it('offers the registry button only while COPYTRADE is on', async () => {
    await render()
    const reg = [...container.querySelectorAll('button')].some(b =>
      /^Register /.test(b.textContent ?? '')
    )
    expect(reg).toBe(true)
  })

  it('hides the registry button when COPYTRADE is off', async () => {
    m.flags = { COPYTRADE: false }
    await render()
    const reg = [...container.querySelectorAll('button')].some(b =>
      /^Register /.test(b.textContent ?? '')
    )
    expect(reg).toBe(false)
  })
})
