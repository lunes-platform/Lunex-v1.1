import { Decimal } from '@prisma/client/runtime/library';
import { ApiPromise, Keyring, WsProvider } from '@polkadot/api';
import { ContractPromise } from '@polkadot/api-contract';
import { cryptoWaitReady, decodeAddress } from '@polkadot/util-crypto';
import { u8aEq } from '@polkadot/util';
import prisma from '../db';
import { config } from '../config';
import { log } from '../utils/logger';
import { readContractMetadataAsync } from '../utils/contractMetadata';
import { waitForFinalizedTx } from '../utils/finalizedTx';
import { dryRunGasLimit, txGasLimit } from '../utils/contractGas';
import { readContractOptionalAccount } from '../utils/contractResult';
import { accountAddressFilter, isSameAccount } from '../utils/validation';
import {
  asymmetricService,
  isCoolingDown,
  isProfitableToRebalance,
} from './asymmetricService';

// ─── Constants ──────────────────────────────────────────────────

const EXPONENTIAL_BACKOFF_BASE_MS = 10_000; // 10s → 20s → 40s
const ACCOUNT_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,64}$/;
const PLANCKS_PER_UNIT = new Decimal('1000000000000');

function unitsToPlancks(value: string | number) {
  return BigInt(new Decimal(value).mul(PLANCKS_PER_UNIT).toFixed(0));
}

function plancksToUnits(value: string | number | bigint) {
  return new Decimal(value.toString()).div(PLANCKS_PER_UNIT).toNumber();
}

// ─── Contract rejection ─────────────────────────────────────────

/**
 * The AsymmetricPair contract itself refused the call (the dry-run returned
 * `Ok(Err(..))` / REVERT). Deterministic: resubmitting the same call cannot
 * succeed, so it must never be signed, retried or counted as a retry.
 * Callers match on `code` rather than `instanceof` so module mocks keep working.
 */
export class AsymmetricContractRejectedError extends Error {
  readonly code = 'ASYMMETRIC_CONTRACT_REJECTED';

  constructor(readonly contractError: string) {
    super(`AsymmetricPair rejected the curve update: ${contractError}`);
    this.name = 'AsymmetricContractRejectedError';
  }
}

function errorVariantName(err: unknown) {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') return Object.keys(err)[0] ?? 'Unknown';
  return String(err);
}

/**
 * Name of the contract-level rejection in an `update_curve_parameters`
 * dry-run, or null when the message would succeed. pallet-contracts reports
 * a contract `Err` as a successful dispatch (`result.isOk`) carrying the
 * REVERT flag, so `result.isErr` alone never sees it.
 */
function dryRunRejection(result: any, output: any): string | null {
  const json = typeof output?.toJSON === 'function' ? output.toJSON() : null;
  if (json && typeof json === 'object') {
    const langError = json.err ?? json.Err;
    if (langError !== undefined && langError !== null) {
      return errorVariantName(langError);
    }
    const inner = json.ok ?? json.Ok;
    const contractError =
      inner && typeof inner === 'object' ? (inner.err ?? inner.Err) : null;
    if (contractError !== undefined && contractError !== null) {
      return errorVariantName(contractError);
    }
  }
  if (result?.isOk && result.asOk?.flags?.isRevert) return 'Reverted';
  return null;
}

// ─── Rebalancer Service ─────────────────────────────────────────

class RebalancerService {
  private api: ApiPromise | null = null;
  private relayer: ReturnType<Keyring['addFromUri']> | null = null;
  private initPromise: Promise<boolean> | null = null;
  private asymmetricPairAbi: any = null;

  private isConfigured() {
    return Boolean(config.blockchain.wsUrl && config.blockchain.relayerSeed);
  }

  isEnabled() {
    return this.isConfigured();
  }

  async ensureReady() {
    if (!this.isConfigured()) return false;
    if (!this.initPromise) this.initPromise = this.initialize();
    return this.initPromise;
  }

  private async initialize() {
    try {
      await cryptoWaitReady();
      const provider = new WsProvider(config.blockchain.wsUrl);
      this.api = await ApiPromise.create({ provider });
      await this.api.isReady;

      const keyring = new Keyring({ type: 'sr25519' });
      this.relayer = keyring.addFromUri(config.blockchain.relayerSeed);

      // Load ABI if available (graceful — contract may not be deployed yet)
      try {
        this.asymmetricPairAbi =
          await readContractMetadataAsync('AsymmetricPair');
      } catch (err: unknown) {
        log.warn(
          { err },
          '[Rebalancer] AsymmetricPair ABI not found — on-chain updates disabled',
        );
      }

      log.info('[Rebalancer] Sentinel ready');
      return true;
    } catch (error) {
      log.error({ err: error }, '[Rebalancer] Failed to initialize');
      return false;
    }
  }

  // ─── Main entry point called by socialIndexerService ──────────

  /**
   * Triggered when the on-chain indexer detects an AsymmetricSwapExecuted event.
   * Runs the full Sentinel safety pipeline before calling the Relayer.
   */
  async handleCurveExecution(
    pairAddress: string,
    userAddress: string,
    acquiredAmount: number,
  ) {
    // The event carries addresses in the chain's SS58 prefix while rows may
    // be stored under another encoding (M-09): rows are scoped by pair and
    // the account match runs on bytes, in memory.
    const candidates = await prisma.asymmetricStrategy.findMany({
      where: {
        pairAddress: accountAddressFilter(pairAddress),
        isAutoRebalance: true,
        status: { in: ['ACTIVE', 'COOLING_DOWN'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    const accountStrategies = candidates.filter((row) =>
      isSameAccount(row.userAddress, userAddress),
    );
    const strategy = accountStrategies[0];

    if (!strategy) {
      log.warn(
        { pairAddress, userAddress },
        '[Rebalancer] No user-bound asymmetric strategy found for execution event',
      );
      return;
    }

    // AI agent managing this — backend stays out. Legacy duplicate rows for
    // the same account + contract count too, whichever row comes first.
    if (accountStrategies.some((row) => row.agentId)) return;

    await this.safeRebalance(strategy, acquiredAmount);
  }

  async getRelayerAddress() {
    if (this.relayer) {
      return this.relayer.address;
    }

    if (!config.blockchain.relayerSeed) {
      return null;
    }

    await cryptoWaitReady();
    const keyring = new Keyring({ type: 'sr25519' });
    return keyring.addFromUri(config.blockchain.relayerSeed).address;
  }

  async getManager(contractAddress: string) {
    const isReady = await this.ensureReady();
    const caller = await this.getRelayerAddress();
    if (!isReady || !caller || !this.api || !this.asymmetricPairAbi) {
      return null;
    }

    const contract = new ContractPromise(
      this.api as any,
      this.asymmetricPairAbi,
      contractAddress,
    );
    const { output, result } = await contract.query.getManager(caller, {
      gasLimit: dryRunGasLimit(this.api),
      storageDepositLimit: null,
    });

    if (result.isErr || !output) {
      throw new Error('Failed to query asymmetric manager');
    }
    return readContractOptionalAccount(output);
  }

  async isManagedByRelayer(contractAddress: string) {
    const [managerAddress, relayerAddress] = await Promise.all([
      this.getManager(contractAddress),
      this.getRelayerAddress(),
    ]);

    if (!managerAddress || !relayerAddress) return false;
    if (managerAddress === relayerAddress) return true;
    return u8aEq(decodeAddress(managerAddress), decodeAddress(relayerAddress));
  }

  /** On-chain limits the owner put on the manager; null when not ready. */
  async getGuardrails(contractAddress: string) {
    const isReady = await this.ensureReady();
    const caller = await this.getRelayerAddress();
    if (!isReady || !caller || !this.api || !this.asymmetricPairAbi) {
      return null;
    }

    const contract = new ContractPromise(
      this.api as any,
      this.asymmetricPairAbi,
      contractAddress,
    );
    const { output, result } = await contract.query.getGuardrails(caller, {
      gasLimit: dryRunGasLimit(this.api),
      storageDepositLimit: null,
    });

    if (result.isErr || !output) {
      throw new Error('Failed to query asymmetric guardrails');
    }

    const json = output.toJSON() as any;
    const guardrails = json?.ok ?? json?.Ok;
    const canChangeCapacity =
      guardrails?.canChangeCapacity ?? guardrails?.can_change_capacity;
    if (typeof canChangeCapacity !== 'boolean') {
      throw new Error('Malformed asymmetric guardrails response');
    }

    return {
      gammaMin: Number(guardrails.gammaMin ?? guardrails.gamma_min),
      gammaMax: Number(guardrails.gammaMax ?? guardrails.gamma_max),
      canChangeCapacity,
    };
  }

  /**
   * Why the relayer cannot change this pair's capacity right now, or null
   * when it can. Read-only (no gas). Throws when the chain cannot be read.
   */
  private async capacityUpdateBlocker(contractAddress: string) {
    if (!(await this.isManagedByRelayer(contractAddress))) {
      return 'NOT_DELEGATED';
    }
    const guardrails = await this.getGuardrails(contractAddress);
    if (!guardrails) throw new Error('Asymmetric guardrails unavailable');
    return guardrails.canChangeCapacity ? null : 'CAPACITY_CHANGE_NOT_ALLOWED';
  }

  /** A rebalance that cannot succeed: nothing is sent, nothing is retried. */
  private async skipRebalance(strategy: any, reason: string) {
    log.warn(
      { strategyId: strategy.id, pairAddress: strategy.pairAddress, reason },
      '[Sentinel] Rebalance skipped. No transaction sent',
    );
    await asymmetricService.recordSkipped(strategy.id, reason);
  }

  async getCurveState(contractAddress: string, isBuySide: boolean) {
    const isReady = await this.ensureReady();
    const caller = await this.getRelayerAddress();
    if (!isReady || !caller || !this.api || !this.asymmetricPairAbi) {
      return null;
    }

    const contract = new ContractPromise(
      this.api as any,
      this.asymmetricPairAbi,
      contractAddress,
    );
    const { output, result } = isBuySide
      ? await contract.query.getBuyCurve(caller, {
          gasLimit: dryRunGasLimit(this.api),
          storageDepositLimit: null,
        })
      : await contract.query.getSellCurve(caller, {
          gasLimit: dryRunGasLimit(this.api),
          storageDepositLimit: null,
        });

    if (result.isErr || !output) {
      return null;
    }

    const json = output.toJSON() as any;
    const curve = json?.ok ?? json;

    return {
      k: plancksToUnits(curve?.k ?? 0),
      gamma: Number(curve?.gamma ?? 0),
      maxCapacity: plancksToUnits(
        curve?.maxCapacityX0 ?? curve?.max_capacity_x0 ?? 0,
      ),
      feeBps: Number(curve?.feeBps ?? curve?.fee_bps ?? 0),
      currentVolume: plancksToUnits(
        curve?.currentVolume ?? curve?.current_volume ?? 0,
      ),
    };
  }

  // ─── Sentinel safety pipeline ──────────────────────────────────

  private async safeRebalance(strategy: any, acquiredAmount: number) {
    // 1. Cooldown — accumulate, don't send
    if (isCoolingDown(strategy.lastRebalancedAt)) {
      await asymmetricService.accumulatePending(strategy.id, acquiredAmount);
      return;
    }

    // 2. Profitability — avoid burning gas on dust
    const pendingTotal =
      parseFloat(strategy.pendingAmount.toString()) + acquiredAmount;
    if (!isProfitableToRebalance(pendingTotal)) {
      await asymmetricService.accumulatePending(strategy.id, acquiredAmount);
      return;
    }

    // 3. Health check — reuse the existing /health endpoint data
    try {
      const health = await this.getSystemHealth(strategy.pairAddress);
      if (health.spread > 1000 || health.oracleAge > 120) {
        log.warn(
          { pairAddress: strategy.pairAddress },
          '[Sentinel] High volatility. Rebalance deferred',
        );
        return;
      }
    } catch {
      log.warn('[Sentinel] Health check unavailable. Rebalance deferred');
      return;
    }

    // 4. Execute with exponential backoff retry
    await this.executeWithRetry(strategy, pendingTotal);
  }

  private async executeWithRetry(strategy: any, totalAmount: number) {
    const isReady = await this.ensureReady();
    if (!isReady || !this.relayer || !this.api || !this.asymmetricPairAbi) {
      log.warn('[Sentinel] Not ready for on-chain execution — skipping');
      return;
    }

    // Pre-flight on free reads: never spend relayer gas on a call the
    // contract is certain to reject (no delegation / guardrails).
    let blocker: string | null;
    try {
      blocker = await this.capacityUpdateBlocker(strategy.pairAddress);
    } catch (error) {
      // Fail closed: nothing is signed without a readable on-chain state.
      log.warn(
        { err: error, strategyId: strategy.id },
        '[Sentinel] Pre-flight read failed. Rebalance deferred',
      );
      return;
    }
    if (blocker) {
      await this.skipRebalance(strategy, blocker);
      return;
    }

    for (let attempt = 0; attempt < asymmetricService.MAX_RETRIES; attempt++) {
      try {
        if (attempt > 0) {
          const delay = EXPONENTIAL_BACKOFF_BASE_MS * Math.pow(2, attempt - 1);
          await sleep(delay);
        }

        const txHash = await this.sendUpdateCurveTx(strategy, {
          isBuySide: false,
          newMaxCapacity: totalAmount,
        });
        await asymmetricService.markRebalancedSuccess(strategy.id);

        await prisma.asymmetricRebalanceLog.create({
          data: {
            strategyId: strategy.id,
            side: 'SELL', // After buy accumulation, we update the sell curve
            trigger: 'AUTO_REBALANCER',
            acquiredAmount: new Decimal(totalAmount),
            newCapacity: new Decimal(totalAmount),
            txHash,
            status: 'SUCCESS',
          },
        });

        log.info(
          { userAddress: strategy.userAddress, txHash },
          '[Sentinel] Rebalanced successfully',
        );
        return;
      } catch (error) {
        if (error instanceof AsymmetricContractRejectedError) {
          // Same call, same answer: retrying would only burn relayer fees.
          await this.skipRebalance(
            strategy,
            `CONTRACT_REJECTED:${error.contractError}`,
          );
          return;
        }

        const errorMsg = error instanceof Error ? error.message : String(error);
        log.error(
          { attempt: attempt + 1, errorMsg },
          '[Sentinel] Rebalance attempt failed',
        );

        const suspended = await asymmetricService.recordFailure(
          strategy.id,
          errorMsg,
        );

        await prisma.asymmetricRebalanceLog.create({
          data: {
            strategyId: strategy.id,
            side: 'SELL',
            trigger: 'AUTO_REBALANCER',
            acquiredAmount: new Decimal(totalAmount),
            newCapacity: new Decimal(0),
            status: 'FAILED',
          },
        });

        if (suspended) {
          log.error(
            {
              strategyId: strategy.id,
              maxRetries: asymmetricService.MAX_RETRIES,
            },
            '[Sentinel] Strategy SUSPENDED_ERROR after max failures',
          );
          return;
        }
      }
    }
  }

  async executeAgentCurveUpdate(
    strategyId: string,
    input: {
      isBuySide: boolean;
      newGamma?: number;
      newMaxCapacity?: string;
      newFeeTargetBps?: number;
    },
  ) {
    const strategy = await prisma.asymmetricStrategy.findUnique({
      where: { id: strategyId },
    });
    if (!strategy) throw new Error('Strategy not found');

    if (!(await this.isManagedByRelayer(strategy.pairAddress))) {
      throw new Error(
        'Relayer is not delegated as manager on this AsymmetricPair',
      );
    }

    const txHash = await this.sendUpdateCurveTx(strategy, input);
    const updated = await asymmetricService.applyCurveParams(strategyId, input);

    await prisma.asymmetricRebalanceLog.create({
      data: {
        strategyId,
        side: input.isBuySide ? 'BUY' : 'SELL',
        trigger: 'AI_AGENT',
        acquiredAmount: new Decimal(0),
        newCapacity: new Decimal(
          input.newMaxCapacity ??
            (input.isBuySide
              ? strategy.buyMaxCapacity.toString()
              : strategy.sellMaxCapacity.toString()),
        ),
        txHash,
        status: 'SUCCESS',
      },
    });

    return { strategy: updated, txHash };
  }

  private async sendUpdateCurveTx(
    _strategy: any,
    input: {
      isBuySide: boolean;
      newGamma?: number;
      newMaxCapacity?: string | number;
      newFeeTargetBps?: number;
    },
  ): Promise<string> {
    if (!this.api || !this.relayer || !this.asymmetricPairAbi) {
      throw new Error('Rebalancer not initialized');
    }

    const contract = new ContractPromise(
      this.api as any,
      this.asymmetricPairAbi,
      _strategy.pairAddress,
    );

    const nextCapacity =
      input.newMaxCapacity !== undefined
        ? unitsToPlancks(input.newMaxCapacity)
        : null;

    // Dry-run to estimate gas (same pattern as settlementService.ts)
    const { gasRequired, result, output } =
      await contract.query.updateCurveParameters(
        this.relayer.address,
        { gasLimit: dryRunGasLimit(this.api), storageDepositLimit: null },
        input.isBuySide,
        input.newGamma ?? null,
        nextCapacity,
        input.newFeeTargetBps ?? null,
      );

    if (result.isErr) {
      throw new Error(`[Rebalancer] Gas dry-run failed: ${result.toString()}`);
    }

    // A contract-level Err is a "successful" dispatch: submitting it would
    // pay for an extrinsic that reverts. Abort before anything is signed.
    const rejection = dryRunRejection(result, output);
    if (rejection) throw new AsymmetricContractRejectedError(rejection);

    return waitForFinalizedTx('rebalancer.updateCurveParameters', (callback) =>
      contract.tx
        .updateCurveParameters(
          {
            gasLimit: txGasLimit(this.api!, gasRequired),
            storageDepositLimit: null,
          },
          input.isBuySide,
          input.newGamma ?? null,
          nextCapacity,
          input.newFeeTargetBps ?? null,
        )
        .signAndSend(this.relayer!, callback),
    );
  }

  // ─── Health check (reuses existing /health logic) ──────────────

  private async getSystemHealth(pairAddress: string) {
    if (!ACCOUNT_REGEX.test(pairAddress)) {
      return { spread: 0, oracleAge: 0 };
    }

    // Try to derive spread from the orderbook if we can resolve a pair symbol
    const pair = await prisma.pair.findFirst({
      where: { pairAddress },
      select: { symbol: true },
    });

    let spread = 0;
    let oracleAge = 0;

    if (pair?.symbol) {
      // 1. Orderbook spread
      const { orderbookManager } = await import('../utils/orderbook');
      const book = orderbookManager.get(pair.symbol);
      if (book) {
        const bestBid = book.getBestBid();
        const bestAsk = book.getBestAsk();
        const lastUpdated = book.getLastUpdatedAt();

        if (bestBid !== null && bestAsk !== null && bestBid > 0) {
          const mid = (bestBid + bestAsk) / 2;
          spread = Math.round(((bestAsk - bestBid) / mid) * 10_000); // BPS
        }

        if (lastUpdated !== null) {
          oracleAge = Math.floor((Date.now() - lastUpdated) / 1000); // seconds
        }
      }

      // 2. Margin price health monitor (check if pair is operationally blocked)
      const { marginService } = await import('./marginService');
      const health = marginService.getPriceHealth(pair.symbol);
      if (health.pairs.length > 0) {
        const pairHealth = health.pairs[0];
        if (pairHealth.isOperationallyBlocked) {
          spread = 10_000; // Force-defer: treat blocked pair as extreme spread
        }
      }
    }

    return { spread, oracleAge };
  }
}

// ─── Utility ────────────────────────────────────────────────────

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const rebalancerService = new RebalancerService();
