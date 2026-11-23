import { afterEach, describe, expect, it } from 'vitest'
import {
  LUNES_TOKEN,
  classifyTrade,
  isWlunes,
  toRoutingAddress,
  wlunesAddress
} from '../nativeToken'

const A = '5C75w2nFNbjd8cZFSparTvQHJ52nca7EfQYBYueBiD5rzYJW'
const B = '5HDcVt1VQbkdhxd4xNKjhGzjCgWCyoCzjEY9f75YDem7oVhA'

const saved = {
  token: process.env.REACT_APP_TOKEN_WLUNES,
  wnative: process.env.REACT_APP_WNATIVE_CONTRACT
}
const restore = (key: string, value: string | undefined) => {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}
afterEach(() => {
  restore('REACT_APP_TOKEN_WLUNES', saved.token)
  restore('REACT_APP_WNATIVE_CONTRACT', saved.wnative)
})

describe('wlunesAddress: one source, fail closed on disagreement', () => {
  it('reads either variable', () => {
    process.env.REACT_APP_TOKEN_WLUNES = A
    delete process.env.REACT_APP_WNATIVE_CONTRACT
    expect(wlunesAddress()).toBe(A)
    delete process.env.REACT_APP_TOKEN_WLUNES
    process.env.REACT_APP_WNATIVE_CONTRACT = A
    expect(wlunesAddress()).toBe(A)
  })

  it('is empty when the two variables carry different addresses', () => {
    process.env.REACT_APP_TOKEN_WLUNES = A
    process.env.REACT_APP_WNATIVE_CONTRACT = B
    expect(wlunesAddress()).toBe('')
    // native routes nowhere, and the wrapped token cannot be recognised
    expect(toRoutingAddress(LUNES_TOKEN)).toBe('')
    expect(isWlunes(A)).toBe(false)
    expect(isWlunes(B)).toBe(false)
  })

  it('classification does not treat a mismatched address as wrapped LUNES', () => {
    process.env.REACT_APP_TOKEN_WLUNES = A
    process.env.REACT_APP_WNATIVE_CONTRACT = B
    expect(classifyTrade(LUNES_TOKEN, { acronym: 'X', address: A }).kind).toBe(
      'swap'
    )
  })
})
