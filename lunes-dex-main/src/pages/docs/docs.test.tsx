import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { expect, it, vi } from 'vitest'
import Docs from './index'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

it('describes staking with the real stake-size multipliers and one vote per account', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
  Element.prototype.scrollIntoView = () => undefined
  ;(globalThis as any).IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} }
  window.location.hash = '#staking'
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  try {
    act(() => root.render(<Docs />))
    const text = host.textContent ?? ''
    expect(text).not.toMatch(/3×|Platinum|voting power/i)
    expect(text).toMatch(/1\.3/)
    expect(text).toMatch(/one vote/i)
  } finally {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
