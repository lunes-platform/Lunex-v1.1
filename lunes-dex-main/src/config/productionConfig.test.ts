import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertProductionConfig,
  productionConfigProblems,
  resolveWlunesAddress
} from './contracts'

const A = '5C75w2nFNbjd8cZFSparTvQHJ52nca7EfQYBYueBiD5rzYJW'
const B = '5HDcVt1VQbkdhxd4xNKjhGzjCgWCyoCzjEY9f75YDem7oVhA'

const good = {
  network: 'mainnet',
  spotApiUrl: 'https://api.example.org',
  tokenWlunes: A,
  wnative: A
}

describe('resolveWlunesAddress (single source for the wrapped native token)', () => {
  it('uses whichever variable is set', () => {
    expect(resolveWlunesAddress(A, '')).toBe(A)
    expect(resolveWlunesAddress('', A)).toBe(A)
    expect(resolveWlunesAddress(A, A)).toBe(A)
  })
  it('is empty (fail closed) when nothing is set', () => {
    expect(resolveWlunesAddress('', '')).toBe('')
    expect(resolveWlunesAddress(undefined, undefined)).toBe('')
  })
  it('is empty (fail closed) when the two sources disagree', () => {
    expect(resolveWlunesAddress(A, B)).toBe('')
  })
})

describe('productionConfigProblems', () => {
  it('accepts a complete, consistent configuration', () => {
    expect(productionConfigProblems(good)).toEqual([])
  })

  it('requires an explicit network, never a silent testnet default', () => {
    const problems = productionConfigProblems({ ...good, network: '' })
    expect(problems.join(' ')).toContain('REACT_APP_NETWORK')
    expect(
      productionConfigProblems({ ...good, network: 'devnet' }).join(' ')
    ).toContain('REACT_APP_NETWORK')
    expect(productionConfigProblems({ ...good, network: 'testnet' })).toEqual(
      []
    )
  })

  it('requires the API url', () => {
    expect(
      productionConfigProblems({ ...good, spotApiUrl: '' }).join(' ')
    ).toContain('REACT_APP_SPOT_API_URL')
  })

  it('requires a WLUNES address', () => {
    const problems = productionConfigProblems({
      ...good,
      tokenWlunes: '',
      wnative: ''
    })
    expect(problems.join(' ')).toContain('REACT_APP_TOKEN_WLUNES')
    expect(problems.join(' ')).toContain('REACT_APP_WNATIVE_CONTRACT')
  })

  it('accepts a single WLUNES variable', () => {
    expect(productionConfigProblems({ ...good, wnative: '' })).toEqual([])
    expect(productionConfigProblems({ ...good, tokenWlunes: '' })).toEqual([])
  })

  it('rejects two different WLUNES addresses', () => {
    const problems = productionConfigProblems({ ...good, wnative: B })
    expect(problems.join(' ')).toMatch(/differ/i)
  })
})

describe('assertProductionConfig', () => {
  it('throws one clear error naming every problem', () => {
    expect(() =>
      assertProductionConfig({
        network: '',
        spotApiUrl: '',
        tokenWlunes: A,
        wnative: B
      })
    ).toThrow(/REACT_APP_NETWORK[\s\S]*REACT_APP_SPOT_API_URL[\s\S]*differ/)
  })
  it('does not throw for a valid configuration', () => {
    expect(() => assertProductionConfig(good)).not.toThrow()
  })
})

describe('module load under NODE_ENV=production', () => {
  const load = () => import('./contracts')

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('refuses to evaluate with missing network / API / WLUNES settings', async () => {
    vi.resetModules()
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('REACT_APP_NETWORK', '')
    vi.stubEnv('REACT_APP_SPOT_API_URL', '')
    vi.stubEnv('REACT_APP_TOKEN_WLUNES', '')
    vi.stubEnv('REACT_APP_WNATIVE_CONTRACT', '')
    await expect(load()).rejects.toThrow(/Invalid production configuration/)
  })

  it('refuses to evaluate when the two WLUNES sources disagree', async () => {
    vi.resetModules()
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('REACT_APP_NETWORK', 'mainnet')
    vi.stubEnv('REACT_APP_SPOT_API_URL', 'https://api.example.org')
    vi.stubEnv('REACT_APP_TOKEN_WLUNES', A)
    vi.stubEnv('REACT_APP_WNATIVE_CONTRACT', B)
    await expect(load()).rejects.toThrow(/differ/)
  })

  it('evaluates with a complete, consistent configuration', async () => {
    vi.resetModules()
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('REACT_APP_NETWORK', 'mainnet')
    vi.stubEnv('REACT_APP_SPOT_API_URL', 'https://api.example.org')
    vi.stubEnv('REACT_APP_TOKEN_WLUNES', A)
    vi.stubEnv('REACT_APP_WNATIVE_CONTRACT', A)
    await expect(load()).resolves.toBeDefined()
  })
})
