/**
 * GET /strategies is public discovery: a caller that is not the owning agent
 * only ever lists public strategies, whatever filters the query string carries.
 * The owning agent (API key) can list its own private strategies by agentId.
 */
jest.mock('../services/strategyService', () => ({
  strategyService: {
    listStrategies: jest
      .fn()
      .mockResolvedValue({ strategies: [], total: 0, limit: 20, offset: 0 }),
  },
}));

jest.mock('../middleware/agentAuth', () => ({
  agentAuth:
    () =>
    (
      req: { get(name: string): string | undefined; agent?: { id: string } },
      _res: unknown,
      next: () => void,
    ) => {
      req.agent = { id: req.get('X-Test-Agent') ?? '' };
      next();
    },
  optionalAgentAuth:
    () =>
    (
      req: { get(name: string): string | undefined; agent?: { id: string } },
      _res: unknown,
      next: () => void,
    ) => {
      const id = req.get('X-Test-Agent');
      if (id) req.agent = { id };
      next();
    },
}));

jest.mock('../db', () => ({ __esModule: true, default: {} }));

import express from 'express';
import request from 'supertest';
import strategiesRouter from '../routes/strategies';
import { strategyService } from '../services/strategyService';
import { errorHandler } from '../middleware/errors';

const listStrategies = strategyService.listStrategies as jest.Mock;

const OWNER_AGENT = '11111111-1111-4111-8111-111111111111';
const OTHER_AGENT = '22222222-2222-4222-8222-222222222222';

const app = express();
app.use(express.json());
app.use('/api/v1/strategies', strategiesRouter);
app.use(errorHandler());

beforeEach(() => jest.clearAllMocks());

describe('GET /strategies visibility', () => {
  it('lists public strategies only for an anonymous caller', async () => {
    const res = await request(app).get('/api/v1/strategies');
    expect(res.status).toBe(200);
    const input = listStrategies.mock.calls[0][0];
    expect(input.isPublic).not.toBe(false);
  });

  it.each(['', 'false', '0', 'true'])(
    'forces isPublic=true for an anonymous caller sending isPublic=%p',
    async (value) => {
      const res = await request(app).get(
        `/api/v1/strategies?isPublic=${encodeURIComponent(value)}`,
      );
      expect(res.status).toBe(200);
      expect(listStrategies.mock.calls[0][0].isPublic).toBe(true);
    },
  );

  it('forces isPublic=true for an agent that is not the owner of the list', async () => {
    const res = await request(app)
      .get('/api/v1/strategies?isPublic=')
      .set('X-Test-Agent', OTHER_AGENT);
    expect(res.status).toBe(200);
    expect(listStrategies.mock.calls[0][0].isPublic).toBe(true);
  });

  it('restricts a listing of another agent to public and active strategies', async () => {
    const res = await request(app)
      .get(`/api/v1/strategies?agentId=${OWNER_AGENT}&isPublic=`)
      .set('X-Test-Agent', OTHER_AGENT);
    expect(res.status).toBe(200);
    expect(listStrategies.mock.calls[0][0]).toMatchObject({
      agentId: OWNER_AGENT,
      isPublic: true,
      status: 'ACTIVE',
    });
  });

  it('restricts an anonymous listing by agentId to public and active strategies', async () => {
    const res = await request(app).get(
      `/api/v1/strategies?agentId=${OWNER_AGENT}`,
    );
    expect(res.status).toBe(200);
    expect(listStrategies.mock.calls[0][0]).toMatchObject({
      agentId: OWNER_AGENT,
      isPublic: true,
      status: 'ACTIVE',
    });
  });

  it('lets the owning agent list its own strategies without the public filter', async () => {
    const res = await request(app)
      .get(`/api/v1/strategies?agentId=${OWNER_AGENT}`)
      .set('X-Test-Agent', OWNER_AGENT);
    expect(res.status).toBe(200);
    const input = listStrategies.mock.calls[0][0];
    expect(input.agentId).toBe(OWNER_AGENT);
    expect(input.isPublic).toBeUndefined();
    expect(input.status).toBeUndefined();
  });
});
