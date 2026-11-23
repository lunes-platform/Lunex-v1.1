import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../context/SDKContext', () => ({
  useSDK: () => ({ walletAddress: null })
}))
vi.mock('components/feedback/ToastProvider', () => ({
  useToast: () => ({ toast: vi.fn() })
}))
vi.mock('pages/header/modals/wallets', () => ({ requestWalletConnect: vi.fn() }))
vi.mock('../../context/TxContext', () => ({ useTx: () => ({ run: vi.fn() }) }))
vi.mock('../../services/strategyService', () => ({
  default: { createStrategy: vi.fn() }
}))

import CreateStrategyModal from './CreateStrategyModal'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('create strategy modal', () => {
  it('does not present the optional vault address as a verified CopyVault', async () => {
    await act(async () =>
      root.render(
        <CreateStrategyModal open onClose={() => undefined} onCreated={() => undefined} />
      )
    )
    const body = document.body.textContent ?? ''
    expect(body).not.toMatch(/CopyVault contract/i)
    expect(body).toMatch(/not verified on-chain/i)
  })
})
