import { createHash, randomUUID } from 'node:crypto';
import {
  CONTRACT_LOCKING_STATES,
  EQUITY_MIN_TICKS,
  TERMINAL_ORDER_STATES,
  WORKING_ORDER_STATE_SET,
  computeNotionalCents,
  computeSideFavorableMidSubCents,
  formatSubCentsDisplay,
  formatSubCentsToBrokerPrice,
  getEquityMarketSessionStatus,
  getStartOfEasternDayMs,
  roundToTick,
  stepPriceByTicks,
  type Account,
  type EquityBrokerOrder,
  type EquityFlattenRequest,
  type EquityOrderIntent,
  type EquityOrderSubmitRequest,
  type EquityOrderWalkRequest,
  type EquityPosition,
  type GuardEvaluation,
  type LocalOrderRecord,
  type OrderState,
  type PortfolioSummary,
} from '@better-robinhood/shared';
import { AbortError, defaultClock, type Clock } from '../clock.js';
import type { SqliteLedger } from '../ledger/sqliteLedger.js';
import { McpToolError, type OfficialRobinhoodMcpClient } from '../mcp/officialMcpClient.js';
import { RequestLane, type RateGovernor } from '../mcp/rateGovernor.js';
import {
  equityInstrumentKey,
  evaluateEquityOrderGuards,
  isEquityBrokerOrderOpen,
  sumOpenWorkingEquitySellQty,
  type EquityQuoteSnapshot,
} from './equityGuardrails.js';
import {
  deriveDeterministicUuidV4,
  ExecutionError,
  GuardRejectedError,
  isCancelAlreadyTerminalError,
  type ToastPayload,
} from './executionEngine.js';
import {
  buildSmartChaseLadder,
  computeAdaptiveSmartDwellMs,
  computeLiveSmartChaseTarget,
  countSpreadTicks,
  formatPriceImprovementNote,
} from './smartChasePricing.js';

export interface EquityExecutionEngineOptions {
  mcpClient: OfficialRobinhoodMcpClient;
  ledger: SqliteLedger;
  rateGovernor?: Pick<RateGovernor, 'beginUrgentSaga' | 'endUrgentSaga'> & {
    getAvailableTotalTokens?: () => number;
  };
  clock?: Clock;
  ignoreMarketClosed?: boolean;
  reconcilePollDelayMs?: number;
  sagaPollDelayMs?: number;
  getAccount: (accountNumber: string) => Account | null;
  getPortfolio: (accountNumber?: string) => PortfolioSummary | null;
  getEquityQuote: (symbol: string) => EquityQuoteSnapshot | null;
  fetchFreshEquityQuote: (symbol: string) => Promise<EquityQuoteSnapshot | null>;
  refreshEquityPositions?: (accountNumber: string) => Promise<EquityPosition[]>;
  getEquityPositions: (accountNumber?: string) => EquityPosition[];
  getEquityOrders: (accountNumber?: string) => EquityBrokerOrder[];
  setEquityOrders: (orders: EquityBrokerOrder[], accountNumber?: string) => void;
  setEquityPositions: (positions: EquityPosition[], accountNumber?: string) => void;
  onOrderUpdate?: (order: LocalOrderRecord) => void;
  onOptimisticStateChanged?: () => void;
  onStateMutated?: (accountNumber?: string) => void;
  onToast?: (toast: ToastPayload) => void;
  onRefreshAfterTrade?: (accountNumber?: string) => Promise<void>;
}

function mapBrokerStateToLocal(state: string): OrderState {
  const s = state.trim().toLowerCase();
  if (s === 'filled') return 'FILLED';
  if (s === 'cancelled' || s === 'canceled' || s === 'expired' || s === 'voided') return 'CANCELLED';
  if (s === 'rejected' || s === 'failed') return 'REJECTED';
  if (s === 'partially_filled') return 'PARTIALLY_FILLED';
  if (
    s === 'pending_cancel' ||
    s === 'pending_cancelled' ||
    s === 'pending_canceled' ||
    s === 'cancelling' ||
    s === 'canceling'
  ) {
    return 'CANCEL_REQUESTED';
  }
  if (s === 'pending_approval' || s === 'awaiting_approval' || s === 'awaiting_broker_approval') {
    return 'AWAITING_BROKER_APPROVAL';
  }
  return 'ACCEPTED_WORKING';
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

function hashEquityIntent(intent: EquityOrderIntent): string {
  const normalizedIntent: EquityOrderIntent =
    intent.orderType === 'market' || intent.orderType === 'smart_chase'
      ? { ...intent, limitPriceSubCents: 0 }
      : intent;
  return createHash('sha256').update(canonicalStringify(normalizedIntent)).digest('hex');
}

export class EquityExecutionEngine {
  private static readonly CANCEL_CONFIRM_BACKOFF_MS = [60, 100, 150, 200] as const;
  private static readonly URGENT_QUOTE_MAX_AGE_MS = 1_000;
  private static readonly MAX_CANCEL_EPOCHS = 1_000;
  private static readonly RECONCILE_EXPIRE_GRACE_MS = 15_000;

  private readonly mcpClient: OfficialRobinhoodMcpClient;
  private readonly ledger: SqliteLedger;
  private readonly rateGovernor:
    | (Pick<RateGovernor, 'beginUrgentSaga' | 'endUrgentSaga'> & {
        getAvailableTotalTokens?: () => number;
      })
    | undefined;
  private readonly clock: Clock;
  private readonly ignoreMarketClosed: boolean;
  private readonly reconcilePollDelayMs: number;
  private readonly customSagaPollDelayMs: number | undefined;
  private readonly getAccount: (accountNumber: string) => Account | null;
  private readonly getPortfolio: (accountNumber?: string) => PortfolioSummary | null;
  private readonly getEquityQuote: (symbol: string) => EquityQuoteSnapshot | null;
  private readonly fetchFreshEquityQuote: (symbol: string) => Promise<EquityQuoteSnapshot | null>;
  private readonly refreshEquityPositions: ((accountNumber: string) => Promise<EquityPosition[]>) | undefined;
  private readonly getEquityPositions: (accountNumber?: string) => EquityPosition[];
  private readonly getEquityOrders: (accountNumber?: string) => EquityBrokerOrder[];
  private readonly setEquityOrders: (orders: EquityBrokerOrder[], accountNumber?: string) => void;
  private readonly setEquityPositions: (positions: EquityPosition[], accountNumber?: string) => void;
  private readonly onOrderUpdate: ((order: LocalOrderRecord) => void) | undefined;
  private readonly onOptimisticStateChanged: (() => void) | undefined;
  private readonly onStateMutated: ((accountNumber?: string) => void) | undefined;
  private readonly onToast: ((toast: ToastPayload) => void) | undefined;
  private readonly onRefreshAfterTrade: ((accountNumber?: string) => Promise<void>) | undefined;
  private readonly cancelEpochBySymbol = new Map<string, number>();
  private readonly orderSubmitCancelEpoch = new Map<string, number>();
  private readonly activeChaseControllers = new Map<string, Set<AbortController>>();
  private globalCancelEpoch = 0;
  private brokerRttEwmaMs = 0;
  private isClosed = false;

  constructor(opts: EquityExecutionEngineOptions) {
    this.mcpClient = opts.mcpClient;
    this.ledger = opts.ledger;
    this.rateGovernor =
      opts.rateGovernor ??
      (
        opts.mcpClient as {
          getRateGovernor?: () => Pick<RateGovernor, 'beginUrgentSaga' | 'endUrgentSaga'> & {
            getAvailableTotalTokens?: () => number;
          };
        }
      ).getRateGovernor?.();
    this.clock = opts.clock ?? defaultClock;
    this.ignoreMarketClosed = opts.ignoreMarketClosed ?? false;
    this.reconcilePollDelayMs = opts.reconcilePollDelayMs ?? 1_200;
    this.customSagaPollDelayMs = opts.sagaPollDelayMs;
    this.getAccount = opts.getAccount;
    this.getPortfolio = opts.getPortfolio;
    this.getEquityQuote = opts.getEquityQuote;
    this.fetchFreshEquityQuote = opts.fetchFreshEquityQuote;
    this.refreshEquityPositions = opts.refreshEquityPositions;
    this.getEquityPositions = opts.getEquityPositions;
    this.getEquityOrders = opts.getEquityOrders;
    this.setEquityOrders = opts.setEquityOrders;
    this.setEquityPositions = opts.setEquityPositions;
    this.onOrderUpdate = opts.onOrderUpdate;
    this.onOptimisticStateChanged = opts.onOptimisticStateChanged;
    this.onStateMutated = opts.onStateMutated;
    this.onToast = opts.onToast;
    this.onRefreshAfterTrade = opts.onRefreshAfterTrade;
  }

  private computeNativeReplaceFillAccounting(
    local: LocalOrderRecord | null,
    existingBroker: EquityBrokerOrder,
    nextBroker: EquityBrokerOrder,
  ): { totalFilled: number; incrementalDelta: number; cachePreviousFilledQty: number } {
    const nextMapped = mapBrokerStateToLocal(nextBroker.state);
    const nextProcessed =
      nextMapped === 'FILLED'
        ? Math.max(nextBroker.processedQuantity, nextBroker.quantity)
        : nextBroker.processedQuantity;
    const existingMapped = mapBrokerStateToLocal(existingBroker.state);
    const existingProcessed =
      existingMapped === 'FILLED'
        ? Math.max(existingBroker.processedQuantity, existingBroker.quantity)
        : existingBroker.processedQuantity;

    if (!local) {
      const isRemainingOnly =
        nextBroker.quantity > 0 && nextBroker.quantity < existingBroker.quantity;
      const priorFilled = existingProcessed;
      const totalFilled = isRemainingOnly
        ? Number(
            Math.max(
              priorFilled,
              Math.min(
                existingBroker.quantity,
                existingBroker.quantity - nextBroker.quantity + nextProcessed,
              ),
            ).toFixed(6),
          )
        : Number(Math.max(priorFilled, nextProcessed).toFixed(6));
      const incrementalDelta = Number(Math.max(0, totalFilled - priorFilled).toFixed(6));
      const cachePreviousFilledQty = Number(
        Math.max(0, nextBroker.processedQuantity - incrementalDelta).toFixed(6),
      );
      return { totalFilled, incrementalDelta, cachePreviousFilledQty };
    }

    const existingCumulative =
      existingBroker.quantity > 0 && existingBroker.quantity < local.quantity
        ? Math.min(local.quantity, local.quantity - existingBroker.quantity + existingProcessed)
        : existingProcessed;
    const priorFilled = Number(Math.max(local.filledQuantity, existingCumulative).toFixed(6));
    const isRemainingOnly = nextBroker.quantity > 0 && nextBroker.quantity < local.quantity;
    const totalFilled = isRemainingOnly
      ? Number(
          Math.max(
            priorFilled,
            Math.min(local.quantity, local.quantity - nextBroker.quantity + nextProcessed),
          ).toFixed(6),
        )
      : Number(Math.max(priorFilled, nextProcessed).toFixed(6));
    const incrementalDelta = Number(Math.max(0, totalFilled - priorFilled).toFixed(6));
    const cachePreviousFilledQty = Number(
      Math.max(0, nextBroker.processedQuantity - incrementalDelta).toFixed(6),
    );
    return { totalFilled, incrementalDelta, cachePreviousFilledQty };
  }

  private getServerClockOffsetMsSafe(): number {
    const fn = (this.mcpClient as { getServerClockOffsetMs?: () => number }).getServerClockOffsetMs;
    if (typeof fn !== 'function') return 0;
    const val = fn.call(this.mcpClient);
    return Number.isFinite(val) ? val : 0;
  }

  private recordBrokerRttMs(rttMs: number): void {
    if (!Number.isFinite(rttMs) || rttMs <= 0) return;
    const clamped = Math.min(5_000, rttMs);
    this.brokerRttEwmaMs =
      this.brokerRttEwmaMs <= 0 ? clamped : this.brokerRttEwmaMs * 0.75 + clamped * 0.25;
  }

  private getCancelConfirmPollDelayMs(attempt: number): number {
    if (this.customSagaPollDelayMs !== undefined) {
      return this.customSagaPollDelayMs;
    }
    const schedule = EquityExecutionEngine.CANCEL_CONFIRM_BACKOFF_MS;
    return schedule[Math.min(Math.max(0, attempt), schedule.length - 1)]!;
  }

  private async withUrgentSaga<T>(fn: () => Promise<T>): Promise<T> {
    this.rateGovernor?.beginUrgentSaga();
    try {
      return await fn();
    } finally {
      this.rateGovernor?.endUrgentSaga();
    }
  }

  private async fetchSingleEquityBrokerOrder(
    brokerOrderId: string,
    accountNumber: string,
    symbol: string,
  ): Promise<EquityBrokerOrder | null> {
    const singleLookup = (
      this.mcpClient as {
        getEquityOrderById?: (
          brokerOrderId: string,
          accountNumber: string,
          lane?: RequestLane,
        ) => Promise<EquityBrokerOrder | null | undefined>;
      }
    ).getEquityOrderById;

    if (typeof singleLookup === 'function') {
      const t0 = performance.now();
      try {
        const single = await singleLookup.call(
          this.mcpClient,
          brokerOrderId,
          accountNumber,
          RequestLane.URGENT_TRADING,
        );
        this.recordBrokerRttMs(Math.max(1, Math.round(performance.now() - t0)));
        if (single) return single;
      } catch {
        // Fall through to bounded getEquityOrders lookup
      }
    }

    try {
      const t0 = performance.now();
      const fetched = await this.mcpClient.getEquityOrders(
        accountNumber,
        RequestLane.URGENT_TRADING,
        { maxPages: 1, symbol },
      );
      this.recordBrokerRttMs(Math.max(1, Math.round(performance.now() - t0)));
      return fetched.find((o) => o.brokerOrderId === brokerOrderId) ?? null;
    } catch {
      return null;
    }
  }

  private bumpSymbolCancelEpoch(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    const nextEpoch = (this.cancelEpochBySymbol.get(sym) ?? 0) + 1;
    this.cancelEpochBySymbol.delete(sym);
    this.cancelEpochBySymbol.set(sym, nextEpoch);
    if (this.cancelEpochBySymbol.size > EquityExecutionEngine.MAX_CANCEL_EPOCHS) {
      for (const existingKey of this.cancelEpochBySymbol.keys()) {
        if (this.cancelEpochBySymbol.size <= EquityExecutionEngine.MAX_CANCEL_EPOCHS) break;
        if (existingKey === sym || (this.activeChaseControllers.get(existingKey)?.size ?? 0) > 0) {
          continue;
        }
        this.cancelEpochBySymbol.delete(existingKey);
      }
    }
    const ctrls = this.activeChaseControllers.get(sym);
    if (ctrls) {
      for (const c of ctrls) c.abort();
      ctrls.clear();
      this.activeChaseControllers.delete(sym);
    }
  }

  abortAllActiveChases(): void {
    this.globalCancelEpoch += 1;
    for (const ctrls of this.activeChaseControllers.values()) {
      for (const c of ctrls) c.abort();
      ctrls.clear();
    }
    this.activeChaseControllers.clear();
  }

  close(): void {
    this.isClosed = true;
    this.abortAllActiveChases();
  }

  private clearOrderSubmitEpochIfTerminal(order: LocalOrderRecord | null | undefined): void {
    if (order && TERMINAL_ORDER_STATES.has(order.state)) {
      this.orderSubmitCancelEpoch.delete(order.id);
    }
  }

  private getSymbolCancelEpoch(symbol: string): number {
    return (this.cancelEpochBySymbol.get(symbol.trim().toUpperCase()) ?? 0) + this.globalCancelEpoch;
  }

  private emitToast(level: ToastPayload['level'], title: string, detail?: string): void {
    this.onToast?.({
      id: randomUUID(),
      level,
      title,
      detail,
      tsMs: this.clock.now(),
    });
  }

  private async ensureFreshQuote(symbol: string, maxAgeMs?: number): Promise<EquityQuoteSnapshot | null> {
    const sym = symbol.trim().toUpperCase();
    const cached = this.getEquityQuote(sym);
    const policy = this.ledger.getRiskPolicy();
    const now = this.clock.now();
    const freshThresholdMs = maxAgeMs ?? policy.staleQuoteWarningMs;
    if (cached && cached.lastPriceSubCents > 0 && now - cached.quoteAsOfMs <= freshThresholdMs) {
      return cached;
    }
    try {
      const fresh = await this.fetchFreshEquityQuote(sym);
      if (fresh) return fresh;
    } catch {
      // Fall back to cached quote so guardrail produces clean stale/frozen error
    }
    return cached;
  }

  private isLiveSessionValidForIntent(
    intent: Pick<EquityOrderIntent, 'marketHours'>,
    nowMs: number,
  ): boolean {
    const policy = this.ledger.getRiskPolicy();
    if (policy.mode !== 'LIVE') return false;
    if (this.ignoreMarketClosed) {
      if (intent.marketHours === 'all_day_hours' && !policy.allow24HourMarket) return false;
      if (intent.marketHours === 'extended_hours' && !policy.allowEquityExtendedHours) return false;
      return true;
    }
    const session = getEquityMarketSessionStatus(nowMs);
    if (session.state === 'CLOSED') return false;
    const effective24h = intent.marketHours === 'all_day_hours' || session.is24HourSession;
    const effectiveExtended = intent.marketHours === 'extended_hours' || session.isExtendedHours;
    if (effective24h && !policy.allow24HourMarket) return false;
    if (!effective24h && effectiveExtended && !policy.allowEquityExtendedHours) return false;
    return true;
  }

  private buildGuardEvaluation(
    intent: EquityOrderIntent,
    quote: EquityQuoteSnapshot | null,
    opts?: {
      replacingSellQty?: number;
      replacingBrokerOrderId?: string;
      excludeOrderIds?: ReadonlySet<string>;
    },
  ): GuardEvaluation {
    const sym = intent.symbol.trim().toUpperCase();
    const key = equityInstrumentKey(sym);
    const policy = this.ledger.getRiskPolicy();
    const account = this.getAccount(intent.accountNumber);
    const rawPortfolio = this.getPortfolio(intent.accountNumber);
    const portfolio =
      rawPortfolio && rawPortfolio.accountNumber === intent.accountNumber ? rawPortfolio : null;
    const position =
      this.getEquityPositions(intent.accountNumber).find(
        (p) => p.accountNumber === intent.accountNumber && p.symbol.trim().toUpperCase() === sym,
      ) ?? null;
    const equityOrders = this.getEquityOrders(intent.accountNumber);
    const lockingLocalOrders = this.ledger.findLockingOrdersByOptionId(
      key,
      opts?.excludeOrderIds,
      intent.accountNumber,
    );
    const localClosingOrders = this.ledger.findNonTerminalClosingOrdersByOptionId(
      key,
      intent.accountNumber,
      opts?.excludeOrderIds,
    );
    const nowMs = this.clock.now();
    const dailyOpenNotionalUsedCents = this.ledger.computeDailyOpenNotionalUsedCents(
      getStartOfEasternDayMs(nowMs),
      intent.accountNumber,
      opts?.excludeOrderIds,
      'equity',
    );
    const caps = this.mcpClient.getCapabilities();
    return evaluateEquityOrderGuards({
      intent,
      policy,
      transportState: this.mcpClient.getTransportState(),
      account,
      portfolio,
      quote,
      position,
      equityOrders,
      lockingLocalOrders,
      localClosingOrders,
      replacingSellQty: opts?.replacingSellQty,
      replacingBrokerOrderId: opts?.replacingBrokerOrderId,
      dailyOpenNotionalUsedCents,
      nowMs,
      hasPlaceEquityOrder: caps?.hasPlaceEquityOrder ?? false,
      ignoreMarketClosed: this.ignoreMarketClosed,
    });
  }

  /**
   * Reconciles polled broker equity orders into SQLite `orders`, resolving `RECONCILING` locks
   * and persisting terminal fills / cancels / rejects for resting limit & stop orders.
   * Never regresses already-terminal local orders or decreases `filledQuantity`.
   */
  syncBrokerOrdersToLedger(brokerOrders: EquityBrokerOrder[]): void {
    if (brokerOrders.length === 0) return;
    const now = this.clock.now();
    for (const bo of brokerOrders) {
      let local = this.ledger.findOrderByBrokerOrderId(bo.brokerOrderId);
      if (!local && bo.refId) {
        const byRef = this.ledger.findOrderByRefId(bo.refId);
        if (byRef && (byRef.assetClass === 'equity' || byRef.optionId.startsWith('eq:'))) {
          local = byRef;
        }
      }
      if (!local) continue;
      if (local.accountNumber !== bo.accountNumber) continue;
      if (TERMINAL_ORDER_STATES.has(local.state)) continue;

      const mappedState = mapBrokerStateToLocal(bo.state);
      const isAuthoritativeTerminal =
        mappedState === 'FILLED' || mappedState === 'CANCELLED' || mappedState === 'REJECTED';
      const boProcessed =
        mappedState === 'FILLED' ? Math.max(bo.processedQuantity, bo.quantity) : bo.processedQuantity;
      const cumulativeBoFilled =
        bo.quantity > 0 && bo.quantity < local.quantity
          ? Number(Math.min(local.quantity, local.quantity - bo.quantity + boProcessed).toFixed(6))
          : boProcessed;
      const nextFilledQuantity = Math.max(local.filledQuantity, cumulativeBoFilled);

      // Protect CANCEL_REQUESTED and REPLACING from regressing to non-terminal broker states on stale polls
      if (
        !isAuthoritativeTerminal &&
        (local.state === 'CANCEL_REQUESTED' || local.state === 'REPLACING')
      ) {
        if (
          Math.abs(local.filledQuantity - nextFilledQuantity) > 1e-6 ||
          local.brokerOrderId !== bo.brokerOrderId
        ) {
          const updated = this.ledger.updateOrder(local.id, {
            brokerOrderId: bo.brokerOrderId,
            filledQuantity: nextFilledQuantity,
            updatedAtMs: now,
          });
          if (updated) {
            this.onOrderUpdate?.(updated);
          }
        }
        continue;
      }

      const needsUpdate =
        local.state !== mappedState ||
        local.brokerOrderId !== bo.brokerOrderId ||
        Math.abs(local.filledQuantity - nextFilledQuantity) > 1e-6 ||
        (bo.limitPriceSubCents != null &&
          bo.limitPriceSubCents > 0 &&
          local.limitPriceSubCents !== bo.limitPriceSubCents);
      if (!needsUpdate) continue;

      const updated = this.ledger.updateOrderWithAudit(
        local.id,
        {
          brokerOrderId: bo.brokerOrderId,
          state: mappedState,
          filledQuantity: nextFilledQuantity,
          limitPriceSubCents: bo.limitPriceSubCents ?? local.limitPriceSubCents,
          rejectReason: bo.rejectReason ?? (mappedState === 'REJECTED' ? local.rejectReason : null),
          updatedAtMs: now,
        },
        {
          tsMs: now,
          eventType:
            mappedState === 'FILLED'
              ? 'ORDER_FILLED'
              : mappedState === 'CANCELLED'
                ? 'EQUITY_ORDER_CANCELLED'
                : mappedState === 'REJECTED'
                  ? 'EQUITY_ORDER_REJECTED'
                  : 'EQUITY_ORDER_RECONCILED',
          correlationId: local.refId,
          refId: local.refId,
          orderId: local.id,
          payload: {
            assetClass: 'equity',
            symbol: bo.symbol,
            brokerOrderId: bo.brokerOrderId,
            previousState: local.state,
            state: mappedState,
            filledQuantity: nextFilledQuantity,
            averageFillPriceSubCents: bo.averageFillPriceSubCents ?? null,
          },
        },
      ).order;
      if (updated) {
        this.onOrderUpdate?.(updated);
        this.clearOrderSubmitEpochIfTerminal(updated);
      }
    }
  }

  private readonly activeReconciles = new Set<string>();
  private startupReconciling = false;
  private externalStartupReconciling = false;

  private isStartupReconciling(): boolean {
    return this.startupReconciling || this.externalStartupReconciling;
  }

  beginStartupReconciling(): void {
    this.externalStartupReconciling = true;
  }

  endStartupReconciling(): void {
    this.externalStartupReconciling = false;
  }

  /**
   * Startup recovery for in-flight equity orders (`SUBMITTING` / `RECONCILING` / `CANCEL_REQUESTED`),
   * matching against `getEquityOrders()` (never `getOptionOrders()`).
   */
  async reconcileOnStartup(): Promise<void> {
    const pending = this.ledger
      .findReconcilingOrSubmittingOrders()
      .filter((o) => o.assetClass === 'equity' || o.optionId.startsWith('eq:'));
    if (pending.length === 0) return;

    this.startupReconciling = true;
    try {
      const now = this.clock.now();
      for (const order of pending) {
        const sym = (order.symbol ?? order.optionId.replace(/^eq:/i, '')).trim().toUpperCase();
        if (!this.orderSubmitCancelEpoch.has(order.id)) {
          this.orderSubmitCancelEpoch.set(order.id, this.getSymbolCancelEpoch(sym));
        }
        if (order.state === 'SUBMITTING' || order.state === 'REPLACING' || order.state === 'CANCEL_REQUESTED') {
          const moved = this.ledger.updateOrderWithAudit(
            order.id,
            {
              state: 'RECONCILING',
              rejectReason: `Recovered in-flight equity ${order.state} order after restart`,
              updatedAtMs: now,
            },
            {
              tsMs: now,
              eventType: 'EQUITY_STARTUP_RECOVERY_RECONCILING',
              correlationId: order.refId,
              refId: order.refId,
              orderId: order.id,
              payload: { symbol: order.symbol ?? order.optionId, previousState: order.state },
            },
          ).order;
          if (moved) this.onOrderUpdate?.(moved);
        }
      }
      if (this.mcpClient.getTransportState() === 'READY') {
        for (const order of pending) {
          await this.reconcileEquityOrder(order.id, { maxAttempts: 1 });
        }
      }
    } finally {
      this.startupReconciling = false;
    }
  }

  private readonly lastReconcileAttemptMs = new Map<string, number>();

  /**
   * Periodic sweep for equity orders stuck in `RECONCILING` for >= minAgeMs.
   */
  async retryStuckReconcilingOrders(minAgeMs = 10_000): Promise<void> {
    if (this.isStartupReconciling() || this.mcpClient.getTransportState() !== 'READY') {
      return;
    }
    const now = this.clock.now();
    const stuck = this.ledger
      .findReconcilingOrSubmittingOrders()
      .filter(
        (o) =>
          o.state === 'RECONCILING' &&
          (o.assetClass === 'equity' || o.optionId.startsWith('eq:')) &&
          !this.activeReconciles.has(o.id) &&
          now - o.updatedAtMs >= minAgeMs &&
          now - (this.lastReconcileAttemptMs.get(o.id) ?? 0) >= 5_000,
      );
    for (const order of stuck) {
      this.lastReconcileAttemptMs.set(order.id, now);
      const updated = await this.reconcileEquityOrder(order.id, { maxAttempts: 1 });
      if (!updated || updated.state !== 'RECONCILING') {
        this.lastReconcileAttemptMs.delete(order.id);
      }
    }
  }

  async reconcileEquityOrder(
    orderId: string,
    opts?: { maxAttempts?: number },
  ): Promise<LocalOrderRecord | null> {
    if (this.activeReconciles.has(orderId)) {
      return this.ledger.findOrderById(orderId);
    }
    this.activeReconciles.add(orderId);
    const maxAttempts = Math.max(1, opts?.maxAttempts ?? 3);

    try {
      // Capability gate (H-1): if equity orders tool is unavailable, leave RECONCILING — never silently expire!
      const caps = this.mcpClient.getCapabilities?.();
      if (!caps?.hasGetEquityOrders || typeof this.mcpClient.getEquityOrders !== 'function') {
        return this.ledger.findOrderById(orderId);
      }

      const singleLookup = (
        this.mcpClient as {
          getEquityOrderById?: (
            brokerOrderId: string,
            accountNumber: string,
            lane?: RequestLane,
          ) => Promise<EquityBrokerOrder | null | undefined>;
        }
      ).getEquityOrderById;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const order = this.ledger.findOrderById(orderId);
        if (order?.state !== 'RECONCILING') {
          return order;
        }
        const sym = (order.symbol ?? order.optionId.replace(/^eq:/i, '')).trim().toUpperCase();
        const boundBrokerIds = this.ledger.getBoundBrokerOrderIds(order.id);

        let fetched: EquityBrokerOrder[];
        try {
          let single: EquityBrokerOrder | null = null;
          if (order.brokerOrderId && typeof singleLookup === 'function') {
            single =
              (await singleLookup
                .call(
                  this.mcpClient,
                  order.brokerOrderId,
                  order.accountNumber,
                  RequestLane.URGENT_TRADING,
                )
                .catch(() => null)) ?? null;
          }
          if (single && !boundBrokerIds.has(single.brokerOrderId)) {
            fetched = [single];
          } else {
            fetched = await this.mcpClient.getEquityOrders(
              order.accountNumber,
              RequestLane.URGENT_TRADING,
              { maxPages: 2, symbol: sym || undefined },
            );
          }
        } catch {
          if (attempt < maxAttempts - 1) {
            await this.clock.sleep(this.reconcilePollDelayMs);
            continue;
          }
          return order; // Keep RECONCILING until broker is reachable
        }

        // 0. Exact brokerOrderId match
        const byBrokerId = order.brokerOrderId
          ? fetched.filter(
              (b) => b.brokerOrderId === order.brokerOrderId && !boundBrokerIds.has(b.brokerOrderId),
            )
          : [];
        // 1. Primary: exact ref_id echo match
        const byRef = fetched.filter(
          (b) => b.refId && b.refId === order.refId && !boundBrokerIds.has(b.brokerOrderId),
        );

        let matches: EquityBrokerOrder[];
        let matchStrategy: 'broker_order_id' | 'ref_id' | 'fallback_tuple';
        if (byBrokerId.length > 0) {
          matches = byBrokerId;
          matchStrategy = 'broker_order_id';
        } else if (byRef.length > 0) {
          matches = byRef;
          matchStrategy = 'ref_id';
        } else {
          // 2. Clock-skew-calibrated tuple fallback when broker omits ref_id
          const clockOffsetMs = this.getServerClockOffsetMsSafe();
          const calibratedLocalCreatedMs = order.createdAtMs + clockOffsetMs;
          const expectedBrokerOrderType =
            order.orderType === 'smart_chase' ? 'limit' : (order.orderType ?? 'limit');

          matches = fetched.filter((b) => {
            if (boundBrokerIds.has(b.brokerOrderId)) return false;
            const brokerRefId = b.refId?.trim();
            if (brokerRefId && brokerRefId !== order.refId) return false;
            if (b.accountNumber !== order.accountNumber) return false;
            if (b.symbol.trim().toUpperCase() !== sym) return false;
            if (b.side !== order.side) return false;
            if (b.orderType !== expectedBrokerOrderType) return false;
            if (order.notionalCents != null && order.notionalCents > 0) {
              const notionalMatches =
                b.notionalCents != null && Math.abs(b.notionalCents - order.notionalCents) <= 1;
              const qtyMatches = b.quantity > 0 && Math.abs(b.quantity - order.quantity) <= 1e-4;
              if (!notionalMatches && !qtyMatches) return false;
            } else if (Math.abs(b.quantity - order.quantity) > 1e-4) {
              return false;
            }
            if (
              (expectedBrokerOrderType === 'limit' || expectedBrokerOrderType === 'stop_limit') &&
              order.limitPriceSubCents > 0 &&
              b.limitPriceSubCents != null &&
              b.limitPriceSubCents > 0 &&
              b.limitPriceSubCents !== order.limitPriceSubCents
            ) {
              return false;
            }
            if (
              (expectedBrokerOrderType === 'stop' || expectedBrokerOrderType === 'stop_limit') &&
              order.stopPriceSubCents != null &&
              order.stopPriceSubCents > 0 &&
              b.stopPriceSubCents != null &&
              b.stopPriceSubCents > 0 &&
              b.stopPriceSubCents !== order.stopPriceSubCents
            ) {
              return false;
            }
            if (Math.abs(b.createdAtMs - calibratedLocalCreatedMs) > 60_000) {
              return false;
            }
            return true;
          });
          matchStrategy = 'fallback_tuple';
        }

        const now = this.clock.now();

        if (matches.length === 1) {
          const matched = matches[0]!;
          const mappedState = mapBrokerStateToLocal(matched.state);
          const boProcessed =
            mappedState === 'FILLED'
              ? Math.max(matched.processedQuantity, matched.quantity)
              : matched.processedQuantity;
          const cumulativeFilled =
            matched.quantity > 0 && matched.quantity < order.quantity
              ? Number(
                  Math.min(order.quantity, order.quantity - matched.quantity + boProcessed).toFixed(6),
                )
              : boProcessed;
          const nextFilledQuantity = Math.max(order.filledQuantity, cumulativeFilled);
          const incrementalDelta = Number(
            Math.max(0, nextFilledQuantity - order.filledQuantity).toFixed(6),
          );
          const cachePrevFilled = Number(
            Math.max(0, matched.processedQuantity - incrementalDelta).toFixed(6),
          );

          const recordedEpoch = this.orderSubmitCancelEpoch.get(order.id);
          const preemptedByCancel =
            recordedEpoch !== undefined && this.getSymbolCancelEpoch(sym) !== recordedEpoch;
          const isOpenNextState =
            mappedState === 'ACCEPTED_WORKING' ||
            mappedState === 'PARTIALLY_FILLED' ||
            mappedState === 'AWAITING_BROKER_APPROVAL';

          if (preemptedByCancel && isOpenNextState && isEquityBrokerOrderOpen(matched)) {
            let updated = this.ledger.updateOrderWithAudit(
              order.id,
              {
                brokerOrderId: matched.brokerOrderId,
                state: 'CANCEL_REQUESTED',
                filledQuantity: nextFilledQuantity,
                limitPriceSubCents: matched.limitPriceSubCents ?? order.limitPriceSubCents,
                rejectReason: 'Preempted by Cancel All during reconciliation',
                updatedAtMs: now,
              },
              {
                tsMs: now,
                eventType: 'EQUITY_ORDER_RECONCILED_PREEMPTED_CANCEL',
                correlationId: order.refId,
                refId: order.refId,
                orderId: order.id,
                payload: {
                  assetClass: 'equity',
                  symbol: sym,
                  matchStrategy,
                  brokerOrderId: matched.brokerOrderId,
                  brokerState: matched.state,
                  filledQuantity: nextFilledQuantity,
                },
              },
            ).order;
            this.upsertBrokerOrderAndPositionCache(matched, cachePrevFilled);
            if (updated) this.onOrderUpdate?.(updated);

            try {
              await this.cancelEquityOrder(matched.brokerOrderId, order.accountNumber);
              const refreshed = this.ledger.findOrderById(order.id);
              if (refreshed) updated = refreshed;
            } catch (cancelErr) {
              const msg = cancelErr instanceof Error ? cancelErr.message : String(cancelErr);
              const recovered = await this.recoverEquityOrderAfterFailedReplace(
                order.id,
                matched.brokerOrderId,
                order.accountNumber,
                sym,
                `Reconciliation preemption cancel failed: ${msg}`,
              );
              if (recovered) updated = recovered;
            }

            this.clearOrderSubmitEpochIfTerminal(updated);
            this.onStateMutated?.(order.accountNumber);
            return updated;
          }

          const updated = this.ledger.updateOrderWithAudit(
            order.id,
            {
              brokerOrderId: matched.brokerOrderId,
              state: mappedState,
              filledQuantity: nextFilledQuantity,
              limitPriceSubCents: matched.limitPriceSubCents ?? order.limitPriceSubCents,
              rejectReason: matched.rejectReason ?? (mappedState === 'REJECTED' ? order.rejectReason : null),
              updatedAtMs: now,
            },
            {
              tsMs: now,
              eventType:
                mappedState === 'FILLED'
                  ? 'ORDER_FILLED'
                  : mappedState === 'CANCELLED'
                    ? 'EQUITY_ORDER_CANCELLED'
                    : mappedState === 'REJECTED'
                      ? 'EQUITY_ORDER_REJECTED'
                      : 'EQUITY_ORDER_RECONCILED',
              correlationId: order.refId,
              refId: order.refId,
              orderId: order.id,
              payload: {
                assetClass: 'equity',
                symbol: sym,
                matchStrategy,
                brokerOrderId: matched.brokerOrderId,
                state: mappedState,
                filledQuantity: nextFilledQuantity,
              },
            },
          ).order;
          this.upsertBrokerOrderAndPositionCache(matched, cachePrevFilled);
          if (updated) this.onOrderUpdate?.(updated);
          this.clearOrderSubmitEpochIfTerminal(updated);
          this.onStateMutated?.(order.accountNumber);
          return updated;
        }

        if (matches.length > 1) {
          const stuck = this.ledger.updateOrderWithAudit(
            order.id,
            {
              state: 'NEEDS_MANUAL_INTERVENTION',
              rejectReason: `Ambiguous equity reconciliation: ${matches.length} candidate broker orders matched (${matches.map((m) => m.brokerOrderId).join(', ')})`,
              updatedAtMs: now,
            },
            {
              tsMs: now,
              eventType: 'EQUITY_RECONCILE_AMBIGUOUS',
              correlationId: order.refId,
              refId: order.refId,
              orderId: order.id,
              payload: {
                symbol: sym,
                candidateBrokerOrderIds: matches.map((m) => m.brokerOrderId),
              },
            },
          ).order;
          if (stuck) this.onOrderUpdate?.(stuck);
          this.emitToast(
            'error',
            `Manual Intervention Needed · ${sym}`,
            `Multiple matching equity orders (${matches.length}) found during reconciliation.`,
          );
          this.onStateMutated?.(order.accountNumber);
          return stuck;
        }

        // 0 matches: retry across reconcilePollDelayMs or wait for 15s grace window before expiring
        if (attempt < maxAttempts - 1) {
          await this.clock.sleep(this.reconcilePollDelayMs);
          continue;
        }

        const graceElapsed = now - order.createdAtMs >= EquityExecutionEngine.RECONCILE_EXPIRE_GRACE_MS;
        const retriesExhausted = maxAttempts > 1;
        if (!graceElapsed && !retriesExhausted) {
          return order; // Keep RECONCILING until grace window elapses or multi-attempt retries exhaust
        }

        const expired = this.ledger.updateOrderWithAudit(
          order.id,
          {
            state: 'NOT_FOUND_EXPIRED',
            rejectReason: 'Equity order not found at broker after reconciliation window',
            updatedAtMs: now,
          },
          {
            tsMs: now,
            eventType: 'EQUITY_ORDER_NOT_FOUND_EXPIRED',
            correlationId: order.refId,
            refId: order.refId,
            orderId: order.id,
            payload: { symbol: sym },
          },
        ).order;
        if (expired) this.onOrderUpdate?.(expired);
        this.clearOrderSubmitEpochIfTerminal(expired);
        this.onStateMutated?.(order.accountNumber);
        return expired;
      }

      return this.ledger.findOrderById(orderId);
    } finally {
      this.activeReconciles.delete(orderId);
    }
  }

  private upsertBrokerOrderAndPositionCache(
    brokerOrder: EquityBrokerOrder,
    previousFilledQty = 0,
    replacedBrokerOrderId?: string,
  ): void {
    const existing = this.getEquityOrders(brokerOrder.accountNumber);
    const nextOrders = [
      brokerOrder,
      ...existing.filter(
        (o) =>
          o.brokerOrderId !== brokerOrder.brokerOrderId &&
          (!replacedBrokerOrderId || o.brokerOrderId !== replacedBrokerOrderId),
      ),
    ];
    this.setEquityOrders(nextOrders, brokerOrder.accountNumber);

    const sym = brokerOrder.symbol.trim().toUpperCase();
    const currentPositions = this.getEquityPositions(brokerOrder.accountNumber);
    const idx = currentPositions.findIndex(
      (p) => p.accountNumber === brokerOrder.accountNumber && p.symbol.trim().toUpperCase() === sym,
    );
    const symQuote = this.getEquityQuote(sym);
    const curPosForRef = idx >= 0 ? currentPositions[idx] : undefined;
    const sellRefPriceSubCents =
      symQuote?.bidSubCents && symQuote.bidSubCents > 0
        ? symQuote.bidSubCents
        : symQuote?.lastPriceSubCents && symQuote.lastPriceSubCents > 0
          ? symQuote.lastPriceSubCents
          : curPosForRef?.bidSubCents && curPosForRef.bidSubCents > 0
            ? curPosForRef.bidSubCents
            : curPosForRef?.lastPriceSubCents;
    const workingCloseQty = sumOpenWorkingEquitySellQty(
      nextOrders,
      sym,
      undefined,
      brokerOrder.accountNumber,
      sellRefPriceSubCents,
    );
    const deltaFill = Number(Math.max(0, brokerOrder.processedQuantity - previousFilledQty).toFixed(6));

    if (deltaFill > 0) {
      const fillPx =
        brokerOrder.averageFillPriceSubCents ??
        brokerOrder.limitPriceSubCents ??
        this.getEquityQuote(sym)?.lastPriceSubCents ??
        0;
      const positions = [...currentPositions];
      if (brokerOrder.side === 'buy') {
        if (idx >= 0) {
          const cur = positions[idx]!;
          const newQty = Number((cur.quantity + deltaFill).toFixed(6));
          const newAvg =
            fillPx > 0
              ? Math.round((cur.averageCostSubCents * cur.quantity + fillPx * deltaFill) / newQty)
              : cur.averageCostSubCents;
          const mv = Math.round((cur.lastPriceSubCents * newQty) / 100);
          const basis = Math.round((newAvg * newQty) / 100);
          const totalPnl = mv - basis;
          positions[idx] = {
            ...cur,
            quantity: newQty,
            workingCloseQty,
            availableQty: Number(
              Math.max(0, newQty - workingCloseQty - (cur.collateralHeldQty ?? 0)).toFixed(6),
            ),
            averageCostSubCents: newAvg,
            marketValueCents: mv,
            totalPnlCents: totalPnl,
            totalPnlPct: basis > 0 ? Number(((totalPnl / basis) * 100).toFixed(2)) : 0,
          };
        } else {
          const lastPx = this.getEquityQuote(sym)?.lastPriceSubCents || fillPx;
          const mv = Math.round((lastPx * deltaFill) / 100);
          const basis = Math.round((fillPx * deltaFill) / 100);
          positions.push({
            accountNumber: brokerOrder.accountNumber,
            symbol: sym,
            instrumentId: brokerOrder.instrumentId ?? null,
            quantity: deltaFill,
            availableQty: Number(Math.max(0, deltaFill - workingCloseQty).toFixed(6)),
            workingCloseQty,
            collateralHeldQty: 0,
            pendingOptionsEventsQty: 0,
            averageCostSubCents: fillPx,
            lastPriceSubCents: lastPx,
            bidSubCents: this.getEquityQuote(sym)?.bidSubCents || lastPx,
            askSubCents: this.getEquityQuote(sym)?.askSubCents || lastPx,
            dayPnlCents: 0,
            totalPnlCents: mv - basis,
            totalPnlPct: basis > 0 ? Number((((mv - basis) / basis) * 100).toFixed(2)) : 0,
            marketValueCents: mv,
            tradable: true,
          });
        }
      } else if (idx >= 0) {
        const cur = positions[idx]!;
        const rem = Number(Math.max(0, cur.quantity - deltaFill).toFixed(6));
        if (rem <= 1e-6) {
          positions.splice(idx, 1);
        } else {
          const mv = Math.round((cur.lastPriceSubCents * rem) / 100);
          const basis = Math.round((cur.averageCostSubCents * rem) / 100);
          const totalPnl = mv - basis;
          positions[idx] = {
            ...cur,
            quantity: rem,
            workingCloseQty,
            availableQty: Number(
              Math.max(0, rem - workingCloseQty - (cur.collateralHeldQty ?? 0)).toFixed(6),
            ),
            marketValueCents: mv,
            totalPnlCents: totalPnl,
            totalPnlPct: basis > 0 ? Number(((totalPnl / basis) * 100).toFixed(2)) : 0,
          };
        }
      }
      this.setEquityPositions(positions, brokerOrder.accountNumber);
    } else if (idx >= 0) {
      const cur = currentPositions[idx]!;
      const nextAvailableQty = Number(
        Math.max(0, cur.quantity - workingCloseQty - (cur.collateralHeldQty ?? 0)).toFixed(6),
      );
      if (cur.workingCloseQty !== workingCloseQty || cur.availableQty !== nextAvailableQty) {
        const positions = [...currentPositions];
        positions[idx] = {
          ...cur,
          workingCloseQty,
          availableQty: nextAvailableQty,
        };
        this.setEquityPositions(positions, brokerOrder.accountNumber);
      }
    }
    this.onOptimisticStateChanged?.();
  }

  async previewEquityOrder(
    intent: EquityOrderIntent,
  ): Promise<{ evaluation: GuardEvaluation; brokerReview: Record<string, unknown> | null }> {
    const quote = await this.ensureFreshQuote(intent.symbol);
    const evaluation = this.buildGuardEvaluation(intent, quote);
    let brokerReview: Record<string, unknown> | null = null;
    if (
      evaluation.allowed &&
      !intent.skipBrokerReview &&
      this.mcpClient.getCapabilities()?.hasReviewEquityOrder
    ) {
      try {
        brokerReview = await this.mcpClient.reviewEquityOrder({
          accountNumber: intent.accountNumber,
          refId: randomUUID(),
          symbol: intent.symbol,
          side: intent.side,
          orderType: intent.orderType,
          quantity: intent.quantity,
          dollarAmountDecimal:
            intent.notionalCents !== undefined ? (intent.notionalCents / 100).toFixed(2) : undefined,
          limitPriceDecimal:
            intent.limitPriceSubCents > 0
              ? formatSubCentsToBrokerPrice(intent.limitPriceSubCents, EQUITY_MIN_TICKS)
              : undefined,
          stopPriceDecimal:
            intent.stopPriceSubCents && intent.stopPriceSubCents > 0
              ? formatSubCentsToBrokerPrice(intent.stopPriceSubCents, EQUITY_MIN_TICKS)
              : undefined,
          timeInForce: intent.timeInForce,
          marketHours: intent.marketHours,
        });
      } catch {
        brokerReview = null;
      }
    }
    return { evaluation, brokerReview };
  }

  async submitEquityOrder(
    req: EquityOrderSubmitRequest,
    internalOpts?: {
      flattenSagaId?: string;
      allowFlattenReplay?: boolean;
      preFetchedQuote?: EquityQuoteSnapshot | null;
    },
  ): Promise<{
    order: LocalOrderRecord;
    brokerOrder: EquityBrokerOrder | null;
    evaluation: GuardEvaluation;
    idempotentReplay: boolean;
    latencyMs: number;
  }> {
    if (this.isStartupReconciling()) {
      throw new ExecutionError(
        'Startup reconciliation in progress; trading temporarily locked until complete',
        'STARTUP_RECONCILING',
        503,
      );
    }

    const startedPerfMs = performance.now();
    const { refId, intent } = req;
    const sym = intent.symbol.trim().toUpperCase();
    const key = equityInstrumentKey(sym);
    const payloadHash = hashEquityIntent(intent);
    const entryCancelEpoch = this.getSymbolCancelEpoch(sym);
    const quoteMaxAgeMs =
      intent.orderType === 'smart_chase' || intent.orderType === 'market'
        ? EquityExecutionEngine.URGENT_QUOTE_MAX_AGE_MS
        : undefined;

    // Fetch fresh quote BEFORE acquiring SQLite IMMEDIATE lock (no network I/O inside tx)
    const preQuote = internalOpts?.preFetchedQuote ?? null;
    const effectiveThresholdMs = quoteMaxAgeMs ?? this.ledger.getRiskPolicy().staleQuoteWarningMs;
    const quote =
      preQuote &&
      preQuote.lastPriceSubCents > 0 &&
      this.clock.now() - preQuote.quoteAsOfMs <= effectiveThresholdMs
        ? preQuote
        : await this.ensureFreshQuote(sym, quoteMaxAgeMs);

    // Atomic idempotency + guardrail evaluation + SUBMITTING lock reservation (prevents TOCTOU races)
    type ReservationResult =
      | { kind: 'replay'; order: LocalOrderRecord; evaluation: GuardEvaluation }
      | {
          kind: 'reserved';
          newOrder: LocalOrderRecord;
          evaluation: GuardEvaluation;
          initialLimitSubCents: number;
          resolvedQty: number;
        };

    const reservation: ReservationResult = this.ledger.runImmediateTransaction(() => {
      const existing = this.ledger.findOrderByRefId(refId);
      if (existing) {
        const isSafeFlattenReplay =
          internalOpts?.allowFlattenReplay === true &&
          existing.accountNumber === intent.accountNumber &&
          (existing.symbol ?? '').trim().toUpperCase() === sym &&
          existing.side === intent.side &&
          existing.state !== 'REJECTED';
        if (existing.payloadHash !== payloadHash && !isSafeFlattenReplay) {
          throw new ExecutionError(
            `refId ${refId} already used with a different order payload`,
            'REF_ID_CONFLICT',
            409,
          );
        }
        return {
          kind: 'replay',
          order: existing,
          evaluation: this.buildGuardEvaluation(intent, quote, {
            excludeOrderIds: new Set([existing.id]),
          }),
        };
      }

      if (this.getSymbolCancelEpoch(sym) !== entryCancelEpoch) {
        throw new AbortError(`Equity order for ${sym} cancelled while fetching quote`);
      }

      if (this.ledger.hasRunningSaga(key, internalOpts?.flattenSagaId, intent.accountNumber)) {
        const isFlatten = this.ledger.hasRunningFlattenSaga(
          key,
          internalOpts?.flattenSagaId,
          intent.accountNumber,
        );
        throw new ExecutionError(
          isFlatten
            ? `Flatten in progress for ${sym}; wait for flatten to finish before submitting new orders`
            : `Equity symbol ${sym} is locked by an active saga`,
          isFlatten ? 'FLATTEN_IN_PROGRESS' : 'CONTRACT_LOCKED',
          409,
        );
      }

      const evaluation = this.buildGuardEvaluation(intent, quote);
      if (!evaluation.allowed) {
        throw new GuardRejectedError(evaluation);
      }

      const now = this.clock.now();
      const positionEffect: 'open' | 'close' = intent.side === 'buy' ? 'open' : 'close';
      let initialLimitSubCents = intent.limitPriceSubCents;
      if (intent.orderType === 'smart_chase') {
        const bid = quote?.bidSubCents || quote?.lastPriceSubCents || 0;
        const ask = quote?.askSubCents || quote?.lastPriceSubCents || 0;
        const ladder =
          bid > 0 || ask > 0
            ? buildSmartChaseLadder(
                intent.side,
                bid,
                ask,
                EQUITY_MIN_TICKS,
                intent.smartMaxSteps ?? 3,
                {
                  positionEffect,
                  smartFastPace: intent.smartFastPace,
                },
              )
            : [];
        initialLimitSubCents =
          ladder[0] ??
          computeSideFavorableMidSubCents(
            intent.side,
            bid,
            ask,
            EQUITY_MIN_TICKS,
            quote?.lastPriceSubCents,
          );
        if (initialLimitSubCents <= 0) {
          throw new ExecutionError(
            'SMART Chase requires a valid equity NBBO quote',
            'SMART_CHASE_NO_VALID_QUOTE',
            422,
          );
        }
      }

      const refPriceForQty =
        initialLimitSubCents > 0
          ? initialLimitSubCents
          : intent.side === 'buy'
            ? quote?.askSubCents || quote?.lastPriceSubCents || 0
            : quote?.bidSubCents || quote?.lastPriceSubCents || 0;
      const resolvedQty =
        intent.quantity !== undefined
          ? Number(intent.quantity.toFixed(6))
          : intent.notionalCents !== undefined && refPriceForQty > 0
            ? Number(((intent.notionalCents * 100) / refPriceForQty).toFixed(6))
            : 0;
      if (resolvedQty <= 0) {
        throw new ExecutionError('Order quantity resolved to 0 shares', 'VALIDATION_ERROR', 422);
      }

      const action = intent.side === 'buy' ? 'BTO' : 'STC';
      const labelSuffix =
        intent.notionalCents !== undefined
          ? `$${(intent.notionalCents / 100).toFixed(2)}`
          : `${resolvedQty}sh`;

      const newOrder: LocalOrderRecord = {
        id: randomUUID(),
        refId,
        payloadHash,
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: internalOpts?.flattenSagaId ?? null,
        accountNumber: intent.accountNumber,
        assetClass: 'equity',
        symbol: sym,
        optionId: key,
        contractLabel: `${sym} ${labelSuffix}`,
        action,
        orderType: intent.orderType,
        side: intent.side,
        positionEffect,
        quantity: resolvedQty,
        filledQuantity: 0,
        limitPriceSubCents: initialLimitSubCents,
        stopPriceSubCents: intent.stopPriceSubCents ?? null,
        notionalCents: intent.notionalCents ?? null,
        marketHours: intent.marketHours,
        multiplier: 1,
        state: 'SUBMITTING',
        rejectReason: null,
        createdAtMs: now,
        updatedAtMs: now,
      };

      const openingExposureCents =
        positionEffect === 'open'
          ? intent.notionalCents ?? computeNotionalCents(refPriceForQty, resolvedQty, 1)
          : 0;

      this.ledger.insertOrder(newOrder, { orderType: intent.orderType, openingExposureCents });
      this.ledger.appendAuditEvent({
        tsMs: now,
        eventType: 'EQUITY_ORDER_SUBMITTING',
        correlationId: refId,
        refId,
        orderId: newOrder.id,
        payload: {
          symbol: sym,
          side: intent.side,
          orderType: intent.orderType,
          quantity: resolvedQty,
          notionalCents: intent.notionalCents ?? null,
          limitPriceSubCents: initialLimitSubCents,
          stopPriceSubCents: intent.stopPriceSubCents ?? null,
          marketHours: intent.marketHours,
        },
      });
      return { kind: 'reserved', newOrder, evaluation, initialLimitSubCents, resolvedQty };
    });

    if (reservation.kind === 'replay') {
      return {
        order: reservation.order,
        brokerOrder:
          this.getEquityOrders(intent.accountNumber).find(
            (b) => b.brokerOrderId === reservation.order.brokerOrderId || b.refId === refId,
          ) ?? null,
        evaluation: reservation.evaluation,
        idempotentReplay: true,
        latencyMs: Math.max(0, Math.round(performance.now() - startedPerfMs)),
      };
    }

    const { newOrder, evaluation, initialLimitSubCents, resolvedQty } = reservation;
    this.orderSubmitCancelEpoch.set(newOrder.id, entryCancelEpoch);
    this.onOrderUpdate?.(newOrder);

    const submitPerfStartMs = performance.now();
    try {
      const brokerOrder = await this.mcpClient.placeEquityOrder({
        accountNumber: intent.accountNumber,
        refId,
        symbol: sym,
        side: intent.side,
        orderType: intent.orderType === 'smart_chase' ? 'limit' : intent.orderType,
        quantity: intent.notionalCents !== undefined ? undefined : resolvedQty,
        dollarAmountDecimal:
          intent.notionalCents !== undefined ? (intent.notionalCents / 100).toFixed(2) : undefined,
        limitPriceDecimal:
          (intent.orderType === 'limit' ||
            intent.orderType === 'stop_limit' ||
            intent.orderType === 'smart_chase') &&
          initialLimitSubCents > 0
            ? formatSubCentsToBrokerPrice(initialLimitSubCents, EQUITY_MIN_TICKS)
            : undefined,
        stopPriceDecimal:
          (intent.orderType === 'stop' || intent.orderType === 'stop_limit') &&
          intent.stopPriceSubCents &&
          intent.stopPriceSubCents > 0
            ? formatSubCentsToBrokerPrice(intent.stopPriceSubCents, EQUITY_MIN_TICKS)
            : undefined,
        timeInForce: intent.timeInForce,
        marketHours: intent.marketHours,
        skipBrokerReview: intent.skipBrokerReview,
      });

      const latencyMs = Math.max(1, Math.round(performance.now() - submitPerfStartMs));
      this.recordBrokerRttMs(latencyMs);

      const mappedState = mapBrokerStateToLocal(brokerOrder.state);
      const fillNowMs = this.clock.now();
      const bidAtSubmit = quote?.bidSubCents || quote?.lastPriceSubCents || 0;
      const askAtSubmit = quote?.askSubCents || quote?.lastPriceSubCents || 0;
      const initialTouchSubCents =
        intent.side === 'buy' ? (askAtSubmit || bidAtSubmit) : (bidAtSubmit || askAtSubmit);
      const nbboMidAtSubmitSubCents =
        bidAtSubmit > 0 && askAtSubmit > 0
          ? Math.round((bidAtSubmit + askAtSubmit) / 2)
          : quote && quote.lastPriceSubCents > 0
            ? quote.lastPriceSubCents
            : null;
      const executedPriceSubCents =
        brokerOrder.averageFillPriceSubCents && brokerOrder.averageFillPriceSubCents > 0
          ? brokerOrder.averageFillPriceSubCents
          : brokerOrder.limitPriceSubCents && brokerOrder.limitPriceSubCents > 0
            ? brokerOrder.limitPriceSubCents
            : initialLimitSubCents;
      const slippageVsMidSubCents =
        nbboMidAtSubmitSubCents !== null && executedPriceSubCents > 0
          ? intent.side === 'buy'
            ? executedPriceSubCents - nbboMidAtSubmitSubCents
            : nbboMidAtSubmitSubCents - executedPriceSubCents
          : null;

      const updated = this.ledger.updateOrderWithAudit(
        newOrder.id,
        {
          brokerOrderId: brokerOrder.brokerOrderId,
          state: mappedState,
          filledQuantity: brokerOrder.processedQuantity,
          limitPriceSubCents: brokerOrder.limitPriceSubCents ?? initialLimitSubCents,
          rejectReason: brokerOrder.rejectReason ?? null,
          updatedAtMs: fillNowMs,
        },
        {
          tsMs: fillNowMs,
          eventType: mappedState === 'FILLED' ? 'ORDER_FILLED' : 'EQUITY_ORDER_ACCEPTED',
          correlationId: refId,
          refId,
          orderId: newOrder.id,
          payload: {
            assetClass: 'equity',
            symbol: sym,
            brokerOrderId: brokerOrder.brokerOrderId,
            state: brokerOrder.state,
            filledQuantity: brokerOrder.processedQuantity,
            averageFillPriceSubCents: brokerOrder.averageFillPriceSubCents ?? null,
            latencyMs,
            ...(mappedState === 'FILLED'
              ? {
                  timeToFirstAckMs: latencyMs,
                  timeToFillMs: Math.max(latencyMs, fillNowMs - newOrder.createdAtMs),
                  chaseSteps: 0,
                  executionStyle: intent.orderType,
                  nbboMidAtSubmitSubCents,
                  slippageVsMidSubCents,
                }
              : {}),
          },
        },
      ).order ?? newOrder;

      this.upsertBrokerOrderAndPositionCache(brokerOrder, 0);
      this.onOrderUpdate?.(updated);
      this.clearOrderSubmitEpochIfTerminal(updated);

      // Kill-switch / CancelEpoch preemption: if Cancel / Cancel-All / Flatten bumped cancelEpoch
      // while quote fetch or placeEquityOrder was in flight, immediately best-effort cancel the
      // newly ACKed open order and NEVER launch SMART chase!
      const preemptedByCancel = this.getSymbolCancelEpoch(sym) !== entryCancelEpoch;
      if (preemptedByCancel) {
        if (isEquityBrokerOrderOpen(brokerOrder)) {
          try {
            await this.cancelEquityOrder(brokerOrder.brokerOrderId, intent.accountNumber);
          } catch {
            // Best-effort preemption cancel
          }
        }
        const finalLocal = this.ledger.findOrderById(newOrder.id) ?? updated;
        this.clearOrderSubmitEpochIfTerminal(finalLocal);
        const finalBroker =
          this.getEquityOrders(intent.accountNumber).find(
            (o) => o.brokerOrderId === brokerOrder.brokerOrderId,
          ) ?? brokerOrder;
        this.onStateMutated?.(intent.accountNumber);
        return {
          order: finalLocal,
          brokerOrder: finalBroker,
          evaluation,
          idempotentReplay: false,
          latencyMs,
        };
      }

      if (mappedState === 'FILLED' && intent.orderType === 'smart_chase' && initialTouchSubCents > 0) {
        const note = formatPriceImprovementNote({
          side: intent.side,
          initialTouchSubCents,
          executedPriceSubCents,
          quantity: brokerOrder.processedQuantity || resolvedQty,
          multiplier: 1,
          filled: true,
        });
        if (note) {
          this.emitToast(
            'success',
            `SMART Filled · ${sym}`,
            `Filled ${brokerOrder.processedQuantity || resolvedQty}sh @ $${formatSubCentsToBrokerPrice(executedPriceSubCents, EQUITY_MIN_TICKS)}${note}`,
          );
        }
      }

      // If SMART Chase didn't fill immediately, launch spread-aware background midpoint walk
      let willStartSmartChase = false;
      let remainingSmartSteps = 0;
      let isTouchRepriceCheck = false;
      if (
        intent.orderType === 'smart_chase' &&
        !TERMINAL_ORDER_STATES.has(mappedState) &&
        bidAtSubmit > 0 &&
        askAtSubmit > 0
      ) {
        const ladder = buildSmartChaseLadder(
          intent.side,
          bidAtSubmit,
          askAtSubmit,
          EQUITY_MIN_TICKS,
          intent.smartMaxSteps ?? 3,
          {
            positionEffect: intent.side === 'buy' ? 'open' : 'close',
            smartFastPace: intent.smartFastPace,
          },
        );
        const restingPx = updated.limitPriceSubCents;
        const remaining = ladder.filter((px) =>
          intent.side === 'buy' ? px > restingPx : px < restingPx,
        );
        if (remaining.length > 0) {
          remainingSmartSteps = remaining.length;
          willStartSmartChase = true;
        } else if (initialTouchSubCents > 0 && (intent.smartMaxSteps ?? 3) > 1) {
          // 1-tick spread / touch-submitted order whose NBBO ticked during submit RTT:
          // run 1 fast collar-bounded touch-reprice check (~110ms dwell; no-op if NBBO stayed put).
          remainingSmartSteps = 1;
          isTouchRepriceCheck = true;
          willStartSmartChase = true;
        }
      }

      if (!willStartSmartChase) {
        this.onStateMutated?.(intent.accountNumber);
      } else {
        const startEpoch = entryCancelEpoch;
        const initialSpreadTicks =
          bidAtSubmit > 0 && askAtSubmit > bidAtSubmit
            ? countSpreadTicks(
                roundToTick(bidAtSubmit, EQUITY_MIN_TICKS, 'down'),
                roundToTick(askAtSubmit, EQUITY_MIN_TICKS, 'up'),
                EQUITY_MIN_TICKS,
              )
            : 1;
        void this.runEquitySmartChaseLoop({
          localOrder: updated,
          initialBrokerOrder: brokerOrder,
          intent,
          startEpoch,
          initialTouchSubCents,
          initialSpreadTicks,
          totalSteps: remainingSmartSteps,
          isTouchRepriceCheck,
          submitStartMs: newOrder.createdAtMs,
          firstAckLatencyMs: latencyMs,
          nbboMidAtSubmitSubCents,
        });
      }

      return {
        order: updated,
        brokerOrder,
        evaluation,
        idempotentReplay: false,
        latencyMs,
      };
    } catch (err) {
      const isDet = err instanceof McpToolError && err.isDeterministicReject;
      const errMsg = err instanceof Error ? err.message : String(err);
      const nextState: OrderState = isDet ? 'REJECTED' : 'RECONCILING';
      const failed = this.ledger.updateOrderWithAudit(
        newOrder.id,
        {
          state: nextState,
          rejectReason: errMsg,
          updatedAtMs: this.clock.now(),
        },
        {
          tsMs: this.clock.now(),
          eventType: isDet ? 'EQUITY_ORDER_REJECTED' : 'EQUITY_ORDER_RECONCILING',
          correlationId: refId,
          refId,
          orderId: newOrder.id,
          payload: { symbol: sym, error: errMsg },
        },
      ).order ?? newOrder;
      this.onOrderUpdate?.(failed);
      this.clearOrderSubmitEpochIfTerminal(failed);
      if (!isDet && !this.isClosed) {
        const reconciled = await this.reconcileEquityOrder(failed.id, { maxAttempts: 1 }).catch(
          () => failed,
        );
        if (reconciled?.state === 'REJECTED' || reconciled?.state === 'GUARD_REJECTED') {
          this.onStateMutated?.(intent.accountNumber);
          throw new ExecutionError(reconciled.rejectReason ?? errMsg, 'BROKER_REJECTED', 422);
        }
        if (
          reconciled &&
          reconciled.state !== 'RECONCILING' &&
          reconciled.state !== 'NEEDS_MANUAL_INTERVENTION' &&
          reconciled.state !== 'NOT_FOUND_EXPIRED'
        ) {
          const latencyMs = Math.max(1, Math.round(performance.now() - submitPerfStartMs));
          const reconciledBrokerOrder = reconciled.brokerOrderId
            ? (this.getEquityOrders(intent.accountNumber).find(
                (o) => o.brokerOrderId === reconciled.brokerOrderId,
              ) ?? null)
            : null;
          return {
            order: reconciled,
            brokerOrder: reconciledBrokerOrder,
            evaluation,
            idempotentReplay: false,
            latencyMs,
          };
        }
      }
      this.onStateMutated?.(intent.accountNumber);
      throw new ExecutionError(errMsg, isDet ? 'BROKER_REJECTED' : 'BROKER_RECONCILING', isDet ? 422 : 502);
    }
  }

  /**
   * Confirms the authoritative post-cancel broker state before any cancel-and-replace
   * re-submission, preventing double fills if the resting order filled before cancel arrived.
   * Uses fast adaptive backoff ([60, 100, 150, 200]ms) with single-order lookup when cancel
   * returns pending_cancel or an unexpanded ack.
   */
  private async confirmCancelledRemainingQty(
    previousOrder: EquityBrokerOrder,
    cancelResponse: EquityBrokerOrder | { cancelled: boolean; brokerOrderId: string },
    signal?: AbortSignal,
  ): Promise<{
    confirmedCancelled: boolean;
    confirmedOrder: EquityBrokerOrder | null;
    remainingToReplace: number;
  }> {
    let confirmedOrder: EquityBrokerOrder | null =
      'symbol' in cancelResponse ? cancelResponse : null;
    const isTerminal = (ord: EquityBrokerOrder | null): boolean =>
      ord !== null && TERMINAL_ORDER_STATES.has(mapBrokerStateToLocal(ord.state));

    if (!isTerminal(confirmedOrder)) {
      for (let poll = 0; poll < 6; poll++) {
        if (this.isClosed || signal?.aborted) {
          break;
        }
        const latest = await this.fetchSingleEquityBrokerOrder(
          previousOrder.brokerOrderId,
          previousOrder.accountNumber,
          previousOrder.symbol,
        );
        if (latest) {
          confirmedOrder = latest;
          if (isTerminal(latest)) {
            break;
          }
        }
        if (poll < 5) {
          try {
            await this.clock.sleep(this.getCancelConfirmPollDelayMs(poll), signal);
          } catch {
            break;
          }
        }
      }
    }

    if (!confirmedOrder) {
      return { confirmedCancelled: false, confirmedOrder: null, remainingToReplace: 0 };
    }
    const st = confirmedOrder.state.trim().toLowerCase();
    const isCancelledState = st === 'cancelled' || st === 'canceled';
    const remainingToReplace = Number(
      Math.max(0, confirmedOrder.quantity - confirmedOrder.processedQuantity).toFixed(6),
    );
    return {
      confirmedCancelled: isCancelledState && remainingToReplace > 0,
      confirmedOrder,
      remainingToReplace,
    };
  }

  private async runEquitySmartChaseLoop(params: {
    localOrder: LocalOrderRecord;
    initialBrokerOrder: EquityBrokerOrder;
    intent: EquityOrderIntent;
    startEpoch: number;
    initialTouchSubCents: number;
    initialSpreadTicks: number;
    totalSteps: number;
    isTouchRepriceCheck: boolean;
    submitStartMs: number;
    firstAckLatencyMs: number;
    nbboMidAtSubmitSubCents: number | null;
  }): Promise<void> {
    const {
      intent,
      startEpoch,
      initialTouchSubCents,
      initialSpreadTicks,
      totalSteps,
      isTouchRepriceCheck,
      submitStartMs,
      firstAckLatencyMs,
      nbboMidAtSubmitSubCents,
    } = params;
    const sym = intent.symbol.trim().toUpperCase();
    const positionEffect: 'open' | 'close' = intent.side === 'buy' ? 'open' : 'close';
    let currentLocal = params.localOrder;
    let currentBroker = params.initialBrokerOrder;
    let prevFilled = currentBroker.processedQuantity;
    let completedFilledQty = 0;
    let completedFilledNotionalSubCents = 0;
    let chaseSteps = 0;

    const controller = new AbortController();
    let ctrlSet = this.activeChaseControllers.get(sym);
    if (!ctrlSet) {
      ctrlSet = new Set();
      this.activeChaseControllers.set(sym, ctrlSet);
    }
    ctrlSet.add(controller);

    const computeCombinedFill = (
      brokerOrd: EquityBrokerOrder,
      fallbackPx: number,
    ): { totalQty: number; vwapPx: number } => {
      const curLegQty = Math.max(0, brokerOrd.processedQuantity || brokerOrd.quantity);
      const curLegPx =
        brokerOrd.averageFillPriceSubCents && brokerOrd.averageFillPriceSubCents > 0
          ? brokerOrd.averageFillPriceSubCents
          : brokerOrd.limitPriceSubCents && brokerOrd.limitPriceSubCents > 0
            ? brokerOrd.limitPriceSubCents
            : fallbackPx;
      const totalQty = Number((completedFilledQty + curLegQty).toFixed(6));
      const totalNotional = completedFilledNotionalSubCents + curLegQty * curLegPx;
      const vwapPx = totalQty > 0 && totalNotional > 0 ? Math.round(totalNotional / totalQty) : curLegPx;
      return { totalQty, vwapPx };
    };

    const emitFillSavingsToast = (brokerOrd: EquityBrokerOrder, fallbackPx: number): void => {
      if (initialTouchSubCents <= 0) return;
      const { totalQty, vwapPx } = computeCombinedFill(brokerOrd, fallbackPx);
      const note = formatPriceImprovementNote({
        side: intent.side,
        initialTouchSubCents,
        executedPriceSubCents: vwapPx,
        quantity: totalQty,
        multiplier: 1,
        filled: true,
      });
      if (note) {
        this.emitToast(
          'success',
          `SMART Filled · ${sym}`,
          `Filled ${totalQty}sh @ $${formatSubCentsToBrokerPrice(vwapPx, EQUITY_MIN_TICKS)}${note}`,
        );
      }
    };

    const recordFilledTelemetry = (local: LocalOrderRecord, brokerOrd: EquityBrokerOrder, nowMs: number): void => {
      const { totalQty, vwapPx } = computeCombinedFill(brokerOrd, local.limitPriceSubCents);
      const slippageVsMidSubCents =
        nbboMidAtSubmitSubCents !== null && vwapPx > 0
          ? intent.side === 'buy'
            ? vwapPx - nbboMidAtSubmitSubCents
            : nbboMidAtSubmitSubCents - vwapPx
          : null;
      this.ledger.appendAuditEvent({
        tsMs: nowMs,
        eventType: 'ORDER_FILLED',
        correlationId: local.refId,
        refId: local.refId,
        orderId: local.id,
        payload: {
          assetClass: 'equity',
          symbol: sym,
          brokerOrderId: brokerOrd.brokerOrderId,
          filledQuantity: totalQty,
          averageFillPriceSubCents: vwapPx,
          timeToFirstAckMs: firstAckLatencyMs,
          timeToFillMs: Math.max(firstAckLatencyMs, nowMs - submitStartMs),
          chaseSteps,
          executionStyle: 'smart_chase',
          nbboMidAtSubmitSubCents,
          slippageVsMidSubCents,
        },
      });
    };

    // Acquire urgent saga guard synchronously before first sleep so Lane 2 stays deferred
    this.rateGovernor?.beginUrgentSaga();

    try {
      for (let stepIndex = 0; stepIndex < totalSteps; stepIndex++) {
        if (this.isClosed || controller.signal.aborted) return;
        const cachedQuote = this.getEquityQuote(sym);
        const curSpreadTicks =
          cachedQuote && cachedQuote.bidSubCents > 0 && cachedQuote.askSubCents > cachedQuote.bidSubCents
            ? countSpreadTicks(
                roundToTick(cachedQuote.bidSubCents, EQUITY_MIN_TICKS, 'down'),
                roundToTick(cachedQuote.askSubCents, EQUITY_MIN_TICKS, 'up'),
                EQUITY_MIN_TICKS,
              )
            : initialSpreadTicks;
        const stepDwellMs = computeAdaptiveSmartDwellMs({
          explicitIntervalMs: intent.smartStepIntervalMs,
          positionEffect,
          spreadTicks: curSpreadTicks,
          stepIndex,
          smartFastPace: intent.smartFastPace,
          brokerRttEwmaMs: this.brokerRttEwmaMs,
          availableTotalTokens: this.rateGovernor?.getAvailableTotalTokens?.(),
          isTouchRepriceCheck: Boolean(isTouchRepriceCheck && stepIndex === 0),
          hasNativeReplace: Boolean(this.mcpClient.getCapabilities?.()?.hasReplaceEquityOrder),
        });

        try {
          await this.clock.sleep(stepDwellMs, controller.signal);
        } catch {
          return;
        }
        if (this.isClosed || controller.signal.aborted || this.getSymbolCancelEpoch(sym) !== startEpoch) {
          return;
        }

        // Parallelize single-order status check + live NBBO refresh (1 RTT instead of 2!).
        const availTokens = this.rateGovernor?.getAvailableTotalTokens?.();
        const hasBucketHeadroom = availTokens === undefined || availTokens >= 3;
        const walkQuoteMaxAgeMs = hasBucketHeadroom
          ? Math.min(150, Math.max(50, stepDwellMs - 25))
          : EquityExecutionEngine.URGENT_QUOTE_MAX_AGE_MS;
        let effectiveWalkQuoteMaxAgeMs = walkQuoteMaxAgeMs;
        let fetchStartedMs = this.clock.now();
        let [latestBroker, freshQuote] = await Promise.all([
          this.fetchSingleEquityBrokerOrder(currentBroker.brokerOrderId, intent.accountNumber, sym),
          this.ensureFreshQuote(sym, walkQuoteMaxAgeMs),
        ]);

        if (this.isClosed || controller.signal.aborted || this.getSymbolCancelEpoch(sym) !== startEpoch) {
          return;
        }

        if (latestBroker) {
          const latestState = mapBrokerStateToLocal(latestBroker.state);
          const didFillMore = latestBroker.processedQuantity > prevFilled;
          this.upsertBrokerOrderAndPositionCache(latestBroker, prevFilled);
          const latestProcessed =
            latestState === 'FILLED'
              ? Math.max(latestBroker.processedQuantity, latestBroker.quantity)
              : latestBroker.processedQuantity;
          const latestCumulativeFilled =
            latestBroker.quantity > 0 && latestBroker.quantity < currentLocal.quantity
              ? Number(
                  Math.min(
                    currentLocal.quantity,
                    currentLocal.quantity - latestBroker.quantity + latestProcessed,
                  ).toFixed(6),
                )
              : latestProcessed;
          const nextLocalFilled = Math.max(currentLocal.filledQuantity, latestCumulativeFilled);
          if (latestState !== currentLocal.state || Math.abs(nextLocalFilled - currentLocal.filledQuantity) > 1e-6) {
            const updatedCheck = this.ledger.updateOrder(currentLocal.id, {
              state: latestState,
              filledQuantity: nextLocalFilled,
              updatedAtMs: this.clock.now(),
            });
            if (updatedCheck) {
              currentLocal = updatedCheck;
              this.onOrderUpdate?.(updatedCheck);
            }
          }
          currentBroker = latestBroker;
          prevFilled = latestBroker.processedQuantity;

          if (!isEquityBrokerOrderOpen(latestBroker) || TERMINAL_ORDER_STATES.has(latestState)) {
            if (latestState === 'FILLED') {
              recordFilledTelemetry(currentLocal, latestBroker, this.clock.now());
              emitFillSavingsToast(latestBroker, currentLocal.limitPriceSubCents);
            }
            return;
          }

          // Automatic Partial-Fill Momentum Grace: hold 1 bounded grace window if resting order just filled more
          if (didFillMore) {
            const graceMs = Math.min(positionEffect === 'close' ? 250 : 350, stepDwellMs);
            try {
              await this.clock.sleep(graceMs, controller.signal);
            } catch {
              return;
            }
            if (this.isClosed || controller.signal.aborted || this.getSymbolCancelEpoch(sym) !== startEpoch) {
              return;
            }
            const graceAvailTokens = this.rateGovernor?.getAvailableTotalTokens?.();
            const graceQuoteMaxAgeMs =
              graceAvailTokens === undefined || graceAvailTokens >= 3
                ? Math.min(150, Math.max(50, stepDwellMs - 25))
                : EquityExecutionEngine.URGENT_QUOTE_MAX_AGE_MS;
            effectiveWalkQuoteMaxAgeMs = graceQuoteMaxAgeMs;
            fetchStartedMs = this.clock.now();
            const [graceBroker, graceQuote] = await Promise.all([
              this.fetchSingleEquityBrokerOrder(currentBroker.brokerOrderId, intent.accountNumber, sym),
              this.ensureFreshQuote(sym, graceQuoteMaxAgeMs),
            ]);
            if (this.isClosed || controller.signal.aborted || this.getSymbolCancelEpoch(sym) !== startEpoch) {
              return;
            }
            if (graceBroker) {
              const graceState = mapBrokerStateToLocal(graceBroker.state);
              this.upsertBrokerOrderAndPositionCache(graceBroker, prevFilled);
              const graceProcessed =
                graceState === 'FILLED'
                  ? Math.max(graceBroker.processedQuantity, graceBroker.quantity)
                  : graceBroker.processedQuantity;
              const graceCumulativeFilled =
                graceBroker.quantity > 0 && graceBroker.quantity < currentLocal.quantity
                  ? Number(
                      Math.min(
                        currentLocal.quantity,
                        currentLocal.quantity - graceBroker.quantity + graceProcessed,
                      ).toFixed(6),
                    )
                  : graceProcessed;
              const updatedGrace = this.ledger.updateOrder(currentLocal.id, {
                state: graceState,
                filledQuantity: Math.max(currentLocal.filledQuantity, graceCumulativeFilled),
                updatedAtMs: this.clock.now(),
              });
              if (updatedGrace) {
                currentLocal = updatedGrace;
                this.onOrderUpdate?.(updatedGrace);
              }
              currentBroker = graceBroker;
              prevFilled = graceBroker.processedQuantity;
              if (!isEquityBrokerOrderOpen(graceBroker) || TERMINAL_ORDER_STATES.has(graceState)) {
                if (graceState === 'FILLED') {
                  recordFilledTelemetry(currentLocal, graceBroker, this.clock.now());
                  emitFillSavingsToast(graceBroker, currentLocal.limitPriceSubCents);
                }
                return;
              }
            }
            freshQuote = graceQuote ?? freshQuote;
          }
        }

        const liveQuote = freshQuote ?? this.getEquityQuote(sym);
        const nowForWalk = this.clock.now();
        if (
          !liveQuote ||
          fetchStartedMs - liveQuote.quoteAsOfMs > effectiveWalkQuoteMaxAgeMs ||
          nowForWalk - liveQuote.quoteAsOfMs > EquityExecutionEngine.URGENT_QUOTE_MAX_AGE_MS ||
          (liveQuote.bidSubCents > 0 &&
            liveQuote.askSubCents > 0 &&
            liveQuote.bidSubCents > liveQuote.askSubCents)
        ) {
          continue;
        }
        const bid = liveQuote.bidSubCents || liveQuote.lastPriceSubCents || 0;
        const ask = liveQuote.askSubCents || liveQuote.lastPriceSubCents || 0;
        if (bid <= 0 || ask <= 0) break;

        const curLimit = currentBroker.limitPriceSubCents ?? currentLocal.limitPriceSubCents;
        const nextPrice = computeLiveSmartChaseTarget({
          side: intent.side,
          positionEffect,
          liveBidSubCents: bid,
          liveAskSubCents: ask,
          minTicks: EQUITY_MIN_TICKS,
          initialTouchSubCents,
          stepIndex,
          totalSteps,
          currentRestingPriceSubCents: curLimit,
        });

        // Never cancel-replace backwards when NBBO moves favorably (Reg NMS improves fills automatically)
        if (
          nextPrice === null ||
          nextPrice <= 0 ||
          (intent.side === 'buy' ? nextPrice <= curLimit : nextPrice >= curLimit)
        ) {
          continue;
        }

        // Guardrail / 5% equity collar check on the stepped price before replacing
        const stepEval = this.buildGuardEvaluation(
          {
            ...intent,
            orderType: 'limit',
            quantity: Math.max(0.000001, currentBroker.remainingQuantity),
            notionalCents: undefined,
            limitPriceSubCents: nextPrice,
          },
          liveQuote,
          {
            replacingSellQty: intent.side === 'sell' ? currentBroker.remainingQuantity : 0,
            replacingBrokerOrderId: currentBroker.brokerOrderId,
            excludeOrderIds: new Set([currentLocal.id]),
          },
        );
        if (!stepEval.allowed) {
          break;
        }

        const key = equityInstrumentKey(sym);
        const hopSagaId = randomUUID();
        let hopSagaFinalState: 'COMPLETED' | 'ABORTED' | 'FAILED' = 'ABORTED';
        let markedReplacing = false;
        const hopBrokerBefore = currentBroker;

        const hopAcquired = this.ledger.runImmediateTransaction(() => {
          if (
            this.isClosed ||
            controller.signal.aborted ||
            this.getSymbolCancelEpoch(sym) !== startEpoch
          ) {
            return null;
          }
          const freshLocal = this.ledger.findOrderById(currentLocal.id);
          if (!freshLocal || TERMINAL_ORDER_STATES.has(freshLocal.state)) {
            return null;
          }
          const excludeIds = new Set([freshLocal.id]);
          const foreignLocks = this.ledger.findLockingOrdersByOptionId(
            key,
            excludeIds,
            intent.accountNumber,
          );
          if (
            foreignLocks.length > 0 ||
            freshLocal.state === 'REPLACING' ||
            this.ledger.hasRunningSaga(key, undefined, intent.accountNumber)
          ) {
            return null;
          }
          const hopNow = this.clock.now();
          this.ledger.insertSaga({
            id: hopSagaId,
            sagaType: 'REPLACE',
            accountNumber: intent.accountNumber,
            optionId: key,
            state: 'RUNNING',
            context: {
              symbol: sym,
              brokerOrderId: hopBrokerBefore.brokerOrderId,
              newLimitPriceSubCents: nextPrice,
              source: 'smart_chase',
              stepIndex,
            },
            createdAtMs: hopNow,
            updatedAtMs: hopNow,
          });
          const marking = this.ledger.updateOrder(freshLocal.id, {
            state: 'REPLACING',
            sagaId: hopSagaId,
            updatedAtMs: hopNow,
          });
          return marking;
        });

        if (!hopAcquired) {
          return;
        }
        currentLocal = hopAcquired;
        markedReplacing = true;
        this.onOrderUpdate?.(hopAcquired);

        try {
          if (
            this.isClosed ||
            controller.signal.aborted ||
            this.getSymbolCancelEpoch(sym) !== startEpoch ||
            !this.isLiveSessionValidForIntent(intent, this.clock.now())
          ) {
            await this.recoverEquityOrderAfterFailedReplace(
              currentLocal.id,
              hopBrokerBefore.brokerOrderId,
              intent.accountNumber,
              sym,
              'SMART chase hop aborted before broker replace (CancelEpoch, READ_ONLY, or session closed)',
            );
            markedReplacing = false;
            hopSagaFinalState = 'ABORTED';
            return;
          }
          if (this.mcpClient.getCapabilities()?.hasReplaceEquityOrder && hopBrokerBefore.isReplaceable) {
            const t0 = performance.now();
            const nextBroker = await this.mcpClient.replaceEquityOrder({
              brokerOrderId: hopBrokerBefore.brokerOrderId,
              accountNumber: intent.accountNumber,
              limitPriceDecimal: formatSubCentsToBrokerPrice(nextPrice, EQUITY_MIN_TICKS),
              timeInForce: intent.timeInForce,
            });
            this.recordBrokerRttMs(Math.max(1, Math.round(performance.now() - t0)));
            chaseSteps += 1;
            const nextState = mapBrokerStateToLocal(nextBroker.state);
            const fillAccounting = this.computeNativeReplaceFillAccounting(
              currentLocal,
              hopBrokerBefore,
              nextBroker,
            );
            const replacedBrokerOrderId =
              nextBroker.brokerOrderId !== hopBrokerBefore.brokerOrderId
                ? hopBrokerBefore.brokerOrderId
                : undefined;
            this.upsertBrokerOrderAndPositionCache(
              nextBroker,
              fillAccounting.cachePreviousFilledQty,
              replacedBrokerOrderId,
            );
            currentBroker = nextBroker;
            prevFilled = nextBroker.processedQuantity;
            const nowMs = this.clock.now();
            const updated = this.ledger.updateOrder(currentLocal.id, {
              brokerOrderId: nextBroker.brokerOrderId,
              state: nextState,
              filledQuantity: fillAccounting.totalFilled,
              limitPriceSubCents: nextBroker.limitPriceSubCents ?? nextPrice,
              updatedAtMs: nowMs,
            });
            markedReplacing = false;
            if (updated) {
              currentLocal = updated;
              this.onOrderUpdate?.(updated);
            }
            if (this.isClosed || controller.signal.aborted || this.getSymbolCancelEpoch(sym) !== startEpoch) {
              hopSagaFinalState = 'ABORTED';
              if (isEquityBrokerOrderOpen(nextBroker)) {
                await this.cancelEquityOrder(nextBroker.brokerOrderId, intent.accountNumber).catch(
                  () => {},
                );
              }
              return;
            }
            hopSagaFinalState = 'COMPLETED';
            if (TERMINAL_ORDER_STATES.has(nextState)) {
              if (nextState === 'FILLED') {
                recordFilledTelemetry(currentLocal, nextBroker, nowMs);
                emitFillSavingsToast(nextBroker, nextPrice);
              }
              return;
            }
          } else {
            let cancelRes: EquityBrokerOrder | { cancelled: boolean; brokerOrderId: string };
            try {
              cancelRes = await this.mcpClient.cancelEquityOrder(
                hopBrokerBefore.brokerOrderId,
                intent.accountNumber,
                controller.signal,
              );
            } catch (cancelErr) {
              if (!isCancelAlreadyTerminalError(cancelErr)) {
                throw cancelErr;
              }
              const terminalOrd = await this.fetchSingleEquityBrokerOrder(
                hopBrokerBefore.brokerOrderId,
                intent.accountNumber,
                sym,
              );
              if (terminalOrd) {
                this.upsertBrokerOrderAndPositionCache(terminalOrd, prevFilled);
                const tState = mapBrokerStateToLocal(terminalOrd.state);
                const nowMs = this.clock.now();
                const updatedTerm = this.ledger.updateOrder(currentLocal.id, {
                  state: tState,
                  filledQuantity: Math.max(currentLocal.filledQuantity, terminalOrd.processedQuantity),
                  updatedAtMs: nowMs,
                });
                if (TERMINAL_ORDER_STATES.has(tState)) {
                  markedReplacing = false;
                }
                if (updatedTerm) {
                  currentLocal = updatedTerm;
                  this.onOrderUpdate?.(updatedTerm);
                }
                if (tState === 'FILLED') {
                  recordFilledTelemetry(currentLocal, terminalOrd, nowMs);
                  emitFillSavingsToast(terminalOrd, currentLocal.limitPriceSubCents);
                }
              }
              if (markedReplacing) {
                await this.recoverEquityOrderAfterFailedReplace(
                  currentLocal.id,
                  hopBrokerBefore.brokerOrderId,
                  intent.accountNumber,
                  sym,
                  'SMART chase cancel reported already terminal but order state unconfirmed',
                );
                markedReplacing = false;
              }
              hopSagaFinalState = 'ABORTED';
              return;
            }

            const check = await this.confirmCancelledRemainingQty(
              hopBrokerBefore,
              cancelRes,
              controller.signal,
            );
            if (check.confirmedOrder) {
              this.upsertBrokerOrderAndPositionCache(check.confirmedOrder, prevFilled);
              const oldState = mapBrokerStateToLocal(check.confirmedOrder.state);
              const nowMs = this.clock.now();
              const updatedOld = this.ledger.updateOrder(currentLocal.id, {
                state: oldState,
                filledQuantity: Math.max(
                  currentLocal.filledQuantity,
                  check.confirmedOrder.processedQuantity,
                ),
                updatedAtMs: nowMs,
              });
              if (TERMINAL_ORDER_STATES.has(oldState)) {
                markedReplacing = false;
              }
              if (updatedOld) {
                currentLocal = updatedOld;
                this.onOrderUpdate?.(updatedOld);
              }
              if (oldState === 'FILLED') {
                recordFilledTelemetry(currentLocal, check.confirmedOrder, nowMs);
                emitFillSavingsToast(check.confirmedOrder, currentLocal.limitPriceSubCents);
              }
            }
            if (!check.confirmedCancelled || check.remainingToReplace <= 0) {
              if (markedReplacing) {
                await this.recoverEquityOrderAfterFailedReplace(
                  currentLocal.id,
                  hopBrokerBefore.brokerOrderId,
                  intent.accountNumber,
                  sym,
                  'SMART chase cancel confirmation did not yield replaceable remaining quantity',
                );
                markedReplacing = false;
              }
              hopSagaFinalState = 'ABORTED';
              return;
            }
            if (check.confirmedOrder && check.confirmedOrder.processedQuantity > 0) {
              const oldAvgPx =
                check.confirmedOrder.averageFillPriceSubCents &&
                check.confirmedOrder.averageFillPriceSubCents > 0
                  ? check.confirmedOrder.averageFillPriceSubCents
                  : currentLocal.limitPriceSubCents;
              completedFilledQty += check.confirmedOrder.processedQuantity;
              completedFilledNotionalSubCents += check.confirmedOrder.processedQuantity * oldAvgPx;
            }

            // Zero-RTT post-cancel favorable NBBO clamp: if live NBBO improved during the cancel RTT,
            // never sell below live bid or buy above live ask!
            let effectiveReplacePrice = nextPrice;
            const postCancelQuote = this.getEquityQuote(sym);
            if (
              postCancelQuote &&
              this.clock.now() - postCancelQuote.quoteAsOfMs <=
                EquityExecutionEngine.URGENT_QUOTE_MAX_AGE_MS &&
              !(
                postCancelQuote.bidSubCents > 0 &&
                postCancelQuote.askSubCents > 0 &&
                postCancelQuote.bidSubCents > postCancelQuote.askSubCents
              )
            ) {
              if (intent.side === 'sell' && postCancelQuote.bidSubCents > effectiveReplacePrice) {
                const favorableBid = roundToTick(postCancelQuote.bidSubCents, EQUITY_MIN_TICKS, 'down');
                if (favorableBid > effectiveReplacePrice) {
                  effectiveReplacePrice = favorableBid;
                }
              } else if (
                intent.side === 'buy' &&
                postCancelQuote.askSubCents > 0 &&
                postCancelQuote.askSubCents < effectiveReplacePrice
              ) {
                const favorableAsk = roundToTick(postCancelQuote.askSubCents, EQUITY_MIN_TICKS, 'up');
                if (favorableAsk > 0 && favorableAsk < effectiveReplacePrice) {
                  effectiveReplacePrice = favorableAsk;
                }
              }
            }

            const replaceRefId = randomUUID();
            const replaceOpeningExposure =
              intent.side === 'buy'
                ? computeNotionalCents(effectiveReplacePrice, check.remainingToReplace, 1)
                : 0;
            const replaceLocal = this.ledger.runImmediateTransaction((): LocalOrderRecord | null => {
              const replaceNow = this.clock.now();
              if (
                this.isClosed ||
                controller.signal.aborted ||
                this.getSymbolCancelEpoch(sym) !== startEpoch ||
                !this.isLiveSessionValidForIntent(intent, replaceNow)
              ) {
                return null;
              }
              if (this.ledger.hasRunningFlattenSaga(key, undefined, intent.accountNumber)) {
                return null;
              }
              if (this.ledger.hasRunningSaga(key, hopSagaId, intent.accountNumber)) {
                return null;
              }
              const foreignLocks = this.ledger.findLockingOrdersByOptionId(
                key,
                new Set([currentLocal.id]),
                intent.accountNumber,
              );
              if (foreignLocks.length > 0) {
                return null;
              }
              const candidate: LocalOrderRecord = {
                ...currentLocal,
                id: randomUUID(),
                refId: replaceRefId,
                brokerOrderId: null,
                parentOrderId: currentLocal.id,
                sagaId: hopSagaId,
                quantity: check.remainingToReplace,
                filledQuantity: 0,
                limitPriceSubCents: effectiveReplacePrice,
                state: 'SUBMITTING',
                rejectReason: null,
                createdAtMs: replaceNow,
                updatedAtMs: replaceNow,
              };
              this.ledger.insertOrder(candidate, {
                orderType: 'limit',
                openingExposureCents: replaceOpeningExposure,
              });
              return candidate;
            });

            if (!replaceLocal) {
              hopSagaFinalState = 'ABORTED';
              return;
            }
            this.orderSubmitCancelEpoch.set(replaceLocal.id, startEpoch);
            this.onOrderUpdate?.(replaceLocal);

            try {
              const t0 = performance.now();
              currentBroker = await this.mcpClient.placeEquityOrder({
                accountNumber: intent.accountNumber,
                refId: replaceRefId,
                symbol: sym,
                side: intent.side,
                orderType: 'limit',
                quantity: check.remainingToReplace,
                limitPriceDecimal: formatSubCentsToBrokerPrice(
                  effectiveReplacePrice,
                  EQUITY_MIN_TICKS,
                ),
                timeInForce: intent.timeInForce,
                marketHours: intent.marketHours,
              });
              this.recordBrokerRttMs(Math.max(1, Math.round(performance.now() - t0)));
              chaseSteps += 1;
            } catch (placeErr) {
              const isDet = placeErr instanceof McpToolError && placeErr.isDeterministicReject;
              const errMsg = placeErr instanceof Error ? placeErr.message : String(placeErr);
              const failedRep = this.ledger.updateOrderWithAudit(
                replaceLocal.id,
                {
                  state: isDet ? 'REJECTED' : 'RECONCILING',
                  rejectReason: errMsg,
                  updatedAtMs: this.clock.now(),
                },
                {
                  tsMs: this.clock.now(),
                  eventType: isDet ? 'EQUITY_ORDER_REJECTED' : 'EQUITY_ORDER_RECONCILING',
                  correlationId: replaceRefId,
                  refId: replaceRefId,
                  orderId: replaceLocal.id,
                  payload: { symbol: sym, error: errMsg },
                },
              ).order;
              if (failedRep) {
                this.clearOrderSubmitEpochIfTerminal(failedRep);
                this.onOrderUpdate?.(failedRep);
                if (!isDet && !this.isClosed) {
                  void this.reconcileEquityOrder(failedRep.id, { maxAttempts: 1 }).catch(() => {});
                }
              }
              hopSagaFinalState = 'FAILED';
              return;
            }
            const nextState = mapBrokerStateToLocal(currentBroker.state);
            const nowMs = this.clock.now();
            // New broker order starts from 0 previous fills
            this.upsertBrokerOrderAndPositionCache(currentBroker, 0);
            prevFilled = currentBroker.processedQuantity;
            const updatedNew = this.ledger.updateOrder(replaceLocal.id, {
              brokerOrderId: currentBroker.brokerOrderId,
              state: nextState,
              filledQuantity: currentBroker.processedQuantity,
              limitPriceSubCents: currentBroker.limitPriceSubCents ?? effectiveReplacePrice,
              updatedAtMs: nowMs,
            });
            if (updatedNew) {
              this.clearOrderSubmitEpochIfTerminal(updatedNew);
              currentLocal = updatedNew;
              this.onOrderUpdate?.(updatedNew);
            }
            if (this.isClosed || controller.signal.aborted || this.getSymbolCancelEpoch(sym) !== startEpoch) {
              hopSagaFinalState = 'ABORTED';
              if (isEquityBrokerOrderOpen(currentBroker)) {
                await this.cancelEquityOrder(currentBroker.brokerOrderId, intent.accountNumber).catch(
                  () => {},
                );
              }
              return;
            }
            hopSagaFinalState = 'COMPLETED';
            if (TERMINAL_ORDER_STATES.has(nextState)) {
              if (nextState === 'FILLED') {
                recordFilledTelemetry(currentLocal, currentBroker, nowMs);
                emitFillSavingsToast(currentBroker, effectiveReplacePrice);
              }
              return;
            }
          }
        } catch (hopErr) {
          hopSagaFinalState = 'FAILED';
          if (markedReplacing) {
            const msg = hopErr instanceof Error ? hopErr.message : String(hopErr);
            await this.recoverEquityOrderAfterFailedReplace(
              currentLocal.id,
              hopBrokerBefore.brokerOrderId,
              intent.accountNumber,
              sym,
              `SMART chase replace interrupted: ${msg}`,
            );
            markedReplacing = false;
          }
          break;
        } finally {
          this.ledger.updateSaga(hopSagaId, {
            state: hopSagaFinalState,
            updatedAtMs: this.clock.now(),
          });
        }
      }
    } finally {
      this.rateGovernor?.endUrgentSaga();
      ctrlSet.delete(controller);
      if (ctrlSet.size === 0 && this.activeChaseControllers.get(sym) === ctrlSet) {
        this.activeChaseControllers.delete(sym);
      }
      if (!this.isClosed) {
        this.onStateMutated?.(intent.accountNumber);
      }
    }
  }

  private async recoverEquityOrderAfterFailedReplace(
    localOrderId: string,
    brokerOrderId: string,
    accountNumber: string,
    symbol: string,
    reason: string,
  ): Promise<LocalOrderRecord | null> {
    const current = this.ledger.findOrderById(localOrderId);
    if (!current || TERMINAL_ORDER_STATES.has(current.state)) {
      return current;
    }
    if (current.state !== 'REPLACING' && current.state !== 'CANCEL_REQUESTED') {
      return current;
    }
    if (this.mcpClient.getTransportState() === 'READY') {
      const bo = await this.fetchSingleEquityBrokerOrder(brokerOrderId, accountNumber, symbol).catch(
        () => null,
      );
      if (bo) {
        this.upsertBrokerOrderAndPositionCache(bo, current.filledQuantity);
        const mapped = mapBrokerStateToLocal(bo.state);

        // Native replace timeout/5xx safety (H-4): if fetching brk-old during REPLACING recovery
        // shows CANCELLED, fetch open equity orders for this symbol before unlocking so we never
        // abandon a live brk-new replacement order on the book!
        if (current.state === 'REPLACING' && mapped === 'CANCELLED') {
          const caps = this.mcpClient.getCapabilities?.();
          if (
            (caps && caps.hasGetEquityOrders === false) ||
            typeof this.mcpClient.getEquityOrders !== 'function'
          ) {
            const manual = this.ledger.updateOrder(current.id, {
              state: 'NEEDS_MANUAL_INTERVENTION',
              rejectReason: `Native equity replace recovery: ${bo.brokerOrderId} cancelled, but open-orders verification tool is unavailable`,
              updatedAtMs: this.clock.now(),
            });
            if (manual) this.onOrderUpdate?.(manual);
            return manual;
          }

          let openOrders: EquityBrokerOrder[];
          try {
            openOrders = await this.mcpClient.getEquityOrders(
              accountNumber,
              RequestLane.URGENT_TRADING,
              { maxPages: 2, symbol, status: 'open' },
            );
          } catch (openErr) {
            const openErrMsg = openErr instanceof Error ? openErr.message : String(openErr);
            const manual = this.ledger.updateOrder(current.id, {
              state: 'NEEDS_MANUAL_INTERVENTION',
              rejectReason: `Native equity replace recovery: ${bo.brokerOrderId} cancelled, but open-orders verification failed (${openErrMsg})`,
              updatedAtMs: this.clock.now(),
            });
            if (manual) this.onOrderUpdate?.(manual);
            return manual;
          }

          const symUpper = symbol.trim().toUpperCase();
          const saga = current.sagaId ? this.ledger.getSaga(current.sagaId) : null;
          const replaceAnchorMs = saga?.createdAtMs ?? current.updatedAtMs;
          const calibratedAnchorMs = replaceAnchorMs + this.getServerClockOffsetMsSafe();
          const boundBrokerIds = this.ledger.getBoundBrokerOrderIds(current.id);

          const expectedTotalQty = current.quantity;
          const boCumulativeFilled =
            bo.quantity > 0 && bo.quantity < current.quantity
              ? Math.min(current.quantity, current.quantity - bo.quantity + bo.processedQuantity)
              : bo.processedQuantity;
          const expectedRemainingQty = Number(
            Math.max(0, current.quantity - Math.max(current.filledQuantity, boCumulativeFilled)).toFixed(6),
          );

          let candidates = openOrders.filter((cand) => {
            if (cand.brokerOrderId === bo.brokerOrderId) return false;
            if (boundBrokerIds.has(cand.brokerOrderId)) return false;
            if (cand.accountNumber !== current.accountNumber) return false;
            if (cand.symbol.trim().toUpperCase() !== symUpper) return false;
            if (cand.side !== current.side) return false;
            if (!isEquityBrokerOrderOpen(cand)) return false;
            if (expectedTotalQty > 0) {
              const matchesTotal = Math.abs(cand.quantity - expectedTotalQty) <= 1e-6;
              const matchesRemaining =
                expectedRemainingQty > 0 && Math.abs(cand.quantity - expectedRemainingQty) <= 1e-6;
              if (!matchesTotal && !matchesRemaining) return false;
            } else if ((current.notionalCents ?? 0) > 0) {
              if (cand.notionalCents !== current.notionalCents) return false;
            }
            if (
              cand.createdAtMs < calibratedAnchorMs - 15_000 ||
              cand.createdAtMs > calibratedAnchorMs + 60_000
            ) {
              return false;
            }
            return true;
          });

          if (candidates.length > 1 && typeof saga?.context?.['newLimitPriceSubCents'] === 'number') {
            const targetPx = saga.context['newLimitPriceSubCents'] as number;
            const byPrice = candidates.filter((c) => c.limitPriceSubCents === targetPx);
            if (byPrice.length === 1) {
              candidates = byPrice;
            }
          }

          if (candidates.length === 1) {
            const brkNew = candidates[0]!;
            const candMapped = mapBrokerStateToLocal(brkNew.state);
            const reboundState: OrderState =
              candMapped === 'PARTIALLY_FILLED' ? 'PARTIALLY_FILLED' : 'ACCEPTED_WORKING';
            const fillAccounting = this.computeNativeReplaceFillAccounting(current, bo, brkNew);
            this.upsertBrokerOrderAndPositionCache(brkNew, fillAccounting.cachePreviousFilledQty);
            const nowMs = this.clock.now();
            const rebound = this.ledger.updateOrderWithAudit(
              current.id,
              {
                brokerOrderId: brkNew.brokerOrderId,
                state: reboundState,
                filledQuantity: fillAccounting.totalFilled,
                limitPriceSubCents: brkNew.limitPriceSubCents ?? current.limitPriceSubCents,
                rejectReason: null,
                updatedAtMs: nowMs,
              },
              {
                tsMs: nowMs,
                eventType: 'EQUITY_ORDER_REPLACE_REBOUND',
                correlationId: current.refId,
                refId: current.refId,
                orderId: current.id,
                payload: {
                  symbol: symUpper,
                  oldBrokerOrderId: bo.brokerOrderId,
                  newBrokerOrderId: brkNew.brokerOrderId,
                  state: reboundState,
                  filledQuantity: fillAccounting.totalFilled,
                },
              },
            ).order;
            if (rebound) this.onOrderUpdate?.(rebound);
            return rebound;
          }

          if (candidates.length > 1) {
            const manual = this.ledger.updateOrder(current.id, {
              state: 'NEEDS_MANUAL_INTERVENTION',
              rejectReason: `Native equity replace recovery found ${candidates.length} open replacement candidates (${candidates.map((c) => c.brokerOrderId).join(', ')}) after ${bo.brokerOrderId} cancelled`,
              updatedAtMs: this.clock.now(),
            });
            if (manual) this.onOrderUpdate?.(manual);
            return manual;
          }
        }

        const targetState: OrderState =
          mapped === 'CANCEL_REQUESTED'
            ? 'CANCEL_REQUESTED'
            : CONTRACT_LOCKING_STATES.has(mapped)
              ? 'NEEDS_MANUAL_INTERVENTION'
              : mapped;
        const updated = this.ledger.updateOrder(current.id, {
          brokerOrderId: bo.brokerOrderId,
          state: targetState,
          filledQuantity: Math.max(current.filledQuantity, bo.processedQuantity),
          rejectReason:
            targetState === 'NEEDS_MANUAL_INTERVENTION'
              ? reason
              : (bo.rejectReason ?? current.rejectReason),
          updatedAtMs: this.clock.now(),
        });
        if (updated) {
          this.onOrderUpdate?.(updated);
          this.clearOrderSubmitEpochIfTerminal(updated);
        }
        return updated;
      }
    }
    const reconciling = this.ledger.updateOrder(current.id, {
      state: 'RECONCILING',
      rejectReason: reason,
      updatedAtMs: this.clock.now(),
    });
    if (reconciling) this.onOrderUpdate?.(reconciling);
    return reconciling;
  }

  async cancelEquityOrder(
    brokerOrderId: string,
    accountNumber?: string,
    enforceAccountMatch = false,
    opts?: { suppressStateMutated?: boolean },
  ): Promise<{ cancelled: boolean; brokerOrderId: string; brokerOrder: EquityBrokerOrder | null }> {
    const local = this.ledger.findOrderByBrokerOrderId(brokerOrderId);
    const lookupAccount = accountNumber ?? local?.accountNumber;
    const existing =
      this.getEquityOrders(lookupAccount).find((o) => o.brokerOrderId === brokerOrderId) ??
      (lookupAccount ? this.getEquityOrders().find((o) => o.brokerOrderId === brokerOrderId) : undefined);
    const ownerAccount = existing?.accountNumber ?? local?.accountNumber;
    if (enforceAccountMatch && accountNumber && ownerAccount && ownerAccount !== accountNumber) {
      throw new ExecutionError(
        `Equity order account (${ownerAccount}) does not match active cockpit account (${accountNumber})`,
        'ACCOUNT_MISMATCH',
        409,
      );
    }
    const targetSymbol =
      existing?.symbol ??
      local?.symbol ??
      (local?.optionId.startsWith('eq:') ? local.optionId.slice(3) : undefined);
    if (targetSymbol) {
      this.bumpSymbolCancelEpoch(targetSymbol);
    }

    let resolvedOrder: EquityBrokerOrder | null = null;
    let alreadyTerminalUnknown = false;
    try {
      const res = await this.mcpClient.cancelEquityOrder(
        brokerOrderId,
        accountNumber ?? ownerAccount,
      );
      if ('symbol' in res) {
        resolvedOrder = res;
        this.upsertBrokerOrderAndPositionCache(res, existing?.processedQuantity ?? local?.filledQuantity ?? 0);
      } else if (existing) {
        if (!isEquityBrokerOrderOpen(existing)) {
          resolvedOrder = existing;
        } else {
          // Broker returned an unexpanded `{ cancelled: true }` ACK without full order state:
          // record `pending_cancel` while preserving `remainingQuantity` until terminal confirmation.
          resolvedOrder = {
            ...existing,
            state: 'pending_cancel',
            isReplaceable: false,
            updatedAtMs: this.clock.now(),
          };
          this.upsertBrokerOrderAndPositionCache(resolvedOrder, existing.processedQuantity);
        }
      }
    } catch (cancelErr) {
      if (!isCancelAlreadyTerminalError(cancelErr)) {
        throw cancelErr;
      }
      const lookupAcct = accountNumber ?? ownerAccount ?? '';
      const terminalOrd = lookupAcct
        ? await this.fetchSingleEquityBrokerOrder(
            brokerOrderId,
            lookupAcct,
            targetSymbol ?? '',
          ).catch(() => null)
        : null;
      if (terminalOrd) {
        resolvedOrder = terminalOrd;
        this.upsertBrokerOrderAndPositionCache(
          terminalOrd,
          existing?.processedQuantity ?? local?.filledQuantity ?? 0,
        );
      } else if (existing && !isEquityBrokerOrderOpen(existing)) {
        resolvedOrder = existing;
      } else {
        alreadyTerminalUnknown = true;
      }
    }

    const actualState: OrderState = resolvedOrder
      ? mapBrokerStateToLocal(resolvedOrder.state)
      : alreadyTerminalUnknown
        ? 'RECONCILING'
        : 'CANCEL_REQUESTED';
    const wasCancelled = actualState === 'CANCELLED' || actualState === 'CANCEL_REQUESTED';

    const freshLocal = local ? this.ledger.findOrderById(local.id) : null;
    if (freshLocal && !TERMINAL_ORDER_STATES.has(freshLocal.state)) {
      const updated = this.ledger.updateOrderWithAudit(
        freshLocal.id,
        {
          state: actualState,
          filledQuantity: Math.max(freshLocal.filledQuantity, resolvedOrder?.processedQuantity ?? 0),
          updatedAtMs: this.clock.now(),
        },
        {
          tsMs: this.clock.now(),
          eventType:
            actualState === 'FILLED'
              ? 'ORDER_FILLED'
              : actualState === 'CANCEL_REQUESTED'
                ? 'EQUITY_ORDER_CANCEL_REQUESTED'
                : actualState === 'RECONCILING'
                  ? 'EQUITY_ORDER_RECONCILING'
                  : 'EQUITY_ORDER_CANCELLED',
          correlationId: freshLocal.refId,
          refId: freshLocal.refId,
          orderId: freshLocal.id,
          payload: {
            brokerOrderId,
            symbol: targetSymbol ?? null,
            state: actualState,
          },
        },
      ).order;
      if (updated) {
        this.onOrderUpdate?.(updated);
        this.clearOrderSubmitEpochIfTerminal(updated);
      }
    }
    if (!opts?.suppressStateMutated) {
      this.onStateMutated?.(accountNumber ?? ownerAccount);
    }
    return { cancelled: wasCancelled, brokerOrderId, brokerOrder: resolvedOrder };
  }

  async cancelAllEquityOrders(
    accountNumber?: string,
  ): Promise<{ cancelledIds: string[]; failedIds: string[] }> {
    this.globalCancelEpoch += 1;
    for (const ctrls of this.activeChaseControllers.values()) {
      for (const c of ctrls) c.abort();
      ctrls.clear();
    }
    const cachedOpenById = new Map<string, EquityBrokerOrder>();
    for (const o of this.getEquityOrders(accountNumber)) {
      if ((!accountNumber || o.accountNumber === accountNumber) && isEquityBrokerOrderOpen(o)) {
        cachedOpenById.set(o.brokerOrderId, o);
      }
    }
    const cancelledIds: string[] = [];
    const failedIds: string[] = [];
    const cancelOne = async (ord: EquityBrokerOrder) => {
      try {
        await this.cancelEquityOrder(ord.brokerOrderId, ord.accountNumber, false, {
          suppressStateMutated: true,
        });
        cancelledIds.push(ord.brokerOrderId);
      } catch {
        failedIds.push(ord.brokerOrderId);
      }
    };

    // Fire cached open cancels IMMEDIATELY in parallel with fetching fresh open equity orders
    const cachedCancelPromise = Promise.allSettled([...cachedOpenById.values()].map(cancelOne));
    const freshFetchPromise: Promise<EquityBrokerOrder[]> =
      accountNumber &&
      this.mcpClient.getCapabilities()?.hasGetEquityOrders &&
      typeof this.mcpClient.getEquityOrders === 'function'
        ? Promise.resolve()
            .then(() =>
              this.mcpClient.getEquityOrders(accountNumber, RequestLane.URGENT_TRADING, {
                maxPages: 2,
                status: 'open',
              }),
            )
            .catch(() => [])
        : Promise.resolve([]);

    const [, freshOrders] = await Promise.all([cachedCancelPromise, freshFetchPromise]);
    const extraOpen = freshOrders.filter(
      (o) => isEquityBrokerOrderOpen(o) && !cachedOpenById.has(o.brokerOrderId),
    );
    if (extraOpen.length > 0) {
      await Promise.allSettled(extraOpen.map(cancelOne));
    }
    if (cancelledIds.length > 0 || failedIds.length > 0) {
      this.onStateMutated?.(accountNumber);
    }
    return { cancelledIds, failedIds };
  }

  async walkEquityOrder(
    req: EquityOrderWalkRequest,
    activeAccountNumber?: string,
  ): Promise<{ order: EquityBrokerOrder; aborted: boolean }> {
    return this.withUrgentSaga(() => this.walkEquityOrderInternal(req, activeAccountNumber));
  }

  private async walkEquityOrderInternal(
    req: EquityOrderWalkRequest,
    activeAccountNumber?: string,
  ): Promise<{ order: EquityBrokerOrder; aborted: boolean }> {
    if (this.isStartupReconciling()) {
      throw new ExecutionError(
        'Startup reconciliation in progress; trading temporarily locked until complete',
        'STARTUP_RECONCILING',
        503,
      );
    }

    if (this.ledger.getRiskPolicy().mode !== 'LIVE') {
      throw new ExecutionError('Cannot walk equity order in READ_ONLY mode', 'READ_ONLY_MODE', 422);
    }
    const localForWalk = this.ledger.findOrderByBrokerOrderId(req.brokerOrderId);
    const lookupAccount = localForWalk?.accountNumber ?? activeAccountNumber;
    const existing =
      this.getEquityOrders(lookupAccount).find((o) => o.brokerOrderId === req.brokerOrderId) ??
      (lookupAccount
        ? this.getEquityOrders().find((o) => o.brokerOrderId === req.brokerOrderId)
        : undefined);
    if (!existing) {
      throw new ExecutionError(`Equity order not found: ${req.brokerOrderId}`, 'ORDER_NOT_FOUND', 404);
    }
    if (activeAccountNumber && existing.accountNumber !== activeAccountNumber) {
      throw new ExecutionError(
        `Equity order account (${existing.accountNumber}) does not match active cockpit account (${activeAccountNumber})`,
        'ACCOUNT_MISMATCH',
        409,
      );
    }
    if (!WORKING_ORDER_STATE_SET.has(existing.state.toLowerCase())) {
      throw new ExecutionError(`Equity order is not open (${existing.state})`, 'ORDER_NOT_OPEN', 409);
    }
    if (existing.orderType.trim().toLowerCase() !== 'limit') {
      throw new ExecutionError(
        'Only resting limit equity orders can be walked; cancel and place a new stop/stop-limit order instead.',
        'ORDER_NOT_WALKABLE',
        422,
      );
    }

    const sym = existing.symbol.trim().toUpperCase();
    const key = equityInstrumentKey(sym);
    const sagaId = randomUUID();
    const sagaStartMs = this.clock.now();

    // Atomic per-symbol lock + active-saga check + REPLACE saga insert inside BEGIN IMMEDIATE
    let existingLocal: LocalOrderRecord | null = this.ledger.runImmediateTransaction(() => {
      const local = this.ledger.findOrderByBrokerOrderId(existing.brokerOrderId);
      const excludeIds = local ? new Set([local.id]) : undefined;
      const locks = this.ledger.findLockingOrdersByOptionId(
        key,
        excludeIds,
        existing.accountNumber,
      );
      if (
        locks.length > 0 ||
        (local && local.state === 'REPLACING') ||
        this.ledger.hasRunningSaga(key, undefined, existing.accountNumber)
      ) {
        throw new ExecutionError(
          `Equity symbol ${sym} is currently locked by another in-flight order or active saga`,
          'CONTRACT_LOCKED',
          409,
        );
      }
      this.ledger.insertSaga({
        id: sagaId,
        sagaType: 'REPLACE',
        accountNumber: existing.accountNumber,
        optionId: key,
        state: 'RUNNING',
        context: {
          symbol: sym,
          brokerOrderId: existing.brokerOrderId,
          newLimitPriceSubCents: req.newLimitPriceSubCents,
        },
        createdAtMs: sagaStartMs,
        updatedAtMs: sagaStartMs,
      });
      return local;
    });

    // Bump cancel epoch AFTER acquiring the saga lock so a rejected concurrent walk cannot preempt us,
    // while aborting any running SMART chase loop on this symbol.
    this.bumpSymbolCancelEpoch(sym);
    const startEpoch = this.getSymbolCancelEpoch(sym);

    const getPreemptionReason = (): string | null => {
      if (this.isClosed) return 'Engine closed';
      if (this.getSymbolCancelEpoch(sym) !== startEpoch) {
        return 'Equity walk aborted by CancelEpoch';
      }
      if (this.ledger.hasRunningFlattenSaga(key, undefined, existing.accountNumber)) {
        return 'Equity walk aborted by active flatten saga';
      }
      if (this.ledger.getRiskPolicy().mode !== 'LIVE') {
        return 'Equity walk aborted: cockpit switched to READ_ONLY mode';
      }
      return null;
    };

    let sagaFinalState: 'COMPLETED' | 'ABORTED' | 'FAILED' | null = null;
    let markedReplacing = false;

    try {
      const rounded = roundToTick(req.newLimitPriceSubCents, EQUITY_MIN_TICKS, 'nearest');
      const quote = await this.ensureFreshQuote(sym, EquityExecutionEngine.URGENT_QUOTE_MAX_AGE_MS);
      const preCheckReason = getPreemptionReason();
      if (preCheckReason) {
        sagaFinalState = 'ABORTED';
        this.onStateMutated?.(existing.accountNumber);
        return { order: existing, aborted: true };
      }

      const walkMarketHours =
        existing.marketHours === 'extended_hours' || existing.marketHours === 'all_day_hours'
          ? existing.marketHours
          : 'regular_hours';
      const walkTif = existing.timeInForce === 'gtc' ? 'gtc' : 'gfd';
      const guardEval = this.buildGuardEvaluation(
        {
          accountNumber: existing.accountNumber,
          symbol: sym,
          side: existing.side,
          orderType: 'limit',
          quantity: existing.remainingQuantity,
          limitPriceSubCents: rounded,
          timeInForce: walkTif,
          marketHours: walkMarketHours,
          skipBrokerReview: true,
          ackWideSpread: req.ackWideSpread ?? false,
          ackCollarOverride: req.ackCollarOverride,
        },
        quote,
        {
          replacingSellQty: existing.side === 'sell' ? existing.remainingQuantity : 0,
          replacingBrokerOrderId: existing.brokerOrderId,
          excludeOrderIds: existingLocal ? new Set([existingLocal.id]) : undefined,
        },
      );
      if (!guardEval.allowed) {
        sagaFinalState = 'FAILED';
        throw new GuardRejectedError(guardEval);
      }

      const beforeBrokerReason = getPreemptionReason();
      if (beforeBrokerReason) {
        sagaFinalState = 'ABORTED';
        this.onStateMutated?.(existing.accountNumber);
        return { order: existing, aborted: true };
      }

      // Transition existingLocal to REPLACING BEFORE mutating broker state
      if (existingLocal && !TERMINAL_ORDER_STATES.has(existingLocal.state)) {
        const marking = this.ledger.updateOrder(existingLocal.id, {
          state: 'REPLACING',
          sagaId,
          updatedAtMs: this.clock.now(),
        });
        if (marking) {
          existingLocal = marking;
          markedReplacing = true;
          this.onOrderUpdate?.(marking);
        }
      }

      if (this.mcpClient.getCapabilities()?.hasReplaceEquityOrder && existing.isReplaceable) {
        const nextBroker = await this.mcpClient.replaceEquityOrder({
          brokerOrderId: existing.brokerOrderId,
          accountNumber: existing.accountNumber,
          limitPriceDecimal: formatSubCentsToBrokerPrice(rounded, EQUITY_MIN_TICKS),
        });
        const fillAccounting = this.computeNativeReplaceFillAccounting(
          existingLocal,
          existing,
          nextBroker,
        );
        const replacedBrokerOrderId =
          nextBroker.brokerOrderId !== existing.brokerOrderId
            ? existing.brokerOrderId
            : undefined;
        this.upsertBrokerOrderAndPositionCache(
          nextBroker,
          fillAccounting.cachePreviousFilledQty,
          replacedBrokerOrderId,
        );
        const mappedState = mapBrokerStateToLocal(nextBroker.state);
        if (existingLocal) {
          const updated = this.ledger.updateOrder(existingLocal.id, {
            brokerOrderId: nextBroker.brokerOrderId,
            state: mappedState,
            filledQuantity: fillAccounting.totalFilled,
            limitPriceSubCents: nextBroker.limitPriceSubCents ?? rounded,
            updatedAtMs: this.clock.now(),
          });
          if (updated) {
            existingLocal = updated;
            this.onOrderUpdate?.(updated);
          }
        }
        markedReplacing = false;

        // Post-replace preemption check: if bumped in flight and order is open, best-effort cancel immediately!
        if (getPreemptionReason()) {
          if (isEquityBrokerOrderOpen(nextBroker)) {
            await this.cancelEquityOrder(nextBroker.brokerOrderId, existing.accountNumber).catch(
              () => {},
            );
          }
          sagaFinalState = 'ABORTED';
          this.onStateMutated?.(existing.accountNumber);
          const finalBroker =
            this.getEquityOrders(existing.accountNumber).find(
              (o) => o.brokerOrderId === nextBroker.brokerOrderId,
            ) ?? nextBroker;
          return { order: finalBroker, aborted: true };
        }

        sagaFinalState = 'COMPLETED';
        this.onStateMutated?.(existing.accountNumber);
        return { order: nextBroker, aborted: false };
      }

      // Cancel-and-replace fallback: call MCP cancel directly (never trust synthesized cancel state!)
      // so confirmCancelledRemainingQty performs an authoritative URGENT_TRADING lookup if needed.
      const rawCancelRes = await this.mcpClient.cancelEquityOrder(
        existing.brokerOrderId,
        existing.accountNumber,
      );
      const check = await this.confirmCancelledRemainingQty(existing, rawCancelRes);
      if (check.confirmedOrder) {
        this.upsertBrokerOrderAndPositionCache(check.confirmedOrder, existing.processedQuantity);
        if (existingLocal) {
          const oldState = mapBrokerStateToLocal(check.confirmedOrder.state);
          const updatedOld = this.ledger.updateOrderWithAudit(
            existingLocal.id,
            {
              state: oldState,
              filledQuantity: Math.max(
                existingLocal.filledQuantity,
                check.confirmedOrder.processedQuantity,
              ),
              updatedAtMs: this.clock.now(),
            },
            {
              tsMs: this.clock.now(),
              eventType: oldState === 'FILLED' ? 'ORDER_FILLED' : 'EQUITY_ORDER_CANCELLED',
              correlationId: existingLocal.refId,
              refId: existingLocal.refId,
              orderId: existingLocal.id,
              payload: { brokerOrderId: existing.brokerOrderId, state: oldState },
            },
          ).order;
          if (updatedOld) {
            existingLocal = updatedOld;
            this.onOrderUpdate?.(updatedOld);
          }
        }
        if (TERMINAL_ORDER_STATES.has(mapBrokerStateToLocal(check.confirmedOrder.state))) {
          markedReplacing = false;
        }
      }
      if (!check.confirmedCancelled || check.remainingToReplace <= 0) {
        if (markedReplacing && existingLocal) {
          await this.recoverEquityOrderAfterFailedReplace(
            existingLocal.id,
            existing.brokerOrderId,
            existing.accountNumber,
            sym,
            'Cancel confirmation did not yield replaceable remaining quantity',
          );
          markedReplacing = false;
        }
        sagaFinalState = 'ABORTED';
        this.onStateMutated?.(existing.accountNumber);
        return { order: check.confirmedOrder ?? existing, aborted: true };
      }

      // Re-check CancelEpoch, flatten saga, and LIVE mode AFTER cancel confirmation before placing replacement!
      if (getPreemptionReason()) {
        sagaFinalState = 'ABORTED';
        this.onStateMutated?.(existing.accountNumber);
        return { order: check.confirmedOrder ?? existing, aborted: true };
      }

      const replaceRefId = deriveDeterministicUuidV4(
        `eq-walk:${existing.brokerOrderId}:${sagaId}`,
      );
      const now = this.clock.now();
      const replaceLocal: LocalOrderRecord = {
        id: randomUUID(),
        refId: replaceRefId,
        payloadHash: hashEquityIntent({
          accountNumber: existing.accountNumber,
          symbol: sym,
          side: existing.side,
          orderType: 'limit',
          quantity: check.remainingToReplace,
          limitPriceSubCents: rounded,
          timeInForce: walkTif,
          marketHours: walkMarketHours,
          skipBrokerReview: true,
          ackWideSpread: req.ackWideSpread ?? false,
          ackCollarOverride: req.ackCollarOverride,
        }),
        brokerOrderId: null,
        parentOrderId: existingLocal?.id ?? null,
        sagaId,
        accountNumber: existing.accountNumber,
        assetClass: 'equity',
        symbol: sym,
        optionId: key,
        contractLabel: `${sym} ${check.remainingToReplace}sh`,
        action: existing.side === 'buy' ? 'BTO' : 'STC',
        orderType: 'limit',
        side: existing.side,
        positionEffect: existing.side === 'buy' ? 'open' : 'close',
        quantity: check.remainingToReplace,
        filledQuantity: 0,
        limitPriceSubCents: rounded,
        stopPriceSubCents: null,
        notionalCents: null,
        marketHours: walkMarketHours,
        multiplier: 1,
        state: 'SUBMITTING',
        rejectReason: null,
        createdAtMs: now,
        updatedAtMs: now,
      };
      const walkReplaceExposure =
        existing.side === 'buy' ? computeNotionalCents(rounded, check.remainingToReplace, 1) : 0;
      this.ledger.insertOrder(replaceLocal, {
        orderType: 'limit',
        openingExposureCents: walkReplaceExposure,
      });
      this.orderSubmitCancelEpoch.set(replaceLocal.id, startEpoch);
      this.onOrderUpdate?.(replaceLocal);

      let nextBroker: EquityBrokerOrder;
      try {
        nextBroker = await this.mcpClient.placeEquityOrder({
          accountNumber: existing.accountNumber,
          refId: replaceRefId,
          symbol: sym,
          side: existing.side,
          orderType: 'limit',
          quantity: check.remainingToReplace,
          limitPriceDecimal: formatSubCentsToBrokerPrice(rounded, EQUITY_MIN_TICKS),
          timeInForce: walkTif,
          marketHours: walkMarketHours,
        });
      } catch (placeErr) {
        const isDet = placeErr instanceof McpToolError && placeErr.isDeterministicReject;
        const errMsg = placeErr instanceof Error ? placeErr.message : String(placeErr);
        const failedRep = this.ledger.updateOrderWithAudit(
          replaceLocal.id,
          {
            state: isDet ? 'REJECTED' : 'RECONCILING',
            rejectReason: errMsg,
            updatedAtMs: this.clock.now(),
          },
          {
            tsMs: this.clock.now(),
            eventType: isDet ? 'EQUITY_ORDER_REJECTED' : 'EQUITY_ORDER_RECONCILING',
            correlationId: replaceRefId,
            refId: replaceRefId,
            orderId: replaceLocal.id,
            payload: { symbol: sym, error: errMsg },
          },
        ).order;
        if (failedRep) {
          this.onOrderUpdate?.(failedRep);
          this.clearOrderSubmitEpochIfTerminal(failedRep);
          if (!isDet && !this.isClosed) {
            void this.reconcileEquityOrder(failedRep.id, { maxAttempts: 1 }).catch(() => {});
          }
        }
        sagaFinalState = 'FAILED';
        this.onStateMutated?.(existing.accountNumber);
        throw new ExecutionError(
          errMsg,
          isDet ? 'BROKER_REJECTED' : 'BROKER_RECONCILING',
          isDet ? 422 : 502,
        );
      }

      const nextState = mapBrokerStateToLocal(nextBroker.state);
      const updatedNew = this.ledger.updateOrderWithAudit(
        replaceLocal.id,
        {
          brokerOrderId: nextBroker.brokerOrderId,
          state: nextState,
          filledQuantity: nextBroker.processedQuantity,
          limitPriceSubCents: nextBroker.limitPriceSubCents ?? rounded,
          rejectReason: nextBroker.rejectReason ?? null,
          updatedAtMs: this.clock.now(),
        },
        {
          tsMs: this.clock.now(),
          eventType: nextState === 'FILLED' ? 'ORDER_FILLED' : 'EQUITY_ORDER_ACCEPTED',
          correlationId: replaceRefId,
          refId: replaceRefId,
          orderId: replaceLocal.id,
          payload: {
            assetClass: 'equity',
            symbol: sym,
            brokerOrderId: nextBroker.brokerOrderId,
            replacedBrokerOrderId: existing.brokerOrderId,
            state: nextBroker.state,
          },
        },
      ).order;
      if (updatedNew) {
        this.onOrderUpdate?.(updatedNew);
        this.clearOrderSubmitEpochIfTerminal(updatedNew);
      }
      // Replacement is a brand-new broker order (starts at 0 prior fills)
      this.upsertBrokerOrderAndPositionCache(nextBroker, 0);

      // Post-place preemption check: if CancelEpoch / Flatten / READ_ONLY fired while placeEquityOrder was in flight,
      // immediately issue best-effort cancel on the new open order!
      if (getPreemptionReason()) {
        if (isEquityBrokerOrderOpen(nextBroker)) {
          await this.cancelEquityOrder(nextBroker.brokerOrderId, existing.accountNumber).catch(
            () => {},
          );
        }
        sagaFinalState = 'ABORTED';
        this.onStateMutated?.(existing.accountNumber);
        const finalBroker =
          this.getEquityOrders(existing.accountNumber).find(
            (o) => o.brokerOrderId === nextBroker.brokerOrderId,
          ) ?? nextBroker;
        return { order: finalBroker, aborted: true };
      }

      sagaFinalState = 'COMPLETED';
      this.onStateMutated?.(existing.accountNumber);
      return { order: nextBroker, aborted: false };
    } catch (err) {
      if (markedReplacing && existingLocal) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.recoverEquityOrderAfterFailedReplace(
          existingLocal.id,
          existing.brokerOrderId,
          existing.accountNumber,
          sym,
          `Equity replace interrupted: ${msg}`,
        );
      }
      if (!sagaFinalState) {
        sagaFinalState = err instanceof AbortError ? 'ABORTED' : 'FAILED';
      }
      throw err;
    } finally {
      this.ledger.updateSaga(sagaId, {
        state: sagaFinalState ?? 'FAILED',
        updatedAtMs: this.clock.now(),
      });
    }
  }

  async flattenEquityPosition(
    req: EquityFlattenRequest,
    internalOpts?: { onBeforeCancelOrders?: () => number | void | Promise<number | void> },
  ): Promise<{
    order: LocalOrderRecord;
    brokerOrder: EquityBrokerOrder | null;
    cancelledWorkingCount: number;
    cancelledTriggersCount?: number;
  }> {
    return this.withUrgentSaga(() => this.flattenEquityPositionInternal(req, internalOpts));
  }

  private async flattenEquityPositionInternal(
    req: EquityFlattenRequest,
    internalOpts?: { onBeforeCancelOrders?: () => number | void | Promise<number | void> },
  ): Promise<{
    order: LocalOrderRecord;
    brokerOrder: EquityBrokerOrder | null;
    cancelledWorkingCount: number;
    cancelledTriggersCount?: number;
  }> {
    if (this.isStartupReconciling()) {
      throw new ExecutionError(
        'Startup reconciliation in progress; trading temporarily locked until complete',
        'STARTUP_RECONCILING',
        503,
      );
    }

    const sym = req.symbol.trim().toUpperCase();
    const key = equityInstrumentKey(sym);
    const policy = this.ledger.getRiskPolicy();

    // Pre-validate (C-1) BEFORE acquiring FLATTEN saga, bumping cancelEpoch, or cancelling ANY resting order!
    // (a) Trading mode
    if (policy.mode !== 'LIVE') {
      throw new ExecutionError(
        'Cannot flatten equity position in READ_ONLY mode',
        'READ_ONLY_MODE',
        422,
      );
    }

    // (b) Transport state
    const transportState = this.mcpClient.getTransportState();
    if (transportState === 'SCHEMA_MISMATCH') {
      throw new ExecutionError(
        'MCP schema mismatch detected. Order placement is locked until verified.',
        'SCHEMA_MISMATCH',
        422,
      );
    }
    if (transportState !== 'READY') {
      throw new ExecutionError(
        `Cannot flatten while MCP transport is not ready (${transportState})`,
        'TRANSPORT_NOT_READY',
        503,
      );
    }

    // (c) Account & agentic permission
    const account = this.getAccount(req.accountNumber);
    if (!account) {
      throw new ExecutionError(
        `Account ${req.accountNumber} not found in connected Robinhood accounts`,
        'ACCOUNT_NOT_FOUND',
        404,
      );
    }
    if (!account.agenticAllowed) {
      throw new ExecutionError(
        `Account ${req.accountNumber} is read-only. Switch to your Agentic account to trade shares.`,
        'AGENTIC_TRADING_DISABLED',
        422,
      );
    }

    // (d) Hard non-preemptable conflicts only (FLATTEN already running or NEEDS_MANUAL_INTERVENTION).
    // Preemptable locks (SUBMITTING / REPLACING / CANCEL_REQUESTED / RECONCILING / REPLACE saga) are
    // stopped via CancelEpoch bump and awaited in a bounded loop right after static pre-checks pass,
    // matching options Panic Flatten so an active SMART chase never blocks an emergency flatten.
    const checkHardNonPreemptableConflicts = (): void => {
      const activeSagas = this.ledger.listActiveSagasForOption(key, req.accountNumber);
      if (activeSagas.some((s) => s.sagaType === 'FLATTEN')) {
        throw new ExecutionError(
          `Flatten already in progress for ${sym}`,
          'FLATTEN_IN_PROGRESS',
          409,
        );
      }
      const activeLocks = this.ledger.findLockingOrdersByOptionId(
        key,
        undefined,
        req.accountNumber,
      );
      if (activeLocks.some((o) => o.state === 'NEEDS_MANUAL_INTERVENTION')) {
        throw new ExecutionError(
          `Equity symbol ${sym} requires manual intervention before flattening`,
          'CONTRACT_LOCKED',
          409,
        );
      }
    };
    const readPreemptableLocks = () => {
      const activeSagas = this.ledger.listActiveSagasForOption(key, req.accountNumber);
      const hasReplaceSaga = activeSagas.some((s) => s.sagaType === 'REPLACE');
      const locks = this.ledger.findLockingOrdersByOptionId(
        key,
        undefined,
        req.accountNumber,
      );
      const preemptableLockStates: ReadonlySet<OrderState> = new Set([
        'SUBMITTING',
        'REPLACING',
        'RECONCILING',
      ]);
      const hasInFlightLock = locks.some((o) => preemptableLockStates.has(o.state));
      const cancelRequestedLocks = locks.filter((o) => o.state === 'CANCEL_REQUESTED');
      const hasCancelRequestedLock = cancelRequestedLocks.length > 0;
      return { hasReplaceSaga, hasInFlightLock, hasCancelRequestedLock, cancelRequestedLocks };
    };
    checkHardNonPreemptableConflicts();

    // (e) Market session open / allowed by policy unless ignoreMarketClosed
    const preNow = this.clock.now();
    const eqSession = getEquityMarketSessionStatus(preNow);
    const requestedMarketHours =
      req.marketHours ??
      (this.ignoreMarketClosed
        ? 'regular_hours'
        : eqSession.is24HourSession
          ? 'all_day_hours'
          : eqSession.isExtendedHours
            ? 'extended_hours'
            : 'regular_hours');
    const effectiveExtended =
      requestedMarketHours === 'extended_hours' ||
      (!this.ignoreMarketClosed && eqSession.isExtendedHours);
    const effective24h =
      requestedMarketHours === 'all_day_hours' ||
      (!this.ignoreMarketClosed && eqSession.is24HourSession);
    if (!this.ignoreMarketClosed && eqSession.state === 'CLOSED') {
      throw new ExecutionError(
        `${eqSession.label}. Cannot flatten while equity market is closed.`,
        'EQUITY_MARKET_CLOSED',
        422,
      );
    }
    if (effective24h && !policy.allow24HourMarket) {
      throw new ExecutionError(
        '24-Hour Market equity trading is disabled in Risk Settings.',
        'OVERNIGHT_24H_DISABLED',
        422,
      );
    }
    if (!effective24h && effectiveExtended && !policy.allowEquityExtendedHours) {
      throw new ExecutionError(
        'Extended-hours equity trading is disabled in Risk Settings.',
        'EXTENDED_HOURS_DISABLED',
        422,
      );
    }

    // (g-pre) Quick pre-check on cached held position before any network I/O
    const isPreRegular =
      (this.ignoreMarketClosed || eqSession.isRegularHours) &&
      requestedMarketHours === 'regular_hours';
    const validatePositionForFlatten = (positionsList: EquityPosition[]): EquityPosition => {
      const candidatePos = positionsList.find(
        (p) => p.accountNumber === req.accountNumber && p.symbol.trim().toUpperCase() === sym,
      );
      if (!candidatePos || candidatePos.quantity <= 0) {
        throw new ExecutionError(
          `No held ${sym} shares to flatten`,
          'NO_EQUITY_POSITION_TO_SELL',
          422,
        );
      }
      const colHeld = Math.max(0, candidatePos.collateralHeldQty ?? 0);
      const avail = Number(Math.max(0, candidatePos.quantity - colHeld).toFixed(6));
      if (avail <= 0) {
        throw new ExecutionError(
          `All ${candidatePos.quantity} ${sym} shares are locked as covered-call collateral. Close short calls first.`,
          'SHARES_LOCKED_FOR_COLLATERAL',
          422,
        );
      }
      const targetQty =
        req.maxQuantity !== undefined
          ? Number(Math.min(avail, req.maxQuantity).toFixed(6))
          : avail;
      if (!isPreRegular && Math.floor(targetQty) < 1) {
        throw new ExecutionError(
          `Cannot flatten fractional ${sym} position (${targetQty} sh) outside Regular Market Hours.`,
          'FRACTIONAL_EXTENDED_HOURS_BLOCKED',
          422,
        );
      }
      return candidatePos;
    };
    const validateQuoteForFlatten = (q: EquityQuoteSnapshot | null): EquityQuoteSnapshot => {
      if (!q || (q.lastPriceSubCents <= 0 && q.bidSubCents <= 0 && q.askSubCents <= 0)) {
        throw new ExecutionError(
          `Live equity quote unavailable for ${sym}. Cannot flatten.`,
          'QUOTE_UNAVAILABLE',
          422,
        );
      }
      const ageMs = Math.max(0, this.clock.now() - q.quoteAsOfMs);
      if (ageMs >= policy.frozenQuoteBlockMs) {
        throw new ExecutionError(
          `${sym} quote is FROZEN (${(ageMs / 1000).toFixed(1)}s old). Cannot flatten.`,
          'QUOTE_FROZEN',
          422,
        );
      }
      if (q.bidSubCents > 0 && q.askSubCents > 0 && q.bidSubCents > q.askSubCents) {
        throw new ExecutionError(
          `Crossed ${sym} NBBO (${formatSubCentsDisplay(q.bidSubCents)} / ${formatSubCentsDisplay(q.askSubCents)}). Cannot flatten.`,
          'CROSSED_QUOTE',
          422,
        );
      }
      return q;
    };

    validatePositionForFlatten(this.getEquityPositions(req.accountNumber));

    // Read-only quote pre-validation (ZERO epoch bumps, sagas, or cancellations yet!).
    // When no cached resting orders or preemptable locks exist, refresh positions in parallel (1 RTT fast path).
    const hasCachedOpenOrders = this.getEquityOrders(req.accountNumber).some(
      (o) =>
        o.accountNumber === req.accountNumber &&
        o.symbol.trim().toUpperCase() === sym &&
        isEquityBrokerOrderOpen(o),
    );
    const initialPreemptState = readPreemptableLocks();
    const hasInitialPreemptable =
      initialPreemptState.hasReplaceSaga ||
      initialPreemptState.hasInFlightLock ||
      initialPreemptState.hasCancelRequestedLock;

    let preRefreshedPositions: EquityPosition[] | null = null;
    let preQuote: EquityQuoteSnapshot;
    if (!hasCachedOpenOrders && !hasInitialPreemptable) {
      const [refreshedPos, fetchedQuote] = await Promise.all([
        this.refreshEquityPositions
          ? this.refreshEquityPositions(req.accountNumber).catch(() => null)
          : Promise.resolve(null),
        this.ensureFreshQuote(sym, EquityExecutionEngine.URGENT_QUOTE_MAX_AGE_MS),
      ]);
      preQuote = validateQuoteForFlatten(fetchedQuote);
      preRefreshedPositions = refreshedPos;
      if (preRefreshedPositions) {
        validatePositionForFlatten(preRefreshedPositions);
      }
    } else {
      preQuote = validateQuoteForFlatten(
        await this.ensureFreshQuote(sym, EquityExecutionEngine.URGENT_QUOTE_MAX_AGE_MS),
      );
    }

    // Re-check hard non-preemptable conflicts synchronously RIGHT BEFORE bumping CancelEpoch so a concurrent
    // flatten that finished quote pre-validation after another FLATTEN saga started never bumps the winner's epoch!
    checkHardNonPreemptableConflicts();

    // All static pre-checks passed: bump CancelEpoch NOW to preempt active SMART chases / in-flight submits,
    // then wait boundedly for any REPLACE saga / REPLACING / SUBMITTING / CANCEL_REQUESTED locks to clear.
    this.bumpSymbolCancelEpoch(sym);

    let waitedForPreemption = false;
    for (let wait = 0; wait < 7; wait += 1) {
      if (
        this.ledger
          .listActiveSagasForOption(key, req.accountNumber)
          .some((s) => s.sagaType === 'FLATTEN')
      ) {
        break;
      }
      let lockState = readPreemptableLocks();
      if (!lockState.hasReplaceSaga && !lockState.hasInFlightLock && !lockState.hasCancelRequestedLock) {
        break;
      }
      waitedForPreemption = true;
      await Promise.resolve();
      lockState = readPreemptableLocks();
      if (!lockState.hasReplaceSaga && !lockState.hasInFlightLock && !lockState.hasCancelRequestedLock) {
        break;
      }
      if (lockState.hasCancelRequestedLock) {
        try {
          const cancelBrokerIds = lockState.cancelRequestedLocks
            .map((o) => o.brokerOrderId)
            .filter((id): id is string => Boolean(id));
          let resolvedAllViaSingle = false;
          if (
            cancelBrokerIds.length > 0 &&
            cancelBrokerIds.length === lockState.cancelRequestedLocks.length
          ) {
            const singleResults = await Promise.all(
              cancelBrokerIds.map((boId) =>
                this.fetchSingleEquityBrokerOrder(boId, req.accountNumber, sym),
              ),
            );
            const validOrders = singleResults.filter(
              (r): r is EquityBrokerOrder => r !== null,
            );
            if (validOrders.length > 0) {
              this.syncBrokerOrdersToLedger(validOrders);
            }
            resolvedAllViaSingle = validOrders.length === cancelBrokerIds.length;
          }
          if (
            !resolvedAllViaSingle &&
            typeof this.mcpClient.getEquityOrders === 'function' &&
            this.mcpClient.getCapabilities()?.hasGetEquityOrders !== false
          ) {
            const fetchedOrders = await this.mcpClient.getEquityOrders(
              req.accountNumber,
              RequestLane.URGENT_TRADING,
              { maxPages: 2, symbol: sym },
            );
            this.syncBrokerOrdersToLedger(fetchedOrders);
          }
        } catch {
          // Best-effort sync while waiting for preempted cancel to settle
        }
        lockState = readPreemptableLocks();
        if (!lockState.hasReplaceSaga && !lockState.hasInFlightLock && !lockState.hasCancelRequestedLock) {
          break;
        }
      }
      if (wait < 6) {
        const delayMs =
          this.customSagaPollDelayMs ??
          EquityExecutionEngine.CANCEL_CONFIRM_BACKOFF_MS[
            Math.min(wait, EquityExecutionEngine.CANCEL_CONFIRM_BACKOFF_MS.length - 1)
          ]!;
        await this.clock.sleep(delayMs);
      }
    }

    // Acquire atomic SQLite FLATTEN saga lock AFTER epoch bump and preemption wait.
    const sagaId = randomUUID();
    const sagaStartMs = this.clock.now();
    this.ledger.runImmediateTransaction(() => {
      checkHardNonPreemptableConflicts();
      const remaining = readPreemptableLocks();
      if (remaining.hasReplaceSaga || remaining.hasInFlightLock || remaining.hasCancelRequestedLock) {
        throw new ExecutionError(
          `Equity symbol ${sym} is locked by an in-flight order or active replace saga`,
          'CONTRACT_LOCKED',
          409,
        );
      }
      this.ledger.insertSaga({
        id: sagaId,
        sagaType: 'FLATTEN',
        accountNumber: req.accountNumber,
        optionId: key,
        state: 'RUNNING',
        context: { symbol: sym, maxQuantity: req.maxQuantity ?? null },
        createdAtMs: sagaStartMs,
        updatedAtMs: sagaStartMs,
      });
    });

    let sagaFinalState: 'COMPLETED' | 'ABORTED' | 'FAILED' | 'NEEDS_MANUAL_INTERVENTION' = 'ABORTED';
    let cancelledTriggersCount = 0;
    try {
      // Disarm armed triggers BEFORE cancelling resting broker orders so a trigger can never fire
      // mid-cancel or race with the flatten closing order.
      const rawCancelledTriggers = await internalOpts?.onBeforeCancelOrders?.();
      cancelledTriggersCount =
        typeof rawCancelledTriggers === 'number' && Number.isFinite(rawCancelledTriggers)
          ? Math.max(0, Math.trunc(rawCancelledTriggers))
          : 0;

      // Build the open-order cancel set strictly AFTER bumping CancelEpoch and acquiring the FLATTEN saga
      // so no SMART-chase hop or in-flight submit landing during quote pre-validation can escape cancellation!
      const openById = new Map<string, EquityBrokerOrder>();
      const mergeCachedOpenOrders = (): void => {
        for (const o of this.getEquityOrders(req.accountNumber)) {
          if (
            o.accountNumber === req.accountNumber &&
            o.symbol.trim().toUpperCase() === sym &&
            isEquityBrokerOrderOpen(o)
          ) {
            openById.set(o.brokerOrderId, o);
          }
        }
      };
      mergeCachedOpenOrders();
      if (
        typeof this.mcpClient.getEquityOrders === 'function' &&
        this.mcpClient.getCapabilities()?.hasGetEquityOrders !== false
      ) {
        try {
          const freshOrders = await this.mcpClient.getEquityOrders(
            req.accountNumber,
            RequestLane.URGENT_TRADING,
            { maxPages: 2, symbol: sym },
          );
          for (const o of freshOrders) {
            if (
              o.accountNumber === req.accountNumber &&
              o.symbol.trim().toUpperCase() === sym &&
              isEquityBrokerOrderOpen(o)
            ) {
              openById.set(o.brokerOrderId, o);
            }
          }
        } catch {
          // Proceed with cached open orders if list fetch fails transiently
        }
      }
      mergeCachedOpenOrders();
      const openOrders = [...openById.values()];

      let cancelledWorkingCount = 0;
      const unconfirmedOrderIds: string[] = [];

      if (openOrders.length > 0) {
        const cancelOutcomes = await Promise.all(
          openOrders.map(async (ord) => {
            const localOrd = this.ledger.findOrderByBrokerOrderId(ord.brokerOrderId);
            if (localOrd && !TERMINAL_ORDER_STATES.has(localOrd.state)) {
              const marked = this.ledger.updateOrder(localOrd.id, {
                state: 'CANCEL_REQUESTED',
                updatedAtMs: this.clock.now(),
              });
              if (marked) this.onOrderUpdate?.(marked);
            }

            let cancelRes: EquityBrokerOrder | { cancelled: boolean; brokerOrderId: string };
            try {
              cancelRes = await this.mcpClient.cancelEquityOrder(
                ord.brokerOrderId,
                ord.accountNumber,
              );
            } catch (cancelErr) {
              if (!isCancelAlreadyTerminalError(cancelErr)) {
                return { ord, terminalOrder: null, error: cancelErr };
              }
              const terminalOrd = await this.fetchSingleEquityBrokerOrder(
                ord.brokerOrderId,
                ord.accountNumber,
                sym,
              );
              if (terminalOrd) {
                this.upsertBrokerOrderAndPositionCache(terminalOrd, ord.processedQuantity);
                this.syncBrokerOrdersToLedger([terminalOrd]);
                const mapped = mapBrokerStateToLocal(terminalOrd.state);
                if (TERMINAL_ORDER_STATES.has(mapped)) {
                  return { ord, terminalOrder: terminalOrd, error: null };
                }
              }
              return { ord, terminalOrder: null, error: cancelErr };
            }

            const check = await this.confirmCancelledRemainingQty(ord, cancelRes);
            if (check.confirmedOrder) {
              this.upsertBrokerOrderAndPositionCache(check.confirmedOrder, ord.processedQuantity);
              this.syncBrokerOrdersToLedger([check.confirmedOrder]);
              const mapped = mapBrokerStateToLocal(check.confirmedOrder.state);
              if (TERMINAL_ORDER_STATES.has(mapped)) {
                return { ord, terminalOrder: check.confirmedOrder, error: null };
              }
            }
            return { ord, terminalOrder: null, error: null };
          }),
        );

        for (const outcome of cancelOutcomes) {
          if (outcome.terminalOrder) {
            const mapped = mapBrokerStateToLocal(outcome.terminalOrder.state);
            if (mapped === 'CANCELLED') {
              cancelledWorkingCount += 1;
            }
          } else {
            unconfirmedOrderIds.push(outcome.ord.brokerOrderId);
          }
        }
      }

      if (unconfirmedOrderIds.length > 0) {
        sagaFinalState = 'NEEDS_MANUAL_INTERVENTION';
        const reason = `Flatten halted for manual intervention: failed to confirm cancellation of open order(s) [${unconfirmedOrderIds.join(', ')}] on ${sym}.`;
        this.emitToast('error', `Flatten Halted · ${sym}`, reason);
        this.onStateMutated?.(req.accountNumber);
        throw new ExecutionError(reason, 'FLATTEN_CANCEL_UNCONFIRMED', 409);
      }

      // 2. Refresh equity positions & live quote after cancelling resting orders or preemption wait;
      //    when no orders were cancelled and no preemption wait occurred, reuse the 1-RTT parallel pre-refresh.
      let effectivePositions: EquityPosition[];
      let quote: EquityQuoteSnapshot | null;
      if (openOrders.length > 0 || waitedForPreemption || preRefreshedPositions === null) {
        const [refreshedPositions, postCancelQuote] = await Promise.all([
          this.refreshEquityPositions
            ? this.refreshEquityPositions(req.accountNumber).catch(() => null)
            : Promise.resolve(null),
          this.ensureFreshQuote(sym, EquityExecutionEngine.URGENT_QUOTE_MAX_AGE_MS),
        ]);
        effectivePositions = refreshedPositions ?? this.getEquityPositions(req.accountNumber);
        quote = postCancelQuote ?? preQuote;
      } else {
        effectivePositions = preRefreshedPositions;
        quote = preQuote;
      }
      const pos = effectivePositions.find(
        (p) => p.accountNumber === req.accountNumber && p.symbol.trim().toUpperCase() === sym,
      );

      // Abort cleanly if position is now flat
      if (!pos || pos.quantity <= 0) {
        sagaFinalState = 'ABORTED';
        throw new ExecutionError(`No held ${sym} shares to flatten`, 'NO_EQUITY_POSITION_TO_SELL', 422);
      }
      const collateralHeld = Math.max(0, pos.collateralHeldQty ?? 0);
      const available = Number(Math.max(0, pos.quantity - collateralHeld).toFixed(6));
      if (available <= 0) {
        sagaFinalState = 'ABORTED';
        throw new ExecutionError(
          `All ${pos.quantity} ${sym} shares are locked as covered-call collateral. Close short calls first.`,
          'SHARES_LOCKED_FOR_COLLATERAL',
          422,
        );
      }
      const qtyToSell =
        req.maxQuantity !== undefined ? Number(Math.min(available, req.maxQuantity).toFixed(6)) : available;
      const session = getEquityMarketSessionStatus(this.clock.now());
      const policy = this.ledger.getRiskPolicy();
      const isRegular = this.ignoreMarketClosed || session.isRegularHours;
      const marketHours =
        req.marketHours ??
        (this.ignoreMarketClosed
          ? 'regular_hours'
          : session.is24HourSession
            ? 'all_day_hours'
            : session.isExtendedHours
              ? 'extended_hours'
              : 'regular_hours');

      const isEffectiveRegular = isRegular && marketHours === 'regular_hours';
      const useMarket = isEffectiveRegular && policy.allowMarketOrders;
      const bid = quote?.bidSubCents || quote?.lastPriceSubCents || 0;
      const limitSub = useMarket
        ? 0
        : stepPriceByTicks(bid, -(req.aggressionTicks ?? 1), EQUITY_MIN_TICKS);

      const finalQty =
        !isEffectiveRegular && Math.abs(qtyToSell - Math.round(qtyToSell)) > 1e-6
          ? Math.floor(qtyToSell)
          : qtyToSell;
      if (finalQty <= 0) {
        sagaFinalState = 'ABORTED';
        throw new ExecutionError(
          `Cannot flatten fractional ${sym} position (${qtyToSell} sh) outside Regular Market Hours.`,
          'FRACTIONAL_EXTENDED_HOURS_BLOCKED',
          422,
        );
      }

      const res = await this.submitEquityOrder(
        {
          refId: req.refId ?? randomUUID(),
          intent: {
            accountNumber: req.accountNumber,
            symbol: sym,
            side: 'sell',
            orderType: useMarket ? 'market' : 'limit',
            quantity: finalQty,
            limitPriceSubCents: limitSub,
            timeInForce: 'gfd',
            marketHours,
            skipBrokerReview: true,
            ackWideSpread: true,
            ackCollarOverride: true,
          },
        },
        { flattenSagaId: sagaId, allowFlattenReplay: true, preFetchedQuote: quote },
      );
      if (res.order.state === 'CANCELLED' && res.order.filledQuantity === 0) {
        sagaFinalState = 'ABORTED';
        throw new ExecutionError(
          `Flatten sell order for ${sym} was cancelled before filling`,
          'FLATTEN_CANCELLED',
          409,
        );
      }
      if (
        res.order.state === 'REJECTED' ||
        res.order.state === 'GUARD_REJECTED' ||
        res.order.state === 'NOT_FOUND_EXPIRED'
      ) {
        sagaFinalState = 'ABORTED';
        return {
          order: res.order,
          brokerOrder: res.brokerOrder,
          cancelledWorkingCount,
          ...(cancelledTriggersCount > 0 ? { cancelledTriggersCount } : {}),
        };
      }
      sagaFinalState = 'COMPLETED';
      this.emitToast(
        'info',
        `Flattened ${finalQty} ${sym}`,
        useMarket ? 'Market sell submitted' : `Limit sell @ ${formatSubCentsDisplay(limitSub)}`,
      );
      return {
        order: res.order,
        brokerOrder: res.brokerOrder,
        cancelledWorkingCount,
        ...(cancelledTriggersCount > 0 ? { cancelledTriggersCount } : {}),
      };
    } catch (err) {
      if (sagaFinalState !== 'NEEDS_MANUAL_INTERVENTION' && sagaFinalState !== 'ABORTED') {
        sagaFinalState = 'FAILED';
      } else if (!(err instanceof ExecutionError) || err.statusCode >= 500) {
        sagaFinalState = 'FAILED';
      }
      if (cancelledTriggersCount > 0 && err instanceof Error) {
        const disarmNote = ` Note: ${cancelledTriggersCount} armed TP/SL trigger${cancelledTriggersCount === 1 ? '' : 's'} on ${sym} ${cancelledTriggersCount === 1 ? 'was' : 'were'} disarmed before flatten failed — re-arm protection if still holding.`;
        if (!err.message.includes('disarmed before flatten failed')) {
          err.message = `${err.message}${disarmNote}`;
        }
      }
      throw err;
    } finally {
      this.ledger.updateSaga(sagaId, {
        state: sagaFinalState,
        updatedAtMs: this.clock.now(),
      });
    }
  }

  unlockSymbol(
    symbol: string,
    accountNumber: string,
    reason?: string,
    specificOrderId?: string,
  ): number {
    const symUpper = symbol.trim().toUpperCase();
    const key = equityInstrumentKey(symUpper);
    const cleanReason = reason?.trim() || 'Manually unlocked by trader';
    const now = this.clock.now();
    const correlationId = randomUUID();
    const unlockedOrders: LocalOrderRecord[] = [];
    let abortedSagasCount = 0;

    this.ledger.runInTransaction(() => {
      const locks = this.ledger.findLockingOrdersByOptionId(key, undefined, accountNumber);
      const targets = specificOrderId ? locks.filter((o) => o.id === specificOrderId) : locks;
      for (const lo of targets) {
        if (!CONTRACT_LOCKING_STATES.has(lo.state)) continue;
        const updated = this.ledger.updateOrder(lo.id, {
          state: 'NOT_FOUND_EXPIRED',
          rejectReason: cleanReason,
          updatedAtMs: now,
        });
        if (updated) {
          this.ledger.appendAuditEvent({
            tsMs: now,
            eventType: 'EQUITY_CONTRACT_UNLOCKED',
            correlationId: lo.refId,
            refId: lo.refId,
            orderId: lo.id,
            payload: {
              symbol: symUpper,
              accountNumber: lo.accountNumber,
              previousState: lo.state,
              reason: cleanReason,
            },
          });
          unlockedOrders.push(updated);
        }
      }

      const remainingLocks = specificOrderId
        ? this.ledger.findLockingOrdersByOptionId(key, undefined, accountNumber)
        : [];
      if (!specificOrderId || remainingLocks.length === 0) {
        const stuckSagas = this.ledger.listActiveSagasForOption(key, accountNumber);
        for (const saga of stuckSagas) {
          this.ledger.updateSaga(saga.id, {
            state: 'ABORTED',
            context: { ...saga.context, manualUnlockReason: cleanReason },
            updatedAtMs: now,
          });
          this.ledger.appendAuditEvent({
            tsMs: now,
            eventType: 'EQUITY_SAGA_FORCE_UNLOCKED',
            correlationId,
            refId: null,
            orderId: null,
            payload: {
              symbol: symUpper,
              optionId: key,
              accountNumber,
              sagaId: saga.id,
              sagaType: saga.sagaType,
              reason: cleanReason,
            },
          });
          abortedSagasCount += 1;
        }
      }
    });

    for (const updated of unlockedOrders) {
      this.onOrderUpdate?.(updated);
      this.clearOrderSubmitEpochIfTerminal(updated);
    }

    const totalUnlocked = unlockedOrders.length + abortedSagasCount;
    if (totalUnlocked > 0) {
      this.onStateMutated?.(accountNumber);
    }
    return totalUnlocked;
  }
}
