/**
 * spot-settlement-7: the order nonce is the on-chain (maker, nonce: u64) key
 * of order_hashes / filled_amounts / used_nonces / cancelled_nonces. Mapping
 * it lossily (strip non-digits, keep the last 19/20 digits) lets two distinct
 * DB nonces collide on the same on-chain key, so nonceToU64 must accept only
 * a canonical decimal u64 and throw on anything else.
 */

jest.mock('../config', () => ({
  config: {
    blockchain: {
      wsUrl: 'ws://127.0.0.1:9944',
      spotContractAddress: '5G5nDqhgpwobxRK1Fhj4wcXA1Cpa9DxYreUCJsCTNV3MMBjt',
      spotContractMetadataPath: '/tmp/spot.json',
      relayerSeed: '//SpotRelayer',
      nativeTokenAddress: null,
    },
  },
}));

jest.mock('../utils/logger', () => ({
  log: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

import { nonceToU64, settlementService } from '../services/settlementService';

describe('nonceToU64 (canonical decimal u64 only)', () => {
  it.each([
    ['0', 0n],
    ['1', 1n],
    ['1700000000001', 1700000000001n],
    ['1700000000000123', 1700000000000123n],
    ['18446744073709551615', 18446744073709551615n],
  ])('accepts canonical %s', (nonce, expected) => {
    expect(nonceToU64(nonce)).toBe(expected);
  });

  it.each([
    'a1',
    'b1',
    'nonce-1',
    '1.0',
    '-1',
    '+1',
    ' 1',
    '1 ',
    '01',
    '00',
    '',
    '0x10',
    '1e3',
    '１',
    '18446744073709551616',
    '99999999999999999999',
    '100000000000000000000',
    '123456789012345678901',
  ])('throws on non-canonical %p instead of mapping it', (nonce) => {
    expect(() => nonceToU64(nonce)).toThrow(/nonce/i);
  });

  it('two distinct DB nonces can no longer map to the same on-chain u64', () => {
    expect(() => nonceToU64('a1')).toThrow();
    expect(() => nonceToU64('b1')).toThrow();
  });
});

describe('settlementService nonce reads use the strict mapping', () => {
  const svc = settlementService as any;
  let query: jest.Mock;

  beforeEach(() => {
    query = jest.fn(async () => ({
      result: { isErr: false },
      output: { toJSON: () => ({ ok: false }), toString: () => 'false' },
    }));
    const createType = jest.fn((type: string, value: unknown) => ({
      __type: type,
      value,
    }));
    svc.api = { registry: { createType }, createType };
    svc.contract = {
      query: { is_nonce_used: query, is_nonce_cancelled: query },
      tx: {},
    };
    svc.relayer = { address: 'relayer' };
    svc.isNonceUsedMethodKey = 'is_nonce_used';
    svc.isNonceCancelledMethodKey = 'is_nonce_cancelled';
    jest.spyOn(svc, 'ensureReady').mockResolvedValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    svc.api = null;
    svc.contract = null;
    svc.relayer = null;
  });

  it('isNonceUsed / isNonceCancelled pass the exact canonical value', async () => {
    await settlementService.isNonceUsed('maker', '1700000000001');
    await settlementService.isNonceCancelled('maker', '1700000000001');
    expect(query.mock.calls.map((c) => c[3])).toEqual([
      '1700000000001',
      '1700000000001',
    ]);
  });

  it('isNonceUsed / isNonceCancelled reject a non-canonical nonce without querying', async () => {
    await expect(settlementService.isNonceUsed('maker', 'a1')).rejects.toThrow(
      /nonce/i,
    );
    await expect(
      settlementService.isNonceCancelled('maker', 'b1'),
    ).rejects.toThrow(/nonce/i);
    expect(query).not.toHaveBeenCalled();
  });
});
