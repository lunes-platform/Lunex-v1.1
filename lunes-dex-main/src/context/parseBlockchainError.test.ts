import { describe, expect, it } from 'vitest'
import { parseBlockchainError } from './SDKContext'
import { TxPipelineError } from '../services/txPipeline'

describe('parseBlockchainError', () => {
  it('explains a pool rejection for lack of fee balance (1010)', () => {
    const msg = parseBlockchainError(
      new Error(
        '1010: Invalid Transaction: Inability to pay some fees , e.g. account balance too low'
      )
    )
    expect(msg).toMatch(/not enough LUNES to pay the network fee/i)
  })

  it('recognises the fee rejection without the 1010 prefix', () => {
    expect(parseBlockchainError('Inability to pay some fees')).toMatch(
      /network fee/i
    )
  })

  it('explains contracts.ContractTrapped', () => {
    const msg = parseBlockchainError(
      new Error('The contract trapped while executing. (contracts.ContractTrapped)')
    )
    expect(msg).toMatch(/contract stopped with an internal error/i)
  })

  it('keeps pipeline messages whole (they are written for the user)', () => {
    const long =
      'Not enough LUNES to pay the network fee: needs 1.01000005 LUNES free (fee ≈ 0.00005), has 0.5. Top up and retry.'
    expect(long.length).toBeGreaterThan(100)
    expect(
      parseBlockchainError(
        new TxPipelineError('INSUFFICIENT_FEE_BALANCE', long)
      )
    ).toBe(long)
  })

  it('still reports wallet cancellations and out-of-gas as before', () => {
    expect(parseBlockchainError(new Error('Cancelled'))).toBe(
      'Transaction was cancelled by the user'
    )
    expect(parseBlockchainError('x contracts.OutOfGas y')).toBe(
      'Out of Gas error. Transaction reverted.'
    )
  })
})
