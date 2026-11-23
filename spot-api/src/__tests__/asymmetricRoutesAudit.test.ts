/**
 * Input contract of the asymmetric routes: booleans are strict, amounts are
 * human token units (decimal strings, never plancks) and a contract-level
 * rejection is a 4xx with the variant name, not a 500.
 */
import express from 'express';
import request from 'supertest';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';

jest.mock('../middleware/auth', () => ({
  ...jest.requireActual('../middleware/auth'),
  verifyWalletActionSignature: jest
    .fn()
    .mockResolvedValue({ ok: true, message: 'signed-message' }),
}));

jest.mock('../middleware/agentAuth', () => ({
  optionalAgentAuth: () => (_req: any, _res: any, next: any) => next(),
  agentAuth: () => (req: any, _res: any, next: any) => {
    req.agent = { id: 'agent-1', walletAddress: '5Fuser123' };
    next();
  },
}));

jest.mock('../services/asymmetricContractVerifier', () => ({
  verifyAsymmetricContract: jest.fn().mockResolvedValue({ ok: true }),
}));

jest.mock('../services/asymmetricService', () => ({
  asymmetricService: {
    createStrategy: jest.fn().mockResolvedValue({ id: 'strategy-1' }),
    toggleAutoRebalance: jest.fn().mockResolvedValue({ id: 'strategy-1' }),
    updateCurveParams: jest.fn().mockResolvedValue({ id: 'strategy-1' }),
    reactivateStrategy: jest
      .fn()
      .mockResolvedValue({ id: 'strategy-1', status: 'ACTIVE' }),
    getStrategyForAgent: jest.fn().mockResolvedValue(true),
    getStrategy: jest.fn().mockResolvedValue({
      id: 'strategy-1',
      userAddress: '5Fuser123',
      pairAddress: '5Fpair',
      agentId: 'agent-1',
    }),
    getRebalanceLogs: jest.fn().mockResolvedValue([]),
    buildCanonicalStatus: jest.fn().mockImplementation((strategy, input) => ({
      ...strategy,
      liveState: input.liveState,
    })),
  },
}));

jest.mock('../services/rebalancerService', () => ({
  rebalancerService: {
    isEnabled: jest.fn(),
    isManagedByRelayer: jest.fn(),
    getCurveState: jest.fn(),
    getManager: jest.fn(),
    getRelayerAddress: jest.fn(),
    executeAgentCurveUpdate: jest.fn(),
  },
}));

import asymmetricRouter from '../routes/asymmetric';
import { verifyWalletActionSignature } from '../middleware/auth';
import { asymmetricService } from '../services/asymmetricService';
import { rebalancerService } from '../services/rebalancerService';

const mockedService = asymmetricService as jest.Mocked<
  typeof asymmetricService
>;
const mockedRebalancer = rebalancerService as jest.Mocked<
  typeof rebalancerService
>;
const mockedVerify = verifyWalletActionSignature as jest.Mock;

const app = express();
app.use(express.json());
app.use('/api/v1/asymmetric', asymmetricRouter);

const STRATEGY_ID = '11111111-1111-1111-1111-111111111111';
const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

function signed<T extends Record<string, unknown>>(fields: T) {
  return {
    ...fields,
    nonce: 'test-nonce-0001',
    timestamp: Date.now(),
    signature: 'signed-payload',
  };
}

function createBody(overrides: Record<string, unknown> = {}) {
  return signed({
    userAddress: '5Fuser123',
    pairAddress: '5Fpair123',
    buyK: '1000',
    buyGamma: 3,
    buyMaxCapacity: '10000',
    sellGamma: 2,
    sellMaxCapacity: '8000',
    ...overrides,
  });
}

function curveBody(overrides: Record<string, unknown> = {}) {
  return signed({
    userAddress: '5Fuser123',
    isBuySide: false,
    newGamma: 2,
    ...overrides,
  });
}

const patchCurve = (body: Record<string, unknown>) =>
  request(app)
    .patch('/api/v1/asymmetric/strategies/strategy-1/curve')
    .send(body);
const patchAuto = (body: Record<string, unknown>) =>
  request(app)
    .patch('/api/v1/asymmetric/strategies/strategy-1/auto')
    .send(body);
const postCreate = (body: Record<string, unknown>) =>
  request(app).post('/api/v1/asymmetric/strategies').send(body);
const postAgentCurve = (body: Record<string, unknown>) =>
  request(app).post('/api/v1/asymmetric/agent/update-curve').send(body);
const postAgentCreate = (body: Record<string, unknown>) =>
  request(app).post('/api/v1/asymmetric/agent/create-strategy').send(body);

beforeEach(() => {
  jest.clearAllMocks();
});

describe('strict booleans (asym-clients-docs-12)', () => {
  it('reads the string "false" as false on the signed curve route, never true', async () => {
    const res = await patchCurve(curveBody({ isBuySide: 'false' }));

    expect(res.status).toBe(200);
    expect(mockedService.updateCurveParams).toHaveBeenCalledWith(
      'strategy-1',
      '5Fuser123',
      expect.objectContaining({ isBuySide: false }),
    );
    expect(mockedVerify.mock.calls[0][0].fields.isBuySide).toBe(false);
  });

  it('reads the string "false" as false on the agent curve route, never true', async () => {
    mockedRebalancer.executeAgentCurveUpdate.mockResolvedValue({
      strategy: { id: STRATEGY_ID },
      txHash: '0xtx',
    } as any);

    const res = await postAgentCurve({
      strategyId: STRATEGY_ID,
      isBuySide: 'false',
      newGamma: 2,
    });

    expect(res.status).toBe(200);
    expect(mockedRebalancer.executeAgentCurveUpdate).toHaveBeenCalledWith(
      STRATEGY_ID,
      expect.objectContaining({ isBuySide: false }),
    );
  });

  it.each(['no', '0', 0, 1, 'FALSE ', '', null])(
    'rejects the non-boolean isBuySide %j with 400',
    async (value) => {
      const signedRes = await patchCurve(curveBody({ isBuySide: value }));
      const agentRes = await postAgentCurve({
        strategyId: STRATEGY_ID,
        isBuySide: value,
        newGamma: 2,
      });

      expect(signedRes.status).toBe(400);
      expect(agentRes.status).toBe(400);
      expect(mockedService.updateCurveParams).not.toHaveBeenCalled();
      expect(mockedRebalancer.executeAgentCurveUpdate).not.toHaveBeenCalled();
    },
  );

  it('requires isBuySide instead of defaulting it', async () => {
    const res = await patchCurve(curveBody({ isBuySide: undefined }));
    expect(res.status).toBe(400);
  });

  it('reads enable "false" as false on the auto toggle', async () => {
    const res = await patchAuto(
      signed({ userAddress: '5Fuser123', enable: 'false' }),
    );

    expect(res.status).toBe(200);
    expect(mockedService.toggleAutoRebalance).toHaveBeenCalledWith(
      'strategy-1',
      '5Fuser123',
      false,
    );
  });

  it('rejects a non-boolean enable with 400', async () => {
    const res = await patchAuto(
      signed({ userAddress: '5Fuser123', enable: 'off' }),
    );

    expect(res.status).toBe(400);
    expect(mockedService.toggleAutoRebalance).not.toHaveBeenCalled();
  });

  it('reads isAutoRebalance "false" as false on create and defaults to true', async () => {
    const off = await postCreate(createBody({ isAutoRebalance: 'false' }));
    expect(off.status).toBe(201);
    expect(mockedService.createStrategy.mock.calls[0][0].isAutoRebalance).toBe(
      false,
    );

    const omitted = await postCreate(createBody());
    expect(omitted.status).toBe(201);
    expect(mockedService.createStrategy.mock.calls[1][0].isAutoRebalance).toBe(
      true,
    );
  });

  it('rejects a non-boolean isAutoRebalance on the agent create route', async () => {
    const { userAddress: _userAddress, ...agentBody } = createBody({
      isAutoRebalance: 'nope',
    });
    const res = await postAgentCreate(agentBody);

    expect(res.status).toBe(400);
    expect(mockedService.createStrategy).not.toHaveBeenCalled();
  });
});

describe('amounts are human token units (asym-clients-docs-3, asym-backend-9)', () => {
  it.each([
    ['non-numeric', 'abc'],
    ['exponent notation', '1e21'],
    ['negative', '-5'],
    ['zero', '0'],
    ['zero with decimals', '0.000'],
    ['more than 12 decimals', '1.0000000000001'],
    ['planck-sized integer', '1000000000000'],
    ['old documented planck example', '5000000000'],
    ['hex', '0x10'],
    ['whitespace padded', ' 1000 '],
  ])('rejects a %s newMaxCapacity with 400', async (_label, value) => {
    const signedRes = await patchCurve(curveBody({ newMaxCapacity: value }));
    const agentRes = await postAgentCurve({
      strategyId: STRATEGY_ID,
      isBuySide: false,
      newMaxCapacity: value,
    });

    expect(signedRes.status).toBe(400);
    expect(signedRes.body).toHaveProperty('error', 'Validation failed');
    expect(agentRes.status).toBe(400);
    expect(mockedService.updateCurveParams).not.toHaveBeenCalled();
    expect(mockedRebalancer.executeAgentCurveUpdate).not.toHaveBeenCalled();
  });

  it.each(['1000', '1000.5', '0.000000000001', '999999999'])(
    'accepts the human-unit newMaxCapacity %s unchanged',
    async (value) => {
      const res = await patchCurve(curveBody({ newMaxCapacity: value }));

      expect(res.status).toBe(200);
      expect(mockedService.updateCurveParams).toHaveBeenCalledWith(
        'strategy-1',
        '5Fuser123',
        expect.objectContaining({ newMaxCapacity: value }),
      );
      // The signed field is the string exactly as sent.
      expect(mockedVerify.mock.calls[0][0].fields.newMaxCapacity).toBe(value);
    },
  );

  it.each(['buyK', 'buyMaxCapacity', 'sellMaxCapacity'])(
    'rejects a non-numeric or planck-sized %s on create',
    async (field) => {
      for (const value of ['abc', '-1', '0', '1000000000000000']) {
        const res = await postCreate(createBody({ [field]: value }));
        expect(res.status).toBe(400);
      }
      expect(mockedService.createStrategy).not.toHaveBeenCalled();
    },
  );

  it('rejects a malformed leverageL on create but accepts zero', async () => {
    const bad = await postCreate(createBody({ leverageL: 'abc' }));
    expect(bad.status).toBe(400);

    const zero = await postCreate(createBody({ leverageL: '0' }));
    expect(zero.status).toBe(201);
  });

  it('keeps accepting the values the official frontend sends', async () => {
    const res = await postCreate(
      createBody({
        buyK: '1000',
        buyMaxCapacity: '50000',
        sellMaxCapacity: '1000',
        leverageL: '0',
        allocationC: 0.5,
        isAutoRebalance: true,
      }),
    );

    expect(res.status).toBe(201);
    expect(mockedService.createStrategy).toHaveBeenCalledWith(
      expect.objectContaining({
        buyK: '1000',
        buyMaxCapacity: '50000',
        sellMaxCapacity: '1000',
      }),
    );
  });
});

describe('contract rejection on the agent curve route (asym-backend-1)', () => {
  it('answers 409 with the contract error name instead of a 500', async () => {
    mockedRebalancer.executeAgentCurveUpdate.mockRejectedValue(
      Object.assign(
        new Error(
          'AsymmetricPair rejected the curve update: GuardrailViolation',
        ),
        {
          code: 'ASYMMETRIC_CONTRACT_REJECTED',
          contractError: 'GuardrailViolation',
        },
      ),
    );

    const res = await postAgentCurve({
      strategyId: STRATEGY_ID,
      isBuySide: false,
      newMaxCapacity: '1000',
    });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'ASYMMETRIC_CONTRACT_REJECTED',
      contractError: 'GuardrailViolation',
    });
  });
});

describe('delegatedToRelayer compares accounts, not strings (asym-backend-8)', () => {
  it('is true when manager and relayer are the same account in different prefixes', async () => {
    mockedRebalancer.isEnabled.mockReturnValue(true);
    mockedRebalancer.getCurveState.mockResolvedValue(null);
    mockedRebalancer.getManager.mockResolvedValue(
      encodeAddress(decodeAddress(ALICE), 57),
    );
    mockedRebalancer.getRelayerAddress.mockResolvedValue(ALICE);

    const res = await request(app).get(
      '/api/v1/asymmetric/agent/strategy-status/strategy-1',
    );

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty(
      'strategy.liveState.delegatedToRelayer',
      true,
    );
  });

  it('is false when the manager is another account', async () => {
    mockedRebalancer.isEnabled.mockReturnValue(true);
    mockedRebalancer.getCurveState.mockResolvedValue(null);
    mockedRebalancer.getManager.mockResolvedValue(
      '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty',
    );
    mockedRebalancer.getRelayerAddress.mockResolvedValue(ALICE);

    const res = await request(app).get(
      '/api/v1/asymmetric/agent/strategy-status/strategy-1',
    );

    expect(res.body).toHaveProperty(
      'strategy.liveState.delegatedToRelayer',
      false,
    );
  });
});

describe('POST /strategies/:id/reactivate (asym-backend-7)', () => {
  const reactivate = (body: Record<string, unknown>) =>
    request(app)
      .post('/api/v1/asymmetric/strategies/strategy-1/reactivate')
      .send(body);

  it('reactivates for the signing owner', async () => {
    const res = await reactivate(signed({ userAddress: '5Fuser123' }));

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('status', 'ACTIVE');
    expect(mockedVerify).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'asymmetric.strategy.reactivate',
        address: '5Fuser123',
        fields: { strategyId: 'strategy-1' },
      }),
    );
    expect(mockedService.reactivateStrategy).toHaveBeenCalledWith(
      'strategy-1',
      '5Fuser123',
    );
  });

  it('rejects an invalid signature with 401 before touching the strategy', async () => {
    mockedVerify.mockResolvedValueOnce({
      ok: false,
      error: 'Invalid signature',
    });

    const res = await reactivate(signed({ userAddress: '5Fuser123' }));

    expect(res.status).toBe(401);
    expect(mockedService.reactivateStrategy).not.toHaveBeenCalled();
  });

  it('answers 403 when the signer does not own the strategy', async () => {
    mockedService.reactivateStrategy.mockRejectedValueOnce(
      new Error('Unauthorized'),
    );

    const res = await reactivate(signed({ userAddress: '5Fother123' }));

    expect(res.status).toBe(403);
  });

  it('answers 409 when the strategy is not suspended', async () => {
    mockedService.reactivateStrategy.mockRejectedValueOnce(
      new Error('Strategy is not suspended'),
    );

    const res = await reactivate(signed({ userAddress: '5Fuser123' }));

    expect(res.status).toBe(409);
  });

  it('answers 400 on a malformed body', async () => {
    const res = await reactivate({ userAddress: '5Fuser123' });
    expect(res.status).toBe(400);
  });
});
