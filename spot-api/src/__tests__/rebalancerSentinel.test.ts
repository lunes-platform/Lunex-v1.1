/**
 * Sentinel / relayer safety on AsymmetricPair.update_curve_parameters:
 * a call the contract would reject must never be signed, a rebalance that
 * cannot succeed must not be retried, and amounts cross the chain boundary
 * as plancks exactly once.
 */

const mockPrisma = {
  asymmetricStrategy: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  asymmetricRebalanceLog: {
    create: jest.fn(),
    findMany: jest.fn(),
  },
  pair: {
    findFirst: jest.fn(),
  },
};

jest.mock('../db', () => ({
  __esModule: true,
  default: mockPrisma,
}));

jest.mock('../utils/logger', () => ({
  log: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('@polkadot/api-contract', () => ({ ContractPromise: jest.fn() }));

jest.mock('../utils/finalizedTx', () => ({
  waitForFinalizedTx: jest.fn(
    async (
      _label: string,
      signAndSend: (cb: () => void) => Promise<unknown>,
    ) => {
      await signAndSend(() => undefined);
      return '0xfinalized';
    },
  ),
}));

import { Decimal } from '@prisma/client/runtime/library';
import { ContractPromise } from '@polkadot/api-contract';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { rebalancerService } from '../services/rebalancerService';
import { asymmetricService } from '../services/asymmetricService';

const RELAYER = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const OWNER = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
const PAIR = '5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y';
const STRANGER = '5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy';
const PLANCKS_PER_UNIT = 10n ** 12n;

const svc = rebalancerService as any;

let dryRun: jest.Mock;
let getManager: jest.Mock;
let getGuardrails: jest.Mock;
let txUpdate: jest.Mock;
let signAndSend: jest.Mock;

function output(value: unknown) {
  return { toJSON: () => value, toString: () => JSON.stringify(value) };
}

function okResult() {
  return { isErr: false, isOk: true, asOk: { flags: { isRevert: false } } };
}

function revertResult() {
  return { isErr: false, isOk: true, asOk: { flags: { isRevert: true } } };
}

const GAS = {
  refTime: { toBigInt: () => 1_000n },
  proofSize: { toBigInt: () => 1_000n },
};

function dryRunOk() {
  dryRun.mockResolvedValue({
    gasRequired: GAS,
    result: okResult(),
    output: output({ ok: { ok: null } }),
  });
}

function dryRunContractErr(variant: string, withRevertFlag = true) {
  dryRun.mockResolvedValue({
    gasRequired: GAS,
    result: withRevertFlag ? revertResult() : okResult(),
    output: output({ ok: { err: variant } }),
  });
}

function managerIs(address: string | null) {
  getManager.mockResolvedValue({
    result: okResult(),
    output: output({ ok: address }),
  });
}

function guardrailsAre(canChangeCapacity: boolean) {
  getGuardrails.mockResolvedValue({
    result: okResult(),
    output: output({ ok: { gammaMin: 1, gammaMax: 5, canChangeCapacity } }),
  });
}

function strategyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'strategy-1',
    userAddress: OWNER,
    pairAddress: PAIR,
    agentId: null,
    status: 'ACTIVE',
    isAutoRebalance: true,
    pendingAmount: new Decimal(0),
    lastRebalancedAt: null,
    buyK: new Decimal(1000),
    buyGamma: 3,
    buyMaxCapacity: new Decimal(10000),
    buyFeeTargetBps: 30,
    sellGamma: 2,
    sellMaxCapacity: new Decimal(8000),
    sellFeeTargetBps: 30,
    sellProfitTargetBps: 500,
    retryCount: 0,
    lastError: null,
    createdAt: new Date('2026-04-14T10:00:00Z'),
    updatedAt: new Date('2026-04-14T10:00:00Z'),
    ...overrides,
  };
}

function loggedStatuses() {
  return mockPrisma.asymmetricRebalanceLog.create.mock.calls.map(
    ([arg]) => arg.data.status,
  );
}

function strategyUpdates() {
  return mockPrisma.asymmetricStrategy.update.mock.calls.map(
    ([arg]) => arg.data,
  );
}

beforeEach(() => {
  jest.clearAllMocks();

  dryRun = jest.fn();
  getManager = jest.fn();
  getGuardrails = jest.fn();
  signAndSend = jest.fn().mockResolvedValue(() => undefined);
  txUpdate = jest.fn(() => ({ signAndSend }));
  (ContractPromise as unknown as jest.Mock).mockImplementation(() => ({
    query: {
      updateCurveParameters: dryRun,
      getManager,
      getGuardrails,
    },
    tx: { updateCurveParameters: txUpdate },
  }));

  svc.api = { registry: { createType: jest.fn((_type, value) => value) } };
  svc.relayer = { address: RELAYER };
  svc.asymmetricPairAbi = {};
  jest.spyOn(rebalancerService, 'ensureReady').mockResolvedValue(true);

  const row = strategyRow();
  mockPrisma.asymmetricStrategy.findMany.mockResolvedValue([row]);
  mockPrisma.asymmetricStrategy.findFirst.mockResolvedValue(row);
  mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(row);
  mockPrisma.asymmetricStrategy.update.mockImplementation(async ({ data }) => ({
    ...row,
    ...data,
  }));
  mockPrisma.asymmetricStrategy.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.asymmetricRebalanceLog.create.mockResolvedValue({});
  mockPrisma.pair.findFirst.mockResolvedValue(null);
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  svc.api = null;
  svc.relayer = null;
  svc.asymmetricPairAbi = null;
});

describe('sendUpdateCurveTx dry-run decoding (agent path)', () => {
  beforeEach(() => {
    managerIs(RELAYER);
  });

  it('never signs when the dry-run reverts with a contract Err', async () => {
    dryRunContractErr('GuardrailViolation');

    await expect(
      rebalancerService.executeAgentCurveUpdate('strategy-1', {
        isBuySide: false,
        newMaxCapacity: '1000',
      }),
    ).rejects.toMatchObject({
      code: 'ASYMMETRIC_CONTRACT_REJECTED',
      contractError: 'GuardrailViolation',
    });

    expect(dryRun).toHaveBeenCalledTimes(1);
    expect(txUpdate).not.toHaveBeenCalled();
    expect(signAndSend).not.toHaveBeenCalled();
    // The mirror must not claim a change the chain refused.
    expect(mockPrisma.asymmetricStrategy.update).not.toHaveBeenCalled();
    expect(mockPrisma.asymmetricRebalanceLog.create).not.toHaveBeenCalled();
  });

  it('never signs when the output decodes to Err even without the revert flag', async () => {
    dryRunContractErr('InvalidCapacity', false);

    await expect(
      rebalancerService.executeAgentCurveUpdate('strategy-1', {
        isBuySide: false,
        newMaxCapacity: '1000',
      }),
    ).rejects.toMatchObject({
      code: 'ASYMMETRIC_CONTRACT_REJECTED',
      contractError: 'InvalidCapacity',
    });

    expect(signAndSend).not.toHaveBeenCalled();
  });

  it('never signs when the dry-run reverts with an undecodable output', async () => {
    dryRun.mockResolvedValue({
      gasRequired: GAS,
      result: revertResult(),
      output: null,
    });

    await expect(
      rebalancerService.executeAgentCurveUpdate('strategy-1', {
        isBuySide: false,
        newMaxCapacity: '1000',
      }),
    ).rejects.toMatchObject({ code: 'ASYMMETRIC_CONTRACT_REJECTED' });

    expect(signAndSend).not.toHaveBeenCalled();
  });

  it('converts a human-unit capacity to plancks exactly once', async () => {
    dryRunOk();

    const result = await rebalancerService.executeAgentCurveUpdate(
      'strategy-1',
      { isBuySide: false, newMaxCapacity: '1000' },
    );

    expect(result.txHash).toBe('0xfinalized');
    const expectedPlancks = 1000n * PLANCKS_PER_UNIT;
    expect(dryRun).toHaveBeenCalledWith(
      RELAYER,
      expect.anything(),
      false,
      null,
      expectedPlancks,
      null,
    );
    expect(txUpdate).toHaveBeenCalledWith(
      expect.anything(),
      false,
      null,
      expectedPlancks,
      null,
    );
    expect(signAndSend).toHaveBeenCalledTimes(1);
    // The DB mirror keeps the human-unit value.
    expect(strategyUpdates()[0].sellMaxCapacity.toString()).toBe('1000');
  });

  it('keeps fractional human units exact (1.5 -> 1.5e12 plancks)', async () => {
    dryRunOk();

    await rebalancerService.executeAgentCurveUpdate('strategy-1', {
      isBuySide: true,
      newMaxCapacity: '1.5',
    });

    expect(txUpdate).toHaveBeenCalledWith(
      expect.anything(),
      true,
      null,
      1_500_000_000_000n,
      null,
    );
  });
});

describe('Sentinel auto-rebalance pre-flight', () => {
  let recordFailure: jest.SpyInstance;

  beforeEach(() => {
    recordFailure = jest.spyOn(asymmetricService, 'recordFailure');
  });

  it('sends no transaction when the relayer is not the manager', async () => {
    managerIs(STRANGER);
    guardrailsAre(true);
    dryRunOk();

    await rebalancerService.handleCurveExecution(PAIR, OWNER, 1000);

    expect(dryRun).not.toHaveBeenCalled();
    expect(signAndSend).not.toHaveBeenCalled();
    expect(recordFailure).not.toHaveBeenCalled();
    expect(loggedStatuses()).toEqual(['SKIPPED_NOT_DELEGATED']);
    const updates = strategyUpdates();
    expect(updates).toEqual([{ lastError: 'NOT_DELEGATED' }]);
  });

  it('sends no transaction when no manager is set at all', async () => {
    managerIs(null);
    guardrailsAre(true);

    await rebalancerService.handleCurveExecution(PAIR, OWNER, 1000);

    expect(signAndSend).not.toHaveBeenCalled();
    expect(recordFailure).not.toHaveBeenCalled();
    expect(loggedStatuses()).toEqual(['SKIPPED_NOT_DELEGATED']);
  });

  it('sends no transaction when guardrails forbid capacity changes', async () => {
    managerIs(RELAYER);
    guardrailsAre(false);
    dryRunOk();

    await rebalancerService.handleCurveExecution(PAIR, OWNER, 1000);

    expect(dryRun).not.toHaveBeenCalled();
    expect(signAndSend).not.toHaveBeenCalled();
    expect(recordFailure).not.toHaveBeenCalled();
    expect(loggedStatuses()).toEqual(['SKIPPED_CAPACITY_CHANGE_NOT_ALLOWED']);
    expect(strategyUpdates()).toEqual([
      { lastError: 'CAPACITY_CHANGE_NOT_ALLOWED' },
    ]);
  });

  it('does not retry or count a deterministic contract rejection', async () => {
    managerIs(RELAYER);
    guardrailsAre(true);
    dryRunContractErr('InvalidCapacity');

    await rebalancerService.handleCurveExecution(PAIR, OWNER, 1000);

    expect(dryRun).toHaveBeenCalledTimes(1);
    expect(signAndSend).not.toHaveBeenCalled();
    expect(recordFailure).not.toHaveBeenCalled();
    expect(loggedStatuses()).toEqual(['SKIPPED_CONTRACT_REJECTED']);
    expect(strategyUpdates()).toEqual([
      { lastError: 'CONTRACT_REJECTED:InvalidCapacity' },
    ]);
  });

  it('does not write a second skip log while the reason is unchanged', async () => {
    managerIs(STRANGER);
    guardrailsAre(true);
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      strategyRow({ lastError: 'NOT_DELEGATED' }),
    );

    await rebalancerService.handleCurveExecution(PAIR, OWNER, 1000);

    expect(signAndSend).not.toHaveBeenCalled();
    expect(mockPrisma.asymmetricRebalanceLog.create).not.toHaveBeenCalled();
    expect(mockPrisma.asymmetricStrategy.update).not.toHaveBeenCalled();
  });

  it('fails closed when the delegation read itself fails', async () => {
    getManager.mockRejectedValue(new Error('rpc down'));
    guardrailsAre(true);
    dryRunOk();

    await rebalancerService.handleCurveExecution(PAIR, OWNER, 1000);

    expect(dryRun).not.toHaveBeenCalled();
    expect(signAndSend).not.toHaveBeenCalled();
    expect(recordFailure).not.toHaveBeenCalled();
    expect(mockPrisma.asymmetricRebalanceLog.create).not.toHaveBeenCalled();
  });

  it('rebalances once when delegated and allowed, sending plancks', async () => {
    managerIs(RELAYER);
    guardrailsAre(true);
    dryRunOk();

    await rebalancerService.handleCurveExecution(PAIR, OWNER, 1000);

    expect(txUpdate).toHaveBeenCalledWith(
      expect.anything(),
      false,
      null,
      1000n * PLANCKS_PER_UNIT,
      null,
    );
    expect(signAndSend).toHaveBeenCalledTimes(1);
    expect(loggedStatuses()).toEqual(['SUCCESS']);
  });

  it('bounds real submission failures and ends in SUSPENDED_ERROR', async () => {
    jest.useFakeTimers();
    managerIs(RELAYER);
    guardrailsAre(true);
    dryRunOk();
    signAndSend.mockRejectedValue(new Error('1010: Invalid Transaction'));
    // Stateful mirror of the row so recordFailure sees its own increments.
    const row = strategyRow();
    mockPrisma.asymmetricStrategy.findUnique.mockImplementation(async () => ({
      ...row,
    }));
    mockPrisma.asymmetricStrategy.update.mockImplementation(
      async ({ data }) => {
        Object.assign(row, data);
        return { ...row };
      },
    );

    const run = rebalancerService.handleCurveExecution(PAIR, OWNER, 1000);
    await jest.runAllTimersAsync();
    await run;

    expect(signAndSend).toHaveBeenCalledTimes(asymmetricService.MAX_RETRIES);
    expect(row.status).toBe('SUSPENDED_ERROR');
    expect(row.retryCount).toBe(asymmetricService.MAX_RETRIES);
    expect(row.lastError).toContain('Invalid Transaction');
    expect(loggedStatuses()).toEqual(['FAILED', 'FAILED', 'FAILED']);
  });
});

describe('handleCurveExecution account matching', () => {
  beforeEach(() => {
    managerIs(RELAYER);
    guardrailsAre(true);
    dryRunOk();
  });

  it('matches a strategy stored in prefix 42 against an event in prefix 57', async () => {
    const eventPair = encodeAddress(decodeAddress(PAIR), 57);
    const eventUser = encodeAddress(decodeAddress(OWNER), 57);
    expect(eventPair).not.toBe(PAIR);

    await rebalancerService.handleCurveExecution(eventPair, eventUser, 1000);

    const where = mockPrisma.asymmetricStrategy.findMany.mock.calls[0][0].where;
    expect(where.pairAddress.in).toEqual(
      expect.arrayContaining([PAIR, eventPair]),
    );
    expect(where.isAutoRebalance).toBe(true);
    expect(where.status).toEqual({ in: ['ACTIVE', 'COOLING_DOWN'] });
    expect(signAndSend).toHaveBeenCalledTimes(1);
  });

  it('does not rebalance a strategy that belongs to another account on the same pair', async () => {
    mockPrisma.asymmetricStrategy.findMany.mockResolvedValue([
      strategyRow({ userAddress: STRANGER }),
    ]);

    await rebalancerService.handleCurveExecution(PAIR, OWNER, 1000);

    expect(dryRun).not.toHaveBeenCalled();
    expect(signAndSend).not.toHaveBeenCalled();
  });

  it('stays out when an AI agent manages the strategy', async () => {
    mockPrisma.asymmetricStrategy.findMany.mockResolvedValue([
      strategyRow({ agentId: 'agent-1' }),
    ]);

    await rebalancerService.handleCurveExecution(PAIR, OWNER, 1000);

    expect(getManager).not.toHaveBeenCalled();
    expect(signAndSend).not.toHaveBeenCalled();
  });

  it.each([
    ['wallet row first', ['wallet', 'agent']],
    ['agent row first', ['agent', 'wallet']],
  ])(
    'stays out when legacy duplicate rows include an agent-managed one (%s)',
    async (_label, order) => {
      const rows = {
        wallet: strategyRow({ id: 'wallet-row' }),
        agent: strategyRow({ id: 'agent-row', agentId: 'agent-1' }),
      };
      mockPrisma.asymmetricStrategy.findMany.mockResolvedValue(
        order.map((key) => rows[key as keyof typeof rows]),
      );

      await rebalancerService.handleCurveExecution(PAIR, OWNER, 1000);

      expect(getManager).not.toHaveBeenCalled();
      expect(signAndSend).not.toHaveBeenCalled();
    },
  );

  it('reads the candidates in a deterministic order (latest first)', async () => {
    await rebalancerService.handleCurveExecution(PAIR, OWNER, 1000);

    expect(
      mockPrisma.asymmetricStrategy.findMany.mock.calls[0][0].orderBy,
    ).toEqual({ createdAt: 'desc' });
  });
});
