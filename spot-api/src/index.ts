import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import crypto from 'crypto';
import path from 'path';
import { config } from './config';
import prisma from './db';
import { createWebSocketServer } from './websocket/server';
import { rehydrateOrderbooks } from './services/orderbookBootstrapService';
import { paginationMiddleware } from './middleware/pagination';
import { errorHandler } from './middleware/errors';
import { requireAdminOrInternal } from './middleware/adminGuard';
import { securityShield } from './middleware/securityShield';
import { responseSanitizer } from './middleware/responseSanitizer';
import { log } from './utils/logger';
import {
  metricsRegistry,
  httpRequestDuration,
  redisHealthy as redisHealthyGauge,
  dbHealthy as dbHealthyGauge,
  pendingSettlements as pendingSettlementsGauge,
  reconcileRequiredSettlements as reconcileRequiredSettlementsGauge,
  blockchainConnected as blockchainConnectedGauge,
  vaultTotalEquity,
  copytradeWalletContinuationsPending,
} from './utils/metrics';
import { redisHealthy, disconnectRedis } from './utils/redis';
import { vaultReconciliationService } from './services/vaultReconciliationService';
import { collectProductionConfigErrors } from './utils/productionGuards';
import { toExpressTrustProxy } from './utils/trustProxy';
import {
  buildCorsOptions,
  buildHelmetOptions,
  createHttpsEnforcer,
} from './utils/httpSecurity';

// Routes
import pairsRouter from './routes/pairs';
import ordersRouter from './routes/orders';
import tradesRouter from './routes/trades';
import candlesRouter from './routes/candles';
import orderbookRouter from './routes/orderbook';
import socialRouter from './routes/social';
import copytradeRouter from './routes/copytrade';
import marginRouter from './routes/margin';
import affiliateRouter from './routes/affiliate';
import agentsRouter from './routes/agents';
import strategiesRouter from './routes/strategies';
import executionRouter from './routes/execution';
import tradeApiRouter from './routes/tradeApi';
import asymmetricRouter from './routes/asymmetric';
import routerRouter from './routes/router';
import listingRouter from './routes/listing';
import governanceRouter from './routes/governance';
import tokenRegistryRouter from './routes/tokenRegistry';
import favoritesRouter from './routes/favorites';
import marketInfoRouter from './routes/marketInfo';
import rewardsRouter from './routes/rewards';
import balancesRouter from './routes/balances';
import adminRouter from './routes/admin';
import authRouter from './routes/auth';
import feedbackRouter from './routes/feedback';
import { attachReadSession } from './middleware/readSession';
import { rewardScheduler } from './services/rewardScheduler';
import { copytradeWalletContinuationScheduler } from './services/copytradeWalletContinuationScheduler';
import { settlementService } from './services/settlementService';
import { socialAnalyticsPipeline } from './services/socialAnalyticsPipeline';
import {
  tradeSettlementService,
  PENDING_SETTLEMENT_STATUSES,
} from './services/tradeSettlementService';
import { marginService } from './services/marginService';
import { rebalancerService } from './services/rebalancerService';
import { strategyService } from './services/strategyService';
import { setStakeChainVerifier } from './services/agentService';
import { stakingChainVerifier } from './services/stakeChainVerifier';
import { copytradeService } from './services/copytradeService';

// ─── Crash Handlers ──────────────────────────────────────────────
// Schedulers (rewardScheduler, copytradeWalletContinuationScheduler, etc.) use
// setInterval with async callbacks — without these handlers, an unhandled
// rejection would crash the process silently, with no structured log of the
// cause. We exit with code 1 so the orchestrator (Docker / k8s) restarts us.
process.on('unhandledRejection', (reason: unknown) => {
  log.fatal({ err: reason }, 'Unhandled promise rejection — shutting down');
  process.exit(1);
});

process.on('uncaughtException', (err: Error) => {
  log.fatal({ err }, 'Uncaught exception — shutting down');
  process.exit(1);
});

// ─── Startup secrets validation ──────────────────────────────────
// RELAYER_SEED is a Substrate mnemonic / raw seed — treat it like a private key.
// In production it MUST be injected by the deployment platform (e.g. AWS Secrets
// Manager, Kubernetes Secret, Vault agent) and never stored in a committed file.
function assertProductionSecrets() {
  const errors = collectProductionConfigErrors(config);
  if (errors.length > 0) {
    for (const error of errors) {
      log.error(`FATAL: ${error}`);
    }
    process.exit(1);
  }
}

assertProductionSecrets();

const app = express();
app.disable('x-powered-by');

// ─── Trust Proxy (required for rate limiting behind nginx/load balancer) ──
// Hop count or CIDR list (TRUST_PROXY); same semantics as the WS server.
// Mandatory in production (productionGuards) so req.ip is the real client.
if (config.trustProxy !== false) {
  app.set('trust proxy', toExpressTrustProxy(config.trustProxy));
}

if (config.signing.acceptLegacy) {
  log.warn(
    { isProd: config.isProd },
    '[SECURITY] SIGNING_ACCEPT_LEGACY is on — unbound lunex-auth / lunex-order-v2 signatures are accepted (deprecated)',
  );
}

if (!config.signing.genesisHash) {
  // The DEX binds v3 signatures to api.genesisHash, so with this unset every
  // order/auth signed in the UI fails with "Invalid signature".
  log.warn(
    '[Signing] LUNES_GENESIS_HASH is empty — signatures from the DEX (bound to the chain genesis) will be rejected',
  );
}

// ─── Security Headers ────────────────────────────────────────────
app.use(helmet(buildHelmetOptions(config.isProd)));

// ─── Application Shield ──────────────────────────────────────────
app.use(securityShield());
app.use(responseSanitizer());

// ─── CORS ────────────────────────────────────────────────────────
// Routes that REQUIRE browser origin (trading, user-facing)
const STRICT_CORS_ROUTES = [
  '/api/v1/orders',
  '/api/v1/trades',
  '/api/v1/trade',
  '/api/v1/social',
  '/api/v1/copytrade',
  '/api/v1/margin',
];

if (config.isProd && config.cors.allowedOrigins.length === 0) {
  log.error('FATAL: CORS_ALLOWED_ORIGINS must be configured in production');
  process.exit(1);
}

const corsOptions = buildCorsOptions({
  isProd: config.isProd,
  allowedOrigins: config.cors.allowedOrigins,
});
app.use(cors(corsOptions));

// Strict CORS enforcement: reject no-origin on trading routes in production
if (config.isProd) {
  for (const route of STRICT_CORS_ROUTES) {
    app.use(route, (req, res, next) => {
      const origin = req.headers.origin;
      const hasApiKey = Boolean(req.headers['x-api-key']);
      const isTrustedMcpClient = req.headers['x-lunex-client'] === 'mcp';
      const signedQuery = req.query as Record<string, unknown>;
      const hasSignedQueryAuth =
        typeof signedQuery.signature === 'string' &&
        typeof signedQuery.nonce === 'string' &&
        signedQuery.timestamp !== undefined;
      // Read-session bearer (validated by the route; never authorizes writes)
      const hasReadSessionBearer =
        typeof req.headers.authorization === 'string' &&
        /^Bearer\s+lxs1\./i.test(req.headers.authorization);
      if (!origin) {
        // Allow authenticated server-to-server traffic (MCP/agents/CLI) even
        // without browser Origin header.
        if (
          hasApiKey ||
          hasSignedQueryAuth ||
          hasReadSessionBearer ||
          isTrustedMcpClient
        ) {
          return next();
        }
        return res.status(403).json({
          error: 'Origin header required for this endpoint',
          code: 'CORS_STRICT',
        });
      }
      next();
    });
  }
}

// ─── Body Parser ─────────────────────────────────────────────────
// 100KB global default — orders, signatures, and admin payloads are all small.
// Listing application uploads (the only legitimate large body) get a higher
// per-route limit applied below before the global parser sees them.
app.use('/api/v1/listing', express.json({ limit: '2mb' }));
app.use(express.json({ limit: '100kb' }));

// ─── Static: token logos ─────────────────────────────────────────
app.use(
  '/tokens',
  express.static(path.join(__dirname, '..', 'public', 'tokens'), {
    maxAge: '7d',
    immutable: true,
  }),
);

// ─── Request ID Tracking ─────────────────────────────────────────
app.use((req, res, next) => {
  const requestId =
    (req.headers['x-request-id'] as string) || crypto.randomUUID();
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('X-API-Version', '1.0');
  (req as any).requestId = requestId;
  next();
});

// ─── HTTPS Enforcement (production) ──────────────────────────────
// Redirect target is PUBLIC_API_ORIGIN, never the Host header (BE-22).
// Requests accepted on INTERNAL_HTTP_PORT (private network only) are exempt.
if (config.isProd) {
  app.use(
    createHttpsEnforcer(config.publicApiOrigin, {
      internalPort: config.internalHttpPort,
    }),
  );
}

// ─── HTTP Metrics Middleware ─────────────────────────────────────
app.use((req, res, next) => {
  const end = httpRequestDuration.startTimer();
  res.on('finish', () => {
    const route = (req.route?.path as string | undefined) ?? req.path;
    end({ method: req.method, route, status_code: String(res.statusCode) });
  });
  next();
});

// ─── Rate Limiting ───────────────────────────────────────────────
const apiLimiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.maxRequests,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later' },
});
app.use('/api/', apiLimiter);

// Stricter rate limit for order creation / cancellation
const orderLimiter = rateLimit({
  windowMs: 1000,
  max: config.rateLimit.orderMax,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Order rate limit exceeded' },
});
app.use('/api/v1/orders', orderLimiter);

// Swap endpoint rate limit (10 req/s)
const swapLimiter = rateLimit({
  windowMs: 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Swap rate limit exceeded' },
});
app.use('/api/v1/trade', swapLimiter);

// Agent signal rate limit (5 req/s)
const agentLimiter = rateLimit({
  windowMs: 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Agent signal rate limit exceeded' },
});
app.use('/api/v1/agents', agentLimiter);
app.use('/api/v1/execution', agentLimiter);

// Read-session issuance / revocation (30 req/min per IP)
const sessionLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Session rate limit exceeded' },
});
app.use('/api/v1/auth', sessionLimiter);

// ─── API Routes ──────────────────────────────────────────────────
app.use('/api/', paginationMiddleware());
app.use('/api/', attachReadSession());
app.use('/api/v1/auth', authRouter);
app.use('/api/v1/pairs', pairsRouter);
app.use('/api/v1/orders', ordersRouter);
app.use('/api/v1/trades', tradesRouter);
app.use('/api/v1/candles', candlesRouter);
app.use('/api/v1/orderbook', orderbookRouter);
app.use('/api/v1/social', socialRouter);
app.use('/api/v1/copytrade', copytradeRouter);
app.use('/api/v1/margin', marginRouter);
app.use('/api/v1/affiliate', affiliateRouter);
app.use('/api/v1/agents', agentsRouter);
app.use('/api/v1/strategies', strategiesRouter);
app.use('/api/v1/execution', executionRouter);
app.use('/api/v1/trade', tradeApiRouter);
app.use('/api/v1/asymmetric', asymmetricRouter);
app.use('/api/v1/route', routerRouter);
app.use('/api/v1/listing', listingRouter);
app.use('/api/v1/governance', governanceRouter);
app.use('/api/v1/tokens', tokenRegistryRouter);
app.use('/api/v1/user', favoritesRouter);
app.use('/api/v1/markets', marketInfoRouter);
app.use('/api/v1/rewards', rewardsRouter);
app.use('/api/v1/balances', balancesRouter);
app.use('/api/v1/admin', adminRouter);
// Beta feedback + client error telemetry (absolute paths below /api/v1).
app.use('/api/v1', feedbackRouter);

// ─── Health & Metrics ────────────────────────────────────────────
app.get('/health', async (_req, res) => {
  let dbOk = false;
  let redisOk = false;
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbOk = true;
  } catch {
    // DB is down
  }
  try {
    redisOk = await redisHealthy();
  } catch {
    // Redis is down
  }

  dbHealthyGauge.set(dbOk ? 1 : 0);
  redisHealthyGauge.set(redisOk ? 1 : 0);

  // Redis is critical — matching engine, nonce replay protection, and rate
  // limiters all depend on it. Reporting OK while Redis is down would let the
  // load balancer route traffic to a half-functional instance.
  const overallOk = dbOk && redisOk;
  const status = overallOk ? 'ok' : 'degraded';
  res.status(overallOk ? 200 : 503).json({
    status,
    timestamp: new Date().toISOString(),
    db: dbOk ? 'connected' : 'disconnected',
    redis: redisOk ? 'connected' : 'unavailable',
  });
});

// Margin price-feed health is operational detail: admin/internal only (BE-18).
app.get('/health/details', requireAdminOrInternal, (_req, res) => {
  res.json({
    timestamp: new Date().toISOString(),
    marginPriceHealth: marginService.getPriceHealthSummary(),
  });
});

app.get('/metrics', requireAdminOrInternal, async (_req, res) => {
  try {
    const [
      equity,
      pendingWallet,
      pendingSettlementsCount,
      reconcileRequiredCount,
    ] = await Promise.all([
      prisma.copyVault.aggregate({ _sum: { totalEquity: true } }),
      copytradeService.countPendingWalletContinuations(),
      prisma.trade.count({
        where: { settlementStatus: { in: [...PENDING_SETTLEMENT_STATUSES] } },
      }),
      prisma.trade.count({
        where: { settlementStatus: 'RECONCILE_REQUIRED' },
      }),
    ]);

    vaultTotalEquity.set(
      parseFloat(equity._sum.totalEquity?.toString() ?? '0'),
    );
    copytradeWalletContinuationsPending.set(pendingWallet.count);
    pendingSettlementsGauge.set(pendingSettlementsCount);
    reconcileRequiredSettlementsGauge.set(reconcileRequiredCount);
    dbHealthyGauge.set(1);

    try {
      redisHealthyGauge.set((await redisHealthy()) ? 1 : 0);
    } catch {
      redisHealthyGauge.set(0);
    }

    try {
      blockchainConnectedGauge.set(
        (await settlementService.ensureReady()) ? 1 : 0,
      );
    } catch {
      blockchainConnectedGauge.set(0);
    }
  } catch {
    // Non-fatal — scrape still returns metrics with previous values
    dbHealthyGauge.set(0);
  }

  res.setHeader('Content-Type', metricsRegistry.contentType);
  res.send(await metricsRegistry.metrics());
});

// ─── Error Handler (must be AFTER all routes) ────────────────────
app.use(errorHandler());

// ─── Startup ─────────────────────────────────────────────────────
let httpServer: ReturnType<typeof app.listen> | null = null;
let internalHttpServer: ReturnType<typeof app.listen> | null = null;
let wsServer: ReturnType<typeof createWebSocketServer> | null = null;
let settlementRetryTimer: NodeJS.Timeout | null = null;
let strategySyncTimer: NodeJS.Timeout | null = null;

async function main() {
  try {
    await prisma.$connect();
    log.info('Database connected');

    const { restoredOrders, restoredBooks } = await rehydrateOrderbooks();
    log.info(
      `Orderbooks rehydrated: ${restoredOrders} orders across ${restoredBooks} books`,
    );

    await settlementService.ensureReady();
    await rebalancerService.ensureReady();

    // Wire the on-chain stake verifier so verifyStake() can confirm agent
    // stakes against the Staking contract instead of trusting user input.
    setStakeChainVerifier(stakingChainVerifier);

    const recovery = await tradeSettlementService.retryPendingSettlements();
    log.info(
      `Trade settlement recovery: ${recovery.processed} trades (${recovery.settled} settled, ${recovery.failed} failed)`,
    );

    await socialAnalyticsPipeline.start();
    vaultReconciliationService.start();
    copytradeWalletContinuationScheduler.start();

    settlementRetryTimer = setInterval(() => {
      tradeSettlementService.retryPendingSettlements().catch((error) => {
        log.error({ err: error }, 'Trade settlement retry loop failed');
      });
    }, config.settlement.retryIntervalMs);

    // ─── Strategy Reputation Engine: sync every 6 h ─────────────
    const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
    const runStrategySyncOnce = async () => {
      try {
        const result = await strategyService.syncAllLeaderStrategies();
        log.info(result, '[StrategySync] reputation scores updated');
      } catch (err) {
        log.error({ err }, '[StrategySync] sync failed');
      }
    };
    // Run once at startup (non-blocking), then every 6 h
    runStrategySyncOnce();
    strategySyncTimer = setInterval(runStrategySyncOnce, SIX_HOURS_MS);

    // ─── Reward Distribution Scheduler ───────────────────────────
    rewardScheduler.start();

    httpServer = app.listen(config.port, () => {
      log.info(
        `Spot API running on http://localhost:${config.port} [${config.nodeEnv}]`,
      );
    });

    if (config.internalHttpPort > 0) {
      internalHttpServer = app.listen(config.internalHttpPort, () => {
        log.info(
          `Internal listener on port ${config.internalHttpPort} (private network only)`,
        );
      });
    }

    wsServer = createWebSocketServer(config.wsPort);
  } catch (error) {
    log.error({ err: error }, 'Failed to start server');
    process.exit(1);
  }
}

// ─── Graceful Shutdown ───────────────────────────────────────────
async function shutdown(signal: string) {
  log.info(`Received ${signal}, shutting down gracefully...`);

  if (httpServer) {
    httpServer.close(() => {
      log.info('HTTP server closed');
    });
  }
  if (internalHttpServer) {
    internalHttpServer.close(() => {
      log.info('Internal HTTP server closed');
    });
  }

  // Fecha o WS antes dos schedulers: clientes param de receber eventos de um
  // processo que está morrendo. wss.close() também limpa o heartbeat interno.
  if (wsServer) {
    for (const client of wsServer.clients) client.terminate();
    wsServer.close(() => log.info('WebSocket server closed'));
  }

  if (settlementRetryTimer) clearInterval(settlementRetryTimer);
  if (strategySyncTimer) clearInterval(strategySyncTimer);

  try {
    rewardScheduler.stop();
    vaultReconciliationService.stop();
    copytradeWalletContinuationScheduler.stop();
    socialAnalyticsPipeline.stop();
    // Settlements em voo: o claim otimista é idempotente e o recovery de boot
    // (recoverPendingSettlements) reprocessa pendências — não é preciso drenar.
    await prisma.$disconnect();
    await disconnectRedis();
    log.info('Database and Redis disconnected');
  } catch (err) {
    log.error({ err }, 'Error during shutdown');
  }

  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

main();

export default app;
