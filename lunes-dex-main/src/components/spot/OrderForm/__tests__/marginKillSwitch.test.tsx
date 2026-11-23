import { afterEach, expect, it, vi } from 'vitest'
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'

// The legacy margin variable is on, the operator switch is off: the tab must
// not render ("false" always wins).
vi.mock('../../../../config/contracts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../config/contracts')>()
  return { ...actual, FEATURES: { ...actual.FEATURES, MARGIN: true } }
})
vi.mock('../../../../config/featureFlags', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../config/featureFlags')>()
  return { ...actual, FEATURE_FLAGS: { ...actual.FEATURE_FLAGS, MARGIN: false } }
})
vi.mock('context/SpotContext', () => ({
  useSpot: () => ({
    selectedPair: 'A/B',
    pairs: [],
    ticker: null,
    orderbook: { bids: [], asks: [] },
    refreshOrders: async () => undefined
  })
}))
vi.mock('context/SDKContext', () => ({
  useSDK: () => ({ walletAddress: 'bob', signMessage: async () => '0xsig' })
}))
vi.mock('context/TxContext', () => ({ useTx: () => ({ run: () => undefined }) }))
vi.mock('../useSpotBalances', () => ({
  useSpotBalances: () => ({ base: 1, quote: 1, refresh: () => undefined })
}))
vi.mock('../MarginTab', () => ({ default: () => <div>MARGIN-TAB</div> }))
vi.mock('../../Vault', () => ({ default: () => <div>VAULT-PANEL</div> }))
vi.mock('../../Vault/useSettlementMode', () => ({ useSettlementMode: () => null }))

import OrderForm from '../index'
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

it('hides the margin tab when the operator switch is false', () => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root.render(<OrderForm />))
  const tabs = Array.from(
    container.querySelectorAll('[role="tablist"][aria-label="Order type"] [role="tab"]')
  ).map(b => b.textContent)
  expect(tabs).not.toContain('Margin')
})
