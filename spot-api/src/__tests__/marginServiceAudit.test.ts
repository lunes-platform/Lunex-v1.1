/**
 * Margin audit package (p5_margin_guards) — service-level findings.
 *
 *  - margin-5:  liquidation takes the account row lock BEFORE touching the
 *               position row (same order as close/open/withdraw).
 *  - margin-6:  the mark refresh never writes over a position that is no
 *               longer OPEN.
 *  - margin-7:  strict decimal validation, collateral token restricted to the
 *               account token, minimum collateral, cap of OPEN positions.
 *  - margin-8:  ledger math in Decimal (no float drift between
 *               collateralAvailable and collateralLocked).
 *  - margin-9:  business rejections are ApiErrors with a real status/code.
 *  - margin-10: an unavailable mark no longer takes the whole overview down.
 *  - margin-X1: a third-party liquidator never receives the owner's overview.
 */
import { Decimal } from '@prisma/client/runtime/library';
import { Prisma } from '@prisma/client';

const mockConfig = {
  isProd: false,
  margin: {
    enabled: true,
    minPositionCollateral: '0.01',
    maxOpenPositionsPerAccount: 3,
    markPriceMaxAgeMs: 120_000,
    maxBookSpreadBps: 1000,
    maxTradeToBookDeviationBps: 500,
    operationalBlockAfterFailures: 3,
  },
};
jest.mock('../config', () => ({ config: mockConfig }));

jest.mock('../services/settlementService', () => ({
  settlementService: { isEnabled: () => false },
}));
jest.mock('../utils/orderbook', () => ({
  orderbookManager: { get: jest.fn() },
}));
jest.mock('../utils/logger', () => ({
  log: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

// ── In-memory "database" honouring the operators the service relies on ──
// decimal.js rounds every operation to 20 significant digits by default; the
// fake database must add exactly, like PostgreSQL numeric(36,18) does.
const Wide = Decimal.clone({ precision: 80 });

const OWNER = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const THIRD_PARTY = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
const PAIRS: Record<string, { id: string; symbol: string; isActive: boolean }> =
  {
    'LUNES/USDT': { id: 'pair-1', symbol: 'LUNES/USDT', isActive: true },
    'BTC/USDT': { id: 'pair-2', symbol: 'BTC/USDT', isActive: true },
  };

let account: Record<string, any>;
let positions: Array<Record<string, any>> = [];
const liquidations: Array<Record<string, any>> = [];
const transfers: Array<Record<string, any>> = [];
const marks: Record<string, { price: string; at: number }> = {};
let positionSeq = 0;
// Runs inside marginPosition.update right before the write, to interleave a
// "concurrent" transaction between the service's read and its refresh write.
let beforePositionUpdate: (() => void) | null = null;

function setMark(pairId: string, price: string, ageMs = 0) {
  marks[pairId] = { price, at: Date.now() - ageMs };
}

function applyNumericOps(target: Record<string, any>, data: any) {
  for (const [key, value] of Object.entries(data ?? {})) {
    if (value && typeof value === 'object' && 'increment' in (value as any)) {
      target[key] = new Decimal(
        new Wide(target[key].toString())
          .plus((value as any).increment.toString())
          .toFixed(),
      );
    } else if (
      value &&
      typeof value === 'object' &&
      'decrement' in (value as any)
    ) {
      target[key] = new Decimal(
        new Wide(target[key].toString())
          .minus((value as any).decrement.toString())
          .toFixed(),
      );
    } else {
      target[key] = value;
    }
  }
}

function matchesAccountWhere(where: any): boolean {
  if (where.id && where.id !== account.id) return false;
  if (where.address && where.address !== account.address) return false;
  const guard = where.collateralAvailable;
  if (guard?.gte !== undefined && account.collateralAvailable.lt(guard.gte))
    return false;
  return true;
}

function recordNotFound() {
  return new Prisma.PrismaClientKnownRequestError(
    'An operation failed because it depends on one or more records that were required but not found.',
    { code: 'P2025', clientVersion: 'test' },
  );
}

const tx: any = {
  $queryRaw: jest.fn(async () => [{ id: account.id }]),
  marginAccount: {
    findUnique: jest.fn(async ({ where }: any) =>
      matchesAccountWhere(where) ? { ...account } : null,
    ),
    create: jest.fn(),
    update: jest.fn(async ({ where, data }: any) => {
      if (!matchesAccountWhere(where)) throw recordNotFound();
      applyNumericOps(account, data);
      return { ...account };
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      if (!matchesAccountWhere(where)) return { count: 0 };
      applyNumericOps(account, data);
      return { count: 1 };
    }),
  },
  marginPosition: {
    findMany: jest.fn(async ({ where }: any) =>
      positions
        .filter(
          (p) =>
            (!where?.accountId || p.accountId === where.accountId) &&
            (!where?.status || p.status === where.status),
        )
        .map((p) => ({ ...p })),
    ),
    findUnique: jest.fn(async ({ where, include }: any) => {
      const p = positions.find((x) => x.id === where.id);
      if (!p) return null;
      return include?.account ? { ...p, account: { ...account } } : { ...p };
    }),
    update: jest.fn(async ({ where, data }: any) => {
      beforePositionUpdate?.();
      const p = positions.find(
        (x) =>
          x.id === where.id && (!where.status || x.status === where.status),
      );
      if (!p) throw recordNotFound();
      Object.assign(p, data);
      return { ...p };
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const p = positions.find(
        (x) =>
          x.id === where.id && (!where.status || x.status === where.status),
      );
      if (!p) return { count: 0 };
      Object.assign(p, data);
      return { count: 1 };
    }),
    create: jest.fn(async ({ data }: any) => {
      positionSeq += 1;
      const row = {
        id: `pos-${positionSeq}`,
        openedAt: new Date(),
        closedAt: null,
        updatedAt: new Date(),
        ...data,
      };
      positions.push(row);
      return { ...row };
    }),
  },
  marginCollateralTransfer: {
    create: jest.fn(async ({ data }: any) => {
      transfers.push(data);
      return data;
    }),
  },
  marginLiquidation: {
    create: jest.fn(async ({ data }: any) => {
      liquidations.push(data);
      return data;
    }),
  },
  trade: {
    findFirst: jest.fn(async ({ where }: any) => {
      const mark = marks[where.pairId];
      return mark
        ? { price: new Decimal(mark.price), createdAt: new Date(mark.at) }
        : null;
    }),
  },
  pair: {
    findUnique: jest.fn(async ({ where }: any) => PAIRS[where.symbol] ?? null),
  },
};

const mockPrisma: any = {
  ...tx,
  $transaction: jest.fn(async (cb: (t: any) => unknown) => cb(tx)),
};

jest.mock('../db', () => ({ __esModule: true, default: mockPrisma }));

import { marginService } from '../services/marginService';

function resetAccount(available: string, locked = '0') {
  const now = new Date('2026-01-01T00:00:00Z');
  account = {
    id: 'acc-1',
    address: OWNER,
    collateralToken: 'USDT',
    collateralAvailable: new Decimal(available),
    collateralLocked: new Decimal(locked),
    totalRealizedPnl: new Decimal('0'),
    createdAt: now,
    updatedAt: now,
  };
}

function seedPosition(overrides: Record<string, any> = {}) {
  positionSeq += 1;
  const row = {
    id: `pos-${positionSeq}`,
    accountId: 'acc-1',
    pairId: 'pair-1',
    pairSymbol: 'LUNES/USDT',
    side: 'BUY',
    status: 'OPEN',
    collateralAmount: new Decimal('100'),
    leverage: new Decimal('2'),
    notional: new Decimal('200'),
    quantity: new Decimal('400'),
    entryPrice: new Decimal('0.5'),
    markPrice: new Decimal('0.5'),
    borrowedAmount: new Decimal('100'),
    maintenanceMargin: new Decimal('10'),
    liquidationPrice: new Decimal('0.275'),
    unrealizedPnl: new Decimal('0'),
    realizedPnl: new Decimal('0'),
    openedAt: new Date('2026-01-01T00:00:00Z'),
    closedAt: null,
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
  positions.push(row);
  return row;
}

function open(collateralAmount: string, leverage = '2') {
  return marginService.openPosition({
    address: OWNER,
    pairSymbol: 'LUNES/USDT',
    side: 'BUY',
    collateralAmount,
    leverage,
    signature: 'sig',
  });
}

describe('margin audit (p5_margin_guards)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    marginService.resetPriceHealthMonitor();
    positions = [];
    liquidations.length = 0;
    transfers.length = 0;
    positionSeq = 0;
    beforePositionUpdate = null;
    for (const key of Object.keys(marks)) delete marks[key];
    setMark('pair-1', '0.5');
    setMark('pair-2', '64');
    resetAccount('1000');
  });

  describe('margin-5: lock ordering', () => {
    it('liquidation locks the account row before it writes the position row', async () => {
      resetAccount('0', '100');
      // equity = 100 + (0.25 - 0.5) * 400 = 0 <= maintenance 10.
      const position = seedPosition();
      setMark('pair-1', '0.25');

      await marginService.liquidatePosition(position.id, THIRD_PARTY);

      const lockOrder = tx.$queryRaw.mock.invocationCallOrder[0];
      const firstPositionWrite =
        tx.marginPosition.update.mock.invocationCallOrder[0];
      expect(lockOrder).toBeDefined();
      expect(firstPositionWrite).toBeDefined();
      expect(lockOrder).toBeLessThan(firstPositionWrite);
    });
  });

  describe('margin-6: refresh never overwrites a position that left OPEN', () => {
    function closeConcurrently(row: Record<string, any>) {
      beforePositionUpdate = () => {
        beforePositionUpdate = null;
        Object.assign(row, {
          status: 'CLOSED',
          markPrice: new Decimal('0.5'),
          unrealizedPnl: new Decimal('0'),
          realizedPnl: new Decimal('5'),
          closedAt: new Date(),
        });
      };
    }

    it('GET overview racing a close leaves the closed row untouched and reports it as CLOSED', async () => {
      resetAccount('105', '0');
      const row = seedPosition();
      setMark('pair-1', '0.625');
      closeConcurrently(row);

      const overview = await marginService.getOverview(OWNER);

      expect(row.status).toBe('CLOSED');
      expect(row.unrealizedPnl.toFixed()).toBe('0');
      expect(row.markPrice.toFixed()).toBe('0.5');
      expect(overview.positions[0]).toEqual(
        expect.objectContaining({ status: 'CLOSED', unrealizedPnl: 0 }),
      );
      expect(overview.risk.openPositions).toBe(0);
    });

    it('a close that lost the race answers 409 POSITION_NOT_OPEN without touching the row or the balance', async () => {
      resetAccount('105', '0');
      const row = seedPosition();
      setMark('pair-1', '0.625');
      closeConcurrently(row);

      await expect(
        marginService.closePosition(row.id, OWNER),
      ).rejects.toMatchObject({ statusCode: 409, code: 'POSITION_NOT_OPEN' });

      expect(row.unrealizedPnl.toFixed()).toBe('0');
      expect(row.markPrice.toFixed()).toBe('0.5');
      expect(account.collateralAvailable.toFixed()).toBe('105');
      expect(account.collateralLocked.toFixed()).toBe('0');
    });
  });

  describe('margin-7: input validation and limits', () => {
    it.each(['1e3', '10abc', '0x10', ' 10', '+10', '.5', '5.', 'Infinity'])(
      'rejects the non-plain-decimal amount %p with 400 and no write',
      async (amount) => {
        await expect(
          marginService.depositCollateral({
            address: OWNER,
            amount,
            signature: 'sig',
          }),
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(
          marginService.withdrawCollateral({
            address: OWNER,
            amount,
            signature: 'sig',
          }),
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(open(amount)).rejects.toMatchObject({ statusCode: 400 });

        expect(mockPrisma.$transaction).not.toHaveBeenCalled();
        expect(account.collateralAvailable.toFixed()).toBe('1000');
      },
    );

    it.each([
      '0',
      '0.000000000000000000',
      '0.0000000000000000001', // 19 decimals: below the column scale
      '1234567890123456789', // 19 integer digits: above the column precision
    ])('rejects the out-of-range amount %p with 400', async (amount) => {
      await expect(
        marginService.depositCollateral({
          address: OWNER,
          amount,
          signature: 'sig',
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('rejects a deposit in a token other than the account collateral token', async () => {
      await expect(
        marginService.depositCollateral({
          address: OWNER,
          token: 'LUNES',
          amount: '500',
          signature: 'sig',
        }),
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'UNSUPPORTED_COLLATERAL_TOKEN',
      });

      expect(account.collateralAvailable.toFixed()).toBe('1000');
      expect(transfers).toHaveLength(0);
    });

    it('rejects a withdrawal in a token other than the account collateral token', async () => {
      await expect(
        marginService.withdrawCollateral({
          address: OWNER,
          token: 'LUNES',
          amount: '500',
          signature: 'sig',
        }),
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'UNSUPPORTED_COLLATERAL_TOKEN',
      });

      expect(account.collateralAvailable.toFixed()).toBe('1000');
      expect(transfers).toHaveLength(0);
    });

    it('records the account collateral token on the transfer when none is sent', async () => {
      await marginService.depositCollateral({
        address: OWNER,
        amount: '5',
        signature: 'sig',
      });

      expect(transfers).toEqual([
        expect.objectContaining({ direction: 'DEPOSIT', token: 'USDT' }),
      ]);
    });

    it.each(['2e0', '1.123456789', '02x', '100', ''])(
      'rejects the malformed leverage %p with 400',
      async (leverage) => {
        await expect(open('100', leverage)).rejects.toMatchObject({
          statusCode: 400,
        });
        expect(positions).toHaveLength(0);
      },
    );

    it('rejects collateral below the configured minimum (no dust positions)', async () => {
      await expect(open('0.009')).rejects.toMatchObject({
        statusCode: 400,
        code: 'MARGIN_COLLATERAL_TOO_SMALL',
      });
      expect(positions).toHaveLength(0);
      expect(account.collateralAvailable.toFixed()).toBe('1000');
    });

    it('caps the number of simultaneously OPEN positions per account', async () => {
      await open('10');
      await open('10');
      await open('10');

      await expect(open('10')).rejects.toMatchObject({
        statusCode: 409,
        code: 'MARGIN_POSITION_LIMIT',
      });
      expect(positions).toHaveLength(3);
      expect(account.collateralLocked.toFixed()).toBe('30');
      expect(account.collateralAvailable.toFixed()).toBe('970');
    });

    it('a closed position frees a slot under the cap', async () => {
      const first = await open('10');
      await open('10');
      await open('10');
      await marginService.closePosition(first.position.id, OWNER);

      await expect(open('10')).resolves.toBeDefined();
      expect(positions.filter((p) => p.status === 'OPEN')).toHaveLength(3);
    });
  });

  describe('margin-8: ledger math in Decimal', () => {
    it.each([
      '100.1',
      '0.3',
      '33.333333333333333333',
      // 22 significant digits: more than decimal.js keeps by default.
      '1000.123456789012345678',
    ])(
      'deposit → open → close at the same mark returns exactly %p and it can be withdrawn in full',
      async (amount) => {
        resetAccount('0');
        setMark('pair-1', '0.1');

        await marginService.depositCollateral({
          address: OWNER,
          amount,
          signature: 'sig',
        });
        const { position } = await open(amount);
        expect(account.collateralAvailable.toFixed()).toBe('0');
        expect(account.collateralLocked.toFixed()).toBe(amount);

        await marginService.closePosition(position.id, OWNER);
        expect(account.collateralAvailable.toFixed()).toBe(amount);
        expect(account.collateralLocked.toFixed()).toBe('0');
        expect(account.totalRealizedPnl.toFixed()).toBe('0');

        await marginService.withdrawCollateral({
          address: OWNER,
          amount,
          signature: 'sig',
        });
        expect(account.collateralAvailable.toFixed()).toBe('0');
      },
    );

    it('stores notional, quantity, borrowed amount and maintenance margin exactly', async () => {
      await open('100.1', '2.5');

      expect(positions[0].notional.toFixed()).toBe('250.25');
      expect(positions[0].quantity.toFixed()).toBe('500.5');
      expect(positions[0].borrowedAmount.toFixed()).toBe('150.15');
      expect(positions[0].maintenanceMargin.toFixed()).toBe('12.5125');
      expect(positions[0].collateralAmount.toFixed()).toBe('100.1');
    });

    it('credits a profitable close exactly (collateral + PnL)', async () => {
      resetAccount('100.1');
      const { position } = await open('100.1'); // notional 200.2, qty 400.4
      setMark('pair-1', '0.625');

      await marginService.closePosition(position.id, OWNER);

      // PnL = (0.625 - 0.5) * 400.4 = 50.05
      expect(account.collateralAvailable.toFixed()).toBe('150.15');
      expect(account.collateralLocked.toFixed()).toBe('0');
      expect(account.totalRealizedPnl.toFixed()).toBe('50.05');
      expect(positions[0].realizedPnl.toFixed()).toBe('50.05');
    });

    it('a close at the entry price realizes exactly zero (no float dust from the mark)', async () => {
      // 0.1 has no exact binary form: the mark must not come back as
      // 0.100000000000000006 against an entry stored as 0.1.
      resetAccount('0', '50');
      const row = seedPosition({
        collateralAmount: new Decimal('50'),
        notional: new Decimal('100'),
        quantity: new Decimal('1000'),
        entryPrice: new Decimal('0.1'),
        markPrice: new Decimal('0.1'),
        borrowedAmount: new Decimal('50'),
        maintenanceMargin: new Decimal('5'),
      });
      setMark('pair-1', '0.1');

      await marginService.closePosition(row.id, OWNER);

      expect(row.markPrice.toFixed()).toBe('0.1');
      expect(row.realizedPnl.toFixed()).toBe('0');
      expect(account.collateralAvailable.toFixed()).toBe('50');
      expect(account.totalRealizedPnl.toFixed()).toBe('0');
    });

    it('liquidation: penalty + released collateral equal the equity, to the last digit', async () => {
      resetAccount('0', '100.1');
      const row = seedPosition({
        collateralAmount: new Decimal('100.1'),
        leverage: new Decimal('5'),
        notional: new Decimal('500.5'),
        quantity: new Decimal('1001'),
        borrowedAmount: new Decimal('400.4'),
        maintenanceMargin: new Decimal('25.025'),
      });
      setMark('pair-1', '0.421875');

      await marginService.liquidatePosition(row.id, THIRD_PARTY);

      // PnL = (0.421875 - 0.5) * 1001 = -78.203125; equity = 21.896875
      // penalty = 100.1 * 0.025 = 2.5025; released = 19.394375
      expect(liquidations).toHaveLength(1);
      expect(liquidations[0].equityBefore.toFixed()).toBe('21.896875');
      expect(liquidations[0].penaltyAmount.toFixed()).toBe('2.5025');
      expect(liquidations[0].releasedCollateral.toFixed()).toBe('19.394375');
      expect(account.collateralAvailable.toFixed()).toBe('19.394375');
      expect(account.collateralLocked.toFixed()).toBe('0');
      expect(account.totalRealizedPnl.toFixed()).toBe('-80.705625');
      expect(row.realizedPnl.toFixed()).toBe('-80.705625');
    });
  });

  describe('margin-9: business rejections carry a real status and code', () => {
    it('invalid amount → 400', async () => {
      await expect(
        marginService.depositCollateral({
          address: OWNER,
          amount: '-1',
          signature: 'sig',
        }),
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Collateral amount must be positive'),
      });
    });

    it('withdrawing more than the available balance → 409 INSUFFICIENT_COLLATERAL', async () => {
      await expect(
        marginService.withdrawCollateral({
          address: OWNER,
          amount: '1000.000000000000000001',
          signature: 'sig',
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'INSUFFICIENT_COLLATERAL',
      });
    });

    it('withdrawal breaching maintenance margin → 409 MARGIN_MAINTENANCE_BREACH', async () => {
      resetAccount('5', '100');
      seedPosition({ maintenanceMargin: new Decimal('104') });

      await expect(
        marginService.withdrawCollateral({
          address: OWNER,
          amount: '5',
          signature: 'sig',
        }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'MARGIN_MAINTENANCE_BREACH',
      });
    });

    it('leverage out of range → 400', async () => {
      await expect(open('100', '11')).rejects.toMatchObject({
        statusCode: 400,
        message: 'Leverage must be between 1x and 10.00x',
      });
    });

    it('unknown or inactive pair → 404 PAIR_NOT_FOUND', async () => {
      await expect(
        marginService.openPosition({
          address: OWNER,
          pairSymbol: 'NOPE/USDT',
          side: 'BUY',
          collateralAmount: '100',
          leverage: '2',
          signature: 'sig',
        }),
      ).rejects.toMatchObject({ statusCode: 404, code: 'PAIR_NOT_FOUND' });
    });

    it('opening with more collateral than available → 409 INSUFFICIENT_COLLATERAL', async () => {
      await expect(open('1000.5')).rejects.toMatchObject({
        statusCode: 409,
        code: 'INSUFFICIENT_COLLATERAL',
      });
    });

    it('operationally blocked pair → 503 MARGIN_PAIR_BLOCKED', async () => {
      setMark('pair-1', '0.5', 10 * 60_000);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(open('10')).rejects.toMatchObject({ statusCode: 400 });
      }

      await expect(open('10')).rejects.toMatchObject({
        statusCode: 503,
        code: 'MARGIN_PAIR_BLOCKED',
        message: 'Margin price health is operationally blocked for LUNES/USDT',
      });
    });

    it('close: unknown position → 404, foreign position → 403, not open → 409', async () => {
      await expect(
        marginService.closePosition('missing', OWNER),
      ).rejects.toMatchObject({
        statusCode: 404,
        code: 'MARGIN_POSITION_NOT_FOUND',
      });

      const row = seedPosition();
      await expect(
        marginService.closePosition(row.id, THIRD_PARTY),
      ).rejects.toMatchObject({ statusCode: 403, code: 'NOT_POSITION_OWNER' });

      row.status = 'CLOSED';
      await expect(
        marginService.closePosition(row.id, OWNER),
      ).rejects.toMatchObject({ statusCode: 409, code: 'POSITION_NOT_OPEN' });
    });

    it('liquidate: unknown position → 404, healthy → 409, not open → 409', async () => {
      await expect(
        marginService.liquidatePosition('missing', THIRD_PARTY),
      ).rejects.toMatchObject({
        statusCode: 404,
        code: 'MARGIN_POSITION_NOT_FOUND',
      });

      const row = seedPosition();
      await expect(
        marginService.liquidatePosition(row.id, THIRD_PARTY),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'POSITION_NOT_LIQUIDATABLE',
      });

      row.status = 'LIQUIDATED';
      await expect(
        marginService.liquidatePosition(row.id, THIRD_PARTY),
      ).rejects.toMatchObject({ statusCode: 409, code: 'POSITION_NOT_OPEN' });
    });
  });

  describe('margin-10: unavailable mark does not take the overview down', () => {
    it('serves the last stored mark, flags it stale and writes nothing', async () => {
      resetAccount('0', '100');
      seedPosition({
        markPrice: new Decimal('0.625'),
        unrealizedPnl: new Decimal('50'),
      });
      setMark('pair-1', '0.7', 10 * 60_000); // stale trade, no book

      const overview = await marginService.getOverview(OWNER);

      expect(overview.positions).toHaveLength(1);
      expect(overview.positions[0]).toEqual(
        expect.objectContaining({
          status: 'OPEN',
          markPrice: 0.625,
          unrealizedPnl: 50,
        }),
      );
      expect(overview.positions[0].markPriceMeta).toBeUndefined();
      expect(overview.risk.markPriceHealth).toEqual(
        expect.objectContaining({ hasStaleMarks: true }),
      );
      expect(overview.account.totalEquity).toBe(150);
      expect(mockPrisma.marginPosition.update).not.toHaveBeenCalled();
    });

    it('still refreshes the positions whose pair has a safe mark', async () => {
      resetAccount('0', '200');
      seedPosition(); // pair-1: stale
      seedPosition({
        pairId: 'pair-2',
        pairSymbol: 'BTC/USDT',
        entryPrice: new Decimal('64'),
        markPrice: new Decimal('64'),
        quantity: new Decimal('2'),
      });
      setMark('pair-1', '0.5', 10 * 60_000);
      setMark('pair-2', '96');

      const overview = await marginService.getOverview(OWNER);

      const fresh = overview.positions.find((p) => p.pairSymbol === 'BTC/USDT');
      const stale = overview.positions.find(
        (p) => p.pairSymbol === 'LUNES/USDT',
      );
      expect(fresh).toEqual(
        expect.objectContaining({ markPrice: 96, unrealizedPnl: 64 }),
      );
      expect(fresh?.markPriceMeta).toEqual(
        expect.objectContaining({ source: 'LAST_TRADE' }),
      );
      expect(stale?.markPriceMeta).toBeUndefined();
      expect(overview.risk.markPriceHealth).toEqual(
        expect.objectContaining({
          hasStaleMarks: true,
          sources: ['LAST_TRADE'],
        }),
      );
    });

    it('polling the overview does not push the pair into the operational block', async () => {
      resetAccount('0', '100');
      seedPosition();
      setMark('pair-1', '0.5', 10 * 60_000);

      for (let poll = 0; poll < 5; poll += 1) {
        await marginService.getOverview(OWNER);
      }

      expect(marginService.getPriceHealthSummary().blockedPairs).toBe(0);
    });

    it('keeps reporting hasStaleMarks=false when every OPEN position has a fresh mark', async () => {
      resetAccount('0', '100');
      seedPosition();

      const overview = await marginService.getOverview(OWNER);

      expect(overview.risk.markPriceHealth).toEqual(
        expect.objectContaining({ hasStaleMarks: false }),
      );
    });

    it('does not swallow failures that are not a missing mark', async () => {
      resetAccount('0', '100');
      seedPosition();
      mockPrisma.trade.findFirst.mockRejectedValueOnce(new Error('db down'));

      await expect(marginService.getOverview(OWNER)).rejects.toThrow('db down');
    });

    it('fund-affecting paths still fail closed on a missing mark', async () => {
      resetAccount('0', '100');
      const row = seedPosition();
      setMark('pair-1', '0.5', 10 * 60_000);

      await expect(
        marginService.closePosition(row.id, OWNER),
      ).rejects.toMatchObject({ statusCode: 400, code: 'BAD_REQUEST' });
      expect(row.status).toBe('OPEN');
      expect(account.collateralLocked.toFixed()).toBe('100');
    });
  });

  describe('margin-X1: liquidation response', () => {
    function seedLiquidatable() {
      resetAccount('777', '100');
      const row = seedPosition();
      seedPosition({ status: 'CLOSED', realizedPnl: new Decimal('42') });
      setMark('pair-1', '0.25');
      return row;
    }

    it('a third-party liquidator gets only the liquidation outcome, never the owner account', async () => {
      const row = seedLiquidatable();

      const result = await marginService.liquidatePosition(row.id, THIRD_PARTY);

      expect(result).toEqual({
        liquidation: {
          positionId: row.id,
          pairSymbol: 'LUNES/USDT',
          status: 'LIQUIDATED',
          markPrice: 0.25,
        },
      });
      expect(result).not.toHaveProperty('account');
      expect(result).not.toHaveProperty('positions');
      expect(result).not.toHaveProperty('risk');
      expect(JSON.stringify(result)).not.toContain(OWNER);
      expect(JSON.stringify(result)).not.toContain('777');
    });

    it('the owner liquidating their own position still receives their overview', async () => {
      const row = seedLiquidatable();

      const result = await marginService.liquidatePosition(row.id, OWNER);

      expect(result).toEqual(
        expect.objectContaining({
          account: expect.objectContaining({ address: OWNER }),
          positions: expect.any(Array),
        }),
      );
    });
  });
});
