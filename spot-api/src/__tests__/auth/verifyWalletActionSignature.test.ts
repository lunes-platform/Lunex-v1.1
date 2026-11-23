jest.mock('@polkadot/util-crypto', () => ({
  // Real SS58 codec: auth canonicalizes addresses (M-09).
  ...jest.requireActual('@polkadot/util-crypto'),
  cryptoWaitReady: jest.fn().mockResolvedValue(undefined),
  signatureVerify: jest.fn(),
}));

jest.mock('../../utils/redis', () => {
  const store = new Map<string, string>();

  const mockRedis = {
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }),
    _clear: () => store.clear(),
  };

  return {
    getRedis: jest.fn(() => mockRedis),
    disconnectRedis: jest.fn(async () => undefined),
    __mockRedis: mockRedis,
  };
});

jest.mock('../../services/walletRiskService', () => ({
  walletRiskService: {
    assertWalletCanAct: jest.fn().mockResolvedValue(undefined),
  },
}));

import { signatureVerify } from '@polkadot/util-crypto';
import {
  getSignedAuthInput,
  verifyWalletActionSignature,
} from '../../middleware/auth';
import * as redisModule from '../../utils/redis';
import { config } from '../../config';
import { ApiError } from '../../middleware/errors';
import { walletRiskService } from '../../services/walletRiskService';

const signatureVerifyMock = signatureVerify as jest.MockedFunction<
  typeof signatureVerify
>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockRedis = (redisModule as any).__mockRedis as {
  set: jest.Mock;
  _clear: () => void;
};
const walletRiskServiceMock = walletRiskService as jest.Mocked<
  typeof walletRiskService
>;

describe('verifyWalletActionSignature security', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRedis._clear();
    walletRiskServiceMock.assertWalletCanAct.mockResolvedValue(undefined);
  });

  it('rejects invalid signatures', async () => {
    signatureVerifyMock.mockReturnValue({ isValid: false } as ReturnType<
      typeof signatureVerify
    >);

    const result = await verifyWalletActionSignature({
      action: 'copytrade.deposit',
      address: '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty',
      nonce: 'nonce-invalid-signature',
      timestamp: Date.now(),
      signature: 'bad-signature',
      fields: {
        leaderId: 'leader-1',
        token: 'USDT',
        amount: '100',
      },
    });

    expect(result).toEqual({ ok: false, error: 'Invalid signature' });
  });

  it('rejects expired signatures before verification', async () => {
    signatureVerifyMock.mockReturnValue({ isValid: true } as ReturnType<
      typeof signatureVerify
    >);

    const result = await verifyWalletActionSignature({
      action: 'social.follow-leader',
      address: '5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y',
      nonce: 'nonce-expired-signature',
      timestamp: Date.now() - 10 * 60 * 1000,
      signature: 'signed-payload',
      fields: {
        leaderId: 'leader-1',
      },
    });

    expect(result).toEqual({ ok: false, error: 'Expired signature' });
    expect(signatureVerifyMock).not.toHaveBeenCalled();
  });

  it('rejects replayed signed actions with the same action, address, and nonce', async () => {
    signatureVerifyMock.mockReturnValue({ isValid: true } as ReturnType<
      typeof signatureVerify
    >);

    const input = {
      action: 'copytrade.withdraw',
      address: '5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy',
      nonce: 'nonce-replay-same-action',
      timestamp: Date.now(),
      signature: 'signed-payload',
      fields: {
        leaderId: 'leader-1',
        shares: '50',
      },
    };

    const first = await verifyWalletActionSignature(input);
    const second = await verifyWalletActionSignature(input);

    expect(first.ok).toBe(true);
    expect(second).toEqual({
      ok: false,
      error: 'Signature nonce already used',
    });
    expect(signatureVerifyMock).toHaveBeenCalledTimes(1);
  });

  it('rejects banned wallets after signature validation and before nonce consumption', async () => {
    signatureVerifyMock.mockReturnValue({ isValid: true } as ReturnType<
      typeof signatureVerify
    >);
    walletRiskServiceMock.assertWalletCanAct.mockRejectedValueOnce(
      new Error('Wallet is banned: market abuse'),
    );

    const result = await verifyWalletActionSignature({
      action: 'margin.deposit',
      address: '5HGjWAeFDfFCWPsjFQdVV2Msvz2XtMktvgocEZcCj68kUMaw',
      nonce: 'nonce-banned-wallet',
      timestamp: Date.now(),
      signature: 'signed-payload',
      fields: {
        amount: '100',
      },
    });

    expect(result).toEqual({
      ok: false,
      error: 'Wallet is banned: market abuse',
    });
    expect(mockRedis.set).not.toHaveBeenCalled();
  });
});

describe('getSignedAuthInput', () => {
  function requestWith(input: {
    headers?: Record<string, string | undefined>;
    query?: Record<string, unknown>;
    body?: Record<string, unknown>;
  }) {
    return {
      get: (name: string) => input.headers?.[name.toLowerCase()],
      query: input.query,
      body: input.body,
    };
  }

  it('reads signed auth from headers', () => {
    const auth = getSignedAuthInput(
      requestWith({
        headers: {
          'x-lunex-nonce': 'nonce-from-header',
          'x-lunex-timestamp': '1710000000000',
          'x-lunex-signature': 'signature-from-header',
        },
      }),
    );

    expect(auth).toEqual({
      nonce: 'nonce-from-header',
      timestamp: '1710000000000',
      signature: 'signature-from-header',
    });
  });

  it('lets headers override legacy query values', () => {
    const auth = getSignedAuthInput(
      requestWith({
        headers: {
          'x-lunex-nonce': 'nonce-from-header',
          'x-lunex-timestamp': '1710000000000',
          'x-lunex-signature': 'signature-from-header',
        },
        query: {
          nonce: 'legacy-query-nonce',
          timestamp: '1700000000000',
          signature: 'legacy-query-signature',
        },
      }),
    );

    expect(auth).toEqual({
      nonce: 'nonce-from-header',
      timestamp: '1710000000000',
      signature: 'signature-from-header',
    });
  });

  describe('proof carried in the URL', () => {
    const urlProof = {
      nonce: 'query-nonce-12345',
      timestamp: '1710000000000',
      signature: 'query-signature-value',
    };
    const headerProof = {
      'x-lunex-nonce': 'nonce-from-header',
      'x-lunex-timestamp': '1710000000000',
      'x-lunex-signature': 'signature-from-header',
    };

    afterEach(() => {
      config.signing.allowQuerySignedReads = false;
    });

    it('is off by default', () => {
      expect(config.signing.allowQuerySignedReads).toBe(false);
    });

    it('refuses a proof that arrives only in the query string', () => {
      let thrown: unknown;
      try {
        getSignedAuthInput(requestWith({ query: urlProof }));
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(ApiError);
      const apiErr = thrown as ApiError;
      expect(apiErr.statusCode).toBe(400);
      expect(apiErr.code).toBe('SIGNED_PROOF_IN_URL');
      expect(apiErr.message).toMatch(/X-Lunex-/);
      expect(JSON.stringify(apiErr.toJSON())).not.toContain(
        urlProof.signature,
      );
      expect(JSON.stringify(apiErr.toJSON())).not.toContain(urlProof.nonce);
    });

    it('does not touch the nonce store when it refuses', () => {
      mockRedis.set.mockClear();
      expect(() =>
        getSignedAuthInput(requestWith({ query: urlProof })),
      ).toThrow();
      expect(mockRedis.set).not.toHaveBeenCalled();
    });

    it('accepts the same proof in the headers', () => {
      expect(
        getSignedAuthInput(requestWith({ headers: headerProof })),
      ).toEqual({
        nonce: 'nonce-from-header',
        timestamp: '1710000000000',
        signature: 'signature-from-header',
      });
    });

    it('lets the headers win and ignores the query when both are present', () => {
      expect(
        getSignedAuthInput(
          requestWith({
            headers: headerProof,
            query: { ...urlProof, signature: 'different-query-signature' },
          }),
        ),
      ).toEqual({
        nonce: 'nonce-from-header',
        timestamp: '1710000000000',
        signature: 'signature-from-header',
      });
    });

    it('refuses a mixed proof where the signature only comes from the query', () => {
      expect(() =>
        getSignedAuthInput(
          requestWith({
            headers: {
              'x-lunex-nonce': 'nonce-from-header',
              'x-lunex-timestamp': '1710000000000',
            },
            query: { signature: urlProof.signature },
          }),
        ),
      ).toThrow(ApiError);
    });

    it('refuses a timestamp that only comes from the query when the other proof parts are in the headers', () => {
      expect(() =>
        getSignedAuthInput(
          requestWith({
            headers: {
              'x-lunex-nonce': 'nonce-from-header',
              'x-lunex-signature': 'signature-from-header',
            },
            query: { timestamp: urlProof.timestamp },
          }),
        ),
      ).toThrow(
        expect.objectContaining({ code: 'SIGNED_PROOF_IN_URL', statusCode: 400 }),
      );
    });

    it('refuses a repeated query value (array) for the nonce', () => {
      expect(() =>
        getSignedAuthInput(
          requestWith({ query: { nonce: ['a', 'b'], signature: ['c', 'd'] } }),
        ),
      ).toThrow(expect.objectContaining({ code: 'SIGNED_PROOF_IN_URL' }));
    });

    it('refuses an empty query value for the signature', () => {
      expect(() =>
        getSignedAuthInput(requestWith({ query: { signature: '' } })),
      ).toThrow(expect.objectContaining({ code: 'SIGNED_PROOF_IN_URL' }));
    });

    it('keeps an empty header authoritative over a filled query', () => {
      expect(
        getSignedAuthInput(
          requestWith({
            headers: { ...headerProof, 'x-lunex-signature': '' },
            query: { signature: urlProof.signature },
          }),
        ),
      ).toEqual({
        nonce: 'nonce-from-header',
        timestamp: '1710000000000',
        signature: '',
      });
    });

    it('ignores a query without nonce or signature', () => {
      expect(
        getSignedAuthInput(requestWith({ query: { timestamp: '1', limit: '5' } })),
      ).toEqual({
        nonce: undefined,
        timestamp: '1',
        signature: undefined,
      });
    });

    it('keeps reading the body for mutations that sign in the body', () => {
      expect(
        getSignedAuthInput(requestWith({ body: urlProof }), 'body'),
      ).toEqual(urlProof);
    });

    it('restores the previous behavior when ALLOW_QUERY_SIGNED_READS is on', () => {
      config.signing.allowQuerySignedReads = true;
      expect(getSignedAuthInput(requestWith({ query: urlProof }))).toEqual(
        urlProof,
      );
    });
  });
});
