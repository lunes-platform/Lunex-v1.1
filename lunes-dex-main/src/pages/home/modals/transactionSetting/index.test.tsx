import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_DEADLINE_MINUTES } from '../../../../utils/txBounds'
import SwapSettings from './index'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
const onDeadline = vi.fn()

beforeEach(async () => {
  onDeadline.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () =>
    root.render(
      <SwapSettings
        slippage={0.5}
        deadline={20}
        onSlippage={() => undefined}
        onDeadline={onDeadline}
      />
    )
  )
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const field = () =>
  container.querySelector(
    'input[aria-label="Deadline in minutes"]'
  ) as HTMLInputElement
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )!.set!.call(field(), value)
    field().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('deadline input', () => {
  it('states the effective maximum', () => {
    expect(container.textContent).toContain(`${MAX_DEADLINE_MINUTES} min`)
    expect(container.textContent).toMatch(/max/i)
  })

  it('clamps a larger value to the effective maximum, visibly', async () => {
    await type('1440')
    expect(onDeadline).toHaveBeenLastCalledWith(MAX_DEADLINE_MINUTES)
    expect(field().value).toBe(String(MAX_DEADLINE_MINUTES))
  })

  it('accepts a value inside the range as typed', async () => {
    await type('45')
    expect(onDeadline).toHaveBeenLastCalledWith(45)
    expect(field().value).toBe('45')
  })

  it('does not report an empty or zero deadline', async () => {
    await type('0')
    expect(onDeadline).not.toHaveBeenCalled()
  })
})
