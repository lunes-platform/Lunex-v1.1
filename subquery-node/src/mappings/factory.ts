import { SubstrateEvent } from '@subql/types'
import { Pair } from '../types'
import { decodePairCreated, canonicalPairSymbol, tokenKey } from './contractEvents'
import {
  ALLOWLIST_ROLES,
  acceptContractEvent,
  canonicalAddress,
  isAllowedEmitter,
} from './allowlist'

// ── Factory: PairCreated ───────────────────────────────────────
// The only source of pair addresses. A pair is registered when the allowlisted
// factory announces it; swap and liquidity events are accepted from a pair
// contract only after that. Pairs created before the configured start block are
// therefore not known, so the start block must not be later than the factory's
// first block.
export async function handlePairCreated(event: SubstrateEvent): Promise<void> {
  const { block } = event
  const blockNumber = BigInt(block.block.header.number.toString())
  const timestamp = block.timestamp ?? new Date()

  const raw = await acceptContractEvent(event, 'factory', ['FactoryContract::PairCreated'])
  if (!raw) return

  const decoded = decodePairCreated(raw.payload)
  if (!decoded) return

  const pairAddress = canonicalAddress(decoded.pair)
  if (!pairAddress) return

  // A factory cannot hand another configured contract the pair role.
  if (ALLOWLIST_ROLES.some((role) => isAllowedEmitter(role, pairAddress))) return

  // First registration wins; a repeated announcement never rewrites a pair.
  if (await Pair.get(pairAddress)) return

  const pairSymbol = canonicalPairSymbol(decoded.token0, decoded.token1)
  if (!pairSymbol) return

  await Pair.create({
    id: pairAddress,
    factoryAddress: raw.contractHex,
    token0: decoded.token0,
    token1: decoded.token1,
    tokenKey: tokenKey(decoded.token0, decoded.token1),
    pairSymbol,
    pairIndex: decoded.length,
    createdAtBlock: blockNumber,
    createdAt: timestamp,
  }).save()
}
