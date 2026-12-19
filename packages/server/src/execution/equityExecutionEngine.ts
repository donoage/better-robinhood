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
  isTightOneTickSpread,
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
import type { EntitlementManager } from '../auth/entitlementManager.js';
import { defaultClock, type Clock } from '../clock.js';
import type { SqliteLedger } from '../ledger/sqliteLedger.js';
import { McpToolError, type OfficialRobinhoodMcpClient } from '../mcp/officialMcpClient.js';
import { RequestLane, type RateGovernor } from '../mcp/rateGovernor.js';
import {
  equityInstrumentKey,
  evaluateEquityOrderGuards,
  isEquityBrokerOrderOpen,
  type EquityQuoteSnapshot,
} from './equityGuardrails.js';
import {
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
  entitlementManager?: EntitlementManager;
  rateGovernor?: Pick<RateGovernor, 'beginUrgentSaga' | 'endUrgentSaga'> & {
    getAvailableTotalTokens?: () => number;
  };
  clock?: Clock;
  ignoreMarketClosed?: boolean;
  sagaPollDelayMs?: number;
  getAccount: (accountNumber: string) => Account | null;
  getPortfolio: () => PortfolioSummary | null;
  getEquityQuote: (symbol: string) => EquityQuoteSnapshot | null;
  fetchFreshEquityQuote: (symbol: string) => Promise<EquityQuoteSnapshot | null>;
  refreshEquityPositions?: (accountNumber: string) => Promise<EquityPosition[]>;
  getEquityPositions: () => EquityPosition[];
  getEquityOrders: () => EquityBrokerOrder[];
  setEquityOrders: (orders: EquityBrokerOrder[]) => void;
  setEquityPositions: (positions: EquityPosition[]) => void;
  onOrderUpdate?: (order: LocalOrderRecord) => void;
  onOptimisticStateChanged?: () => void;
  onStateMutated?: () => void;
  onToast?: (toast: ToastPayload) => void;
  onRefreshAfterTrade?: () => Promise<void>;
}

function mapBrokerStateToLocal(state: string): OrderState {
  const s = state.trim().toLowerCase();
  if (s === 'filled') return 'FILLED';
  if (s === 'cancelled' || s === 'canceled') return 'CANCELLED';
  if (s === 'rejected' || s === 'failed') return 'REJECTED';
  if (s === 'partially_filled') return 'PARTIALLY_FILLED';
  if (s === 'pending_cancel' || s === 'cancelling' || s === 'canceling') return 'CANCEL_REQUESTED';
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
  return createHash('sha256').update(canonicalStringify(intent)).digest('hex');
}

export class EquityExecutionEngine {
  private static readonly CANCEL_CONFIRM_BACKOFF_MS = [60, 100, 150, 200] as const;
  private static readonly URGENT_QUOTE_MAX_AGE_MS = 1_000;
  private static readonly MAX_CANCEL_EPOCHS = 1_000;

  private readonly mcpClient: OfficialRobinhoodMcpClient;
  private readonly ledger: SqliteLedger;
  private readonly entitlementManager: EntitlementManager | undefined;
  private readonly rateGovernor:
    | (Pick<RateGovernor, 'beginUrgentSaga' | 'endUrgentSaga'> & {
        getAvailableTotalTokens?: () => number;
      })
    | undefined;
  private readonly clock: Clock;
  private readonly ignoreMarketClosed: boolean;
  private readonly customSagaPollDelayMs: number | undefined;
  private readonly getAccount: (accountNumber: string) => Account | null;
  private readonly getPortfolio: () => PortfolioSummary | null;
  private readonly getEquityQuote: (symbol: string) => EquityQuoteSnapshot | null;
  private readonly fetchFreshEquityQuote: (symbol: string) => Promise<EquityQuoteSnapshot | null>;
  private readonly refreshEquityPositions: ((accountNumber: string) => Promise<EquityPosition[]>) | undefined;
  private readonly getEquityPositions: () => EquityPosition[];
  private readonly getEquityOrders: () => EquityBrokerOrder[];
  private readonly setEquityOrders: (orders: EquityBrokerOrder[]) => void;
  private readonly setEquityPositions: (positions: EquityPosition[]) => void;
  private readonly onOrderUpdate: ((order: LocalOrderRecord) => void) | undefined;
  private readonly onOptimisticStateChanged: (() => void) | undefined;
  private readonly onStateMutated: (() => void) | undefined;
  private readonly onToast: ((toast: ToastPayload) => void) | undefined;
  private readonly onRefreshAfterTrade: (() => Promise<void>) | undefined;
  private readonly cancelEpochBySymbol = new Map<string, number>();
  private readonly activeChaseControllers = new Map<string, Set<AbortController>>();
  private globalCancelEpoch = 0;
  private brokerRttEwmaMs = 0;
  private isClosed = false;

  constructor(opts: EquityExecutionEngineOptions) {
    this.mcpClient = opts.mcpClient;
    this.ledger = opts.ledger;
    this.entitlementManager = opts.entitlementManager;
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

  close(): void {
    this.isClosed = true;
    this.globalCancelEpoch += 1;
    for (const ctrls of this.activeChaseControllers.values()) {
      for (const c of ctrls) c.abort();
      ctrls.clear();
    }
    this.activeChaseControllers.clear();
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
    const portfolio = this.getPortfolio();
    const position =
      this.getEquityPositions().find(
        (p) => p.accountNumber === intent.accountNumber && p.symbol.trim().toUpperCase() === sym,
      ) ?? null;
    const equityOrders = this.getEquityOrders();
    const lockingLocalOrders = this.ledger.findLockingOrdersByOptionId(
      key,
      opts?.excludeOrderIds,
      intent.accountNumber,
    );
    const localClosingOrders = this.ledger.findNonTerminalClosingOrdersByOptionId(key, intent.accountNumber);
    const nowMs = this.clock.now();
    const dailyOpenNotionalUsedCents = this.ledger.computeDailyOpenNotionalUsedCents(
      getStartOfEasternDayMs(nowMs),
      intent.accountNumber,
      opts?.excludeOrderIds,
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
      const nextFilledQuantity = Math.max(local.filledQuantity, bo.processedQuantity);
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
      }
    }
  }

  private readonly activeReconciles = new Set<string>();
  private startupReconciling = false;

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
          await this.reconcileEquityOrder(order.id);
        }
      }
    } finally {
      this.startupReconciling = false;
    }
  }

  /**
   * Periodic sweep for equity orders stuck in `RECONCILING` for >= minAgeMs.
   */
  async retryStuckReconcilingOrders(minAgeMs = 10_000): Promise<void> {
    if (this.startupReconciling || this.mcpClient.getTransportState() !== 'READY') {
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
          now - o.updatedAtMs >= minAgeMs,
      );
    for (const order of stuck) {
      await this.reconcileEquityOrder(order.id);
    }
  }

  private async reconcileEquityOrder(orderId: string): Promise<void> {
    if (this.activeReconciles.has(orderId)) return;
    this.activeReconciles.add(orderId);
    try {
      const order = this.ledger.findOrderById(orderId);
      if (!order || order.state !== 'RECONCILING') return;
      const sym = (order.symbol ?? order.optionId.replace(/^eq:/i, '')).trim().toUpperCase();
      let fetched: EquityBrokerOrder[];
      try {
        fetched = await this.mcpClient.getEquityOrders(
          order.accountNumber,
          RequestLane.INTERACTIVE,
          { maxPages: 2, symbol: sym || undefined },
        );
      } catch {
        return; // Keep RECONCILING until broker is reachable
      }
      const match = fetched.find(
        (b) =>
          (order.brokerOrderId && b.brokerOrderId === order.brokerOrderId) ||
          (b.refId && b.refId === order.refId),
      );
      if (match) {
        this.syncBrokerOrdersToLedger([match]);
        this.upsertBrokerOrderAndPositionCache(match, order.filledQuantity);
        return;
      }
      // Not present in broker equity orders after authoritative fetch -> release lock as NOT_FOUND_EXPIRED
      const now = this.clock.now();
      const expired = this.ledger.updateOrderWithAudit(
        order.id,
        {
          state: 'NOT_FOUND_EXPIRED',
          rejectReason: 'Equity order not found at broker during reconciliation',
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
    } finally {
      this.activeReconciles.delete(orderId);
    }
  }

  private upsertBrokerOrderAndPositionCache(
    brokerOrder: EquityBrokerOrder,
    previousFilledQty = 0,
  ): void {
    const existing = this.getEquityOrders();
    const nextOrders = [
      brokerOrder,
      ...existing.filter((o) => o.brokerOrderId !== brokerOrder.brokerOrderId),
    ];
    this.setEquityOrders(nextOrders);

    const deltaFill = Number(Math.max(0, brokerOrder.processedQuantity - previousFilledQty).toFixed(6));
    if (deltaFill > 0) {
      const sym = brokerOrder.symbol.trim().toUpperCase();
      const fillPx =
        brokerOrder.averageFillPriceSubCents ??
        brokerOrder.limitPriceSubCents ??
        this.getEquityQuote(sym)?.lastPriceSubCents ??
        0;
      const positions = [...this.getEquityPositions()];
      const idx = positions.findIndex(
        (p) => p.accountNumber === brokerOrder.accountNumber && p.symbol.trim().toUpperCase() === sym,
      );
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
            availableQty: Number(
              Math.max(0, newQty - (cur.workingCloseQty ?? 0) - (cur.collateralHeldQty ?? 0)).toFixed(6),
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
            availableQty: deltaFill,
            workingCloseQty: 0,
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
            availableQty: Number(
              Math.max(0, rem - (cur.workingCloseQty ?? 0) - (cur.collateralHeldQty ?? 0)).toFixed(6),
            ),
            marketValueCents: mv,
            totalPnlCents: totalPnl,
            totalPnlPct: basis > 0 ? Number(((totalPnl / basis) * 100).toFixed(2)) : 0,
          };
        }
      }
      this.setEquityPositions(positions);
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
    const startedPerfMs = performance.now();
    const { refId, intent } = req;
    const sym = intent.symbol.trim().toUpperCase();
    const key = equityInstrumentKey(sym);
    const payloadHash = hashEquityIntent(intent);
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
          evaluation: this.buildGuardEvaluation(intent, quote),
        };
      }

      if (this.ledger.hasRunningFlattenSaga(key, internalOpts?.flattenSagaId, intent.accountNumber)) {
        throw new ExecutionError(
          `Flatten in progress for ${sym}; wait for flatten to finish before submitting new orders`,
          'FLATTEN_IN_PROGRESS',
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
          this.getEquityOrders().find(
            (b) => b.brokerOrderId === reservation.order.brokerOrderId || b.refId === refId,
          ) ?? null,
        evaluation: reservation.evaluation,
        idempotentReplay: true,
        latencyMs: Math.max(0, Math.round(performance.now() - startedPerfMs)),
      };
    }

    const { newOrder, evaluation, initialLimitSubCents, resolvedQty } = reservation;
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
        this.onStateMutated?.();
      } else {
        const startEpoch = this.getSymbolCancelEpoch(sym);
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
      this.onStateMutated?.();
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
          if (latestState !== currentLocal.state || latestBroker.processedQuantity !== currentLocal.filledQuantity) {
            const updatedCheck = this.ledger.updateOrder(currentLocal.id, {
              state: latestState,
              filledQuantity: Math.max(currentLocal.filledQuantity, latestBroker.processedQuantity),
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
              const updatedGrace = this.ledger.updateOrder(currentLocal.id, {
                state: graceState,
                filledQuantity: Math.max(currentLocal.filledQuantity, graceBroker.processedQuantity),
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

        try {
          if (this.mcpClient.getCapabilities()?.hasReplaceEquityOrder && currentBroker.isReplaceable) {
            const t0 = performance.now();
            currentBroker = await this.mcpClient.replaceEquityOrder({
              brokerOrderId: currentBroker.brokerOrderId,
              accountNumber: intent.accountNumber,
              limitPriceDecimal: formatSubCentsToBrokerPrice(nextPrice, EQUITY_MIN_TICKS),
              timeInForce: intent.timeInForce,
            });
            this.recordBrokerRttMs(Math.max(1, Math.round(performance.now() - t0)));
            chaseSteps += 1;
            const nextState = mapBrokerStateToLocal(currentBroker.state);
            this.upsertBrokerOrderAndPositionCache(currentBroker, prevFilled);
            prevFilled = currentBroker.processedQuantity;
            const nowMs = this.clock.now();
            const updated = this.ledger.updateOrder(currentLocal.id, {
              brokerOrderId: currentBroker.brokerOrderId,
              state: nextState,
              filledQuantity: currentBroker.processedQuantity,
              limitPriceSubCents: currentBroker.limitPriceSubCents ?? nextPrice,
              updatedAtMs: nowMs,
            });
            if (updated) {
              currentLocal = updated;
              this.onOrderUpdate?.(updated);
            }
            if (TERMINAL_ORDER_STATES.has(nextState)) {
              if (nextState === 'FILLED') {
                recordFilledTelemetry(currentLocal, currentBroker, nowMs);
                emitFillSavingsToast(currentBroker, nextPrice);
              }
              return;
            }
          } else {
            let cancelRes: EquityBrokerOrder | { cancelled: boolean; brokerOrderId: string };
            try {
              cancelRes = await this.mcpClient.cancelEquityOrder(
                currentBroker.brokerOrderId,
                intent.accountNumber,
                controller.signal,
              );
            } catch (cancelErr) {
              if (!isCancelAlreadyTerminalError(cancelErr)) {
                throw cancelErr;
              }
              const terminalOrd = await this.fetchSingleEquityBrokerOrder(
                currentBroker.brokerOrderId,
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
                if (updatedTerm) {
                  currentLocal = updatedTerm;
                  this.onOrderUpdate?.(updatedTerm);
                }
                if (tState === 'FILLED') {
                  recordFilledTelemetry(currentLocal, terminalOrd, nowMs);
                  emitFillSavingsToast(terminalOrd, currentLocal.limitPriceSubCents);
                }
              }
              return;
            }

            const check = await this.confirmCancelledRemainingQty(
              currentBroker,
              cancelRes,
              controller.signal,
            );
            if (check.confirmedOrder) {
              this.upsertBrokerOrderAndPositionCache(check.confirmedOrder, prevFilled);
              const oldState = mapBrokerStateToLocal(check.confirmedOrder.state);
              const nowMs = this.clock.now();
              const updatedOld = this.ledger.updateOrder(currentLocal.id, {
                state: oldState,
                filledQuantity: check.confirmedOrder.processedQuantity,
                updatedAtMs: nowMs,
              });
              if (updatedOld) this.onOrderUpdate?.(updatedOld);
              if (oldState === 'FILLED') {
                recordFilledTelemetry(currentLocal, check.confirmedOrder, nowMs);
                emitFillSavingsToast(check.confirmedOrder, currentLocal.limitPriceSubCents);
              }
            }
            if (!check.confirmedCancelled || check.remainingToReplace <= 0) {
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
            if (this.isClosed || controller.signal.aborted || this.getSymbolCancelEpoch(sym) !== startEpoch) {
              return;
            }

            const replaceRefId = randomUUID();
            const replaceNow = this.clock.now();
            const replaceLocal: LocalOrderRecord = {
              ...currentLocal,
              id: randomUUID(),
              refId: replaceRefId,
              brokerOrderId: null,
              parentOrderId: currentLocal.id,
              quantity: check.remainingToReplace,
              filledQuantity: 0,
              limitPriceSubCents: nextPrice,
              state: 'SUBMITTING',
              rejectReason: null,
              createdAtMs: replaceNow,
              updatedAtMs: replaceNow,
            };
            const replaceOpeningExposure =
              intent.side === 'buy'
                ? computeNotionalCents(nextPrice, check.remainingToReplace, 1)
                : 0;
            this.ledger.insertOrder(replaceLocal, {
              orderType: 'limit',
              openingExposureCents: replaceOpeningExposure,
            });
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
                limitPriceDecimal: formatSubCentsToBrokerPrice(nextPrice, EQUITY_MIN_TICKS),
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
              if (failedRep) this.onOrderUpdate?.(failedRep);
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
              limitPriceSubCents: currentBroker.limitPriceSubCents ?? nextPrice,
              updatedAtMs: nowMs,
            });
            if (updatedNew) {
              currentLocal = updatedNew;
              this.onOrderUpdate?.(updatedNew);
            }
            if (TERMINAL_ORDER_STATES.has(nextState)) {
              if (nextState === 'FILLED') {
                recordFilledTelemetry(currentLocal, currentBroker, nowMs);
                emitFillSavingsToast(currentBroker, nextPrice);
              }
              return;
            }
          }
        } catch {
          break;
        }
      }
    } finally {
      this.rateGovernor?.endUrgentSaga();
      ctrlSet.delete(controller);
      if (ctrlSet.size === 0 && this.activeChaseControllers.get(sym) === ctrlSet) {
        this.activeChaseControllers.delete(sym);
      }
      if (!this.isClosed) {
        this.onStateMutated?.();
      }
    }
  }

  async cancelEquityOrder(
    brokerOrderId: string,
    accountNumber?: string,
    enforceAccountMatch = false,
  ): Promise<{ cancelled: boolean; brokerOrderId: string; brokerOrder: EquityBrokerOrder | null }> {
    const existing = this.getEquityOrders().find((o) => o.brokerOrderId === brokerOrderId);
    if (enforceAccountMatch && accountNumber && existing && existing.accountNumber !== accountNumber) {
      throw new ExecutionError(
        `Equity order account (${existing.accountNumber}) does not match active cockpit account (${accountNumber})`,
        'ACCOUNT_MISMATCH',
        409,
      );
    }
    if (existing) {
      this.bumpSymbolCancelEpoch(existing.symbol);
    }
    const res = await this.mcpClient.cancelEquityOrder(
      brokerOrderId,
      accountNumber ?? existing?.accountNumber,
    );
    let resolvedOrder: EquityBrokerOrder | null = null;
    if ('symbol' in res) {
      resolvedOrder = res;
      this.upsertBrokerOrderAndPositionCache(res, existing?.processedQuantity ?? 0);
    } else if (existing) {
      resolvedOrder = {
        ...existing,
        state: 'cancelled',
        remainingQuantity: 0,
        isReplaceable: false,
        updatedAtMs: this.clock.now(),
      };
      this.upsertBrokerOrderAndPositionCache(resolvedOrder, existing.processedQuantity);
    }
    const actualState: OrderState = resolvedOrder
      ? mapBrokerStateToLocal(resolvedOrder.state)
      : 'CANCELLED';
    const wasCancelled = actualState === 'CANCELLED' || actualState === 'CANCEL_REQUESTED';

    const local = this.ledger.findOrderByBrokerOrderId(brokerOrderId);
    if (local) {
      const updated = this.ledger.updateOrderWithAudit(
        local.id,
        {
          state: actualState,
          filledQuantity: resolvedOrder?.processedQuantity ?? local.filledQuantity,
          updatedAtMs: this.clock.now(),
        },
        {
          tsMs: this.clock.now(),
          eventType: actualState === 'FILLED' ? 'ORDER_FILLED' : 'EQUITY_ORDER_CANCELLED',
          correlationId: local.refId,
          refId: local.refId,
          orderId: local.id,
          payload: {
            brokerOrderId,
            symbol: local.symbol ?? existing?.symbol ?? null,
            state: actualState,
          },
        },
      ).order;
      if (updated) this.onOrderUpdate?.(updated);
    }
    this.onStateMutated?.();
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
    const openById = new Map<string, EquityBrokerOrder>();
    for (const o of this.getEquityOrders()) {
      if ((!accountNumber || o.accountNumber === accountNumber) && isEquityBrokerOrderOpen(o)) {
        openById.set(o.brokerOrderId, o);
      }
    }
    if (accountNumber && this.mcpClient.getCapabilities()?.hasGetEquityOrders) {
      try {
        const fresh = await this.mcpClient.getEquityOrders(
          accountNumber,
          RequestLane.URGENT_TRADING,
          { maxPages: 2, status: 'open' },
        );
        for (const o of fresh) {
          if (isEquityBrokerOrderOpen(o)) {
            openById.set(o.brokerOrderId, o);
          }
        }
      } catch {
        // Proceed with cached open orders
      }
    }
    const openOrders = [...openById.values()];
    const cancelledIds: string[] = [];
    const failedIds: string[] = [];
    await Promise.allSettled(
      openOrders.map(async (ord) => {
        try {
          await this.cancelEquityOrder(ord.brokerOrderId, ord.accountNumber);
          cancelledIds.push(ord.brokerOrderId);
        } catch {
          failedIds.push(ord.brokerOrderId);
        }
      }),
    );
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
    const existing = this.getEquityOrders().find((o) => o.brokerOrderId === req.brokerOrderId);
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
    // Exit-Only Recovery Mode: block walking/re-placing opening BUY orders when lapsed
    this.entitlementManager?.assertOrderAllowed(existing.side === 'buy' ? 'open' : 'close');
    if (!WORKING_ORDER_STATE_SET.has(existing.state.toLowerCase())) {
      throw new ExecutionError(`Equity order is not open (${existing.state})`, 'ORDER_NOT_OPEN', 409);
    }
    this.bumpSymbolCancelEpoch(existing.symbol);
    const rounded = roundToTick(req.newLimitPriceSubCents, EQUITY_MIN_TICKS, 'nearest');
    const quote = await this.ensureFreshQuote(existing.symbol, EquityExecutionEngine.URGENT_QUOTE_MAX_AGE_MS);
    const existingLocal = this.ledger.findOrderByBrokerOrderId(existing.brokerOrderId);
    const walkMarketHours =
      existing.marketHours === 'extended_hours' || existing.marketHours === 'all_day_hours'
        ? existing.marketHours
        : 'regular_hours';
    const walkTif = existing.timeInForce === 'gtc' ? 'gtc' : 'gfd';
    const guardEval = this.buildGuardEvaluation(
      {
        accountNumber: existing.accountNumber,
        symbol: existing.symbol,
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
      throw new GuardRejectedError(guardEval);
    }

    if (this.mcpClient.getCapabilities()?.hasReplaceEquityOrder && existing.isReplaceable) {
      const nextBroker = await this.mcpClient.replaceEquityOrder({
        brokerOrderId: existing.brokerOrderId,
        accountNumber: existing.accountNumber,
        limitPriceDecimal: formatSubCentsToBrokerPrice(rounded, EQUITY_MIN_TICKS),
      });
      this.upsertBrokerOrderAndPositionCache(nextBroker, existing.processedQuantity);
      if (existingLocal) {
        const updated = this.ledger.updateOrder(existingLocal.id, {
          state: mapBrokerStateToLocal(nextBroker.state),
          filledQuantity: nextBroker.processedQuantity,
          limitPriceSubCents: nextBroker.limitPriceSubCents ?? rounded,
          updatedAtMs: this.clock.now(),
        });
        if (updated) this.onOrderUpdate?.(updated);
      }
      this.onStateMutated?.();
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
            filledQuantity: Math.max(existingLocal.filledQuantity, check.confirmedOrder.processedQuantity),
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
        if (updatedOld) this.onOrderUpdate?.(updatedOld);
      }
    }
    if (!check.confirmedCancelled || check.remainingToReplace <= 0) {
      this.onStateMutated?.();
      return { order: check.confirmedOrder ?? existing, aborted: true };
    }

    const replaceRefId = randomUUID();
    const now = this.clock.now();
    const sym = existing.symbol.trim().toUpperCase();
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
      sagaId: null,
      accountNumber: existing.accountNumber,
      assetClass: 'equity',
      symbol: sym,
      optionId: equityInstrumentKey(sym),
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
      if (failedRep) this.onOrderUpdate?.(failedRep);
      this.onStateMutated?.();
      throw new ExecutionError(errMsg, isDet ? 'BROKER_REJECTED' : 'BROKER_RECONCILING', isDet ? 422 : 502);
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
    if (updatedNew) this.onOrderUpdate?.(updatedNew);
    // Replacement is a brand-new broker order (starts at 0 prior fills)
    this.upsertBrokerOrderAndPositionCache(nextBroker, 0);
    this.onStateMutated?.();
    return { order: nextBroker, aborted: false };
  }

  async flattenEquityPosition(req: EquityFlattenRequest): Promise<{
    order: LocalOrderRecord;
    brokerOrder: EquityBrokerOrder | null;
    cancelledWorkingCount: number;
  }> {
    return this.withUrgentSaga(() => this.flattenEquityPositionInternal(req));
  }

  private async flattenEquityPositionInternal(req: EquityFlattenRequest): Promise<{
    order: LocalOrderRecord;
    brokerOrder: EquityBrokerOrder | null;
    cancelledWorkingCount: number;
  }> {
    const sym = req.symbol.trim().toUpperCase();
    const key = equityInstrumentKey(sym);
    this.bumpSymbolCancelEpoch(sym);

    // Acquire atomic SQLite FLATTEN saga lock so two concurrent flatten calls cannot double-sell
    const sagaId = randomUUID();
    const sagaStartMs = this.clock.now();
    this.ledger.runImmediateTransaction(() => {
      const activeSaga = this.ledger
        .listActiveSagas()
        .find(
          (s) =>
            s.sagaType === 'FLATTEN' &&
            s.accountNumber === req.accountNumber &&
            s.optionId === key,
        );
      if (activeSaga) {
        throw new ExecutionError(
          `Flatten already in progress for ${sym}`,
          'FLATTEN_IN_PROGRESS',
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

    let sagaSucceeded = false;
    try {
      // 1. Cancel any open working sells on this symbol in parallel (do not abort if one already filled)
      const openSells = this.getEquityOrders().filter(
        (o) =>
          o.accountNumber === req.accountNumber &&
          o.symbol.trim().toUpperCase() === sym &&
          o.side === 'sell' &&
          isEquityBrokerOrderOpen(o),
      );
      const cancelResults = await Promise.allSettled(
        openSells.map((ord) => this.cancelEquityOrder(ord.brokerOrderId, ord.accountNumber)),
      );
      const cancelledWorkingCount = cancelResults.filter(
        (r) => r.status === 'fulfilled' && r.value.cancelled,
      ).length;

      // 2. Check available shares & refresh live quote IN PARALLEL (eliminates 1 sequential RTT!)
      let pos = this.getEquityPositions().find(
        (p) => p.accountNumber === req.accountNumber && p.symbol.trim().toUpperCase() === sym,
      );
      const needsPosRefresh =
        !pos ||
        openSells.length > 0 ||
        (pos.collateralHeldQty ?? 0) > 0 ||
        (pos.workingCloseQty ?? 0) > 0;
      const [refreshedPositions, quote] = await Promise.all([
        needsPosRefresh && this.refreshEquityPositions
          ? this.refreshEquityPositions(req.accountNumber).catch(() => null)
          : Promise.resolve(null),
        this.ensureFreshQuote(sym, EquityExecutionEngine.URGENT_QUOTE_MAX_AGE_MS),
      ]);
      if (refreshedPositions) {
        pos = refreshedPositions.find(
          (p) => p.accountNumber === req.accountNumber && p.symbol.trim().toUpperCase() === sym,
        );
      } else if (needsPosRefresh && this.refreshEquityPositions && pos && openSells.length > 0) {
        const cancelledQty = openSells.reduce((sum, o, idx) => {
          const res = cancelResults[idx];
          return res?.status === 'fulfilled' && res.value.cancelled ? sum + o.remainingQuantity : sum;
        }, 0);
        if (cancelledQty > 0) {
          const nextWorking = Math.max(0, (pos.workingCloseQty ?? 0) - cancelledQty);
          const updatedPos = { ...pos, workingCloseQty: nextWorking };
          this.setEquityPositions(
            this.getEquityPositions().map((p) =>
              p.accountNumber === req.accountNumber && p.symbol.trim().toUpperCase() === sym
                ? updatedPos
                : p,
            ),
          );
          pos = updatedPos;
        }
      }
      if (!pos || pos.quantity <= 0) {
        throw new ExecutionError(`No held ${sym} shares to flatten`, 'NO_EQUITY_POSITION_TO_SELL', 422);
      }
      const collateralHeld = Math.max(0, pos.collateralHeldQty ?? 0);
      const available = Number(Math.max(0, pos.quantity - collateralHeld).toFixed(6));
      if (available <= 0) {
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
      sagaSucceeded = true;
      this.emitToast(
        'info',
        `Flattened ${finalQty} ${sym}`,
        useMarket ? 'Market sell submitted' : `Limit sell @ ${formatSubCentsDisplay(limitSub)}`,
      );
      return {
        order: res.order,
        brokerOrder: res.brokerOrder,
        cancelledWorkingCount,
      };
    } finally {
      this.ledger.updateSaga(sagaId, {
        state: sagaSucceeded ? 'COMPLETED' : 'ABORTED',
        updatedAtMs: this.clock.now(),
      });
    }
  }

  unlockSymbol(symbol: string, accountNumber: string): number {
    const key = equityInstrumentKey(symbol);
    const locks = this.ledger.findLockingOrdersByOptionId(key, undefined, accountNumber);
    let count = 0;
    for (const lo of locks) {
      if (!CONTRACT_LOCKING_STATES.has(lo.state)) continue;
      const updated = this.ledger.updateOrderWithAudit(
        lo.id,
        {
          state: 'NOT_FOUND_EXPIRED',
          rejectReason: 'Manually unlocked by trader',
          updatedAtMs: this.clock.now(),
        },
        {
          tsMs: this.clock.now(),
          eventType: 'EQUITY_CONTRACT_UNLOCKED',
          correlationId: lo.refId,
          refId: lo.refId,
          orderId: lo.id,
          payload: { symbol: symbol.toUpperCase() },
        },
      ).order;
      if (updated) {
        this.onOrderUpdate?.(updated);
        count++;
      }
    }
    if (count > 0) this.onStateMutated?.();
    return count;
  }
}
