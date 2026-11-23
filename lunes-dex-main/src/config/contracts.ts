/**
 * Centralized contract address configuration.
 *
 * All contract addresses should be imported from here,
 * NOT scattered across individual components/pages.
 *
 * Missing addresses stay empty so production builds cannot silently target
 * stale test deployments.
 */

// Vite only replaces `process.env.REACT_APP_*` when the variable is defined
// at build time; an undefined one would throw ReferenceError in the browser,
// so optional vars added for the spot beta are read defensively.
const readSpotSettlementContract = (): string => {
  try {
    return process.env.REACT_APP_SPOT_SETTLEMENT_CONTRACT || ''
  } catch {
    return ''
  }
}
const readMarginFlag = (): string => {
  try {
    return process.env.REACT_APP_FEATURE_MARGIN || ''
  } catch {
    return ''
  }
}

// Safe read of a build-time variable (kept local: this module must stay
// import-free so it can be evaluated on its own).
const readPublic = (get: () => string | undefined): string => {
  try {
    return get() ?? ''
  } catch {
    return ''
  }
}

// ─── WLUNES: one address, two historical variable names ──────────
/** The wrapped native token has a single address. Either variable may carry
 *  it; when both are set they must be equal, otherwise the result is empty so
 *  every native/wrapped decision fails closed instead of picking one. */
export const resolveWlunesAddress = (
  tokenWlunes: string | undefined,
  wnative: string | undefined
): string => {
  const a = (tokenWlunes || '').trim()
  const b = (wnative || '').trim()
  if (a && b && a !== b) return ''
  return a || b
}

export type PublicConfigEnv = {
  network: string
  spotApiUrl: string
  tokenWlunes: string
  wnative: string
}

/** Problems that make a production bundle unsafe to run (names only). */
export const productionConfigProblems = (env: PublicConfigEnv): string[] => {
  const problems: string[] = []
  if (env.network !== 'mainnet' && env.network !== 'testnet') {
    problems.push(
      'REACT_APP_NETWORK must be set explicitly to "mainnet" or "testnet"'
    )
  }
  if (!env.spotApiUrl.trim()) {
    problems.push('REACT_APP_SPOT_API_URL is required')
  }
  const a = env.tokenWlunes.trim()
  const b = env.wnative.trim()
  if (!a && !b) {
    problems.push(
      'REACT_APP_TOKEN_WLUNES / REACT_APP_WNATIVE_CONTRACT: the WLUNES address is required'
    )
  } else if (a && b && a !== b) {
    problems.push(
      'REACT_APP_TOKEN_WLUNES and REACT_APP_WNATIVE_CONTRACT differ; they must be the same address'
    )
  }
  return problems
}

export const assertProductionConfig = (env: PublicConfigEnv): void => {
  const problems = productionConfigProblems(env)
  if (problems.length) {
    throw new Error(`Invalid production configuration: ${problems.join('; ')}`)
  }
}

const PUBLIC_ENV: PublicConfigEnv = {
  network: readPublic(() => process.env.REACT_APP_NETWORK),
  spotApiUrl: readPublic(() => process.env.REACT_APP_SPOT_API_URL),
  tokenWlunes: readPublic(() => process.env.REACT_APP_TOKEN_WLUNES),
  wnative: readPublic(() => process.env.REACT_APP_WNATIVE_CONTRACT)
}

// A production bundle with missing or contradictory network / API / WLUNES
// settings must not start (no silent testnet default, no guessed address).
if (readPublic(() => process.env.NODE_ENV) === 'production') {
  assertProductionConfig(PUBLIC_ENV)
}

const WLUNES_ADDRESS = resolveWlunesAddress(
  PUBLIC_ENV.tokenWlunes,
  PUBLIC_ENV.wnative
)

// ─── Core Protocol Contracts ─────────────────────────────────────
// Vite replaces explicit public env accesses at build time. Dynamic
// process.env[key] reads become an empty object in the production bundle.
export const CONTRACTS = {
  FACTORY: process.env.REACT_APP_FACTORY_CONTRACT || '',
  ROUTER: process.env.REACT_APP_ROUTER_CONTRACT || '',
  WNATIVE: WLUNES_ADDRESS,
  STAKING: process.env.REACT_APP_STAKING_CONTRACT || '',
  REWARDS: process.env.REACT_APP_REWARDS_CONTRACT || '',
  COPY_VAULT: process.env.REACT_APP_COPY_VAULT_CONTRACT || '',
  /** ListingManager (list_token). Empty = on-chain listing disabled. */
  LISTING_MANAGER: process.env.REACT_APP_LISTING_MANAGER_CONTRACT || '',
  /**
   * Fallback only: the page reads the fee token from ListingManager
   * `lunes_token()`. Used before that read resolves. Empty = WLUNES.
   */
  LISTING_FEE_TOKEN: process.env.REACT_APP_LISTING_FEE_TOKEN || '',
  /**
   * spot_settlement vault (spot orderbook custody). Empty = vault panel
   * disabled. Must equal the contract spot-api settles against
   * (GET /api/v1/balances/settlement) or deposits stay blocked.
   */
  SPOT_SETTLEMENT: readSpotSettlementContract()
} as const

// ─── Feature Flags ───────────────────────────────────────────────
export const FEATURES = {
  /**
   * Margin tab in the spot order form. Off by default: margin collateral is
   * still DB-only (not backed by vault balances), so it is hidden for beta.
   */
  MARGIN: readMarginFlag() === 'true'
} as const

// ─── Token Addresses ─────────────────────────────────────────────
export const TOKENS = {
  WLUNES: WLUNES_ADDRESS,
  LUSDT: process.env.REACT_APP_TOKEN_LUSDT || '',
  LBTC: process.env.REACT_APP_TOKEN_LBTC || '',
  LETH: process.env.REACT_APP_TOKEN_LETH || '',
  GMC: process.env.REACT_APP_TOKEN_GMC || '',
  LUP: process.env.REACT_APP_TOKEN_LUP || ''
} as const

// ─── Network Configuration ──────────────────────────────────────
export const NETWORK = {
  // Development default only; production bundles are refused above unless
  // the network is explicit.
  name: (PUBLIC_ENV.network || 'testnet') as 'testnet' | 'mainnet',
  rpc: {
    testnet: process.env.REACT_APP_RPC_TESTNET || 'wss://ws-test.lunes.io',
    mainnet: process.env.REACT_APP_RPC_MAINNET || 'wss://ws.lunes.io'
  }
} as const

// ─── Token Precision ──────────────────────────────────────────────
/** Número de casas decimais do token LP emitido pelo contrato pair. */
export const LP_TOKEN_DECIMALS = 8
