/**
 * Strategy state machine and audit trail of asymmetricService:
 * - a wallet-side curve edit is a config change, not an on-chain SUCCESS;
 * - COOLING_DOWN only lasts for the cooldown window and dust never sets it;
 * - a suspended strategy has a way out that does not duplicate the row.
 */
const mockPrisma = {
  asymmetricStrategy: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  asymmetricRebalanceLog: {
    create: jest.fn(),
    findMany: jest.fn(),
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

import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { asymmetricService } from '../services/asymmetricService';

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const ALICE_LUNES = encodeAddress(decodeAddress(ALICE), 57);
const BOB = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
const MINUTE = 60 * 1000;

function decimalLike(value: string | number) {
  return {
    toString: () => String(value),
  };
}

function baseStrategy(overrides: Record<string, any> = {}) {
  return {
    id: 'strategy-1',
    userAddress: ALICE,
    pairAddress: '5Fpair',
    agentId: null,
    status: 'ACTIVE',
    isAutoRebalance: true,
    pendingAmount: decimalLike('0'),
    lastRebalancedAt: null,
    buyK: decimalLike('1000'),
    buyGamma: 3,
    buyMaxCapacity: decimalLike('10000'),
    buyFeeTargetBps: 30,
    sellGamma: 2,
    sellMaxCapacity: decimalLike('8000'),
    sellFeeTargetBps: 35,
    sellProfitTargetBps: 500,
    retryCount: 0,
    lastError: null,
    createdAt: new Date('2026-04-14T10:00:00Z'),
    updatedAt: new Date('2026-04-14T10:00:00Z'),
    ...overrides,
  };
}

function createInput(overrides: Record<string, any> = {}) {
  return {
    userAddress: ALICE,
    pairAddress: '5Fpair',
    buyK: '1000',
    buyGamma: 3,
    buyMaxCapacity: '10000',
    sellGamma: 2,
    sellMaxCapacity: '8000',
    ...overrides,
  };
}

function lastUpdateData() {
  const calls = mockPrisma.asymmetricStrategy.update.mock.calls;
  return calls[calls.length - 1][0].data;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.asymmetricStrategy.update.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) =>
      baseStrategy({
        ...(typeof data.status === 'string' ? { status: data.status } : {}),
      }),
  );
  mockPrisma.asymmetricRebalanceLog.create.mockResolvedValue({});
});

describe('audit status of DB-only changes (asym-backend-9)', () => {
  it('logs a wallet curve edit as CONFIG_ONLY with no tx hash, never SUCCESS', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(baseStrategy());

    await asymmetricService.updateCurveParams('strategy-1', ALICE, {
      isBuySide: false,
      newMaxCapacity: '9000',
    });

    const logged =
      mockPrisma.asymmetricRebalanceLog.create.mock.calls[0][0].data;
    expect(logged.trigger).toBe('MANUAL');
    expect(logged.txHash).toBeNull();
    expect(logged.status).toBe('CONFIG_ONLY');
  });

  it('keeps CONFIG_ONLY and SKIPPED distinct from SUCCESS when listing logs', async () => {
    const row = (status: string) => ({
      id: `log-${status}`,
      strategyId: 'strategy-1',
      side: 'SELL',
      trigger: 'MANUAL',
      acquiredAmount: decimalLike('0'),
      newCapacity: decimalLike('8000'),
      txHash: null,
      gasConsumed: null,
      status,
      createdAt: new Date('2026-04-14T11:00:00Z'),
    });
    mockPrisma.asymmetricRebalanceLog.findMany.mockResolvedValue([
      row('CONFIG_ONLY'),
      row('SKIPPED_NOT_DELEGATED'),
      row('SUCCESS'),
      row('FAILED'),
    ]);

    const logs = await asymmetricService.getRebalanceLogs('strategy-1');

    expect(logs.map((entry) => entry.status)).toEqual([
      'CONFIG_ONLY',
      'SKIPPED',
      'SUCCESS',
      'FAILED',
    ]);
  });
});

describe('cooldown status (asym-backend-7)', () => {
  it('reports ACTIVE once the cooldown window of a COOLING_DOWN row has closed', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({
        status: 'COOLING_DOWN',
        lastRebalancedAt: new Date(Date.now() - 10 * MINUTE),
      }),
    );

    const strategy = await asymmetricService.getStrategy('strategy-1');

    expect(strategy.status).toBe('ACTIVE');
  });

  it('reports ACTIVE for a COOLING_DOWN row that never rebalanced (dust)', async () => {
    mockPrisma.asymmetricStrategy.findMany.mockResolvedValue([
      baseStrategy({ status: 'COOLING_DOWN', lastRebalancedAt: null }),
    ]);

    const [strategy] = await asymmetricService.listUserStrategies(ALICE);

    expect(strategy.status).toBe('ACTIVE');
  });

  it('still reports COOLING_DOWN while the window is open', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({
        status: 'COOLING_DOWN',
        lastRebalancedAt: new Date(Date.now() - MINUTE),
      }),
    );

    const strategy = await asymmetricService.getStrategy('strategy-1');

    expect(strategy.status).toBe('COOLING_DOWN');
  });

  it('never rewrites SUSPENDED_ERROR on read', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({
        status: 'SUSPENDED_ERROR',
        lastRebalancedAt: new Date(Date.now() - 10 * MINUTE),
      }),
    );

    const strategy = await asymmetricService.getStrategy('strategy-1');

    expect(strategy.status).toBe('SUSPENDED_ERROR');
  });

  it('accumulates dust without parking the strategy in COOLING_DOWN', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({ status: 'ACTIVE', lastRebalancedAt: null }),
    );

    await asymmetricService.accumulatePending('strategy-1', 0.1);

    const data = lastUpdateData();
    expect(data.pendingAmount.increment.toString()).toBe('0.1');
    expect(data.status).toBe('ACTIVE');
  });

  it('restores ACTIVE when dust arrives after the cooldown expired', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({
        status: 'COOLING_DOWN',
        lastRebalancedAt: new Date(Date.now() - 10 * MINUTE),
      }),
    );

    await asymmetricService.accumulatePending('strategy-1', 0.1);

    expect(lastUpdateData().status).toBe('ACTIVE');
  });

  it('persists COOLING_DOWN while the cooldown window is open', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({
        status: 'ACTIVE',
        lastRebalancedAt: new Date(Date.now() - MINUTE),
      }),
    );

    await asymmetricService.accumulatePending('strategy-1', 5);

    expect(lastUpdateData().status).toBe('COOLING_DOWN');
  });

  it('does not revive a suspended strategy when accumulating', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({ status: 'SUSPENDED_ERROR', lastRebalancedAt: null }),
    );

    await asymmetricService.accumulatePending('strategy-1', 5);

    const data = lastUpdateData();
    expect(data.pendingAmount.increment.toString()).toBe('5');
    expect(data).not.toHaveProperty('status');
  });
});

describe('reactivateStrategy (asym-backend-7)', () => {
  it('lets the owner reactivate a suspended strategy from any encoding of the account', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({
        status: 'SUSPENDED_ERROR',
        retryCount: 3,
        lastError: 'boom',
      }),
    );

    const strategy = await asymmetricService.reactivateStrategy(
      'strategy-1',
      ALICE_LUNES,
    );

    expect(mockPrisma.asymmetricStrategy.update).toHaveBeenCalledWith({
      where: { id: 'strategy-1' },
      data: { status: 'ACTIVE', retryCount: 0, lastError: null },
    });
    expect(strategy.status).toBe('ACTIVE');
    expect(mockPrisma.asymmetricRebalanceLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          strategyId: 'strategy-1',
          trigger: 'MANUAL',
          txHash: null,
          status: 'CONFIG_ONLY',
        }),
      }),
    );
  });

  it('denies anyone but the owner', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({ status: 'SUSPENDED_ERROR', retryCount: 3 }),
    );

    await expect(
      asymmetricService.reactivateStrategy('strategy-1', BOB),
    ).rejects.toThrow('Unauthorized');
    expect(mockPrisma.asymmetricStrategy.update).not.toHaveBeenCalled();
  });

  it('refuses a strategy that is not suspended', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({ status: 'ACTIVE' }),
    );

    await expect(
      asymmetricService.reactivateStrategy('strategy-1', ALICE),
    ).rejects.toThrow('Strategy is not suspended');
    expect(mockPrisma.asymmetricStrategy.update).not.toHaveBeenCalled();
  });

  it('answers Strategy not found for an unknown id', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(null);

    await expect(
      asymmetricService.reactivateStrategy('missing', ALICE),
    ).rejects.toThrow('Strategy not found');
  });
});

describe('createStrategy over a suspended row (asym-backend-7)', () => {
  it('reuses the suspended row of the same account instead of creating a duplicate', async () => {
    mockPrisma.asymmetricStrategy.findMany.mockResolvedValue([
      baseStrategy({
        id: 'suspended-1',
        userAddress: ALICE_LUNES,
        status: 'SUSPENDED_ERROR',
        retryCount: 3,
        lastError: 'boom',
        agentId: 'agent-9',
      }),
    ]);

    await asymmetricService.createStrategy(
      createInput({ buyGamma: 4, sellMaxCapacity: '7000' }),
    );

    expect(mockPrisma.asymmetricStrategy.create).not.toHaveBeenCalled();
    expect(mockPrisma.asymmetricStrategy.update).toHaveBeenCalledTimes(1);
    const { where, data } =
      mockPrisma.asymmetricStrategy.update.mock.calls[0][0];
    expect(where).toEqual({ id: 'suspended-1' });
    expect(data).toMatchObject({
      status: 'ACTIVE',
      retryCount: 0,
      lastError: null,
      buyGamma: 4,
    });
    expect(data.sellMaxCapacity.toString()).toBe('7000');
    expect(data.pendingAmount.toString()).toBe('0');
    // The row keeps its owner encoding; a wallet re-registration is a fresh
    // start, so the previous agent link does not survive it.
    expect(data).not.toHaveProperty('userAddress');
    expect(data.agentId).toBeNull();
  });

  it('still refuses when the account already has a non-suspended strategy on the pair', async () => {
    mockPrisma.asymmetricStrategy.findMany.mockResolvedValue([
      baseStrategy({ id: 'suspended-1', status: 'SUSPENDED_ERROR' }),
      baseStrategy({ id: 'live-1', status: 'COOLING_DOWN' }),
    ]);

    await expect(
      asymmetricService.createStrategy(createInput()),
    ).rejects.toThrow('Active strategy already exists for this pair');
    expect(mockPrisma.asymmetricStrategy.create).not.toHaveBeenCalled();
    expect(mockPrisma.asymmetricStrategy.update).not.toHaveBeenCalled();
  });

  it('does not touch a suspended row that belongs to another account', async () => {
    mockPrisma.asymmetricStrategy.findMany.mockResolvedValue([
      baseStrategy({
        id: 'bob-suspended',
        userAddress: BOB,
        status: 'SUSPENDED_ERROR',
      }),
    ]);
    mockPrisma.asymmetricStrategy.create.mockResolvedValue(baseStrategy());

    await asymmetricService.createStrategy(createInput());

    expect(mockPrisma.asymmetricStrategy.update).not.toHaveBeenCalled();
    expect(mockPrisma.asymmetricStrategy.create).toHaveBeenCalledTimes(1);
  });
});

describe('one strategy per contract whatever its encoding (asym-backend-7)', () => {
  const PAIR = '5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y';
  const PAIR_LUNES = encodeAddress(decodeAddress(PAIR), 57);
  const PAIR_HEX = `0x${Buffer.from(decodeAddress(PAIR)).toString('hex')}`;
  const OTHER_PAIR = '5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy';

  // Answers like the database: only rows whose pairAddress the query selects.
  function storeRows(rows: Array<Record<string, any>>) {
    mockPrisma.asymmetricStrategy.findMany.mockImplementation(
      async ({
        where,
      }: {
        where: { pairAddress: string | { in: string[] } };
      }) =>
        rows.filter((row) =>
          typeof where.pairAddress === 'string'
            ? row.pairAddress === where.pairAddress
            : where.pairAddress.in.includes(row.pairAddress),
        ),
    );
  }

  it.each([
    ['another SS58 prefix', PAIR_LUNES],
    ['hex', PAIR_HEX],
  ])(
    'refuses a second strategy when the same contract is sent as %s',
    async (_label, sentPair) => {
      storeRows([baseStrategy({ id: 'live-1', pairAddress: PAIR })]);

      await expect(
        asymmetricService.createStrategy(
          createInput({ pairAddress: sentPair }),
        ),
      ).rejects.toThrow('Active strategy already exists for this pair');
      expect(mockPrisma.asymmetricStrategy.create).not.toHaveBeenCalled();
      expect(mockPrisma.asymmetricStrategy.update).not.toHaveBeenCalled();
    },
  );

  it('reuses a suspended row stored under another encoding of the contract', async () => {
    storeRows([
      baseStrategy({
        id: 'suspended-1',
        pairAddress: PAIR_LUNES,
        status: 'SUSPENDED_ERROR',
      }),
    ]);

    await asymmetricService.createStrategy(createInput({ pairAddress: PAIR }));

    expect(mockPrisma.asymmetricStrategy.create).not.toHaveBeenCalled();
    expect(mockPrisma.asymmetricStrategy.update).toHaveBeenCalledTimes(1);
    const { where, data } =
      mockPrisma.asymmetricStrategy.update.mock.calls[0][0];
    expect(where).toEqual({ id: 'suspended-1' });
    expect(data.status).toBe('ACTIVE');
    // The row keeps the encoding it was stored under.
    expect(data).not.toHaveProperty('pairAddress');
  });

  it('still creates a strategy for a different contract', async () => {
    storeRows([baseStrategy({ id: 'live-1', pairAddress: OTHER_PAIR })]);
    mockPrisma.asymmetricStrategy.create.mockResolvedValue(baseStrategy());

    await asymmetricService.createStrategy(createInput({ pairAddress: PAIR }));

    expect(mockPrisma.asymmetricStrategy.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.asymmetricStrategy.update).not.toHaveBeenCalled();
  });

  it('links an agent when the contract is sent in another encoding', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({ pairAddress: PAIR }),
    );

    await asymmetricService.linkStrategyToAgent(
      'strategy-1',
      'agent-1',
      ALICE,
      PAIR_LUNES,
    );

    expect(mockPrisma.asymmetricStrategy.update).toHaveBeenCalledWith({
      where: { id: 'strategy-1' },
      data: { agentId: 'agent-1' },
    });
  });

  it('refuses to link an agent against a different contract', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({ pairAddress: PAIR }),
    );

    await expect(
      asymmetricService.linkStrategyToAgent(
        'strategy-1',
        'agent-1',
        ALICE,
        OTHER_PAIR,
      ),
    ).rejects.toThrow('Pair address does not match the registered strategy');
    expect(mockPrisma.asymmetricStrategy.update).not.toHaveBeenCalled();
  });
});

describe('re-registration starts from a clean row (asym-backend-7)', () => {
  it('drops the previous agent link and cooldown on a wallet re-registration', async () => {
    mockPrisma.asymmetricStrategy.findMany.mockResolvedValue([
      baseStrategy({
        id: 'suspended-1',
        status: 'SUSPENDED_ERROR',
        agentId: 'agent-9',
        lastRebalancedAt: new Date(),
      }),
    ]);

    await asymmetricService.createStrategy(createInput());

    const data = lastUpdateData();
    expect(data.agentId).toBeNull();
    expect(data.lastRebalancedAt).toBeNull();
  });

  it('links the registering agent on an agent re-registration', async () => {
    mockPrisma.asymmetricStrategy.findMany.mockResolvedValue([
      baseStrategy({
        id: 'suspended-1',
        status: 'SUSPENDED_ERROR',
        agentId: 'agent-9',
      }),
    ]);

    await asymmetricService.createStrategy(createInput({ agentId: 'agent-2' }));

    expect(lastUpdateData().agentId).toBe('agent-2');
  });
});

describe('recordSkipped (asym-backend-1)', () => {
  it('stores the reason and one SKIPPED log without counting a retry', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({ retryCount: 1 }),
    );

    await asymmetricService.recordSkipped(
      'strategy-1',
      'CONTRACT_REJECTED:GuardrailViolation',
    );

    expect(mockPrisma.asymmetricStrategy.update).toHaveBeenCalledWith({
      where: { id: 'strategy-1' },
      data: { lastError: 'CONTRACT_REJECTED:GuardrailViolation' },
    });
    expect(
      mockPrisma.asymmetricRebalanceLog.create.mock.calls[0][0].data,
    ).toMatchObject({
      trigger: 'AUTO_REBALANCER',
      txHash: null,
      status: 'SKIPPED_CONTRACT_REJECTED',
    });
  });

  it('is silent when the same reason was already recorded', async () => {
    mockPrisma.asymmetricStrategy.findUnique.mockResolvedValue(
      baseStrategy({ lastError: 'NOT_DELEGATED' }),
    );

    await asymmetricService.recordSkipped('strategy-1', 'NOT_DELEGATED');

    expect(mockPrisma.asymmetricStrategy.update).not.toHaveBeenCalled();
    expect(mockPrisma.asymmetricRebalanceLog.create).not.toHaveBeenCalled();
  });
});
