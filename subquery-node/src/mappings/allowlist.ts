// ── Emitter allowlist ──────────────────────────────────────────
//
// Every handler is wired to the generic `contracts.ContractEmitted` filter and
// selects its events by ink! label. This module adds the emitter check: an
// event is accepted only when its label matches AND its emitting contract is
// configured for the role the handler serves:
//
//   factory | router | staking | spotSettlement | listingManager |
//   liquidityLock | copyVault        -> addresses come from configuration
//   pair                              -> learned ONLY from `PairCreated`
//                                        events of an allowlisted factory
//
// Fail closed: an unconfigured role accepts nothing. Rejections are counted
// and logged at debug level.
//
// Configuration reaches the mappings through a single string literal that
// `entrypoint.sh` substitutes in a copy of the built bundle at container start
// (mappings run in a sandbox without `process.env`). Grammar:
//
//   role=addr[,addr...][;role=addr[,addr...]...]
//
// where `addr` is a 0x-prefixed 32-byte hex public key or an SS58 address. The
// unrendered placeholder contains no `=`, which is read as "not configured".

import { SubstrateEvent } from '@subql/types'
import { Pair } from '../types'
import { ContractEmittedRaw, readContractEmitted } from './contractEvents'
import { asciiBytes, blake2b256Hex } from './blake2b'

export const ALLOWLIST_ROLES = [
  'factory',
  'router',
  'staking',
  'spotSettlement',
  'listingManager',
  'liquidityLock',
  'copyVault',
] as const

export type AllowlistRole = (typeof ALLOWLIST_ROLES)[number]
export type EmitterRole = AllowlistRole | 'pair'

/** role -> set of canonical (lowercase 0x hex public key) emitter addresses. */
export type AllowlistConfig = Record<AllowlistRole, Set<string>>

export type AcceptedEvent = ContractEmittedRaw & {
  /** Canonical emitter address (0x hex public key). */
  contractHex: string
  /** For role `pair`: the registered pair the event came from. */
  pair?: Pair
}

// Replaced at container start by entrypoint.sh (see header). Keep this the only
// occurrence of the token in the source.
const RENDERED_SPEC = '__LUNEX_ALLOWLIST_SPEC__'

// ── Address canonicalisation ───────────────────────────────────

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const HEX_ACCOUNT = /^0x[0-9a-fA-F]{64}$/

function base58Decode(text: string): number[] | undefined {
  let n = BigInt(0)
  for (const ch of text) {
    const digit = BASE58.indexOf(ch)
    if (digit < 0) return undefined
    n = n * BigInt(58) + BigInt(digit)
  }
  const bytes: number[] = []
  while (n > BigInt(0)) {
    bytes.unshift(Number(n & BigInt(0xff)))
    n >>= BigInt(8)
  }
  for (const ch of text) {
    if (ch !== '1') break
    bytes.unshift(0)
  }
  return bytes
}

function toHex(bytes: number[]): string {
  return '0x' + bytes.map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Canonical form of an account: lowercase 0x hex of the 32-byte public key.
 * Accepts that hex form or an SS58 address (any network prefix). The SS58
 * checksum is NOT verified: a mistyped configured address can only yield a key
 * that matches no contract (the role then accepts nothing), and addresses read
 * from chain events are already valid.
 */
export function canonicalAddress(input: string): string | undefined {
  const text = input.trim()
  if (HEX_ACCOUNT.test(text)) return text.toLowerCase()
  if (text.length < 46 || text.length > 48) return undefined
  const raw = base58Decode(text)
  if (!raw) return undefined
  // [prefix: 1 byte (<64) or 2 bytes (64..127)] [public key: 32] [checksum: 2]
  const first = raw[0]
  if (first < 64 && raw.length === 35) return toHex(raw.slice(1, 33))
  if (first >= 64 && first < 128 && raw.length === 36) return toHex(raw.slice(2, 34))
  return undefined
}

// ── Configuration ──────────────────────────────────────────────

export function emptyAllowlist(): AllowlistConfig {
  const config = {} as AllowlistConfig
  for (const role of ALLOWLIST_ROLES) config[role] = new Set<string>()
  return config
}

/**
 * Parse the rendered spec. A spec without `=` (the unrendered placeholder or
 * an empty string) yields an empty allowlist. Malformed content throws so a
 * broken render is loud instead of silently indexing the wrong set.
 */
export function parseAllowlistSpec(spec: string): AllowlistConfig {
  const config = emptyAllowlist()
  const text = spec.trim()
  if (!text.includes('=')) return config

  for (const entry of text.split(';')) {
    const trimmed = entry.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq < 0) throw new Error(`allowlist: malformed entry "${trimmed}"`)
    const role = trimmed.slice(0, eq).trim()
    if (!(ALLOWLIST_ROLES as readonly string[]).includes(role)) {
      throw new Error(`allowlist: unknown role "${role}"`)
    }
    for (const address of trimmed.slice(eq + 1).split(',')) {
      const value = address.trim()
      if (!value) continue
      const canonical = canonicalAddress(value)
      if (!canonical) throw new Error(`allowlist: invalid address for role "${role}": ${value}`)
      config[role as AllowlistRole].add(canonical)
    }
  }
  return config
}

export function allowlistIsEmpty(config: AllowlistConfig): boolean {
  return ALLOWLIST_ROLES.every((role) => config[role].size === 0)
}

let active: AllowlistConfig | undefined

function log(level: 'debug' | 'warn', message: string): void {
  const sink = typeof logger !== 'undefined' ? logger : undefined
  sink?.[level]?.(message)
}

export function getAllowlist(): AllowlistConfig {
  if (!active) {
    active = parseAllowlistSpec(RENDERED_SPEC)
    if (allowlistIsEmpty(active)) {
      log('warn', '[allowlist] no emitter addresses configured: every contract event will be ignored')
    }
  }
  return active
}

/** Test hook: install a spec/config, or pass undefined to re-read the rendered one. */
export function setAllowlistForTesting(config: string | AllowlistConfig | undefined): void {
  active = typeof config === 'string' ? parseAllowlistSpec(config) : config
  resetRejectionStats()
}

export function isAllowedEmitter(role: AllowlistRole, contractHex: string): boolean {
  return getAllowlist()[role].has(contractHex)
}

// ── Rejection accounting ───────────────────────────────────────

const rejections = new Map<string, number>()

export function rejectionStats(): Record<string, number> {
  return Object.fromEntries(rejections)
}

export function resetRejectionStats(): void {
  rejections.clear()
}

function reject(role: EmitterRole, raw: ContractEmittedRaw): undefined {
  const key = `${role}:${raw.label || 'unlabelled'}`
  rejections.set(key, (rejections.get(key) ?? 0) + 1)
  log('debug', `[allowlist] ignored ${raw.label} from non-allowlisted ${role} emitter ${raw.contract}`)
  return undefined
}

// ── Label matching ─────────────────────────────────────────────
//
// ink! (4.x) builds the signature topic from the SCALE encoding of an empty
// byte-slice prefix followed by the label bytes, so the encoded signature is
// `0x00 || label`. When that encoding is at most 32 bytes (labels of up to 31
// characters) the topic is the encoding right-padded with zeros to 32 bytes;
// otherwise the topic is its BLAKE2b-256 hash (labels of 32 characters or
// more). Both forms are compared as exact 32-byte values.

const expectedTopics = new Map<string, string>()

function expectedTopic(label: string): string {
  let topic = expectedTopics.get(label)
  if (!topic) {
    const encoded = new Uint8Array(label.length + 1) // leading 0x00 stays zero
    encoded.set(asciiBytes(label), 1)
    if (encoded.length > 32) {
      topic = blake2b256Hex(encoded)
    } else {
      topic = '0x'
      for (let i = 0; i < 32; i++) topic += (i < encoded.length ? encoded[i] : 0).toString(16).padStart(2, '0')
    }
    expectedTopics.set(label, topic)
  }
  return topic
}

export function labelMatches(raw: ContractEmittedRaw, labels: readonly string[]): boolean {
  const topic0 = raw.topics[0]?.toLowerCase()
  if (topic0 === undefined) return false
  for (const label of labels) {
    if (topic0 === expectedTopic(label)) return true
  }
  return false
}

// ── Guard used by every handler ────────────────────────────────

/**
 * Resolve `event` to its decoded raw parts only when (a) its ink! label is one
 * of `labels` and (b) the emitting contract is allowlisted for `role`.
 *
 * A label that does not match is the normal dispatch path (all handlers see all
 * events) and is not counted. A matching label from a non-allowlisted emitter
 * is ignored and counted/logged at debug level.
 */
export async function acceptContractEvent(
  event: SubstrateEvent,
  role: EmitterRole,
  labels: readonly string[],
): Promise<AcceptedEvent | undefined> {
  const raw = readContractEmitted(event)
  if (!raw || !labelMatches(raw, labels)) return undefined

  const contractHex = raw.contractKey ?? canonicalAddress(raw.contract)
  if (!contractHex) return reject(role, raw)

  if (role === 'pair') {
    const pair = await Pair.get(contractHex)
    if (!pair) return reject(role, raw)
    return { ...raw, contractHex, pair }
  }
  if (!isAllowedEmitter(role, contractHex)) return reject(role, raw)

  return { ...raw, contractHex }
}
