/**
 * critic-2 (settlementService side):
 *  - a failed initialize() must not be cached forever: ensureReady() retries
 *    after a short backoff, and a failed attempt releases its WS provider;
 *  - settleTrades() flags failures that are NOT attributable to the trade
 *    (service unavailable, RPC/transport errors before broadcast) as
 *    `infrastructureFailure`, so the caller does not burn the per-trade
 *    retry budget on them. Trade-attributable failures are not flagged.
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
    settlement: { attestorSeed: '' },
  },
}));

jest.mock('../utils/logger', () => ({
  log: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

jest.mock('../utils/txWithTimeout', () => ({
  withTxTimeout: (_label: string, p: Promise<unknown>) => p,
}));

const mockReadFile = jest.fn();
jest.mock('fs/promises', () => ({
  ...jest.requireActual('fs/promises'),
  readFile: (...args: unknown[]) => mockReadFile(...args),
}));

const mockProviderDisconnect = jest.fn(async () => undefined);
const mockApiCreate = jest.fn();
jest.mock('@polkadot/api', () => ({
  ...jest.requireActual('@polkadot/api'),
  WsProvider: jest.fn().mockImplementation(() => ({
    disconnect: mockProviderDisconnect,
  })),
  ApiPromise: { create: (...args: unknown[]) => mockApiCreate(...args) },
  Keyring: jest.fn().mockImplementation(() => ({
    addFromUri: () => ({ address: 'relayer' }),
  })),
}));

const mockContractShape: { tx: string[]; query: string[] } = {
  tx: [],
  query: [],
};
jest.mock('@polkadot/api-contract', () => ({
  ContractPromise: jest.fn().mockImplementation(() => ({
    tx: Object.fromEntries(mockContractShape.tx.map((k) => [k, jest.fn()])),
    query: Object.fromEntries(
      mockContractShape.query.map((k) => [k, jest.fn()]),
    ),
  })),
}));

jest.mock('@polkadot/util-crypto', () => ({
  ...jest.requireActual('@polkadot/util-crypto'),
  cryptoWaitReady: jest.fn(async () => true),
}));

import {
  settlementService,
  SETTLEMENT_INIT_RETRY_BACKOFF_MS,
} from '../services/settlementService';

const ALL_METHODS = {
  tx: ['settleTrade', 'cancelOrderFor'],
  query: [
    'settleTrade',
    'getBalance',
    'isNonceUsed',
    'isNonceCancelled',
    'cancelOrderFor',
  ],
};

describe('settlementService.ensureReady init retry', () => {
  const svc = settlementService as any;
  const previousEnabled = process.env.SETTLEMENT_ENABLED;
  let now: number;

  beforeEach(() => {
    process.env.SETTLEMENT_ENABLED = 'true';
    svc.initPromise = null;
    svc.initRetryNotBefore = 0;
    svc.api = null;
    svc.contract = null;
    svc.relayer = null;
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockReadFile.mockReset();
    mockApiCreate.mockReset();
    mockProviderDisconnect.mockClear();
    mockApiCreate.mockResolvedValue({
      isReady: Promise.resolve(),
      registry: {},
    });
    mockContractShape.tx = ALL_METHODS.tx;
    mockContractShape.query = ALL_METHODS.query;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env.SETTLEMENT_ENABLED = previousEnabled;
    svc.initPromise = null;
    svc.api = null;
    svc.contract = null;
    svc.relayer = null;
  });

  it('retries initialization after a failure instead of caching false forever', async () => {
    mockReadFile.mockRejectedValueOnce(new Error('ENOENT: abis/Spot.json'));
    await expect(settlementService.ensureReady()).resolves.toBe(false);

    // Within the backoff window it fails fast without re-initializing.
    mockReadFile.mockResolvedValue('{}');
    await expect(settlementService.ensureReady()).resolves.toBe(false);
    expect(mockReadFile).toHaveBeenCalledTimes(1);

    // Once the backoff elapses the next use re-initializes and recovers.
    now += SETTLEMENT_INIT_RETRY_BACKOFF_MS;
    await expect(settlementService.ensureReady()).resolves.toBe(true);
    expect(mockReadFile).toHaveBeenCalledTimes(2);

    // A successful init is cached.
    await expect(settlementService.ensureReady()).resolves.toBe(true);
    expect(mockReadFile).toHaveBeenCalledTimes(2);
  });

  it('concurrent callers share one in-flight initialization', async () => {
    mockReadFile.mockResolvedValue('{}');
    const results = await Promise.all([
      settlementService.ensureReady(),
      settlementService.ensureReady(),
      settlementService.ensureReady(),
    ]);
    expect(results).toEqual([true, true, true]);
    expect(mockReadFile).toHaveBeenCalledTimes(1);
  });

  it('a failed attempt releases its WS provider so retries do not leak connections', async () => {
    mockReadFile.mockResolvedValue('{}');
    mockContractShape.tx = [];
    mockContractShape.query = [];

    await expect(settlementService.ensureReady()).resolves.toBe(false);
    expect(mockProviderDisconnect).toHaveBeenCalledTimes(1);

    mockApiCreate.mockRejectedValueOnce(new Error('RPC unreachable'));
    now += SETTLEMENT_INIT_RETRY_BACKOFF_MS;
    await expect(settlementService.ensureReady()).resolves.toBe(false);
    expect(mockProviderDisconnect).toHaveBeenCalledTimes(2);
  });
});

function buildInput(tradeId: string) {
  const order = (addr: string, side: string) => ({
    makerAddress: addr,
    side,
    type: 'LIMIT',
    price: '1',
    amount: '1',
    filledAmount: '0',
    nonce: '1700000000001',
    signature: '0x' + 'ab'.repeat(64),
    signatureTimestamp: new Date(),
    expiresAt: null,
  });
  return {
    tradeId,
    pair: {
      symbol: 'LUNES/USDT',
      baseToken: 'base',
      quoteToken: 'quote',
      isNativeBase: false,
      isNativeQuote: false,
      baseDecimals: 8,
      quoteDecimals: 6,
    },
    makerOrder: order('maker', 'SELL'),
    takerOrder: order('taker', 'BUY'),
    fillAmount: '1',
    fillPrice: '1',
  };
}

describe('settlementService.settleTrades infrastructure classification', () => {
  const svc = settlementService as any;
  let sent: boolean;
  let dryRun: jest.Mock;
  let emission: Record<string, unknown>;

  beforeEach(() => {
    sent = false;
    emission = { status: { isFinalized: true } };
    const createType = jest.fn((type: string, value: unknown) => ({
      __type: type,
      value,
    }));
    svc.api = {
      registry: { createType },
      createType,
      rpc: {
        system: {
          accountNextIndex: jest.fn(async () => ({ toString: () => '7' })),
        },
        chain: {
          getFinalizedHead: jest.fn(async () => ({ toHex: () => '0xfin' })),
          getHeader: jest.fn(async () => ({
            number: { toNumber: () => 10 },
          })),
        },
      },
    };
    const extrinsic: any = {
      hash: { toHex: () => '0xsigned' },
      signAsync: jest.fn(async () => extrinsic),
      send: jest.fn((cb: (r: unknown) => void) => {
        sent = true;
        setTimeout(() => cb(emission), 1);
        return Promise.resolve(() => undefined);
      }),
    };
    dryRun = jest.fn(async () => ({
      gasRequired: {
        refTime: { toBigInt: () => 1n },
        proofSize: { toBigInt: () => 1n },
      },
      result: { isErr: false },
    }));
    svc.contract = {
      query: { settle_trade: dryRun },
      tx: { settle_trade: jest.fn(() => extrinsic) },
    };
    svc.relayer = { address: 'relayer' };
    svc.settleMethodKey = 'settle_trade';
    svc.nextRelayerNonce = null;
    svc.nonceLock = Promise.resolve();
    jest.spyOn(svc, 'ensureReady').mockResolvedValue(true);
    jest
      .spyOn(svc, 'assertSettlementInputTrusted')
      .mockResolvedValue(undefined);
    jest.spyOn(svc, 'isFillSettled').mockResolvedValue(null);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    svc.api = null;
    svc.contract = null;
    svc.relayer = null;
  });

  it('service unavailable (init failed / node down) is an infrastructure failure', async () => {
    svc.ensureReady.mockResolvedValue(false);
    const [result] = await settlementService.settleTrades([buildInput('t1')]);
    expect(result).toEqual(
      expect.objectContaining({
        status: 'FAILED',
        infrastructureFailure: true,
      }),
    );
  });

  it('dry-run RPC error (node unreachable) is an infrastructure failure, nothing sent', async () => {
    dryRun.mockRejectedValueOnce(new Error('WebSocket is not connected'));
    const [result] = await settlementService.settleTrades([buildInput('t1')]);
    expect(result.status).toBe('FAILED');
    expect(result.infrastructureFailure).toBe(true);
    expect(sent).toBe(false);
  });

  it('relayer nonce RPC error before broadcast is an infrastructure failure', async () => {
    svc.api.rpc.system.accountNextIndex.mockRejectedValueOnce(
      new Error('RPC timeout'),
    );
    const [result] = await settlementService.settleTrades([buildInput('t1')]);
    expect(result.status).toBe('FAILED');
    expect(result.infrastructureFailure).toBe(true);
    expect(sent).toBe(false);
  });

  it('finalized-head RPC error before broadcast is an infrastructure failure', async () => {
    svc.api.rpc.chain.getFinalizedHead.mockRejectedValueOnce(
      new Error('RPC disconnected'),
    );
    const [result] = await settlementService.settleTrades([buildInput('t1')]);
    expect(result.status).toBe('FAILED');
    expect(result.infrastructureFailure).toBe(true);
    expect(sent).toBe(false);
  });

  it('a contract Err in the dry-run is attributable to the trade', async () => {
    dryRun.mockResolvedValueOnce({
      gasRequired: {
        refTime: { toBigInt: () => 1n },
        proofSize: { toBigInt: () => 1n },
      },
      result: { isErr: false },
      output: { toJSON: () => ({ ok: { err: 'InsufficientBalance' } }) },
    });
    const [result] = await settlementService.settleTrades([buildInput('t1')]);
    expect(result.status).toBe('FAILED');
    expect(result.infrastructureFailure).toBeFalsy();
  });

  it('an untrusted order signature is attributable to the trade', async () => {
    svc.assertSettlementInputTrusted.mockRejectedValueOnce(
      new Error('Invalid order signature for maker'),
    );
    const [result] = await settlementService.settleTrades([buildInput('t1')]);
    expect(result.status).toBe('FAILED');
    expect(result.infrastructureFailure).toBeFalsy();
  });

  it('a finalized dispatch error is attributable to the trade', async () => {
    emission = {
      status: { isFinalized: true },
      dispatchError: { toString: () => 'Module(ContractReverted)' },
    };
    const [result] = await settlementService.settleTrades([buildInput('t1')]);
    expect(result.status).toBe('FAILED');
    expect(result.infrastructureFailure).toBeFalsy();
  });
});
