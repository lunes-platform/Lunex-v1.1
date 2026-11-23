// ── Minimal BLAKE2b-256 ────────────────────────────────────────
//
// ink! event signature topics whose encoding (0x00 prefix + label) is longer
// than 32 bytes are stored as the 32-byte BLAKE2b hash of that encoding instead
// of the text itself (see allowlist.ts). The SubQuery
// sandbox cannot rely on `@polkadot/util-crypto` (WASM / TextEncoder), so the
// label matcher uses this small, dependency-free implementation. It is only
// evaluated once per distinct label (results are cached by the caller).

const MASK64 = (BigInt(1) << BigInt(64)) - BigInt(1)

const IV: bigint[] = [
  BigInt('0x6a09e667f3bcc908'),
  BigInt('0xbb67ae8584caa73b'),
  BigInt('0x3c6ef372fe94f82b'),
  BigInt('0xa54ff53a5f1d36f1'),
  BigInt('0x510e527fade682d1'),
  BigInt('0x9b05688c2b3e6c1f'),
  BigInt('0x1f83d9abfb41bd6b'),
  BigInt('0x5be0cd19137e2179'),
]

const SIGMA: number[][] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
]

function rotr64(x: bigint, n: number): bigint {
  const s = BigInt(n)
  return ((x >> s) | (x << (BigInt(64) - s))) & MASK64
}

function mix(
  v: bigint[],
  a: number,
  b: number,
  c: number,
  d: number,
  x: bigint,
  y: bigint,
): void {
  v[a] = (v[a] + v[b] + x) & MASK64
  v[d] = rotr64(v[d] ^ v[a], 32)
  v[c] = (v[c] + v[d]) & MASK64
  v[b] = rotr64(v[b] ^ v[c], 24)
  v[a] = (v[a] + v[b] + y) & MASK64
  v[d] = rotr64(v[d] ^ v[a], 16)
  v[c] = (v[c] + v[d]) & MASK64
  v[b] = rotr64(v[b] ^ v[c], 63)
}

function compress(h: bigint[], block: Uint8Array, counter: number, last: boolean): void {
  const m: bigint[] = []
  for (let i = 0; i < 16; i++) {
    let w = BigInt(0)
    for (let j = 7; j >= 0; j--) w = (w << BigInt(8)) | BigInt(block[i * 8 + j])
    m.push(w)
  }
  const v: bigint[] = [...h, ...IV]
  v[12] ^= BigInt(counter)
  if (last) v[14] ^= MASK64
  for (let round = 0; round < 12; round++) {
    const s = SIGMA[round % 10]
    mix(v, 0, 4, 8, 12, m[s[0]], m[s[1]])
    mix(v, 1, 5, 9, 13, m[s[2]], m[s[3]])
    mix(v, 2, 6, 10, 14, m[s[4]], m[s[5]])
    mix(v, 3, 7, 11, 15, m[s[6]], m[s[7]])
    mix(v, 0, 5, 10, 15, m[s[8]], m[s[9]])
    mix(v, 1, 6, 11, 12, m[s[10]], m[s[11]])
    mix(v, 2, 7, 8, 13, m[s[12]], m[s[13]])
    mix(v, 3, 4, 9, 14, m[s[14]], m[s[15]])
  }
  for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8]
}

/** BLAKE2b with a 32-byte digest, returned as a 0x-prefixed lowercase hex string. */
export function blake2b256Hex(input: Uint8Array): string {
  const h = [...IV]
  h[0] ^= BigInt(0x01010000 | 32)

  let offset = 0
  while (input.length - offset > 128) {
    compress(h, input.subarray(offset, offset + 128), offset + 128, false)
    offset += 128
  }
  const tail = new Uint8Array(128)
  tail.set(input.subarray(offset))
  compress(h, tail, input.length, true)

  let out = '0x'
  for (let i = 0; i < 4; i++) {
    let w = h[i]
    for (let j = 0; j < 8; j++) {
      out += Number(w & BigInt(0xff)).toString(16).padStart(2, '0')
      w >>= BigInt(8)
    }
  }
  return out
}

/** ASCII-only text to bytes (event labels are plain ASCII; no TextEncoder in the sandbox). */
export function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff
  return out
}
