import { NextFunction, Router, Request, Response } from 'express';
import { marginService } from '../services/marginService';
import {
  MarginCollateralSchema,
  MarginPriceHealthQuerySchema,
  MarginPriceHealthResetSchema,
  MarginOpenPositionSchema,
  MarginClosePositionSchema,
  MarginLiquidatePositionSchema,
  signedAddressFor,
  ss58Address,
} from '../utils/validation';
import {
  getSignedAuthInput,
  verifyWalletActionSignature,
} from '../middleware/auth';
import {
  readAuthSchema,
  verifyWalletReadAccess,
} from '../middleware/readSession';
import { requireAdmin } from '../middleware/adminGuard';
import { z } from 'zod';
import { config } from '../config';

const router = Router();

// Backend kill-switch (MARGIN_ENABLED). The margin ledger has no on-chain
// custody, so every user-facing route is refused before validation and before
// a signature nonce is consumed. Admin price-health routes stay reachable.
function requireMarginEnabled(
  _req: Request,
  res: Response,
  next: NextFunction,
) {
  if (!config.margin.enabled) {
    return res
      .status(409)
      .json({ error: 'Margin trading is disabled', code: 'MARGIN_DISABLED' });
  }
  next();
}

const MarginOverviewReadSchema = z.object({
  address: ss58Address,
  nonce: z.string().min(8),
  timestamp: z.coerce.number().int().positive(),
  signature: z.string().min(8),
});

// ─── Read ────────────────────────────────────────────────────────

router.get(
  '/',
  requireMarginEnabled,
  async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = readAuthSchema(req, MarginOverviewReadSchema).safeParse({
        ...req.query,
        ...getSignedAuthInput(req),
      });
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const auth = await verifyWalletReadAccess(req, {
      action: 'margin.overview',
      // As sent: the signed `address:` line may be hex or another prefix.
      address: signedAddressFor(req.query.address, parsed.data.address),
      nonce: parsed.data.nonce,
      timestamp: parsed.data.timestamp,
      signature: parsed.data.signature,
    });
    if (!auth.ok) return res.status(401).json({ error: auth.error });
    const overview = await marginService.getOverview(parsed.data.address);
    res.json(overview);
  } catch (err) {
    next(err);
  }
  },
);

router.get(
  '/price-health',
  requireAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = MarginPriceHealthQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: 'Validation failed', details: parsed.error.issues });
      }
      const status = marginService.getPriceHealth(parsed.data.pairSymbol);
      res.json(status);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/price-health/reset',
  requireAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = MarginPriceHealthResetSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: 'Validation failed', details: parsed.error.issues });
      }
      const status = marginService.resetPriceHealthMonitor(
        parsed.data.pairSymbol,
      );
      res.json(status);
    } catch (err) {
      next(err);
    }
  },
);

// ─── Collateral (signed) ─────────────────────────────────────────

router.post(
  '/collateral/deposit',
  requireMarginEnabled,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = MarginCollateralSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: 'Validation failed', details: parsed.error.issues });
      }
      const auth = await verifyWalletActionSignature({
        action: 'margin.collateral.deposit',
        address: parsed.data.address,
        signedAddress: signedAddressFor(req.body?.address, parsed.data.address),
        nonce: parsed.data.nonce,
        timestamp: parsed.data.timestamp,
        signature: parsed.data.signature,
        fields: { token: parsed.data.token, amount: parsed.data.amount },
      });
      if (!auth.ok) return res.status(401).json({ error: auth.error });

      const result = await marginService.depositCollateral({
        address: parsed.data.address,
        token: parsed.data.token,
        amount: parsed.data.amount,
        signature: parsed.data.signature,
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/collateral/withdraw',
  requireMarginEnabled,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = MarginCollateralSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: 'Validation failed', details: parsed.error.issues });
      }
      const auth = await verifyWalletActionSignature({
        action: 'margin.collateral.withdraw',
        address: parsed.data.address,
        signedAddress: signedAddressFor(req.body?.address, parsed.data.address),
        nonce: parsed.data.nonce,
        timestamp: parsed.data.timestamp,
        signature: parsed.data.signature,
        fields: { token: parsed.data.token, amount: parsed.data.amount },
      });
      if (!auth.ok) return res.status(401).json({ error: auth.error });

      const result = await marginService.withdrawCollateral({
        address: parsed.data.address,
        token: parsed.data.token,
        amount: parsed.data.amount,
        signature: parsed.data.signature,
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ─── Positions (signed) ──────────────────────────────────────────

router.post(
  '/positions',
  requireMarginEnabled,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = MarginOpenPositionSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: 'Validation failed', details: parsed.error.issues });
      }
      const auth = await verifyWalletActionSignature({
        action: 'margin.position.open',
        address: parsed.data.address,
        signedAddress: signedAddressFor(req.body?.address, parsed.data.address),
        nonce: parsed.data.nonce,
        timestamp: parsed.data.timestamp,
        signature: parsed.data.signature,
        fields: {
          pairSymbol: parsed.data.pairSymbol,
          side: parsed.data.side,
          collateralAmount: parsed.data.collateralAmount,
          leverage: parsed.data.leverage,
        },
      });
      if (!auth.ok) return res.status(401).json({ error: auth.error });

      const result = await marginService.openPosition({
        address: parsed.data.address,
        pairSymbol: parsed.data.pairSymbol,
        side: parsed.data.side,
        collateralAmount: parsed.data.collateralAmount,
        leverage: parsed.data.leverage,
        signature: parsed.data.signature,
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/positions/:id/close',
  requireMarginEnabled,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = MarginClosePositionSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: 'Validation failed', details: parsed.error.issues });
      }
      const auth = await verifyWalletActionSignature({
        action: 'margin.position.close',
        address: parsed.data.address,
        signedAddress: signedAddressFor(req.body?.address, parsed.data.address),
        nonce: parsed.data.nonce,
        timestamp: parsed.data.timestamp,
        signature: parsed.data.signature,
        fields: { positionId: req.params.id },
      });
      if (!auth.ok) return res.status(401).json({ error: auth.error });

      const overview = await marginService.closePosition(
        req.params.id,
        parsed.data.address,
      );
      res.json(overview);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  '/positions/:id/liquidate',
  requireMarginEnabled,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = MarginLiquidatePositionSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: 'Validation failed', details: parsed.error.issues });
      }
      const auth = await verifyWalletActionSignature({
        action: 'margin.position.liquidate',
        address: parsed.data.liquidatorAddress,
        signedAddress: signedAddressFor(
          req.body?.liquidatorAddress,
          parsed.data.liquidatorAddress,
        ),
        nonce: parsed.data.nonce,
        timestamp: parsed.data.timestamp,
        signature: parsed.data.signature,
        fields: { positionId: req.params.id },
      });
      if (!auth.ok) return res.status(401).json({ error: auth.error });

      const overview = await marginService.liquidatePosition(
        req.params.id,
        parsed.data.liquidatorAddress,
      );
      res.json(overview);
    } catch (err) {
      next(err);
    }
  },
);

export default router;
