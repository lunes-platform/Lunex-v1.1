/**
 * Market Info API
 *
 * GET /api/v1/markets/:pairSymbol/info — aggregated pair info
 *
 * Combines: Prisma Pair model + SubQuery pairStats + ticker cache
 */

import {
  Router,
  type Request,
  type Response,
  type NextFunction,
} from 'express';
import prisma from '../db';
import { subqueryClient } from '../services/subqueryClient';
import { parsePairSymbol } from '../utils/validation';

const router = Router();

router.get(
  '/:pairSymbol/info',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      // Express already decoded the path segment; decoding again would turn
      // a literal '%' into a URIError (500).
      const parsed = parsePairSymbol(undefined, req.params.pairSymbol);
      if (!parsed.ok) {
        return res.status(400).json({
          error: 'Invalid pair symbol',
          code: 'VALIDATION_ERROR',
        });
      }
      const { symbol } = parsed;

      // Fetch pair metadata from DB
      const pair = await prisma.pair.findUnique({ where: { symbol } });
      if (!pair) {
        return res.status(404).json({ error: 'Pair not found' });
      }

      // Fetch on-chain stats from SubQuery (graceful fallback)
      let pairStats = null;
      try {
        if (subqueryClient.isEnabled()) {
          pairStats = await subqueryClient.getPairStats(symbol);
        }
      } catch {
        // SubQuery offline — continue with DB-only data
      }

      res.json({
        pair: {
          symbol: pair.symbol,
          baseName: pair.baseName,
          quoteName: pair.quoteName,
          baseToken: pair.baseToken,
          quoteToken: pair.quoteToken,
          pairAddress: pair.pairAddress || null,
          baseDecimals: pair.baseDecimals,
          quoteDecimals: pair.quoteDecimals,
          makerFeeBps: pair.makerFeeBps,
          takerFeeBps: pair.takerFeeBps,
          listingDate: pair.createdAt,
        },
        onChain: pairStats
          ? {
              swapCount: pairStats.swapCount,
              volumeToken0: pairStats.volumeToken0,
              volumeToken1: pairStats.volumeToken1,
              lastSwapAt: pairStats.lastSwapAt,
            }
          : null,
      });
    } catch (err) {
      next(err);
    }
  },
);

export default router;
