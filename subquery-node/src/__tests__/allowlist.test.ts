import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  acceptContractEvent,
  allowlistIsEmpty,
  canonicalAddress,
  getAllowlist,
  labelMatches,
  parseAllowlistSpec,
  rejectionStats,
  setAllowlistForTesting,
} from '../mappings/allowlist'
import { ContractEmittedRaw, readContractEmitted } from '../mappings/contractEvents'
import { resetStore, rowsOf } from './helpers/typesStub'
import {
  ALICE_HEX,
  ALICE_SS58,
  BOB_HEX,
  BOB_SS58,
  CHARLIE_HEX,
  CHARLIE_SS58,
  acct,
  makeContractEvent,
  pairSwapPayload,
  routerSwapPayload,
  topicFor,
} from './helpers/events'

beforeEach(() => {
  resetStore()
  setAllowlistForTesting(undefined)
})
afterEach(() => setAllowlistForTesting(undefined))

describe('canonicalAddress', () => {
  it('turns SS58 addresses into the 0x hex public key', () => {
    expect(canonicalAddress(ALICE_SS58)).toBe(ALICE_HEX)
    expect(canonicalAddress(BOB_SS58)).toBe(BOB_HEX)
    expect(canonicalAddress(CHARLIE_SS58)).toBe(CHARLIE_HEX)
  })

  it('lowercases 0x hex public keys', () => {
    expect(canonicalAddress(ALICE_HEX.toUpperCase().replace('0X', '0x'))).toBe(ALICE_HEX)
  })

  it('rejects malformed input', () => {
    expect(canonicalAddress('')).toBeUndefined()
    expect(canonicalAddress('0x1234')).toBeUndefined()
    expect(canonicalAddress(ALICE_SS58.slice(0, -2))).toBeUndefined()
    expect(canonicalAddress(ALICE_SS58.replace('G', '0'))).toBeUndefined() // '0' is not base58
    expect(canonicalAddress('not an address at all, but long enough to pass length')).toBeUndefined()
  })
})

describe('parseAllowlistSpec', () => {
  it('reads several roles and several addresses per role, mixing SS58 and hex', () => {
    const config = parseAllowlistSpec(
      `router=${ALICE_SS58};copyVault=${BOB_HEX},${CHARLIE_SS58};factory=${acct(1)}`,
    )
    expect([...config.router]).toEqual([ALICE_HEX])
    expect([...config.copyVault].sort()).toEqual([BOB_HEX, CHARLIE_HEX].sort())
    expect([...config.factory]).toEqual([acct(1)])
    expect(config.staking.size).toBe(0)
    expect(allowlistIsEmpty(config)).toBe(false)
  })

  it('treats the unrendered placeholder and an empty string as an empty allowlist', () => {
    expect(allowlistIsEmpty(parseAllowlistSpec('__LUNEX_ALLOWLIST_SPEC__'))).toBe(true)
    expect(allowlistIsEmpty(parseAllowlistSpec(''))).toBe(true)
  })

  it('fails loudly on an unknown role or an invalid address', () => {
    expect(() => parseAllowlistSpec(`wizard=${ALICE_HEX}`)).toThrow(/unknown role/)
    expect(() => parseAllowlistSpec('router=0x1234')).toThrow(/invalid address/)
  })

  it('defaults to an empty allowlist when nothing was rendered into the bundle', () => {
    expect(allowlistIsEmpty(getAllowlist())).toBe(true)
  })
})

describe('labelMatches', () => {
  it('matches short labels by their decoded text', () => {
    const raw = readContractEmitted(
      makeContractEvent({
        contract: acct(1),
        label: 'RouterContract::Swap',
        payload: new Uint8Array([2]),
      }),
    )!
    expect(labelMatches(raw, ['RouterContract::Swap'])).toBe(true)
    expect(labelMatches(raw, ['PairContract::Swap'])).toBe(false)
  })

  // The ink! signature topic is the SCALE encoding of (empty prefix, label) =
  // 0x00 || label. It is stored zero-padded when that is at most 32 bytes
  // (labels up to 31 characters) and as its BLAKE2b-256 hash otherwise.
  const rawWithTopic = (topic: string) =>
    ({ contract: acct(1), payload: new Uint8Array(), payloadHex: '0x', topics: [topic], label: '' }) as ContractEmittedRaw

  const labelOf = (length: number) => 'Boundary::' + 'x'.repeat(length - 'Boundary::'.length)

  it.each([31, 32, 33])('matches a %i-character label by the topic the chain emits for it', (length) => {
    const label = labelOf(length)
    expect(label).toHaveLength(length)
    const raw = readContractEmitted(
      makeContractEvent({ contract: acct(1), label, payload: new Uint8Array([2]) }),
    )!
    expect(labelMatches(raw, [label])).toBe(true)
    expect(labelMatches(raw, [labelOf(length + 1)])).toBe(false)
  })

  it('stores a 31-character label as zero-prefixed padded text and a 32-character one as a hash', () => {
    const plain = labelOf(31)
    const hashed = labelOf(32)
    expect(topicFor(plain)).toBe(
      '0x00' + Buffer.from(plain, 'ascii').toString('hex'),
    )
    expect(topicFor(hashed)).toMatch(/^0x[0-9a-f]{64}$/)
    expect(topicFor(hashed)).not.toContain(Buffer.from(hashed, 'ascii').toString('hex').slice(0, 20))
  })

  it('does not match a label by the unprefixed text or by the hash of the unprefixed text', () => {
    const label = 'CopyVault::CircuitBreakerTriggered'
    // blake2b-256(label) without the 0x00 prefix (what a naive matcher computes)
    const unprefixedHash = '0x4c96bc509953cccc7aeea1071f4609f9cef411dc9a6d20cfd42f7367e95c84d2'
    expect(labelMatches(rawWithTopic(unprefixedHash), [label])).toBe(false)
    const unprefixedText = '0x' + Buffer.from('StakingContract::Voted', 'ascii').toString('hex').padEnd(64, '0')
    expect(labelMatches(rawWithTopic(unprefixedText), ['StakingContract::Voted'])).toBe(false)
  })

  it('matches long labels against topics computed independently of the matcher', () => {
    // Fixed vectors: blake2AsHex(0x00 || label, 256) from @polkadot/util-crypto.
    expect(
      labelMatches(
        rawWithTopic('0xafbbe4fca0007143af570c899f4adb5c5ae0acbd1be68537460aed42574249fa'),
        ['StakingContract::ProposalCreated'],
      ),
    ).toBe(true)
    expect(
      labelMatches(
        rawWithTopic('0xf0fbbe76713bea5b77334b8e76ef944783dbf3e6e970ca712746a995ed4fbf3a'),
        ['CopyVault::CircuitBreakerTriggered'],
      ),
    ).toBe(true)
    expect(
      labelMatches(
        rawWithTopic('0xf817cadd2f65c2b79b6191b0a8d6b964f274cca38f21a95788d1bff01eafd068'),
        ['StakingContract::ProposalExecuted'],
      ),
    ).toBe(true)
    expect(
      labelMatches(
        rawWithTopic('0xf817cadd2f65c2b79b6191b0a8d6b964f274cca38f21a95788d1bff01eafd068'),
        ['StakingContract::ProposalCreated'],
      ),
    ).toBe(false)
  })

  it('matches the real labels of every handler (lengths 18 to 51)', () => {
    const labels = [
      'StakingContract::Voted',
      'StakingContract::ProposalQueued',
      'RouterContract::LiquidityRemoved',
      'LiquidityLock::LiquidityUnlocked',
      'StakingContract::ProposalCreated',
      'StakingContract::ApyRewardsFunded',
      'StakingContract::ProposalExecuted',
      'CopyVault::CircuitBreakerTriggered',
      'StakingContract::TradingRewardsFunded',
      'StakingContract::TradingRewardsDistributed',
      'StakingContract::TradingRewardsDistributionProgress',
    ]
    for (const label of labels) {
      const raw = readContractEmitted(
        makeContractEvent({ contract: acct(1), label, payload: new Uint8Array([2]) }),
      )!
      expect(labelMatches(raw, [label]), label).toBe(true)
    }
  })
})

describe('acceptContractEvent', () => {
  const swapPayload = routerSwapPayload({
    sender: acct(9),
    amountIn: BigInt(1),
    amountOut: BigInt(1),
    path: [acct(2), acct(3)],
    to: acct(9),
  })

  it('accepts a matching label from an allowlisted emitter (hex or SS58 form)', async () => {
    setAllowlistForTesting(`router=${ALICE_SS58}`)
    const viaSs58 = await acceptContractEvent(
      makeContractEvent({ contract: ALICE_SS58, label: 'RouterContract::Swap', payload: swapPayload }),
      'router',
      ['RouterContract::Swap'],
    )
    const viaHex = await acceptContractEvent(
      makeContractEvent({ contract: ALICE_HEX, label: 'RouterContract::Swap', payload: swapPayload }),
      'router',
      ['RouterContract::Swap'],
    )
    expect(viaSs58?.contractHex).toBe(ALICE_HEX)
    expect(viaHex?.contractHex).toBe(ALICE_HEX)
  })

  it('prefers the public key exposed by the codec over decoding the address string', async () => {
    setAllowlistForTesting(`router=${ALICE_HEX}`)
    const accepted = await acceptContractEvent(
      makeContractEvent({
        contract: 'address-in-an-unexpected-format',
        contractKey: ALICE_HEX,
        label: 'RouterContract::Swap',
        payload: swapPayload,
      }),
      'router',
      ['RouterContract::Swap'],
    )
    expect(accepted?.contractHex).toBe(ALICE_HEX)

    // an emitter whose identity cannot be established is rejected, not guessed
    const rejected = await acceptContractEvent(
      makeContractEvent({
        contract: 'address-in-an-unexpected-format',
        label: 'RouterContract::Swap',
        payload: swapPayload,
      }),
      'router',
      ['RouterContract::Swap'],
    )
    expect(rejected).toBeUndefined()
  })

  it('ignores and counts a matching label from a non-allowlisted emitter', async () => {
    setAllowlistForTesting(`router=${ALICE_HEX}`)
    const result = await acceptContractEvent(
      makeContractEvent({ contract: BOB_SS58, label: 'RouterContract::Swap', payload: swapPayload }),
      'router',
      ['RouterContract::Swap'],
    )
    expect(result).toBeUndefined()
    expect(rejectionStats()).toEqual({ 'router:RouterContract::Swap': 1 })
  })

  it('does not count events of other labels (normal handler dispatch)', async () => {
    setAllowlistForTesting(`router=${ALICE_HEX}`)
    const result = await acceptContractEvent(
      makeContractEvent({ contract: BOB_HEX, label: 'PairContract::Swap', payload: swapPayload }),
      'router',
      ['RouterContract::Swap'],
    )
    expect(result).toBeUndefined()
    expect(rejectionStats()).toEqual({})
  })

  it('does not let one role vouch for another', async () => {
    setAllowlistForTesting(`router=${ALICE_HEX}`)
    const result = await acceptContractEvent(
      makeContractEvent({ contract: ALICE_HEX, label: 'CopyVault::Deposited', payload: swapPayload }),
      'copyVault',
      ['CopyVault::Deposited'],
    )
    expect(result).toBeUndefined()
  })

  it('fails closed when nothing is configured', async () => {
    const result = await acceptContractEvent(
      makeContractEvent({ contract: ALICE_HEX, label: 'RouterContract::Swap', payload: swapPayload }),
      'router',
      ['RouterContract::Swap'],
    )
    expect(result).toBeUndefined()
  })

  it('accepts pair events only from registered pairs', async () => {
    setAllowlistForTesting(`factory=${ALICE_HEX}`)
    const event = makeContractEvent({
      contract: BOB_HEX,
      label: 'PairContract::Swap',
      payload: pairSwapPayload({ sender: acct(9), to: acct(9), amount0In: BigInt(1), amount1Out: BigInt(1) }),
    })
    expect(await acceptContractEvent(event, 'pair', ['PairContract::Swap'])).toBeUndefined()

    const { Pair } = await import('./helpers/typesStub')
    await Pair.create({ id: BOB_HEX, token0: acct(2), token1: acct(3) }).save()
    const accepted = await acceptContractEvent(event, 'pair', ['PairContract::Swap'])
    expect(accepted?.contractHex).toBe(BOB_HEX)
    expect(accepted?.pair?.id).toBe(BOB_HEX)
    expect(rowsOf('Pair')).toHaveLength(1)
  })
})
