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
import { RequestLane } from '../mcp/rateGovernor.js';
import {
  equityInstrumentKey,
  evaluateEquityOrderGuards,
  isEquityBrokerOrderOpen,
  type EquityQuoteSnapshot,
} from './equityGuardrails.js';
import { ExecutionError, GuardRejectedError, type ToastPayload } from './executionEngine.js';

export interface EquityExecutionEngineOptions {
  mcpClient: OfficialRobinhoodMcpClient;
  ledger: SqliteLedger;
  entitlementManager?: EntitlementManager;
  clock?: Clock;
  ignoreMarketClosed?: boolean;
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
  private readonly mcpClient: OfficialRobinhoodMcpClient;
  private readonly ledger: SqliteLedger;
  private readonly entitlementManager: EntitlementManager | undefined;
  private readonly clock: Clock;
  private readonly ignoreMarketClosed: boolean;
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
  private isClosed = false;

  constructor(opts: EquityExecutionEngineOptions) {
    this.mcpClient = opts.mcpClient;
    this.ledger = opts.ledger;
    this.entitlementManager = opts.entitlementManager;
    this.clock = opts.clock ?? defaultClock;
    this.ignoreMarketClosed = opts.ignoreMarketClosed ?? false;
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

  private bumpSymbolCancelEpoch(symbol: string): void {
    const sym = symbol.trim().toUpperCase();
    this.cancelEpochBySymbol.set(sym, (this.cancelEpochBySymbol.get(sym) ?? 0) + 1);
    const ctrls = this.activeChaseControllers.get(sym);
    if (ctrls) {
      for (const c of ctrls) c.abort();
      ctrls.clear();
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

  private async ensureFreshQuote(symbol: string): Promise<EquityQuoteSnapshot | null> {
    const sym = symbol.trim().toUpperCase();
    const cached = this.getEquityQuote(sym);
    const policy = this.ledger.getRiskPolicy();
    const now = this.clock.now();
    if (cached && cached.lastPriceSubCents > 0 && now - cached.quoteAsOfMs < policy.staleQuoteWarningMs) {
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
    internalOpts?: { flattenSagaId?: string; allowFlattenReplay?: boolean },
  ): Promise<{
    order: LocalOrderRecord;
    brokerOrder: EquityBrokerOrder | null;
    evaluation: GuardEvaluation;
    idempotentReplay: boolean;
    latencyMs: number;
  }> {
    const startedMs = this.clock.now();
    const { refId, intent } = req;
    const sym = intent.symbol.trim().toUpperCase();
    const key = equityInstrumentKey(sym);
    const payloadHash = hashEquityIntent(intent);

    // Fetch fresh quote BEFORE acquiring SQLite IMMEDIATE lock (no network I/O inside tx)
    const quote = await this.ensureFreshQuote(sym);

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
      let initialLimitSubCents = intent.limitPriceSubCents;
      if (intent.orderType === 'smart_chase') {
        const bid = quote?.bidSubCents || quote?.lastPriceSubCents || 0;
        const ask = quote?.askSubCents || quote?.lastPriceSubCents || 0;
        initialLimitSubCents = computeSideFavorableMidSubCents(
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
      const positionEffect = intent.side === 'buy' ? 'open' : 'close';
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
        latencyMs: Math.max(0, this.clock.now() - startedMs),
      };
    }

    const { newOrder, evaluation, initialLimitSubCents, resolvedQty } = reservation;
    this.onOrderUpdate?.(newOrder);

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

      const mappedState = mapBrokerStateToLocal(brokerOrder.state);
      const updated = this.ledger.updateOrderWithAudit(
        newOrder.id,
        {
          brokerOrderId: brokerOrder.brokerOrderId,
          state: mappedState,
          filledQuantity: brokerOrder.processedQuantity,
          limitPriceSubCents: brokerOrder.limitPriceSubCents ?? initialLimitSubCents,
          rejectReason: brokerOrder.rejectReason ?? null,
          updatedAtMs: this.clock.now(),
        },
        {
          tsMs: this.clock.now(),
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
          },
        },
      ).order ?? newOrder;

      this.upsertBrokerOrderAndPositionCache(brokerOrder, 0);
      this.onOrderUpdate?.(updated);
      this.onStateMutated?.();

      // If SMART Chase didn't fill immediately at mid, launch background bounded midpoint walk
      if (intent.orderType === 'smart_chase' && !['FILLED', 'CANCELLED', 'REJECTED'].includes(mappedState)) {
        const startEpoch = this.getSymbolCancelEpoch(sym);
        void this.runEquitySmartChaseLoop(updated, brokerOrder, intent, startEpoch);
      }

      return {
        order: updated,
        brokerOrder,
        evaluation,
        idempotentReplay: false,
        latencyMs: Math.max(0, this.clock.now() - startedMs),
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
   */
  private async confirmCancelledRemainingQty(
    previousOrder: EquityBrokerOrder,
    cancelResponse: EquityBrokerOrder | { cancelled: boolean; brokerOrderId: string },
  ): Promise<{
    confirmedCancelled: boolean;
    confirmedOrder: EquityBrokerOrder | null;
    remainingToReplace: number;
  }> {
    let confirmedOrder: EquityBrokerOrder | null =
      'symbol' in cancelResponse ? cancelResponse : null;
    if (!confirmedOrder) {
      try {
        const fetched = await this.mcpClient.getEquityOrders(
          previousOrder.accountNumber,
          RequestLane.URGENT_TRADING,
          { maxPages: 1, symbol: previousOrder.symbol },
        );
        confirmedOrder =
          fetched.find((o) => o.brokerOrderId === previousOrder.brokerOrderId) ?? null;
      } catch {
        confirmedOrder = null;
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

  private async runEquitySmartChaseLoop(
    localOrder: LocalOrderRecord,
    initialBrokerOrder: EquityBrokerOrder,
    intent: EquityOrderIntent,
    startEpoch: number,
  ): Promise<void> {
    const sym = intent.symbol.trim().toUpperCase();
    const maxSteps = Math.max(1, Math.min(5, intent.smartMaxSteps ?? 3));
    const baseDwellMs = intent.smartFastPace ? 180 : (intent.smartStepIntervalMs ?? 350);
    let currentLocal = localOrder;
    let currentBroker = initialBrokerOrder;
    let prevFilled = currentBroker.processedQuantity;

    const controller = new AbortController();
    let ctrlSet = this.activeChaseControllers.get(sym);
    if (!ctrlSet) {
      ctrlSet = new Set();
      this.activeChaseControllers.set(sym, ctrlSet);
    }
    ctrlSet.add(controller);

    try {
      for (let step = 1; step <= maxSteps; step++) {
        if (this.isClosed || controller.signal.aborted) return;
        try {
          await this.clock.sleep(baseDwellMs, controller.signal);
        } catch {
          return;
        }
        if (this.isClosed || controller.signal.aborted || this.getSymbolCancelEpoch(sym) !== startEpoch) {
          return;
        }

      const freshQuote = await this.ensureFreshQuote(sym);
      if (this.isClosed || controller.signal.aborted || this.getSymbolCancelEpoch(sym) !== startEpoch) {
        return;
      }
      const bid = freshQuote?.bidSubCents || freshQuote?.lastPriceSubCents || 0;
      const ask = freshQuote?.askSubCents || freshQuote?.lastPriceSubCents || 0;
      if (bid <= 0 || ask <= 0) break;

      const targetTouch = intent.side === 'buy' ? ask : bid;
      const curLimit = currentBroker.limitPriceSubCents ?? currentLocal.limitPriceSubCents;
      const isTight = isTightOneTickSpread(bid, ask, EQUITY_MIN_TICKS);
      const nextPrice =
        step >= maxSteps || isTight
          ? targetTouch
          : computeSideFavorableMidSubCents(intent.side, bid, ask, EQUITY_MIN_TICKS, freshQuote?.lastPriceSubCents);

      if (nextPrice <= 0 || nextPrice === curLimit) {
        if (step >= maxSteps) break;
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
        freshQuote,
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
          currentBroker = await this.mcpClient.replaceEquityOrder({
            brokerOrderId: currentBroker.brokerOrderId,
            accountNumber: intent.accountNumber,
            limitPriceDecimal: formatSubCentsToBrokerPrice(nextPrice, EQUITY_MIN_TICKS),
            timeInForce: intent.timeInForce,
          });
          const nextState = mapBrokerStateToLocal(currentBroker.state);
          this.upsertBrokerOrderAndPositionCache(currentBroker, prevFilled);
          prevFilled = currentBroker.processedQuantity;
          const updated = this.ledger.updateOrder(currentLocal.id, {
            brokerOrderId: currentBroker.brokerOrderId,
            state: nextState,
            filledQuantity: currentBroker.processedQuantity,
            limitPriceSubCents: currentBroker.limitPriceSubCents ?? nextPrice,
            updatedAtMs: this.clock.now(),
          });
          if (updated) {
            currentLocal = updated;
            this.onOrderUpdate?.(updated);
          }
          if (TERMINAL_ORDER_STATES.has(nextState)) {
            this.onStateMutated?.();
            return;
          }
        } else {
          const cancelRes = await this.mcpClient.cancelEquityOrder(
            currentBroker.brokerOrderId,
            intent.accountNumber,
          );
          const check = await this.confirmCancelledRemainingQty(currentBroker, cancelRes);
          if (check.confirmedOrder) {
            this.upsertBrokerOrderAndPositionCache(check.confirmedOrder, prevFilled);
            const oldState = mapBrokerStateToLocal(check.confirmedOrder.state);
            const updatedOld = this.ledger.updateOrder(currentLocal.id, {
              state: oldState,
              filledQuantity: check.confirmedOrder.processedQuantity,
              updatedAtMs: this.clock.now(),
            });
            if (updatedOld) this.onOrderUpdate?.(updatedOld);
          }
          if (!check.confirmedCancelled || check.remainingToReplace <= 0) {
            this.onStateMutated?.();
            return;
          }
          if (this.getSymbolCancelEpoch(sym) !== startEpoch) return;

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
            return;
          }
          const nextState = mapBrokerStateToLocal(currentBroker.state);
          // New broker order starts from 0 previous fills
          this.upsertBrokerOrderAndPositionCache(currentBroker, 0);
          prevFilled = currentBroker.processedQuantity;
          const updatedNew = this.ledger.updateOrder(replaceLocal.id, {
            brokerOrderId: currentBroker.brokerOrderId,
            state: nextState,
            filledQuantity: currentBroker.processedQuantity,
            limitPriceSubCents: currentBroker.limitPriceSubCents ?? nextPrice,
            updatedAtMs: this.clock.now(),
          });
          if (updatedNew) {
            currentLocal = updatedNew;
            this.onOrderUpdate?.(updatedNew);
          }
          if (TERMINAL_ORDER_STATES.has(nextState)) {
            this.onStateMutated?.();
            return;
          }
        }
      } catch {
        break;
      }
      }
      if (!this.isClosed) {
        this.onStateMutated?.();
      }
    } finally {
      ctrlSet.delete(controller);
      if (ctrlSet.size === 0) {
        this.activeChaseControllers.delete(sym);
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
    const quote = await this.ensureFreshQuote(existing.symbol);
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

      // 2. Check available shares — refresh live equity positions whenever open sells were cancelled,
      //    collateralHeldQty > 0, workingCloseQty > 0, or position is missing from cache!
      let pos = this.getEquityPositions().find(
        (p) => p.accountNumber === req.accountNumber && p.symbol.trim().toUpperCase() === sym,
      );
      const needsPosRefresh =
        !pos ||
        openSells.length > 0 ||
        (pos.collateralHeldQty ?? 0) > 0 ||
        (pos.workingCloseQty ?? 0) > 0;
      if (needsPosRefresh && this.refreshEquityPositions) {
        try {
          const refreshed = await this.refreshEquityPositions(req.accountNumber);
          pos = refreshed.find(
            (p) => p.accountNumber === req.accountNumber && p.symbol.trim().toUpperCase() === sym,
          );
        } catch {
          if (pos && openSells.length > 0) {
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

      const quote = await this.ensureFreshQuote(sym);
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
        { flattenSagaId: sagaId, allowFlattenReplay: true },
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
