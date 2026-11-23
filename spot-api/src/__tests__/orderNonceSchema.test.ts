/**
 * spot-orders-4: the SpotSettlement contract keys nonces by (maker, u64).
 * A nonce that is not the canonical decimal form of a u64 can never be
 * settled or cancelled on-chain, so the order schema must refuse it.
 */
import { CreateOrderSchema } from '../utils/validation';
import { generateOrderNonce, isCanonicalOrderNonce } from '../utils/orderNonce';

const MAKER = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

const order = (nonce: unknown) => ({
  pairSymbol: 'LUNES/USDT',
  side: 'BUY',
  type: 'LIMIT',
  price: '0.1',
  amount: '10',
  nonce,
  timestamp: Date.now(),
  signature: 'sig',
  makerAddress: MAKER,
});

describe('CreateOrderSchema nonce', () => {
  it.each([
    ['leading zero', '01'],
    ['all zeros', '00'],
    ['hex-like', 'a1'],
    ['hex prefix', '0x10'],
    ['legacy agent nonce', 'agent_x_1700000000000'],
    ['empty', ''],
    ['leading space', ' 1'],
    ['trailing space', '1 '],
    ['trailing newline', '1\n'],
    ['plus sign', '+1'],
    ['negative', '-1'],
    ['fraction', '1.0'],
    ['exponent', '1e3'],
    ['21 digits', '100000000000000000000'],
    ['u64 max + 1', '18446744073709551616'],
    ['20 digits above u64', '99999999999999999999'],
  ])('rejects a %s nonce (%p)', (_label, nonce) => {
    const result = CreateOrderSchema.safeParse(order(nonce));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path[0])).toEqual([
        'nonce',
      ]);
    }
  });

  it('rejects a numeric (non-string) nonce', () => {
    expect(CreateOrderSchema.safeParse(order(1700000000000123)).success).toBe(
      false,
    );
  });

  it.each(['0', '1', '1700000000000123', '18446744073709551615'])(
    'accepts the canonical u64 nonce %s unchanged',
    (nonce) => {
      const result = CreateOrderSchema.safeParse(order(nonce));
      expect(result.success).toBe(true);
      if (result.success) expect(result.data.nonce).toBe(nonce);
    },
  );
});

describe('generateOrderNonce', () => {
  afterEach(() => jest.restoreAllMocks());

  it('produces a canonical decimal u64 nonce', () => {
    const nonce = generateOrderNonce();
    expect(isCanonicalOrderNonce(nonce)).toBe(true);
    expect(BigInt(nonce).toString()).toBe(nonce);
  });

  it('is strictly increasing within the same millisecond', () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    let previous = BigInt(generateOrderNonce());
    for (let i = 0; i < 5000; i += 1) {
      const next = BigInt(generateOrderNonce());
      expect(next > previous).toBe(true);
      previous = next;
    }
    expect(isCanonicalOrderNonce(previous.toString())).toBe(true);
  });

  it('stays increasing when the clock steps backwards', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_900_000_000_000);
    const first = BigInt(generateOrderNonce());
    now.mockReturnValue(1_700_000_000_000);
    expect(BigInt(generateOrderNonce()) > first).toBe(true);
  });
});
