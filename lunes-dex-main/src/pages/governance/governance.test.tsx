// Governance screen shows the voting rule the contract applies: one vote per
// wallet with an active stake, not a stake-weighted power.
import React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  votingPower: '250000000000' as string,
  flags: {} as Record<string, boolean>
}))
vi.mock('../../config/featureFlags', async importOriginal => {
  const real = await importOriginal<typeof import('../../config/featureFlags')>()
  return {
    ...real,
    get FEATURE_FLAGS() {
      return { ...real.FEATURE_FLAGS, ...m.flags }
    }
  }
})
const sdk = {
  walletAddress: 'addr1',
  isConnected: true,
  signMessage: vi.fn(),
  getListingStats: async () => ({ totalProposals: 0 }),
  getProposalFee: async () => '100000000000',
  getProposal: async () => null,
  getVotingPower: async () => m.votingPower,
  getStakingUserInfo: async () => ({ userStaked: m.votingPower }),
  voteOnProposal: vi.fn()
}
vi.mock('../../context/SDKContext', () => ({ useSDK: () => sdk }))
vi.mock('../../context/TxContext', () => ({ useTx: () => ({ run: vi.fn() }) }))
vi.mock('../../hooks/useReadSession', () => ({
  useReadSession: () => ({ hasSession: false })
}))
vi.mock('../../components/ui/AnimatedNumber', () => ({
  AnimatedNumber: ({ text, value, format }: any) => (
    <>{text ?? format(value)}</>
  )
}))
vi.mock('pages/header/modals/wallets', () => ({ requestWalletConnect: vi.fn() }))

import Governance from './index'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
const mount = async () => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () =>
    root.render(
      <MemoryRouter>
        <Governance />
      </MemoryRouter>
    )
  )
}
beforeEach(() => {
  m.votingPower = '250000000000'
  m.flags = {}
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})
const text = () => container.textContent ?? ''
const labels = () =>
  [...container.querySelectorAll('button')].map(b => b.textContent)

describe('governance voting rule', () => {
  it('does not present the stake as voting power or offer to raise it', async () => {
    await mount()
    expect(text()).not.toMatch(/voting power/i)
    expect(labels()).not.toContain('Stake to increase')
  })

  it('says one wallet with an active stake gets one vote whatever the amount', async () => {
    await mount()
    expect(text()).toMatch(/one vote/i)
    expect(text()).toMatch(/whatever the amount|regardless of (the )?(amount|how much)/i)
  })

  it('shows eligibility as one vote and the stake as a separate figure', async () => {
    await mount()
    expect(text()).toMatch(/voting eligibility/i)
    expect(text()).toContain('2,500 LUNES')
    expect(text()).toMatch(/1 vote per proposal/i)
  })

  it('without a stake the wallet is shown as not eligible', async () => {
    m.votingPower = '0'
    await mount()
    expect(text()).toMatch(/No active stake/i)
  })
})

describe('governance links follow the mode flags', () => {
  it('offers staking and listing links when those modes are on', async () => {
    await mount()
    expect(labels()).toContain('Propose a listing')
    expect(labels().join('|')).toMatch(/Manage stake|Stake LUNES/)
  })

  it('drops the staking button when STAKING is off', async () => {
    m.flags = { STAKING: false }
    await mount()
    expect(labels().join('|')).not.toMatch(/Manage stake|Stake LUNES/)
  })

  it('drops the propose button when LISTING is off', async () => {
    m.flags = { LISTING: false }
    await mount()
    expect(labels()).not.toContain('Propose a listing')
  })
})
