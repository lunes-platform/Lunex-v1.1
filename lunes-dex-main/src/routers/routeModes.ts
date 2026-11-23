/**
 * Single table of app routes and the mode (feature flag) each one belongs to.
 * The router registers only the routes of enabled modes, and navigation /
 * landing entries ask `isPathEnabled` so a disabled mode disappears
 * everywhere from this one source. Routes without a mode are always on.
 */
import {
  FEATURE_FLAGS,
  type FeatureFlags,
  type FeatureMode
} from '../config/featureFlags'

export type RouteDef = { path: string; mode?: FeatureMode }

export const ROUTE_DEFS: readonly RouteDef[] = [
  { path: '/' },
  { path: '/swap' },
  { path: '/trade' },
  { path: '/pool' },
  { path: '/pool/asymmetric', mode: 'ASYMMETRIC' },
  { path: '/pools' },
  { path: '/liquidity' },
  { path: '/staking', mode: 'STAKING' },
  { path: '/stake', mode: 'STAKING' },
  { path: '/rewards', mode: 'REWARDS' },
  { path: '/community', mode: 'REWARDS' },
  { path: '/listing', mode: 'LISTING' },
  { path: '/governance', mode: 'GOVERNANCE' },
  { path: '/spot', mode: 'SPOT' },
  { path: '/spot/copytrade', mode: 'COPYTRADE' },
  { path: '/social', mode: 'COPYTRADE' },
  { path: '/social/profile/:id', mode: 'COPYTRADE' },
  { path: '/social/settings', mode: 'COPYTRADE' },
  { path: '/social/bots', mode: 'COPYTRADE' },
  { path: '/docs' },
  { path: '/affiliates', mode: 'AFFILIATES' },
  { path: '/referral', mode: 'AFFILIATES' },
  { path: '/protocol-stats' },
  { path: '/strategies', mode: 'AGENTS' },
  { path: '/strategies/:id', mode: 'AGENTS' },
  { path: '/agent', mode: 'AGENTS' },
  { path: '/agents/get-started', mode: 'AGENTS' },
  { path: '/activity' },
  { path: '/faucet', mode: 'FAUCET' }
]

const segments = (p: string) => p.split('?')[0].split('/').filter(Boolean)

const matches = (pattern: string, pathname: string): boolean => {
  const a = segments(pattern)
  const b = segments(pathname)
  return a.length === b.length && a.every((s, i) => s.startsWith(':') || s === b[i])
}

/** Mode that owns a pathname, or undefined (always-on / unknown path). */
export const modeForPath = (pathname: string): FeatureMode | undefined =>
  ROUTE_DEFS.find(r => matches(r.path, pathname))?.mode

export const isPathEnabled = (
  pathname: string,
  flags: FeatureFlags = FEATURE_FLAGS
): boolean => {
  const mode = modeForPath(pathname)
  return mode === undefined || flags[mode]
}

/** Route paths to register for these flags, in table order. */
export const enabledRoutePaths = (
  flags: FeatureFlags = FEATURE_FLAGS
): string[] =>
  ROUTE_DEFS.filter(r => !r.mode || flags[r.mode]).map(r => r.path)
