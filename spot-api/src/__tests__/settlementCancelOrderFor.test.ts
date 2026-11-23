/**
 * cancel_order_for submission safety (spot-settlement-12 / spot-orders-X1):
 *
 *  - a contract-level Err in the dry-run is never broadcast;
 *  - Err(OrderAlreadyCancelled) confirmed by is_nonce_cancelled at the
 *    FINALIZED head is an idempotent success (ALREADY_CANCELLED);
 *  - Err(OrderAlreadyFilled) confirmed by is_nonce_used at the finalized head
 *    is a typed 409 conflict;
 *  - the extrinsic carries an explicit mortal era anchored on the finalized
 *    head, and success/failure is only decided on finalized status;
 *  - a finalized revert whose nonce IS cancelled at the finalized head (an
 *    earlier copy landed first) is ALREADY_CANCELLED;
 *  - a timeout after broadcast is reported as an ambiguous outcome carrying
 *    the submission, never as a plain failure.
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

// Short, deterministic timeout so "never finalizes" resolves quickly.
jest.mock('../utils/txWithTimeout', () => {
  class TxTimeoutError extends Error {}
  return {
    TxTimeoutError,
    DEFAULT_TX_TIMEOUT_MS: 60_000,
    withTxTimeout: (label: string, p: Promise<unknown>) =>
      Promise.race([
        p,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new TxTimeoutError(`${label} timed out`)),
            30,
          ),
        ),
      ]),
  };
});

import {
  settlementService,
  SETTLEMENT_TX_MORTALITY_BLOCKS,
  OrderAlreadyFilledOnChainError,
  CancelOutcomeUnknownError,
} from '../services/settlementService';
import { ApiError } from '../middleware/errors';

type Status = Record<string, boolean>;
type Emission = { status: Status; dispatchError?: { toString(): string } };

const FINALIZED_NUMBER = 500;
const FIN_HASH = { toHex: () => '0xfinal' };
const NONCE = '1700000000001';

function contractOutput(json: unknown) {
  return { toJSON: () => json, toString: () => JSON.stringify(json) };
}

describe('settlementService.cancelOrderFor', () => {
  const svc = settlementService as any;
  let events: string[];
  let emissions: Emission[] | 'never';
  let signOptions: any;
  let dryRunOutput: unknown;
  let finalizedFlags: Record<string, boolean>;
  let finalizedReads: string[];

  beforeEach(() => {
    events = [];
    emissions = [{ status: { isInBlock: true, isFinalized: true } }];
    signOptions = null;
    dryRunOutput = contractOutput({ ok: { ok: null } });
    finalizedFlags = { is_nonce_cancelled: false, is_nonce_used: false };
    finalizedReads = [];

    const createType = jest.fn((type: string, value: any) => ({
      __type: type,
      value,
    }));
    const contractsApiCall = jest.fn(
      async (
        _origin: unknown,
        _dest: unknown,
        _value: unknown,
        _gas: unknown,
        _deposit: unknown,
        data: { label: string },
      ) => ({
        result: {
          isOk: true,
          asOk: {
            flags: { isRevert: false },
            data: { toU8a: () => data },
          },
        },
      }),
    );
    svc.api = {
      registry: { createType },
      createType,
      at: jest.fn(async (hash: unknown) => {
        events.push(hash === FIN_HASH ? 'at-finalized' : 'at-other');
        return { call: { contractsApi: { call: contractsApiCall } } };
      }),
      rpc: {
        system: {
          accountNextIndex: jest.fn(async () => ({ toString: () => '7' })),
        },
        chain: {
          getFinalizedHead: jest.fn(async () => FIN_HASH),
          getHeader: jest.fn(async () => ({
            number: { toNumber: () => FINALIZED_NUMBER },
          })),
        },
      },
    };

    const send = (cb: (r: any) => void) => {
      events.push('send');
      if (emissions !== 'never') {
        const list = emissions;
        // Microtask, not a timer: on a stalled event loop a timer could fire
        // after the (mocked, 30 ms) tx timeout and flake the test.
        queueMicrotask(() => {
          for (const e of list) {
            cb({ ...e, txHash: { toHex: () => '0xcancelhash' } });
          }
        });
      }
      return Promise.resolve(() => undefined);
    };
    const extrinsic: any = {
      hash: { toHex: () => '0xcancelhash' },
      signAsync: jest.fn(async (_signer: unknown, opts: unknown) => {
        events.push('sign');
        signOptions = opts;
        return extrinsic;
      }),
      send: jest.fn(send),
      // Legacy path (signAndSend) recorded the same way so a broadcast is
      // observable whichever API the implementation uses.
      signAndSend: jest.fn((_signer: unknown, opts: unknown, cb: any) => {
        signOptions = opts;
        return send(cb);
      }),
    };

    const message = (identifier: string) => ({
      identifier,
      returnType: { lookupName: 'MessageResultBool', type: 'Result<bool>' },
      toU8a: jest.fn(() => ({ label: identifier })),
    });
    svc.contract = {
      address: { toString: () => 'spot-contract' },
      abi: {
        messages: [message('is_nonce_cancelled'), message('is_nonce_used')],
        registry: {
          createTypeUnsafe: jest.fn((_type: string, [data]: any[]) => {
            finalizedReads.push(data.label);
            return contractOutput({ ok: finalizedFlags[data.label] });
          }),
        },
      },
      query: {
        cancel_order_for: jest.fn(async () => ({
          gasRequired: {
            refTime: { toBigInt: () => 1n },
            proofSize: { toBigInt: () => 1n },
          },
          result: { isErr: false },
          output: dryRunOutput,
        })),
      },
      tx: { cancel_order_for: jest.fn(() => extrinsic) },
    };
    svc.relayer = { address: 'relayer' };
    svc.cancelOrderForMethodKey = 'cancel_order_for';
    svc.nextRelayerNonce = null;
    svc.nonceLock = Promise.resolve();
    jest.spyOn(svc, 'ensureReady').mockResolvedValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    svc.api = null;
    svc.contract = null;
    svc.relayer = null;
  });

  function setDryRun(json: unknown) {
    dryRunOutput = contractOutput(json);
  }

  it('fresh cancel: mortal era on the finalized head, resolves CANCELLED only at finality', async () => {
    const result = await settlementService.cancelOrderFor('maker', NONCE);

    expect(result).toEqual({ status: 'CANCELLED', txHash: '0xcancelhash' });
    expect(events).toEqual(['sign', 'send']);
    expect(signOptions).toEqual(
      expect.objectContaining({
        nonce: 7n,
        blockHash: FIN_HASH,
        era: expect.objectContaining({
          __type: 'ExtrinsicEra',
          value: {
            current: FINALIZED_NUMBER,
            period: SETTLEMENT_TX_MORTALITY_BLOCKS,
          },
        }),
      }),
    );
  });

  it('dry-run Err(OrderAlreadyCancelled) + finalized is_nonce_cancelled -> ALREADY_CANCELLED, nothing broadcast', async () => {
    setDryRun({ ok: { err: 'OrderAlreadyCancelled' } });
    finalizedFlags.is_nonce_cancelled = true;

    const result = await settlementService.cancelOrderFor('maker', NONCE);

    expect(result).toEqual({ status: 'ALREADY_CANCELLED' });
    expect(events).not.toContain('send');
    expect(events).toContain('at-finalized');
    expect(finalizedReads).toContain('is_nonce_cancelled');
    // No relayer nonce was reserved for a call that was never sent.
    expect(svc.nextRelayerNonce).toBeNull();
  });

  it('dry-run Err(OrderAlreadyCancelled) not yet finalized -> rejects (retry later), nothing broadcast', async () => {
    setDryRun({ ok: { err: 'OrderAlreadyCancelled' } });
    finalizedFlags.is_nonce_cancelled = false;

    await expect(
      settlementService.cancelOrderFor('maker', NONCE),
    ).rejects.toThrow('OrderAlreadyCancelled');
    expect(events).not.toContain('send');
  });

  it('dry-run Err(OrderAlreadyFilled) + finalized is_nonce_used -> typed 409 conflict, nothing broadcast', async () => {
    setDryRun({ ok: { err: 'OrderAlreadyFilled' } });
    finalizedFlags.is_nonce_used = true;

    const error = await settlementService
      .cancelOrderFor('maker', NONCE)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(OrderAlreadyFilledOnChainError);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).statusCode).toBe(409);
    expect(events).not.toContain('send');
  });

  it('any other contract Err in the dry-run -> rejects without broadcasting', async () => {
    setDryRun({ ok: { err: 'NotRelayer' } });

    await expect(
      settlementService.cancelOrderFor('maker', NONCE),
    ).rejects.toThrow('NotRelayer');
    expect(events).not.toContain('send');
  });

  it('a dispatch error in a non-finalized block is not final', async () => {
    emissions = [
      {
        status: { isInBlock: true, isFinalized: false },
        dispatchError: { toString: () => 'Module(ContractReverted)' },
      },
      { status: { isInBlock: false, isFinalized: true } },
    ];

    await expect(
      settlementService.cancelOrderFor('maker', NONCE),
    ).resolves.toEqual({ status: 'CANCELLED', txHash: '0xcancelhash' });
  });

  it('finalized revert while the nonce IS cancelled at the finalized head -> ALREADY_CANCELLED', async () => {
    emissions = [
      {
        status: { isFinalized: true },
        dispatchError: { toString: () => 'Module(ContractReverted)' },
      },
    ];
    finalizedFlags.is_nonce_cancelled = true;

    await expect(
      settlementService.cancelOrderFor('maker', NONCE),
    ).resolves.toEqual({ status: 'ALREADY_CANCELLED' });
  });

  it('finalized revert while the nonce is NOT cancelled -> rejects', async () => {
    emissions = [
      {
        status: { isFinalized: true },
        dispatchError: { toString: () => 'Module(ContractReverted)' },
      },
    ];

    await expect(
      settlementService.cancelOrderFor('maker', NONCE),
    ).rejects.toThrow('ContractReverted');
  });

  it('timeout after broadcast -> CancelOutcomeUnknownError carrying the submission', async () => {
    emissions = 'never';

    const error = await settlementService
      .cancelOrderFor('maker', NONCE)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(CancelOutcomeUnknownError);
    expect((error as CancelOutcomeUnknownError).submission).toEqual({
      txHash: '0xcancelhash',
      relayerNonce: 7,
      birthBlock: FINALIZED_NUMBER,
      mortality: SETTLEMENT_TX_MORTALITY_BLOCKS,
    });
  });

  it('timeout after broadcast while the nonce IS cancelled at the finalized head -> ALREADY_CANCELLED', async () => {
    emissions = 'never';
    finalizedFlags.is_nonce_cancelled = true;

    await expect(
      settlementService.cancelOrderFor('maker', NONCE),
    ).resolves.toEqual({ status: 'ALREADY_CANCELLED' });
    expect(events).toContain('send');
  });

  it('finalized revert while the nonce is filled at the finalized head -> typed 409 conflict', async () => {
    emissions = [
      {
        status: { isFinalized: true },
        dispatchError: { toString: () => 'Module(ContractReverted)' },
      },
    ];
    finalizedFlags.is_nonce_used = true;

    const error = await settlementService
      .cancelOrderFor('maker', NONCE)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(OrderAlreadyFilledOnChainError);
    expect((error as ApiError).statusCode).toBe(409);
  });

  it('onBeforeBroadcast receives the signed submission; if it throws nothing is broadcast', async () => {
    const seen: unknown[] = [];
    await settlementService.cancelOrderFor('maker', NONCE, {
      onBeforeBroadcast: async (submission) => {
        seen.push(submission);
        expect(events).toEqual(['sign']);
      },
    });
    expect(seen).toEqual([
      {
        txHash: '0xcancelhash',
        relayerNonce: 7,
        birthBlock: FINALIZED_NUMBER,
        mortality: SETTLEMENT_TX_MORTALITY_BLOCKS,
      },
    ]);
    expect(events).toEqual(['sign', 'send']);

    events = [];
    await expect(
      settlementService.cancelOrderFor('maker', NONCE, {
        onBeforeBroadcast: async () => {
          throw new Error('marker not persisted');
        },
      }),
    ).rejects.toThrow('marker not persisted');
    expect(events).toEqual(['sign']);
    // The reserved relayer nonce is re-seeded from chain, not leaked.
    await svc.nonceLock;
    expect(svc.nextRelayerNonce).toBeNull();
  });

  it('rejects a non-canonical nonce before any dry-run (no lossy collision)', async () => {
    await expect(
      settlementService.cancelOrderFor('maker', 'b1'),
    ).rejects.toThrow(/nonce/i);
    expect(svc.contract.query.cancel_order_for).not.toHaveBeenCalled();
    expect(events).not.toContain('send');
  });
});
