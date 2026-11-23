import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { expect, it } from 'vitest'
import ConfirmOrderModal from '../ConfirmOrderModal'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

it('shows the fee destination as a single treasury line, not zero-valued tiles', () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const order: any = {
    side: 'buy', type: 'LIMIT', base: 'LUNES', quote: 'LUSDT', price: 1, amount: 10,
    total: 10, fee: 0.025, feeRate: 0.0025, isMaker: false
  }
  try {
    act(() => root.render(<ConfirmOrderModal order={order} onClose={() => undefined} onConfirm={() => undefined} />))
    const text = document.body.textContent ?? ''
    expect(text).toMatch(/Treasury/)
    expect(text).not.toMatch(/Stakers|Affiliates|Team/)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
