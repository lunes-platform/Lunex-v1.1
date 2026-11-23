import { describe, expect, it } from 'vitest'
import { asciiBytes, blake2b256Hex } from '../mappings/blake2b'

describe('blake2b256Hex', () => {
  it('matches the published BLAKE2b-256 vector for the empty input', () => {
    expect(blake2b256Hex(new Uint8Array(0))).toBe(
      '0x0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8',
    )
  })

  it('matches the published BLAKE2b-256 vector for "abc"', () => {
    expect(blake2b256Hex(asciiBytes('abc'))).toBe(
      '0xbddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319',
    )
  })

  // Expected values below were produced with @polkadot/util-crypto blake2AsHex(x, 256).
  const pattern = (len: number) => new Uint8Array(len).map((_, i) => (i * 7 + 3) & 0xff)

  it('handles an input of exactly one block (128 bytes)', () => {
    expect(blake2b256Hex(pattern(128))).toBe(
      '0xf0501d06597880592bc49234eef100ec1ff349058d0e9d9b753504e24af86dd6',
    )
  })

  it('handles an input spanning several blocks (300 bytes)', () => {
    expect(blake2b256Hex(pattern(300))).toBe(
      '0x3f712d8870a79a34ed4aed7b4e82123cea195af956e7ebef11d8a9d2f644734e',
    )
  })

  it('hashes plain label text (no prefix)', () => {
    expect(blake2b256Hex(asciiBytes('CopyVault::CircuitBreakerTriggered'))).toBe(
      '0x4c96bc509953cccc7aeea1071f4609f9cef411dc9a6d20cfd42f7367e95c84d2',
    )
  })

  it('hashes the zero-prefixed encoding ink! uses for a long event signature', () => {
    // blake2AsHex(0x00 || 'CopyVault::CircuitBreakerTriggered', 256) from @polkadot/util-crypto
    const encoded = new Uint8Array([0, ...asciiBytes('CopyVault::CircuitBreakerTriggered')])
    expect(blake2b256Hex(encoded)).toBe(
      '0xf0fbbe76713bea5b77334b8e76ef944783dbf3e6e970ca712746a995ed4fbf3a',
    )
  })
})
