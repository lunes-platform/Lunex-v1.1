/**
 * margin-1: backend margin kill-switch.
 *
 * The margin ledger is unbacked (no on-chain custody), so MARGIN_ENABLED must
 * gate every user-facing margin route on the backend, not just hide the tab in
 * the frontend. With the flag off no route may reach marginService nor consume
 * a signature nonce. The admin price-health routes stay reachable.
 */
import express from 'express';
import request from 'supertest';

const mockMarginService = {
  getOverview: jest.fn(),
  getPriceHealth: jest.fn(),
  getPriceHealthSummary: jest.fn(),
  getPriceHealthMetrics: jest.fn(),
  resetPriceHealthMonitor: jest.fn(),
  depositCollateral: jest.fn(),
  withdrawCollateral: jest.fn(),
  openPosition: jest.fn(),
  closePosition: jest.fn(),
  liquidatePosition: jest.fn(),
};
jest.mock('../services/marginService', () => ({
  marginService: mockMarginService,
}));

const mockVerifyAction = jest.fn();
const mockVerifyRead = jest.fn();
jest.mock('../middleware/auth', () => ({
  ...jest.requireActual('../middleware/auth'),
  verifyWalletActionSignature: (...args: unknown[]) =>
    mockVerifyAction(...args),
  verifyWalletReadSignature: (...args: unknown[]) => mockVerifyRead(...args),
}));

import { config } from '../config';
import { errorHandler } from '../middleware/errors';
import marginRouter from '../routes/margin';

const ADDRESS = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const ADMIN_AUTH_HEADER = { Authorization: `Bearer ${config.adminSecret}` };

function signed<T extends Record<string, unknown>>(fields: T) {
  const timestamp = Date.now();
  return {
    ...fields,
    nonce: `test-nonce-${timestamp}`,
    timestamp,
    signature: 'signed-payload',
  };
}

function signedReadHeaders() {
  const { nonce, timestamp, signature } = signed({});
  return {
    'X-Lunex-Nonce': nonce,
    'X-Lunex-Timestamp': String(timestamp),
    'X-Lunex-Signature': signature,
  };
}

const app = express();
app.use(express.json());
app.use('/api/v1/margin', marginRouter);
app.use(errorHandler());

const userRoutes: Array<{
  name: string;
  send: () => request.Test;
}> = [
  {
    name: 'GET /',
    send: () =>
      request(app)
        .get('/api/v1/margin')
        .query({ address: ADDRESS })
        .set(signedReadHeaders()),
  },
  {
    name: 'POST /collateral/deposit',
    send: () =>
      request(app)
        .post('/api/v1/margin/collateral/deposit')
        .send(signed({ address: ADDRESS, token: 'USDT', amount: '10' })),
  },
  {
    name: 'POST /collateral/withdraw',
    send: () =>
      request(app)
        .post('/api/v1/margin/collateral/withdraw')
        .send(signed({ address: ADDRESS, token: 'USDT', amount: '10' })),
  },
  {
    name: 'POST /positions',
    send: () =>
      request(app)
        .post('/api/v1/margin/positions')
        .send(
          signed({
            address: ADDRESS,
            pairSymbol: 'LUNES/USDT',
            side: 'BUY',
            collateralAmount: '10',
            leverage: '2',
          }),
        ),
  },
  {
    name: 'POST /positions/:id/close',
    send: () =>
      request(app)
        .post('/api/v1/margin/positions/pos-1/close')
        .send(signed({ address: ADDRESS })),
  },
  {
    name: 'POST /positions/:id/liquidate',
    send: () =>
      request(app)
        .post('/api/v1/margin/positions/pos-1/liquidate')
        .send(signed({ liquidatorAddress: ADDRESS })),
  },
];

describe('margin-1: backend margin kill-switch', () => {
  const margin = config.margin;
  const initialEnabled = margin.enabled;

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyAction.mockResolvedValue({ ok: true, message: 'signed' });
    mockVerifyRead.mockResolvedValue({ ok: true, message: 'signed' });
    for (const fn of Object.values(mockMarginService)) {
      fn.mockResolvedValue({ ok: true });
    }
    mockMarginService.getPriceHealth.mockReturnValue({ pairs: [] });
    mockMarginService.resetPriceHealthMonitor.mockReturnValue({ pairs: [] });
  });

  afterEach(() => {
    margin.enabled = initialEnabled;
  });

  it('keeps margin enabled by default outside production (dev/test behaviour)', () => {
    expect(initialEnabled).toBe(true);
  });

  describe('MARGIN_ENABLED=false', () => {
    beforeEach(() => {
      margin.enabled = false;
    });

    it.each(userRoutes)(
      '$name answers 409 MARGIN_DISABLED without touching the service or the signature',
      async ({ send }) => {
        const res = await send();

        expect(res.status).toBe(409);
        expect(res.body).toEqual(
          expect.objectContaining({ code: 'MARGIN_DISABLED' }),
        );
        expect(mockVerifyAction).not.toHaveBeenCalled();
        expect(mockVerifyRead).not.toHaveBeenCalled();
        for (const fn of Object.values(mockMarginService)) {
          expect(fn).not.toHaveBeenCalled();
        }
      },
    );

    it('rejects before body validation (an invalid body is still MARGIN_DISABLED)', async () => {
      const res = await request(app)
        .post('/api/v1/margin/collateral/deposit')
        .send({});

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('MARGIN_DISABLED');
    });

    it('keeps the admin price-health routes reachable', async () => {
      const health = await request(app)
        .get('/api/v1/margin/price-health')
        .set(ADMIN_AUTH_HEADER);
      expect(health.status).toBe(200);

      const reset = await request(app)
        .post('/api/v1/margin/price-health/reset')
        .set(ADMIN_AUTH_HEADER)
        .send({});
      expect(reset.status).toBe(200);
      expect(mockMarginService.resetPriceHealthMonitor).toHaveBeenCalled();
    });
  });

  describe('MARGIN_ENABLED=true', () => {
    beforeEach(() => {
      margin.enabled = true;
    });

    it.each(userRoutes)('$name reaches the handler', async ({ send }) => {
      const res = await send();

      expect(res.status).toBeLessThan(300);
      expect(res.body.code).toBeUndefined();
    });
  });
});
