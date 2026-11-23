/**
 * Reads of data that belongs to one wallet (positions, rewards, vote history,
 * followed strategies, ...) are served only to a caller that proves control of
 * that wallet: a read-session bearer issued for the same account, or a signed
 * read sent in the X-Lunex-* headers (never in the URL).
 *
 * The real read-session middleware runs here; only the wallet signature check
 * and the services behind the routes are replaced.
 */
jest.mock('../middleware/auth', () => ({
  ...jest.requireActual('../middleware/auth'),
  verifyWalletReadSignature: jest.fn(),
  verifyWalletActionSignature: jest.fn().mockResolvedValue({ ok: true }),
}));

jest.mock('../utils/redis', () => {
  const mockRedis = {
    get: jest.fn(async () => null),
    set: jest.fn(async () => 'OK'),
  };
  return { getRedis: jest.fn(() => mockRedis) };
});

const mockFavoriteFindMany = jest.fn();
jest.mock('@prisma/client', () => ({
  ...jest.requireActual('@prisma/client'),
  PrismaClient: jest.fn(() => ({ favorite: { findMany: mockFavoriteFindMany } })),
}));

jest.mock('../utils/logger', () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../db', () => ({
  __esModule: true,
  default: {
    governanceVote: { findFirst: jest.fn(), findMany: jest.fn() },
  },
}));

jest.mock('../middleware/agentAuth', () => ({
  optionalAgentAuth: () => (_req: unknown, _res: unknown, next: () => void) =>
    next(),
  agentAuth: () => (_req: unknown, res: any) =>
    res.status(401).json({ error: 'Missing X-API-Key header' }),
}));

jest.mock('../services/affiliateService', () => ({
  affiliateService: {
    getOrCreateReferralCode: jest.fn().mockResolvedValue('CODE1234'),
    getDashboard: jest.fn().mockResolvedValue({}),
    getReferralTree: jest.fn().mockResolvedValue([]),
    getPayoutHistory: jest.fn().mockResolvedValue([]),
  },
}));

jest.mock('../services/agentService', () => ({
  agentService: {
    getAgentByWallet: jest.fn().mockResolvedValue({ id: 'agent-1' }),
    STAKING_TIERS: [],
  },
}));

jest.mock('../services/asymmetricContractVerifier', () => ({
  verifyAsymmetricContract: jest.fn().mockResolvedValue({ ok: true }),
}));

jest.mock('../services/asymmetricService', () => ({
  asymmetricService: {
    listUserStrategies: jest.fn().mockResolvedValue([]),
    getStrategyForUser: jest.fn().mockResolvedValue(true),
    getStrategy: jest.fn().mockResolvedValue({ id: 's1', pairAddress: '5P' }),
    getRebalanceLogs: jest.fn().mockResolvedValue([]),
    buildCanonicalStatus: jest.fn().mockReturnValue({ id: 's1' }),
  },
}));

jest.mock('../services/rebalancerService', () => ({
  rebalancerService: {
    isEnabled: jest.fn().mockReturnValue(false),
    getCurveState: jest.fn(),
    getManager: jest.fn(),
    getRelayerAddress: jest.fn(),
  },
}));

jest.mock('../services/copytradeService', () => ({
  copytradeService: {
    getUserPositions: jest.fn().mockResolvedValue([]),
    getActivity: jest.fn().mockResolvedValue([]),
  },
}));

jest.mock('../services/rewardDistributionService', () => ({
  rewardDistributionService: {
    getPendingRewards: jest.fn().mockResolvedValue([]),
    getRewardHistory: jest.fn().mockResolvedValue([]),
  },
}));

jest.mock('../services/rewardScheduler', () => ({ rewardScheduler: {} }));

jest.mock('../services/socialService', () => ({
  socialService: { getFollowedLeaders: jest.fn().mockResolvedValue([]) },
}));

jest.mock('../services/socialAnalyticsService', () => ({
  socialAnalyticsService: {},
}));

jest.mock('../services/strategyService', () => ({
  strategyService: {
    getFollowedStrategies: jest.fn().mockResolvedValue([]),
  },
}));

import express from 'express';
import request from 'supertest';
import prisma from '../db';
import { verifyWalletReadSignature } from '../middleware/auth';
import { config } from '../config';
import {
  attachReadSession,
  issueReadSessionToken,
} from '../middleware/readSession';
import { errorHandler } from '../middleware/errors';
import affiliateRouter from '../routes/affiliate';
import agentsRouter from '../routes/agents';
import asymmetricRouter from '../routes/asymmetric';
import favoritesRouter from '../routes/favorites';
import copytradeRouter from '../routes/copytrade';
import governanceRouter from '../routes/governance';
import rewardsRouter from '../routes/rewards';
import socialRouter from '../routes/social';
import strategiesRouter from '../routes/strategies';
import { affiliateService } from '../services/affiliateService';
import { agentService } from '../services/agentService';
import { asymmetricService } from '../services/asymmetricService';
import { copytradeService } from '../services/copytradeService';
import { rewardDistributionService } from '../services/rewardDistributionService';
import { socialService } from '../services/socialService';
import { strategyService } from '../services/strategyService';

const verifyRead = verifyWalletReadSignature as jest.Mock;
const govDb = (
  prisma as unknown as {
    governanceVote: { findFirst: jest.Mock; findMany: jest.Mock };
  }
).governanceVote;

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const BOB = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
const STRATEGY_ID = '11111111-1111-4111-8111-111111111111';

const app = express();
app.use(express.json());
app.use(attachReadSession());
app.use('/affiliate', affiliateRouter);
app.use('/agents', agentsRouter);
app.use('/asymmetric', asymmetricRouter);
app.use('/copytrade', copytradeRouter);
app.use('/governance', governanceRouter);
app.use('/user', favoritesRouter);
app.use('/rewards', rewardsRouter);
app.use('/social', socialRouter);
app.use('/strategies', strategiesRouter);
app.use(errorHandler());

type Endpoint = {
  name: string;
  method: 'get' | 'post';
  path: (address: string) => string;
  /** JSON body for POST reads. */
  body?: (address: string) => Record<string, unknown>;
  action: string;
  service: jest.Mock;
};

const SIGNED_HEADERS = {
  'X-Lunex-Nonce': 'nonce-12345678',
  'X-Lunex-Timestamp': String(Date.now()),
  'X-Lunex-Signature': '0xsignature-value',
};

const endpoints: Endpoint[] = [
  {
    name: 'GET /affiliate/code',
    method: 'get',
    path: (a) => `/affiliate/code?address=${a}`,
    action: 'affiliate.code',
    service: affiliateService.getOrCreateReferralCode as jest.Mock,
  },
  {
    name: 'GET /affiliate/dashboard',
    method: 'get',
    path: (a) => `/affiliate/dashboard?address=${a}`,
    action: 'affiliate.dashboard',
    service: affiliateService.getDashboard as jest.Mock,
  },
  {
    name: 'GET /affiliate/tree',
    method: 'get',
    path: (a) => `/affiliate/tree?address=${a}`,
    action: 'affiliate.tree',
    service: affiliateService.getReferralTree as jest.Mock,
  },
  {
    name: 'GET /affiliate/payouts',
    method: 'get',
    path: (a) => `/affiliate/payouts?address=${a}`,
    action: 'affiliate.payouts',
    service: affiliateService.getPayoutHistory as jest.Mock,
  },
  {
    name: 'GET /agents/by-wallet/:address',
    method: 'get',
    path: (a) => `/agents/by-wallet/${a}`,
    action: 'agents.by-wallet',
    service: agentService.getAgentByWallet as jest.Mock,
  },
  {
    name: 'GET /asymmetric/strategies',
    method: 'get',
    path: (a) => `/asymmetric/strategies?address=${a}`,
    action: 'asymmetric.strategies.list',
    service: asymmetricService.listUserStrategies as jest.Mock,
  },
  {
    name: 'GET /asymmetric/strategies/:id',
    method: 'get',
    path: (a) => `/asymmetric/strategies/${STRATEGY_ID}?userAddress=${a}`,
    action: 'asymmetric.strategy.read',
    service: asymmetricService.getStrategyForUser as jest.Mock,
  },
  {
    name: 'GET /asymmetric/strategies/:id/logs',
    method: 'get',
    path: (a) => `/asymmetric/strategies/${STRATEGY_ID}/logs?userAddress=${a}`,
    action: 'asymmetric.strategy.logs',
    service: asymmetricService.getRebalanceLogs as jest.Mock,
  },
  {
    name: 'GET /copytrade/positions',
    method: 'get',
    path: (a) => `/copytrade/positions?address=${a}`,
    action: 'copytrade.positions',
    service: copytradeService.getUserPositions as jest.Mock,
  },
  {
    name: 'GET /copytrade/activity',
    method: 'get',
    path: (a) => `/copytrade/activity?address=${a}`,
    action: 'copytrade.activity',
    service: copytradeService.getActivity as jest.Mock,
  },
  {
    name: 'GET /governance/vote/history',
    method: 'get',
    path: (a) => `/governance/vote/history?walletAddress=${a}`,
    action: 'governance.vote.history',
    service: govDb.findMany,
  },
  {
    name: 'POST /governance/vote/check',
    method: 'post',
    path: () => '/governance/vote/check',
    body: (a) => ({ walletAddress: a, proposalId: 3 }),
    action: 'governance.vote.check',
    service: govDb.findFirst,
  },
  {
    name: 'GET /rewards/pending',
    method: 'get',
    path: (a) => `/rewards/pending?address=${a}`,
    action: 'rewards.pending',
    service: rewardDistributionService.getPendingRewards as jest.Mock,
  },
  {
    name: 'GET /rewards/history',
    method: 'get',
    path: (a) => `/rewards/history?address=${a}`,
    action: 'rewards.history',
    service: rewardDistributionService.getRewardHistory as jest.Mock,
  },
  {
    name: 'GET /social/following',
    method: 'get',
    path: (a) => `/social/following?address=${a}`,
    action: 'social.following',
    service: socialService.getFollowedLeaders as jest.Mock,
  },
  {
    name: 'GET /strategies/followed/:address',
    method: 'get',
    path: (a) => `/strategies/followed/${a}`,
    action: 'strategies.followed',
    service: strategyService.getFollowedStrategies as jest.Mock,
  },
];

const SIGNED_BODY = {
  nonce: 'nonce-12345678',
  timestamp: Date.now(),
  signature: '0xsignature-value',
};

/**
 * `signed` attaches the signed-read proof: in the X-Lunex-* headers for GET
 * reads, in the JSON body for POST reads (never in the URL).
 */
function send(
  endpoint: Endpoint,
  address: string,
  options: { signed?: boolean; headers?: Record<string, string> } = {},
) {
  const req = request(app)[endpoint.method](endpoint.path(address));
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    req.set(key, value);
  }
  if (endpoint.body) {
    return req.send({
      ...endpoint.body(address),
      ...(options.signed ? SIGNED_BODY : {}),
    });
  }
  if (options.signed) {
    for (const [key, value] of Object.entries(SIGNED_HEADERS)) req.set(key, value);
  }
  return req;
}

beforeEach(() => {
  jest.clearAllMocks();
  verifyRead.mockResolvedValue({ ok: true });
  govDb.findFirst.mockResolvedValue(null);
  govDb.findMany.mockResolvedValue([]);
});

describe.each(endpoints)('$name', (endpoint) => {
  it('refuses a request that carries no proof of wallet control', async () => {
    const res = await send(endpoint, ALICE);
    expect([400, 401]).toContain(res.status);
    expect(endpoint.service).not.toHaveBeenCalled();
    expect(verifyRead).not.toHaveBeenCalled();
  });

  it('refuses a signature that does not verify', async () => {
    verifyRead.mockResolvedValue({ ok: false, error: 'Invalid signature' });
    const res = await send(endpoint, ALICE, { signed: true });
    expect(res.status).toBe(401);
    expect(endpoint.service).not.toHaveBeenCalled();
  });

  it('refuses a read session issued for another wallet', async () => {
    const { token } = issueReadSessionToken(BOB);
    const res = await send(endpoint, ALICE, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
    expect(endpoint.service).not.toHaveBeenCalled();
  });

  it('serves a verified signed read for the wallet', async () => {
    const res = await send(endpoint, ALICE, { signed: true });
    expect(res.status).toBe(200);
    expect(verifyRead).toHaveBeenCalledWith(
      expect.objectContaining({ action: endpoint.action, address: ALICE }),
    );
    expect(endpoint.service).toHaveBeenCalled();
  });

  it('serves a read session issued for the same wallet', async () => {
    const { token } = issueReadSessionToken(ALICE);
    const res = await send(endpoint, ALICE, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(verifyRead).not.toHaveBeenCalled();
    expect(endpoint.service).toHaveBeenCalled();
  });
});

describe.each(endpoints.filter((e) => e.method === 'get'))(
  'proof in the URL: $name',
  (endpoint) => {
    const QUERY_SIGNATURE = '0xquery-signature-value';
    const withQueryProof = (address: string) => {
      const base = endpoint.path(address);
      const sep = base.includes('?') ? '&' : '?';
      return `${base}${sep}nonce=nonce-12345678&timestamp=${Date.now()}&signature=${QUERY_SIGNATURE}`;
    };

    afterEach(() => {
      config.signing.allowQuerySignedReads = false;
    });

    it('refuses a proof sent only in the query string', async () => {
      const res = await request(app).get(withQueryProof(ALICE));
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('SIGNED_PROOF_IN_URL');
      expect(res.body.error).toMatch(/X-Lunex-/);
      expect(JSON.stringify(res.body)).not.toContain(QUERY_SIGNATURE);
      expect(verifyRead).not.toHaveBeenCalled();
      expect(endpoint.service).not.toHaveBeenCalled();
    });

    it('verifies the headers and ignores a query proof that also came along', async () => {
      const res = await request(app)
        .get(withQueryProof(ALICE))
        .set(SIGNED_HEADERS);
      expect(res.status).toBe(200);
      expect(verifyRead).toHaveBeenCalledWith(
        expect.objectContaining({
          signature: SIGNED_HEADERS['X-Lunex-Signature'],
          nonce: SIGNED_HEADERS['X-Lunex-Nonce'],
        }),
      );
    });

    it('keeps the old behavior while ALLOW_QUERY_SIGNED_READS is on', async () => {
      config.signing.allowQuerySignedReads = true;
      const res = await request(app).get(withQueryProof(ALICE));
      expect(res.status).toBe(200);
      expect(verifyRead).toHaveBeenCalledWith(
        expect.objectContaining({ signature: QUERY_SIGNATURE }),
      );
    });

    it('still serves a read session without any proof', async () => {
      const { token } = issueReadSessionToken(ALICE);
      const res = await request(app)
        .get(endpoint.path(ALICE))
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
    });
  },
);

describe('proof in the URL: other private reads', () => {
  const QUERY_SIGNATURE = '0xquery-signature-value';
  const queryProof = `nonce=nonce-12345678&timestamp=${Date.now()}&signature=${QUERY_SIGNATURE}`;

  beforeEach(() => {
    mockFavoriteFindMany.mockResolvedValue([]);
  });

  afterEach(() => {
    config.signing.allowQuerySignedReads = false;
  });

  it('GET /user/:address/favorites refuses a proof sent in the query string', async () => {
    const res = await request(app).get(`/user/${ALICE}/favorites?${queryProof}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('SIGNED_PROOF_IN_URL');
    expect(JSON.stringify(res.body)).not.toContain(QUERY_SIGNATURE);
    expect(verifyRead).not.toHaveBeenCalled();
    expect(mockFavoriteFindMany).not.toHaveBeenCalled();
  });

  it('GET /user/:address/favorites accepts the proof in the headers', async () => {
    const res = await request(app)
      .get(`/user/${ALICE}/favorites`)
      .set(SIGNED_HEADERS);
    expect(res.status).toBe(200);
    expect(verifyRead).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'favorites.list', address: ALICE }),
    );
  });

  it('GET /social/leaders/by-address with viewerAddress refuses a proof in the query string', async () => {
    const res = await request(app).get(
      `/social/leaders/by-address?address=${BOB}&viewerAddress=${ALICE}&${queryProof}`,
    );
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('SIGNED_PROOF_IN_URL');
    expect(verifyRead).not.toHaveBeenCalled();
  });

  it('refuses a proof in the query string even when a read session is also sent', async () => {
    const { token } = issueReadSessionToken(ALICE);
    const res = await request(app)
      .get(`/rewards/pending?address=${ALICE}&${queryProof}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('SIGNED_PROOF_IN_URL');
  });
});
