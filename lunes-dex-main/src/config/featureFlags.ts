/**
 * Build-time kill switches, one per product mode.
 *
 * Variable: REACT_APP_ENABLE_<MODE>. "true" / "false" always wins when set
 * (case and surrounding spaces ignored). When unset, empty or unrecognised
 * the mode is ON: a flag is an operational switch the operator sets to
 * "false" on purpose, never a hidden default.
 *
 * Swap and pools have no flag (always on).
 *
 * This module is import-free on purpose so it can be evaluated on its own in
 * tests. vite.config.ts only inlines *literal* `process.env.REACT_APP_X`
 * accesses whose variable is set, so every mode below has its own literal
 * read; an unset variable throws in a browser bundle and is caught (= unset).
 */

export const FEATURE_MODES = [
  'STAKING',
  'SPOT',
  'LISTING',
  'MARGIN',
  'ASYMMETRIC',
  'GOVERNANCE',
  'REWARDS',
  'AFFILIATES',
  /** pages copytrade + social */
  'COPYTRADE',
  /** pages agent, agents, strategies */
  'AGENTS',
  'FAUCET'
] as const

export type FeatureMode = (typeof FEATURE_MODES)[number]
export type FeatureFlags = Readonly<Record<FeatureMode, boolean>>
export type FeatureEnv = Readonly<Record<string, string | undefined>>

export const flagEnvName = (mode: FeatureMode): string =>
  `REACT_APP_ENABLE_${mode}`

/** "true"/"false" -> boolean; anything else -> undefined (unset). */
const parseFlag = (raw: string | undefined): boolean | undefined => {
  const v = (raw ?? '').trim().toLowerCase()
  if (v === 'true') return true
  if (v === 'false') return false
  return undefined
}

/** Pure: resolves every mode from an env object. Unset => on. */
export const resolveFeatureFlags = (env: FeatureEnv): FeatureFlags => {
  const flags = {} as Record<FeatureMode, boolean>
  for (const mode of FEATURE_MODES)
    flags[mode] = parseFlag(env[flagEnvName(mode)]) ?? true
  return flags
}

const read = (get: () => string | undefined): string | undefined => {
  try {
    return get()
  } catch {
    return undefined
  }
}

// One literal access per variable (see header).
const buildEnv = (): FeatureEnv => ({
  REACT_APP_ENABLE_STAKING: read(() => process.env.REACT_APP_ENABLE_STAKING),
  REACT_APP_ENABLE_SPOT: read(() => process.env.REACT_APP_ENABLE_SPOT),
  REACT_APP_ENABLE_LISTING: read(() => process.env.REACT_APP_ENABLE_LISTING),
  REACT_APP_ENABLE_MARGIN: read(() => process.env.REACT_APP_ENABLE_MARGIN),
  REACT_APP_ENABLE_ASYMMETRIC: read(
    () => process.env.REACT_APP_ENABLE_ASYMMETRIC
  ),
  REACT_APP_ENABLE_GOVERNANCE: read(
    () => process.env.REACT_APP_ENABLE_GOVERNANCE
  ),
  REACT_APP_ENABLE_REWARDS: read(() => process.env.REACT_APP_ENABLE_REWARDS),
  REACT_APP_ENABLE_AFFILIATES: read(
    () => process.env.REACT_APP_ENABLE_AFFILIATES
  ),
  REACT_APP_ENABLE_COPYTRADE: read(
    () => process.env.REACT_APP_ENABLE_COPYTRADE
  ),
  REACT_APP_ENABLE_AGENTS: read(() => process.env.REACT_APP_ENABLE_AGENTS),
  REACT_APP_ENABLE_FAUCET: read(() => process.env.REACT_APP_ENABLE_FAUCET)
})

/** The flags of this build. */
export const FEATURE_FLAGS: FeatureFlags = resolveFeatureFlags(buildEnv())

export const isModeEnabled = (
  mode: FeatureMode,
  flags: FeatureFlags = FEATURE_FLAGS
): boolean => flags[mode]
