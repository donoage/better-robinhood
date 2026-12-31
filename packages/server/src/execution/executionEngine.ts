import { createHash, randomUUID } from 'node:crypto';
import {
  CONTRACT_LOCKING_STATES,
  GUARD_CHECK_CODES,
  MultiLegOrderSubmitRequestSchema,
  OrderFlattenRequestSchema,
  OrderSubmitRequestSchema,
  OrderWalkRequestSchema,
  PENNY_MIN_TICKS,
  TERMINAL_ORDER_STATES,
  actionToSideEffect,
  computeDte,
  computeEstimatedShortCollateralCents,
  computeNotionalCents,
  formatSubCentsToBrokerPrice,
  getMarketSessionStatus,
  getTickForPrice,
  isAllHoursIndexOrderEligible,
  isValidTickPrice,
  resolveEffectiveRiskCaps,
  resolveOptionSessionRouting,
  roundToTick,
  sideEffectToAction,
  stepPriceByTicks,
  type Account,
  type BrokerOrder,
  type GuardCheckResult,
  type GuardEvaluation,
  type LocalOrderRecord,
  type MinTicks,
  type MultiLegOrderIntent,
  type MultiLegOrderSubmitRequest,
  type OptionAction,
  type OptionContractQuote,
  type OptionPosition,
  type OptionSide,
  type OrderExecutionType,
  type OrderFlattenRequest,
  type OrderState,
  type OrderSubmitRequest,
  type OrderWalkRequest,
  type PortfolioSummary,
  type SingleLegOrderIntent,
} from '@better-robinhood/shared';
import { AbortError, defaultClock, type Clock } from '../clock.js';
import type { SqliteLedger } from '../ledger/sqliteLedger.js';
import {
  McpSchemaMismatchError,
  McpToolError,
  type OfficialRobinhoodMcpClient,
  type OptionInstrumentInfo,
} from '../mcp/officialMcpClient.js';
import { RequestLane, type RateGovernor } from '../mcp/rateGovernor.js';
import { computeAvailableCloseQty, evaluateOrderGuards, isBrokerOrderOpen } from './guardrails.js';
import {
  evaluateCommonGuardPreamble,
  evaluateQuoteFreshnessAndCrossed,
} from './guardrailHelpers.js';
import {
  buildSmartChaseLadder,
  computeAdaptiveSmartDwellMs,
  computeLiveSmartChaseTarget,
  computeOvernightMarkCollarBound,
  computeQuoteSpreadTicks,
  formatPriceImprovementNote,
  type SmartChaseMicrostructure,
} from './smartChasePricing.js';

export {
  buildSmartChaseLadder,
  computeAdaptiveSmartDwellMs,
  computeLiveSmartChaseTarget,
  computeQuoteSpreadTicks,
  type SmartChaseMicrostructure,
};

export function isCancelAlreadyTerminalError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /already\s+(?:been\s+)?(?:filled|cancel|closed|executed|completed|terminal)|order\s+is\s+(?:already\s+)?(?:filled|cancel|closed)|no\s+longer\s+(?:open|active|working)|cannot\s+be\s+cancel|not\s+cancell?able|was\s+not\s+cancell?ed/i.test(
    msg,
  );
}

// ---------------------------------------------------------------------------
// OrderFSM
// ---------------------------------------------------------------------------

const AUTHORITATIVE_BROKER_TERMINALS: ReadonlySet<OrderState> = new Set([
  'FILLED',
  'CANCELLED',
  'REJECTED',
]);

const ALLOWED_TRANSITIONS: Record<OrderState, ReadonlySet<OrderState>> = {
  PREVIEWED: new Set(['GUARD_REJECTED', 'SUBMITTING']),
  GUARD_REJECTED: new Set(),
  SUBMITTING: new Set([
    'RECONCILING',
    'AWAITING_BROKER_APPROVAL',
    'ACCEPTED_WORKING',
    'PARTIALLY_FILLED',
    'FILLED',
    'CANCELLED',
    'REJECTED',
    'NOT_FOUND_EXPIRED',
  ]),
  RECONCILING: new Set([
    'AWAITING_BROKER_APPROVAL',
    'ACCEPTED_WORKING',
    'PARTIALLY_FILLED',
    'CANCEL_REQUESTED',
    'FILLED',
    'CANCELLED',
    'REJECTED',
    'NOT_FOUND_EXPIRED',
    'NEEDS_MANUAL_INTERVENTION',
  ]),
  AWAITING_BROKER_APPROVAL: new Set([
    'ACCEPTED_WORKING',
    'PARTIALLY_FILLED',
    'CANCEL_REQUESTED',
    'REPLACING',
    'FILLED',
    'CANCELLED',
    'REJECTED',
  ]),
  ACCEPTED_WORKING: new Set([
    'PARTIALLY_FILLED',
    'CANCEL_REQUESTED',
    'REPLACING',
    'FILLED',
    'CANCELLED',
    'REJECTED',
  ]),
  PARTIALLY_FILLED: new Set([
    'PARTIALLY_FILLED',
    'CANCEL_REQUESTED',
    'REPLACING',
    'FILLED',
    'CANCELLED',
    'REJECTED',
  ]),
  CANCEL_REQUESTED: new Set([
    'AWAITING_BROKER_APPROVAL',
    'ACCEPTED_WORKING',
    'PARTIALLY_FILLED',
    'RECONCILING',
    'FILLED',
    'CANCELLED',
    'REJECTED',
    'NEEDS_MANUAL_INTERVENTION',
  ]),
  REPLACING: new Set([
    'AWAITING_BROKER_APPROVAL',
    'ACCEPTED_WORKING',
    'PARTIALLY_FILLED',
    'CANCEL_REQUESTED',
    'RECONCILING',
    'FILLED',
    'CANCELLED',
    'REJECTED',
    'NEEDS_MANUAL_INTERVENTION',
  ]),
  FILLED: new Set(),
  CANCELLED: new Set(),
  REJECTED: new Set(),
  NOT_FOUND_EXPIRED: new Set(),
  NEEDS_MANUAL_INTERVENTION: new Set([
    'ACCEPTED_WORKING',
    'PARTIALLY_FILLED',
    'FILLED',
    'CANCELLED',
    'REJECTED',
    'NOT_FOUND_EXPIRED',
  ]),
};

export const OrderFSM = {
  canTransition(from: OrderState, to: OrderState): boolean {
    if (from === to) return true;
    // Authoritative broker terminal states are ALWAYS reachable from any non-terminal state
    if (!TERMINAL_ORDER_STATES.has(from) && AUTHORITATIVE_BROKER_TERMINALS.has(to)) {
      return true;
    }
    return ALLOWED_TRANSITIONS[from].has(to);
  },

  assertTransition(from: OrderState, to: OrderState): void {
    if (!OrderFSM.canTransition(from, to)) {
      throw new Error(`Invalid OrderFSM transition: ${from} -> ${to}`);
    }
  },

  mapBrokerOrderState(brokerOrder: BrokerOrder): OrderState {
    const raw = brokerOrder.state.trim().toLowerCase();
    if (raw === 'filled') return 'FILLED';
    if (raw === 'cancelled' || raw === 'canceled' || raw === 'voided' || raw === 'expired') {
      return 'CANCELLED';
    }
    if (raw === 'rejected' || raw === 'failed') return 'REJECTED';
    if (
      raw === 'pending_cancel' ||
      raw === 'pending_cancelled' ||
      raw === 'pending_canceled' ||
      raw === 'cancelling' ||
      raw === 'canceling'
    ) {
      return 'CANCEL_REQUESTED';
    }
    if (raw === 'pending_approval' || raw === 'awaiting_approval' || raw === 'awaiting_broker_approval') {
      return 'AWAITING_BROKER_APPROVAL';
    }
    if (raw === 'partially_filled' || brokerOrder.processedQuantity > 0) {
      return 'PARTIALLY_FILLED';
    }
    return 'ACCEPTED_WORKING';
  },
};

// ---------------------------------------------------------------------------
// Domain Errors
// ---------------------------------------------------------------------------

export class IdempotencyConflictError extends Error {
  override readonly name = 'IdempotencyConflictError';
  readonly statusCode = 409;
  readonly code = 'IDEMPOTENCY_CONFLICT';
  constructor(refId: string) {
    super(`refId ${refId} already exists with a different order payload`);
  }
}

export class GuardRejectedError extends Error {
  override readonly name = 'GuardRejectedError';
  readonly statusCode = 422;
  readonly code = 'GUARD_REJECTED';
  readonly evaluation: GuardEvaluation;
  constructor(evaluation: GuardEvaluation) {
    const firstBlock = evaluation.checks.find((c) => c.severity === 'BLOCK');
    super(firstBlock?.message ?? 'Order rejected by server-side safety guardrails');
    this.evaluation = evaluation;
  }
}

export class ExecutionError extends Error {
  override readonly name = 'ExecutionError';
  readonly statusCode: number;
  readonly code: string;
  constructor(message: string, code = 'EXECUTION_ERROR', statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

// ---------------------------------------------------------------------------
// Deterministic Hashing & Child UUIDv4 Helpers
// ---------------------------------------------------------------------------

function canonicalize(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalize);
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      const v = (val as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonicalize(v);
    }
    return out;
  }
  return val;
}

export function computeIntentPayloadHash(intent: SingleLegOrderIntent): string {
  const orderType = intent.orderType ?? 'limit';
  const normalizedIntent: SingleLegOrderIntent =
    orderType === 'smart_chase' || orderType === 'market'
      ? { ...intent, limitPriceSubCents: 0 }
      : intent;
  return createHash('sha256').update(JSON.stringify(canonicalize(normalizedIntent))).digest('hex');
}

/**
 * Generates a deterministic RFC 4122 UUIDv4-formatted child refId from seed material.
 */
export function deriveDeterministicUuidV4(seed: string): string {
  const hash = createHash('sha256').update(seed).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40; // version 4
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // variant 10
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function buildContractLabel(intent: SingleLegOrderIntent): string {
  const strike = (intent.strikeSubCents / 10_000).toFixed(intent.strikeSubCents % 10_000 === 0 ? 0 : 2);
  const cp = intent.optionType === 'call' ? 'C' : 'P';
  return `${intent.symbol.toUpperCase()} ${intent.expirationDate} $${strike}${cp}`;
}

// ---------------------------------------------------------------------------
// State Provider Interface
// ---------------------------------------------------------------------------

export interface BrokerStateProvider {
  getAccounts(): Account[];
  getActiveAccountNumber(): string | null;
  getPortfolio(accountNumber?: string): PortfolioSummary | null;
  getOptionPositions(accountNumber?: string): OptionPosition[];
  getBrokerOrders(accountNumber?: string): BrokerOrder[];
  getQuote(optionId: string): OptionContractQuote | null;
  upsertQuote(quote: OptionContractQuote): void;
  updateBrokerOrders(orders: BrokerOrder[], accountNumber?: string): void;
  updateOptionPositions(positions: OptionPosition[], accountNumber?: string): void;
  getInstrumentHint?(optionId: string): OptionInstrumentInfo | undefined;
}

export interface ToastPayload {
  id: string;
  level: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail?: string;
  tsMs: number;
}

export interface ExecutionEngineOptions {
  ledger: SqliteLedger;
  mcpClient: OfficialRobinhoodMcpClient;
  stateProvider: BrokerStateProvider;
  rateGovernor?: Pick<RateGovernor, 'beginUrgentSaga' | 'endUrgentSaga'> & {
    getAvailableTotalTokens?: () => number;
    isUrgentSagaActive?: () => boolean;
  };
  clock?: Clock;
  ignoreMarketClosed?: boolean;
  enableFastFillWatch?: boolean;
  reconcilePollDelayMs?: number;
  sagaPollDelayMs?: number;
  onOrderUpdate?: (order: LocalOrderRecord) => void;
  onToast?: (toast: ToastPayload) => void;
  onStateMutated?: (accountNumber?: string) => void;
  onOptimisticStateChanged?: () => void;
}

export interface PreviewOrderResult {
  evaluation: GuardEvaluation;
  quote: OptionContractQuote | null;
  brokerReview: Record<string, unknown> | null;
}

export interface SubmitOrderResult {
  order: LocalOrderRecord;
  evaluation: GuardEvaluation;
  idempotentReplay: boolean;
  latencyMs: number;
}

export interface SubmitMultiLegOrderResult {
  order: LocalOrderRecord;
  brokerOrder: BrokerOrder | null;
  evaluation: GuardEvaluation;
  idempotentReplay: boolean;
  latencyMs: number;
}

export interface CancelAllResult {
  cancelledIds: string[];
  failedIds: Array<{ brokerOrderId: string; error: string }>;
}

export interface WalkOrderResult {
  sagaId: string;
  aborted: boolean;
  reason?: string;
  order?: LocalOrderRecord;
}

export interface FlattenResult {
  sagaId: string;
  alreadyFlat: boolean;
  haltedForManual: boolean;
  reason?: string;
  qtyClosed: number;
  cancelledOrdersCount?: number;
  cancelledTriggersCount?: number;
  order?: LocalOrderRecord;
}

interface OrderTelemetryContext {
  rootOrderId: string;
  submitStartMs: number;
  firstAckLatencyMs: number;
  nbboMidAtSubmitSubCents: number | null;
  chaseSteps: number;
  side: OptionSide;
  executionStyle?: OrderExecutionType;
}

export class ExecutionEngine {
  private readonly ledger: SqliteLedger;
  private readonly mcpClient: OfficialRobinhoodMcpClient;
  private readonly stateProvider: BrokerStateProvider;
  private readonly rateGovernor:
    | (Pick<RateGovernor, 'beginUrgentSaga' | 'endUrgentSaga'> & {
        getAvailableTotalTokens?: () => number;
        isUrgentSagaActive?: () => boolean;
      })
    | undefined;
  private readonly clock: Clock;
  private readonly ignoreMarketClosed: boolean;
  private readonly enableFastFillWatch: boolean;
  private static readonly PATH_B_BACKOFF_MS = [60, 100, 150, 200] as const;
  private static readonly CANCEL_SETTLE_BACKOFF_MS = [250, 400, 650, 1_000, 1_500] as const;
  private static readonly FAST_FILL_WATCH_DELAYS_MS = [320, 700] as const;
  private static readonly FLATTEN_CANCEL_BACKOFF_MS = [80, 150, 280, 500, 900, 1_200] as const;
  private static readonly FLATTEN_CONVERGE_BACKOFF_MS = [80, 160, 300, 600] as const;
  private static readonly MAX_CANCEL_EPOCHS = 1_000;

  private readonly reconcilePollDelayMs: number;
  private readonly customSagaPollDelayMs: number | undefined;
  private readonly onOrderUpdate: ((order: LocalOrderRecord) => void) | undefined;
  private readonly onToast: ((toast: ToastPayload) => void) | undefined;
  private readonly onStateMutated: ((accountNumber?: string) => void) | undefined;
  private readonly onOptimisticStateChanged: (() => void) | undefined;

  private readonly cancelEpochs = new Map<string, number>();
  private globalCancelEpoch = 0;
  private readonly orderSubmitCancelEpoch = new Map<string, number>();
  private readonly orderTelemetry = new Map<string, OrderTelemetryContext>();
  private readonly activeReplaceControllers = new Map<string, Set<AbortController>>();
  private readonly activeCancelWatchers = new Map<string, AbortController>();
  private readonly activeFillWatchers = new Map<string, AbortController>();
  private readonly activeReconciles = new Set<string>();
  private readonly multiLegLegsByOrderId = new Map<string, MultiLegOrderIntent['legs']>();
  private readonly multiLegSubmitEpochs = new Map<
    string,
    { globalEpoch: number; legEpochs: Map<string, number> }
  >();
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
  private brokerRttEwmaMs = 0;

  private recordBrokerRttMs(rttMs: number): void {
    if (!Number.isFinite(rttMs) || rttMs <= 0) return;
    const clamped = Math.min(5_000, rttMs);
    this.brokerRttEwmaMs =
      this.brokerRttEwmaMs <= 0 ? clamped : this.brokerRttEwmaMs * 0.75 + clamped * 0.25;
  }

  constructor(opts: ExecutionEngineOptions) {
    this.ledger = opts.ledger;
    this.mcpClient = opts.mcpClient;
    this.stateProvider = opts.stateProvider;
    this.rateGovernor =
      opts.rateGovernor ??
      (
        opts.mcpClient as {
          getRateGovernor?: () => Pick<RateGovernor, 'beginUrgentSaga' | 'endUrgentSaga'> & {
            getAvailableTotalTokens?: () => number;
            isUrgentSagaActive?: () => boolean;
          };
        }
      ).getRateGovernor?.();
    this.clock = opts.clock ?? defaultClock;
    this.ignoreMarketClosed = opts.ignoreMarketClosed ?? false;
    this.enableFastFillWatch = opts.enableFastFillWatch ?? false;
    this.reconcilePollDelayMs = opts.reconcilePollDelayMs ?? 1_200;
    this.customSagaPollDelayMs = opts.sagaPollDelayMs;
    this.onOrderUpdate = opts.onOrderUpdate;
    this.onToast = opts.onToast;
    this.onStateMutated = opts.onStateMutated;
    this.onOptimisticStateChanged = opts.onOptimisticStateChanged;
    this.rehydrateMultiLegOrdersFromLedger();
  }

  private getSagaPollDelayMs(attempt: number): number {
    if (this.customSagaPollDelayMs !== undefined) {
      return this.customSagaPollDelayMs;
    }
    const schedule = ExecutionEngine.PATH_B_BACKOFF_MS;
    return schedule[Math.min(Math.max(0, attempt), schedule.length - 1)]!;
  }

  private getFlattenCancelPollDelayMs(attempt: number): number {
    if (this.customSagaPollDelayMs !== undefined) {
      return this.customSagaPollDelayMs;
    }
    const schedule = ExecutionEngine.FLATTEN_CANCEL_BACKOFF_MS;
    return schedule[Math.min(Math.max(0, attempt), schedule.length - 1)]!;
  }

  private getFlattenConvergePollDelayMs(attempt: number): number {
    if (this.customSagaPollDelayMs !== undefined) {
      return this.customSagaPollDelayMs;
    }
    const schedule = ExecutionEngine.FLATTEN_CONVERGE_BACKOFF_MS;
    return schedule[Math.min(Math.max(0, attempt), schedule.length - 1)]!;
  }

  private notifyOptimisticStateChanged(): void {
    try {
      this.onOptimisticStateChanged?.();
    } catch {
      // ignore listener errors
    }
  }

  private async withUrgentSaga<T>(fn: () => Promise<T>): Promise<T> {
    const gov = this.rateGovernor;
    gov?.beginUrgentSaga();
    try {
      return await fn();
    } finally {
      gov?.endUrgentSaga();
    }
  }

  private getUrgentQuoteMaxAgeMs(expirationDate?: string): number {
    if (expirationDate && computeDte(expirationDate, this.clock.now()) === 0) {
      return 750;
    }
    return 1_000;
  }

  private recordOrderTelemetry(orderId: string, ctx: OrderTelemetryContext): void {
    this.orderTelemetry.set(orderId, ctx);
    while (this.orderTelemetry.size > 500) {
      const oldest = this.orderTelemetry.keys().next().value;
      if (oldest === undefined) break;
      this.orderTelemetry.delete(oldest);
    }
  }

  private buildFillTelemetryPayload(
    localOrder: LocalOrderRecord,
    brokerOrder: BrokerOrder,
    fillNowMs: number,
    fallbackLatencyMs?: number,
  ): Record<string, unknown> {
    const ctx = this.orderTelemetry.get(localOrder.id);
    const timeToFirstAckMs = ctx?.firstAckLatencyMs ?? fallbackLatencyMs ?? null;
    const rawElapsedFillMs = ctx
      ? Math.max(0, fillNowMs - ctx.submitStartMs)
      : Math.max(0, fillNowMs - localOrder.createdAtMs);
    const timeToFillMs =
      timeToFirstAckMs !== null ? Math.max(timeToFirstAckMs, rawElapsedFillMs) : rawElapsedFillMs;
    const chaseSteps = ctx?.chaseSteps ?? 0;
    const nbboMidAtSubmitSubCents = ctx?.nbboMidAtSubmitSubCents ?? null;
    const averageFillPriceSubCents =
      brokerOrder.averageFillPriceSubCents && brokerOrder.averageFillPriceSubCents > 0
        ? brokerOrder.averageFillPriceSubCents
        : brokerOrder.limitPriceSubCents > 0
          ? brokerOrder.limitPriceSubCents
          : localOrder.limitPriceSubCents > 0
            ? localOrder.limitPriceSubCents
            : null;
    const side = ctx?.side ?? localOrder.side;
    const slippageVsMidSubCents =
      nbboMidAtSubmitSubCents !== null && averageFillPriceSubCents !== null
        ? side === 'buy'
          ? averageFillPriceSubCents - nbboMidAtSubmitSubCents
          : nbboMidAtSubmitSubCents - averageFillPriceSubCents
        : null;

    return {
      timeToFirstAckMs,
      timeToFillMs,
      chaseSteps,
      executionStyle: ctx?.executionStyle ?? localOrder.orderType,
      nbboMidAtSubmitSubCents,
      averageFillPriceSubCents,
      slippageVsMidSubCents,
    };
  }

  private upsertBrokerOrderInCache(brokerOrder: BrokerOrder, accountNumber: string): void {
    const existing = this.stateProvider.getBrokerOrders(accountNumber);
    const idx = existing.findIndex((o) => o.brokerOrderId === brokerOrder.brokerOrderId);
    const nextOrders =
      idx >= 0
        ? existing.map((o, i) => (i === idx ? brokerOrder : o))
        : [brokerOrder, ...existing];
    this.stateProvider.updateBrokerOrders(nextOrders, accountNumber);
  }

  private mergeOpenBrokerOrdersIntoCache(
    openOrders: BrokerOrder[],
    accountNumber: string,
  ): BrokerOrder[] {
    const openIds = new Set(openOrders.map((o) => o.brokerOrderId));
    const preservedTerminal = this.stateProvider
      .getBrokerOrders(accountNumber)
      .filter((o) => !openIds.has(o.brokerOrderId) && !isBrokerOrderOpen(o));
    const merged = [...openOrders, ...preservedTerminal];
    this.stateProvider.updateBrokerOrders(merged, accountNumber);
    return merged;
  }

  private extractTerminalCancelOrder(
    cancelResp: BrokerOrder | { cancelled: true; brokerOrderId: string },
    accountNumber: string,
  ): BrokerOrder | null {
    if (!('state' in cancelResp)) return null;
    const mapped = OrderFSM.mapBrokerOrderState(cancelResp);
    if (!TERMINAL_ORDER_STATES.has(mapped)) return null;
    this.upsertBrokerOrderInCache(cancelResp, accountNumber);
    this.syncBrokerOrdersToLedger([cancelResp]);
    return cancelResp;
  }

  private async fetchSingleBrokerOrder(
    brokerOrderId: string,
    accountNumber: string,
    opts?: {
      fallbackMaxPages?: number;
      syncToLedger?: boolean;
      skipListFallback?: boolean;
    },
  ): Promise<BrokerOrder | null> {
    const syncToLedger = opts?.syncToLedger ?? true;
    const singleLookup = (
      this.mcpClient as {
        getOptionOrderById?: (
          brokerOrderId: string,
          accountNumber: string,
        ) => Promise<BrokerOrder | null | undefined>;
      }
    ).getOptionOrderById;

    if (typeof singleLookup === 'function') {
      const lookupStartMs = performance.now();
      try {
        const single = await singleLookup.call(this.mcpClient, brokerOrderId, accountNumber);
        this.recordBrokerRttMs(Math.max(1, Math.round(performance.now() - lookupStartMs)));
        if (single) {
          this.upsertBrokerOrderInCache(single, accountNumber);
          if (syncToLedger) {
            this.syncBrokerOrdersToLedger([single]);
          }
          return single;
        }
      } catch {
        // Fall through to bounded getOptionOrders fallback
      }
    }

    if (opts?.skipListFallback) {
      return null;
    }

    const orders = await this.mcpClient.getOptionOrders(
      accountNumber,
      RequestLane.URGENT_TRADING,
      { maxPages: opts?.fallbackMaxPages ?? 2 },
    );
    this.stateProvider.updateBrokerOrders(orders, accountNumber);
    if (syncToLedger) {
      this.syncBrokerOrdersToLedger(orders);
    }
    return orders.find((o) => o.brokerOrderId === brokerOrderId) ?? null;
  }

  getOptionPositions(accountNumber?: string): OptionPosition[] {
    return this.stateProvider.getOptionPositions(accountNumber);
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

  private getEffectiveCancelEpoch(optionId: string): number {
    return (this.cancelEpochs.get(optionId.trim().toLowerCase()) ?? 0) + this.globalCancelEpoch;
  }

  private clearOrderSubmitEpochIfTerminal(order: LocalOrderRecord | null | undefined): void {
    if (order && TERMINAL_ORDER_STATES.has(order.state)) {
      this.orderSubmitCancelEpoch.delete(order.id);
      this.orderTelemetry.delete(order.id);
      this.multiLegLegsByOrderId.delete(order.id);
      this.multiLegSubmitEpochs.delete(order.id);
    }
  }

  private rehydrateMultiLegOrdersFromLedger(): void {
    if (typeof this.ledger?.findNonTerminalMultiLegOrders !== 'function') return;
    const rows = this.ledger.findNonTerminalMultiLegOrders();
    for (const { order, legs } of rows) {
      if (this.multiLegLegsByOrderId.has(order.id)) continue;
      const hydrated: MultiLegOrderIntent['legs'] = legs.map((l) => ({
        optionId: l.optionId,
        symbol: l.symbol ?? order.symbol ?? '',
        strikeSubCents: l.strikeSubCents ?? 0,
        expirationDate: l.expirationDate ?? '1970-01-01',
        optionType: l.optionType ?? 'call',
        action: l.action ?? order.action,
        ratioQuantity: l.ratioQuantity ?? 1,
      }));
      this.multiLegLegsByOrderId.set(order.id, hydrated);
    }
  }

  private findLockingMultiLegOrdersForOption(
    optionId: string,
    accountNumber: string,
    excludeOrderIds?: ReadonlySet<string>,
  ): LocalOrderRecord[] {
    if (this.multiLegLegsByOrderId.size === 0) return [];
    const targetLower = optionId.trim().toLowerCase();
    const matches: LocalOrderRecord[] = [];
    for (const [orderId, legs] of this.multiLegLegsByOrderId.entries()) {
      const ord = this.ledger.findOrderById(orderId);
      if (!ord || TERMINAL_ORDER_STATES.has(ord.state)) {
        this.multiLegLegsByOrderId.delete(orderId);
        continue;
      }
      if (!CONTRACT_LOCKING_STATES.has(ord.state)) continue;
      if (ord.accountNumber !== accountNumber) continue;
      if (excludeOrderIds?.has(ord.id)) continue;
      if (legs.some((l) => l.optionId.trim().toLowerCase() === targetLower)) {
        matches.push(ord);
      }
    }
    return matches;
  }

  private findNonTerminalMultiLegClosingOrdersForOption(
    optionId: string,
    accountNumber: string,
    excludeOrderIds?: ReadonlySet<string>,
  ): LocalOrderRecord[] {
    if (this.multiLegLegsByOrderId.size === 0) return [];
    const targetLower = optionId.trim().toLowerCase();
    const matches: LocalOrderRecord[] = [];
    for (const [orderId, legs] of this.multiLegLegsByOrderId.entries()) {
      const ord = this.ledger.findOrderById(orderId);
      if (!ord || TERMINAL_ORDER_STATES.has(ord.state)) {
        this.multiLegLegsByOrderId.delete(orderId);
        continue;
      }
      if (ord.accountNumber !== accountNumber) continue;
      if (excludeOrderIds?.has(ord.id)) continue;
      for (const leg of legs) {
        if (leg.optionId.trim().toLowerCase() !== targetLower) continue;
        const se = actionToSideEffect(leg.action);
        if (se.positionEffect !== 'close') continue;
        matches.push({
          ...ord,
          optionId: leg.optionId,
          side: se.side,
          positionEffect: 'close',
          quantity: ord.quantity * leg.ratioQuantity,
          filledQuantity: ord.filledQuantity * leg.ratioQuantity,
        });
      }
    }
    return matches;
  }

  private resolveMultiLegMinTicks(intent: MultiLegOrderIntent): MinTicks {
    const positions = this.stateProvider.getOptionPositions(intent.accountNumber);
    const collected: MinTicks[] = [];
    for (const leg of intent.legs) {
      const legOptLower = leg.optionId.trim().toLowerCase();
      const quote = this.stateProvider.getQuote(leg.optionId);
      const hint = this.stateProvider.getInstrumentHint?.(leg.optionId);
      const pos = positions.find(
        (p) => p.optionId.trim().toLowerCase() === legOptLower && p.accountNumber === intent.accountNumber,
      );
      const mt = quote?.minTicks ?? hint?.minTicks ?? pos?.minTicks;
      if (mt) collected.push(mt);
    }
    if (collected.length === 0) return PENNY_MIN_TICKS;
    let belowTickSubCents = collected[0]!.belowTickSubCents;
    let aboveTickSubCents = collected[0]!.aboveTickSubCents;
    let cutoffPriceSubCents = collected[0]!.cutoffPriceSubCents;
    for (let i = 1; i < collected.length; i++) {
      const mt = collected[i]!;
      belowTickSubCents = Math.max(belowTickSubCents, mt.belowTickSubCents);
      aboveTickSubCents = Math.max(aboveTickSubCents, mt.aboveTickSubCents);
      if (mt.cutoffPriceSubCents > 0) {
        cutoffPriceSubCents =
          cutoffPriceSubCents > 0
            ? Math.min(cutoffPriceSubCents, mt.cutoffPriceSubCents)
            : mt.cutoffPriceSubCents;
      }
    }
    return { belowTickSubCents, aboveTickSubCents, cutoffPriceSubCents };
  }

  abortAllActiveChases(): void {
    this.bumpCancelEpoch();
    for (const controller of this.activeCancelWatchers.values()) {
      controller.abort();
    }
    this.activeCancelWatchers.clear();
    for (const controller of this.activeFillWatchers.values()) {
      controller.abort();
    }
    this.activeFillWatchers.clear();
  }

  /**
   * Lightweight 1-RTT single-order fill settlement micro-watch for marketable orders that ACK as
   * `unconfirmed`/`queued` without a running SMART chase loop. Cuts fill-confirmation & position-unlock
   * latency from 2.5–5s down to ~700–950ms while using at most 1 token per probe (skipped when
   * RateGovernor headroom < 3 or an urgent saga is active).
   */
  private watchFastFillSettlement(
    brokerOrderId: string,
    accountNumber: string,
    optionId: string,
    startEpoch: number,
  ): void {
    if (!this.enableFastFillWatch) return;
    if (!brokerOrderId || !accountNumber || this.activeFillWatchers.has(brokerOrderId)) return;
    if (this.mcpClient.getTransportState() !== 'READY') return;
    const hasSingleLookup =
      typeof (
        this.mcpClient as {
          getOptionOrderById?: (
            id: string,
            acct: string,
          ) => Promise<BrokerOrder | null | undefined>;
        }
      ).getOptionOrderById === 'function';
    if (!hasSingleLookup) return;

    const controller = new AbortController();
    this.activeFillWatchers.set(brokerOrderId, controller);

    void (async () => {
      try {
        for (const delayMs of ExecutionEngine.FAST_FILL_WATCH_DELAYS_MS) {
          await this.clock.sleep(delayMs, controller.signal);
          if (
            controller.signal.aborted ||
            this.mcpClient.getTransportState() !== 'READY' ||
            this.getEffectiveCancelEpoch(optionId) !== startEpoch
          ) {
            return;
          }
          const local = this.ledger.findOrderByBrokerOrderId(brokerOrderId);
          if (!local || TERMINAL_ORDER_STATES.has(local.state)) {
            return;
          }
          if (this.rateGovernor?.isUrgentSagaActive?.()) {
            return;
          }
          const availTokens = this.rateGovernor?.getAvailableTotalTokens?.();
          if (availTokens !== undefined && availTokens < 3) {
            continue;
          }
          const latest = await this.fetchSingleBrokerOrder(brokerOrderId, accountNumber, {
            syncToLedger: true,
            skipListFallback: true,
          }).catch(() => null);
          if (controller.signal.aborted) return;
          if (latest && !isBrokerOrderOpen(latest)) {
            this.notifyOptimisticStateChanged();
            this.onStateMutated?.(accountNumber);
            return;
          }
        }
      } catch {
        // AbortError on shutdown/cancel; periodic poller remains authoritative fallback.
      } finally {
        if (this.activeFillWatchers.get(brokerOrderId) === controller) {
          this.activeFillWatchers.delete(brokerOrderId);
        }
      }
    })();
  }

  /**
   * Smart Protective Flatten Step 2: after submitting Step 1 at live Touch (avoiding worse-than-touch
   * slippage on liquid & wide-spread exits), checks fill status after a tight dwell (180ms RTH /
   * 900ms GTH mark-only) and, if still working, walks 1 tick through live touch so exits never hang.
   */
  private watchProtectiveFlattenEscalation(params: {
    brokerOrderId: string;
    accountNumber: string;
    optionId: string;
    contractLabel: string;
    side: OptionSide;
    expirationDate: string;
    initialLimitPriceSubCents: number;
    escalationTicks: number;
    panicFloorSubCents?: number;
    panicCeilingSubCents?: number;
    marketHours: 'regular_hours' | 'regular_curb_hours';
    isOvernightMarkOnly: boolean;
    startEpoch: number;
  }): void {
    const controller = new AbortController();
    const unregister = this.registerReplaceController(params.optionId, controller);

    void (async () => {
      try {
        const dwellMs = params.isOvernightMarkOnly ? 900 : 180;
        await this.clock.sleep(dwellMs, controller.signal);
        if (
          controller.signal.aborted ||
          this.mcpClient.getTransportState() !== 'READY' ||
          this.getEffectiveCancelEpoch(params.optionId) !== params.startEpoch
        ) {
          return;
        }
        const quoteMaxAgeMs = this.getUrgentQuoteMaxAgeMs(params.expirationDate);
        const [cur, fetchedQuote] = await Promise.all([
          this.fetchSingleBrokerOrder(params.brokerOrderId, params.accountNumber),
          this.ensureFreshQuote(
            params.optionId,
            params.accountNumber,
            quoteMaxAgeMs,
            RequestLane.URGENT_TRADING,
          ),
        ]);
        if (
          controller.signal.aborted ||
          this.getEffectiveCancelEpoch(params.optionId) !== params.startEpoch
        ) {
          return;
        }
        if (!cur || !isBrokerOrderOpen(cur)) {
          this.notifyOptimisticStateChanged();
          this.onStateMutated?.(params.accountNumber);
          return;
        }
        const liveQuote = fetchedQuote ?? this.stateProvider.getQuote(params.optionId);
        if (
          !liveQuote ||
          this.clock.now() - liveQuote.quoteAsOfMs > quoteMaxAgeMs ||
          liveQuote.overnightStaleRth ||
          (liveQuote.bidSubCents > 0 &&
            liveQuote.askSubCents > 0 &&
            liveQuote.bidSubCents > liveQuote.askSubCents)
        ) {
          return;
        }
        if (!this.ignoreMarketClosed) {
          const liveSession = getMarketSessionStatus(
            this.clock.now(),
            liveQuote.symbol,
            liveQuote.expirationDate,
            liveQuote.settleOnOpen,
          );
          if (liveSession.state === 'CLOSED') {
            return;
          }
        }
        const minFloor = Math.max(1, liveQuote.minTicks.belowTickSubCents);
        const rawAnchor =
          params.side === 'sell'
            ? liveQuote.bidSubCents > 0
              ? liveQuote.bidSubCents
              : liveQuote.markSubCents
            : liveQuote.askSubCents > 0
              ? liveQuote.askSubCents
              : liveQuote.markSubCents > 0
                ? liveQuote.markSubCents
                : liveQuote.bidSubCents;
        if (rawAnchor <= 0) return;

        let target: number = stepPriceByTicks(
          rawAnchor,
          params.side === 'sell' ? -params.escalationTicks : params.escalationTicks,
          liveQuote.minTicks,
        );
        // Protect against flash $0.01 stub bids on unfloored sell escalations and flash ask spikes on unfloored buy escalations
        const tick = getTickForPrice(params.initialLimitPriceSubCents, liveQuote.minTicks);
        if (
          params.side === 'sell' &&
          params.panicFloorSubCents === undefined &&
          params.initialLimitPriceSubCents >= 3 * tick
        ) {
          const stubFloor = Math.max(
            2 * tick,
            roundToTick(Math.round(params.initialLimitPriceSubCents * 0.5), liveQuote.minTicks, 'up'),
          );
          target = Math.max(stubFloor, target);
        }
        if (params.side === 'buy' && params.panicCeilingSubCents === undefined) {
          const flashAskCeiling = roundToTick(
            params.initialLimitPriceSubCents +
              Math.max(5 * tick, Math.round(params.initialLimitPriceSubCents * 0.15)),
            liveQuote.minTicks,
            'down',
          );
          target = Math.min(flashAskCeiling, target);
        }
        if (params.side === 'sell' && params.panicFloorSubCents !== undefined) {
          target = Math.max(params.panicFloorSubCents, target);
        }
        if (params.side === 'buy' && params.panicCeilingSubCents !== undefined) {
          target = Math.min(params.panicCeilingSubCents, target);
        }
        target = Math.max(
          minFloor,
          roundToTick(target, liveQuote.minTicks, params.side === 'sell' ? 'down' : 'up'),
        );

        const restingPx =
          cur.limitPriceSubCents > 0 ? cur.limitPriceSubCents : params.initialLimitPriceSubCents;
        const improvesFillProbability =
          params.side === 'sell' ? target < restingPx : target > restingPx;
        if (!improvesFillProbability) return;
        if (this.ledger.hasRunningSaga(params.optionId, undefined, params.accountNumber)) return;

        this.emitToast(
          'info',
          `Protective Flatten Escalating · ${params.contractLabel}`,
          `Touch unfilled — walking exit → $${formatSubCentsToBrokerPrice(target, liveQuote.minTicks)}`,
        );

        await this.walkOrder(
          {
            brokerOrderId: params.brokerOrderId,
            newLimitPriceSubCents: target,
            ackCollarOverride:
              params.panicFloorSubCents === undefined && params.panicCeilingSubCents === undefined,
          },
          {
            preFetchedQuote: liveQuote,
            marketHours: params.marketHours,
            clampToFavorablePostCancelNbbo: true,
            panicFloorSubCents: params.panicFloorSubCents,
            panicCeilingSubCents: params.panicCeilingSubCents,
          },
        );
      } catch {
        // AbortError on cancel/flatten preemption or transient broker failure; Step-1 order remains working.
      } finally {
        unregister();
      }
    })();
  }

  private watchPendingCancelSettlement(brokerOrderId: string, accountNumber: string): void {
    if (!accountNumber || this.activeCancelWatchers.has(brokerOrderId)) return;
    if (this.mcpClient.getTransportState() !== 'READY') return;

    const controller = new AbortController();
    this.activeCancelWatchers.set(brokerOrderId, controller);

    void (async () => {
      try {
        for (const delayMs of ExecutionEngine.CANCEL_SETTLE_BACKOFF_MS) {
          await this.clock.sleep(delayMs, controller.signal);
          if (controller.signal.aborted || this.mcpClient.getTransportState() !== 'READY') {
            return;
          }
          const cached = this.stateProvider
            .getBrokerOrders(accountNumber)
            .find((o) => o.brokerOrderId === brokerOrderId);
          const local = this.ledger.findOrderByBrokerOrderId(brokerOrderId);
          const brokerAlreadyTerminal = cached !== undefined && !isBrokerOrderOpen(cached);
          const localAlreadyTerminal = !local || TERMINAL_ORDER_STATES.has(local.state);
          if ((brokerAlreadyTerminal || !cached) && localAlreadyTerminal) {
            return;
          }
          const latest = await this.fetchSingleBrokerOrder(brokerOrderId, accountNumber, {
            syncToLedger: true,
            skipListFallback: false,
          }).catch(() => null);
          if (controller.signal.aborted) return;
          if (latest && !isBrokerOrderOpen(latest)) {
            this.notifyOptimisticStateChanged();
            this.onStateMutated?.(accountNumber);
            return;
          }
          if (!latest) {
            const cachedAfter = this.stateProvider
              .getBrokerOrders(accountNumber)
              .find((o) => o.brokerOrderId === brokerOrderId);
            const localAfter = this.ledger.findOrderByBrokerOrderId(brokerOrderId);
            const droppedOrTerminal =
              (!cachedAfter || !isBrokerOrderOpen(cachedAfter)) &&
              (!localAfter || TERMINAL_ORDER_STATES.has(localAfter.state));
            if (droppedOrTerminal) {
              this.notifyOptimisticStateChanged();
              this.onStateMutated?.(accountNumber);
              return;
            }
          }
        }
      } catch {
        // AbortError on shutdown or transient failure; periodic poller remains authoritative fallback.
      } finally {
        if (this.activeCancelWatchers.get(brokerOrderId) === controller) {
          this.activeCancelWatchers.delete(brokerOrderId);
        }
      }
    })();
  }

  private bumpCancelEpoch(optionId?: string): void {
    if (optionId) {
      const key = optionId.trim().toLowerCase();
      const nextEpoch = (this.cancelEpochs.get(key) ?? 0) + 1;
      this.cancelEpochs.delete(key);
      this.cancelEpochs.set(key, nextEpoch);
      if (this.cancelEpochs.size > ExecutionEngine.MAX_CANCEL_EPOCHS) {
        for (const existingKey of this.cancelEpochs.keys()) {
          if (this.cancelEpochs.size <= ExecutionEngine.MAX_CANCEL_EPOCHS) break;
          if (existingKey === key || this.activeReplaceControllers.has(existingKey)) continue;
          this.cancelEpochs.delete(existingKey);
        }
      }
      const controllers = this.activeReplaceControllers.get(key);
      if (controllers) {
        for (const ac of controllers) ac.abort();
        controllers.clear();
        this.activeReplaceControllers.delete(key);
      }
    } else {
      this.globalCancelEpoch += 1;
      for (const controllers of this.activeReplaceControllers.values()) {
        for (const ac of controllers) ac.abort();
        controllers.clear();
      }
      this.activeReplaceControllers.clear();
    }
  }

  private async pollCancelledOrderTerminal(params: {
    brokerOrderId: string;
    accountNumber: string;
    optionId: string;
    controller: AbortController;
    startEpoch: number;
    abortMessage: string;
  }): Promise<BrokerOrder | null> {
    for (let poll = 0; poll < 8; poll++) {
      if (
        params.controller.signal.aborted ||
        this.getEffectiveCancelEpoch(params.optionId) !== params.startEpoch
      ) {
        throw new AbortError(params.abortMessage);
      }
      const found = await this.fetchSingleBrokerOrder(params.brokerOrderId, params.accountNumber);
      if (!found) {
        break;
      }
      const mapped = OrderFSM.mapBrokerOrderState(found);
      if (TERMINAL_ORDER_STATES.has(mapped)) {
        return found;
      }
      await this.clock.sleep(this.getSagaPollDelayMs(poll), params.controller.signal);
    }
    return null;
  }

  private mergeFilteredPositions(
    accountNumber: string,
    targetOptionId: string,
    freshPositions: OptionPosition[],
  ): OptionPosition[] {
    const existingPositions = this.stateProvider.getOptionPositions(accountNumber);
    const targetOptionIdLower = targetOptionId.trim().toLowerCase();
    // Strictly isolate updates to `targetOptionId` ONLY so concurrent operations on sibling contracts
    // (e.g. Flatten All) can NEVER overwrite or resurrect a sibling position even when the broker
    // ignores `option_ids` and returns a full position snapshot.
    const targetPos =
      freshPositions.find(
        (p) =>
          p.optionId.trim().toLowerCase() === targetOptionIdLower &&
          p.accountNumber === accountNumber &&
          p.quantity > 0,
      ) ??
      freshPositions.find(
        (p) => p.optionId.trim().toLowerCase() === targetOptionIdLower && p.quantity > 0,
      ) ??
      null;

    const merged: OptionPosition[] = [];
    let replaced = false;
    for (const p of existingPositions) {
      if (p.optionId.trim().toLowerCase() === targetOptionIdLower) {
        if (targetPos && !replaced) {
          merged.push(targetPos);
          replaced = true;
        }
      } else {
        merged.push(p);
      }
    }
    if (targetPos && !replaced) {
      merged.push(targetPos);
    }
    return merged;
  }

  private async refreshPositionsAfterCancel(params: {
    accountNumber: string;
    optionId: string;
    positionEffect: 'open' | 'close';
    requiredAvailableQty: number;
    replacingBrokerOrderId?: string;
    controller: AbortController;
    startEpoch: number;
    abortMessage: string;
  }): Promise<void> {
    // Opening orders (BTO/STO) do not encumber existing contract inventory — skip position poll!
    if (params.positionEffect === 'open') {
      return;
    }
    const maxAttempts = 5;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (
        params.controller.signal.aborted ||
        this.getEffectiveCancelEpoch(params.optionId) !== params.startEpoch
      ) {
        throw new AbortError(params.abortMessage);
      }
      const freshPositions = await this.mcpClient.getOptionPositions(
        params.accountNumber,
        RequestLane.URGENT_TRADING,
        undefined,
        [params.optionId],
      );
      const mergedPositions = this.mergeFilteredPositions(
        params.accountNumber,
        params.optionId,
        freshPositions,
      );
      this.stateProvider.updateOptionPositions(mergedPositions, params.accountNumber);

      const targetOptLower = params.optionId.trim().toLowerCase();
      const pos = mergedPositions.find(
        (p) => p.optionId.trim().toLowerCase() === targetOptLower,
      );
      if (!pos || pos.availableQty >= params.requiredAvailableQty) {
        // Reconcile stale brokerOrders AND local SQLite rows when a sibling closing order filled
        // at the broker (reducing pos.quantity while cached brokerOrders or SQLite local orders
        // still list the sibling as workingClose). Fetch recent orders WITHOUT stateGroup:'open'
        // so filled siblings arrive as terminal `filled` and syncBrokerOrdersToLedger closes their
        // SQLite rows (avoiding sumUnmatchedLocalCloseQty double-counting).
        if (pos) {
          const closeSide = pos.positionType === 'short' ? 'buy' : 'sell';
          const cachedBrokerOrders = this.stateProvider.getBrokerOrders(params.accountNumber);
          const brokerIdsInCache = new Set(cachedBrokerOrders.map((o) => o.brokerOrderId));
          const cachedOpenCloseQty = cachedBrokerOrders.reduce((sum, o) => {
            if (!isBrokerOrderOpen(o) || o.remainingQuantity <= 0) return sum;
            if (params.replacingBrokerOrderId && o.brokerOrderId === params.replacingBrokerOrderId) {
              return sum;
            }
            const matchesContract = o.legs.some(
              (l) =>
                l.optionId.trim().toLowerCase() === targetOptLower &&
                l.side === closeSide &&
                l.positionEffect === 'close',
            );
            return matchesContract ? sum + o.remainingQuantity : sum;
          }, 0);
          const unmatchedLocalCloseQty = this.ledger
            .findNonTerminalClosingOrdersByOptionId(params.optionId, params.accountNumber)
            .reduce((sum, lo) => {
              if (lo.side !== closeSide || lo.positionEffect !== 'close') return sum;
              if (
                params.replacingBrokerOrderId &&
                lo.brokerOrderId === params.replacingBrokerOrderId
              ) {
                return sum;
              }
              if (lo.brokerOrderId && brokerIdsInCache.has(lo.brokerOrderId)) return sum;
              return sum + Math.max(0, lo.quantity - lo.filledQuantity);
            }, 0);
          if (pos.quantity - (cachedOpenCloseQty + unmatchedLocalCloseQty) < params.requiredAvailableQty) {
            const recentOrders = await this.mcpClient
              .getOptionOrders(
                params.accountNumber,
                RequestLane.URGENT_TRADING,
                { maxPages: 2 },
              )
              .catch(() => null);
            if (recentOrders) {
              this.stateProvider.updateBrokerOrders(recentOrders, params.accountNumber);
              this.syncBrokerOrdersToLedger(recentOrders);
              this.stateProvider.updateOptionPositions(mergedPositions, params.accountNumber);
            }
          }
        }
        return;
      }
      if (attempt < maxAttempts - 1) {
        await this.clock.sleep(this.getSagaPollDelayMs(attempt), params.controller.signal);
      }
    }
  }

  private registerReplaceController(optionId: string, controller: AbortController): () => void {
    const key = optionId.trim().toLowerCase();
    let set = this.activeReplaceControllers.get(key);
    if (!set) {
      set = new Set();
      this.activeReplaceControllers.set(key, set);
    }
    set.add(controller);
    return () => {
      set.delete(controller);
      if (set.size === 0 && this.activeReplaceControllers.get(key) === set) {
        this.activeReplaceControllers.delete(key);
      }
    };
  }

  private async ensureFreshQuote(
    optionId: string,
    accountNumber?: string,
    maxAgeMs?: number,
    lane: RequestLane = RequestLane.URGENT_TRADING,
    forceRefresh = false,
  ): Promise<OptionContractQuote | null> {
    const policy = this.ledger.getRiskPolicy();
    const targetOptLower = optionId.trim().toLowerCase();
    const pos = this.stateProvider
      .getOptionPositions(accountNumber)
      .find((p) => p.optionId.trim().toLowerCase() === targetOptLower);
    const canonicalId = pos?.optionId ?? optionId;
    const existing =
      this.stateProvider.getQuote(canonicalId) ??
      (canonicalId !== optionId ? this.stateProvider.getQuote(optionId) : null);
    const now = this.clock.now();
    const freshThresholdMs = maxAgeMs ?? policy.staleQuoteWarningMs;
    if (!forceRefresh && existing && now - existing.quoteAsOfMs <= freshThresholdMs) {
      return existing;
    }

    if (this.mcpClient.getTransportState() !== 'READY') {
      return forceRefresh ? null : existing;
    }

    try {
      const hints = new Map<string, OptionInstrumentInfo>();
      const cachedInst =
        this.stateProvider.getInstrumentHint?.(canonicalId) ??
        (canonicalId !== optionId ? this.stateProvider.getInstrumentHint?.(optionId) : undefined);
      if (cachedInst && cachedInst.symbol !== 'UNKNOWN') {
        hints.set(canonicalId, cachedInst);
      } else {
        if (pos && pos.symbol !== 'UNKNOWN') {
          hints.set(canonicalId, {
            optionId: pos.optionId,
            chainId: pos.chainId,
            symbol: pos.symbol,
            expirationDate: pos.expirationDate,
            strikeSubCents: pos.strikeSubCents,
            optionType: pos.optionType,
            multiplier: pos.multiplier,
            minTicks: pos.minTicks,
            tradable: pos.tradable,
            state: 'active',
            ...(pos.settleOnOpen !== undefined ? { settleOnOpen: pos.settleOnOpen } : {}),
          });
        } else if (existing && existing.symbol !== 'UNKNOWN') {
          hints.set(canonicalId, {
            optionId: existing.optionId,
            chainId: existing.chainId,
            symbol: existing.symbol,
            expirationDate: existing.expirationDate,
            strikeSubCents: existing.strikeSubCents,
            optionType: existing.optionType,
            multiplier: existing.multiplier,
            minTicks: existing.minTicks,
            tradable: true,
            state: 'active',
            ...(existing.settleOnOpen !== undefined ? { settleOnOpen: existing.settleOnOpen } : {}),
          });
        }
      }
      const fetched = await this.mcpClient.getOptionQuotes(
        [canonicalId],
        lane,
        hints.size > 0 ? hints : undefined,
      );
      let fresh = fetched.get(canonicalId) ?? fetched.get(optionId) ?? null;
      if (!fresh) {
        for (const q of fetched.values()) {
          if (q.optionId.trim().toLowerCase() === targetOptLower) {
            fresh = q;
            break;
          }
        }
      }
      if (fresh) {
        this.stateProvider.upsertQuote(fresh);
        return this.stateProvider.getQuote(fresh.optionId) ?? fresh;
      }
      if (forceRefresh) {
        return null;
      }
    } catch {
      if (forceRefresh) {
        return null;
      }
      // Fall back to existing quote so guardrails properly report stale/frozen
    }
    return (
      this.stateProvider.getQuote(canonicalId) ??
      (canonicalId !== optionId ? this.stateProvider.getQuote(optionId) : null)
    );
  }

  private buildGuardEvaluation(
    intent: SingleLegOrderIntent,
    quote: OptionContractQuote | null,
    excludeOrderIds?: ReadonlySet<string>,
    extra?: { replacingCloseQty?: number; replacingBrokerOrderId?: string; nowMs?: number },
  ): GuardEvaluation {
    const policy = this.ledger.getRiskPolicy();
    const nowMs = extra?.nowMs ?? this.clock.now();
    const account =
      this.stateProvider.getAccounts().find((a) => a.accountNumber === intent.accountNumber) ?? null;
    const rawPortfolio = this.stateProvider.getPortfolio(intent.accountNumber);
    const portfolio =
      rawPortfolio && rawPortfolio.accountNumber === intent.accountNumber ? rawPortfolio : null;
    const intentOptLower = intent.optionId.trim().toLowerCase();
    const position =
      this.stateProvider
        .getOptionPositions(intent.accountNumber)
        .find(
          (p) =>
            p.optionId.trim().toLowerCase() === intentOptLower &&
            p.accountNumber === intent.accountNumber,
        ) ??
      null;
    const brokerOrders = this.stateProvider.getBrokerOrders(intent.accountNumber);
    const lockingLocalOrdersRaw = this.ledger.findLockingOrdersByOptionId(
      intent.optionId,
      excludeOrderIds,
      intent.accountNumber,
    );
    const lockingMultiLegOrders = this.findLockingMultiLegOrdersForOption(
      intent.optionId,
      intent.accountNumber,
      excludeOrderIds,
    );
    const seenLockIds = new Set(lockingLocalOrdersRaw.map((o) => o.id));
    const remapLockingRow = (o: LocalOrderRecord): LocalOrderRecord =>
      this.multiLegLegsByOrderId.has(o.id) || o.optionId.trim().toLowerCase() !== intentOptLower
        ? { ...o, optionId: intent.optionId, positionEffect: 'open' }
        : o;
    const lockingLocalOrders: LocalOrderRecord[] = [
      ...lockingLocalOrdersRaw.map(remapLockingRow),
      ...lockingMultiLegOrders
        .filter((o) => !seenLockIds.has(o.id))
        .map((o) => ({ ...o, optionId: intent.optionId, positionEffect: 'open' as const })),
    ];
    const localClosingOrdersRaw = this.ledger.findNonTerminalClosingOrdersByOptionId(
      intent.optionId,
      intent.accountNumber,
      excludeOrderIds,
    );
    const multiLegClosingOrders = this.findNonTerminalMultiLegClosingOrdersForOption(
      intent.optionId,
      intent.accountNumber,
      excludeOrderIds,
    );
    const multiLegCloseIds = new Set(multiLegClosingOrders.map((o) => o.id));
    const localClosingOrders: LocalOrderRecord[] = [
      ...multiLegClosingOrders,
      ...localClosingOrdersRaw.filter((o) => !multiLegCloseIds.has(o.id)),
    ];

    return evaluateOrderGuards({
      intent,
      policy,
      transportState: this.mcpClient.getTransportState(),
      account,
      portfolio,
      quote,
      position,
      brokerOrders,
      lockingLocalOrders,
      localClosingOrders,
      replacingCloseQty: extra?.replacingCloseQty,
      replacingBrokerOrderId: extra?.replacingBrokerOrderId,
      dailyOpenNotionalUsedCents: 0,
      nowMs,
      ignoreMarketClosed: this.ignoreMarketClosed,
    });
  }

  /**
   * Synchronously applies an optimistic optionPositions delta after placeOptionOrder ACK
   * (`mode: 'submit'`) or native replace_option_order immediate fill (`mode: 'replace'`).
   * Keeps working-close accounting accurate for submit vs replace while sharing position synthesis
   * and open/close updates in one owner.
   */
  private applyOptimisticPositionDelta(params: {
    mode: 'submit' | 'replace';
    accountNumber: string;
    optionId: string;
    symbol: string;
    strikeSubCents: number;
    expirationDate: string;
    optionType: 'call' | 'put';
    side: OptionSide;
    positionEffect: 'open' | 'close';
    filledDelta: number;
    workingDelta: number;
    brokerOrder: BrokerOrder;
    fallbackLimitPriceSubCents: number;
    quote?: OptionContractQuote | null;
  }): void {
    const {
      mode,
      accountNumber,
      optionId,
      symbol,
      strikeSubCents,
      expirationDate,
      optionType,
      side,
      positionEffect,
      filledDelta,
      workingDelta,
      brokerOrder,
      fallbackLimitPriceSubCents,
      quote,
    } = params;
    if (mode === 'replace' && filledDelta <= 0) return;

    const existingPositions = this.stateProvider.getOptionPositions(accountNumber);
    const targetOptLower = optionId.trim().toLowerCase();
    const posIdx = existingPositions.findIndex(
      (p) => p.optionId.trim().toLowerCase() === targetOptLower && p.accountNumber === accountNumber,
    );

    if (posIdx < 0) {
      if (positionEffect === 'open' && filledDelta > 0) {
        const resolvedQuote = quote ?? this.stateProvider.getQuote(optionId);
        const instHint = this.stateProvider.getInstrumentHint?.(optionId);
        const nowMs = this.clock.now();
        const fillPriceSubCents = Math.max(
          0,
          brokerOrder.isMultiLeg
            ? fallbackLimitPriceSubCents
            : brokerOrder.averageFillPriceSubCents && brokerOrder.averageFillPriceSubCents > 0
              ? brokerOrder.averageFillPriceSubCents
              : brokerOrder.limitPriceSubCents > 0
                ? brokerOrder.limitPriceSubCents
                : fallbackLimitPriceSubCents,
        );
        const multiplier = resolvedQuote?.multiplier ?? instHint?.multiplier ?? 100;
        const minTicks = resolvedQuote?.minTicks ?? instHint?.minTicks ?? PENNY_MIN_TICKS;
        const bidSubCents = Math.max(0, resolvedQuote?.bidSubCents ?? fillPriceSubCents);
        const askSubCents = Math.max(0, resolvedQuote?.askSubCents ?? fillPriceSubCents);
        const markSubCents = Math.max(0, resolvedQuote?.markSubCents ?? fillPriceSubCents);
        const lastTradeSubCents = Math.max(0, resolvedQuote?.lastTradeSubCents ?? fillPriceSubCents);
        const priorCloseSubCents = Math.max(0, resolvedQuote?.priorCloseSubCents ?? fillPriceSubCents);
        const positionType: 'long' | 'short' = side === 'buy' ? 'long' : 'short';
        const grossMv = Math.round((markSubCents * filledDelta * multiplier) / 100);
        const marketValueCents = positionType === 'long' ? grossMv : -grossMv;
        const costTotal = Math.round((fillPriceSubCents * filledDelta * multiplier) / 100);
        const unrealizedPnlCents =
          positionType === 'long' ? grossMv - costTotal : costTotal - grossMv;
        const unrealizedPnlPct =
          costTotal > 0 ? Number(((unrealizedPnlCents / costTotal) * 100).toFixed(2)) : 0;
        const settleOnOpen = resolvedQuote?.settleOnOpen ?? instHint?.settleOnOpen;
        const synthesizedPos: OptionPosition = {
          optionId,
          chainId: resolvedQuote?.chainId || instHint?.chainId || 'unknown',
          accountNumber,
          symbol: symbol.toUpperCase(),
          strikeSubCents,
          expirationDate,
          ...(settleOnOpen !== undefined ? { settleOnOpen } : {}),
          optionType,
          positionType,
          quantity: filledDelta,
          availableQty: filledDelta,
          workingCloseQty: 0,
          collateralHeldQty: 0,
          pendingExerciseQty: 0,
          averageCostPerShareSubCents: fillPriceSubCents,
          multiplier,
          minTicks,
          bidSubCents,
          askSubCents,
          markSubCents,
          lastTradeSubCents,
          priorCloseSubCents,
          delta: resolvedQuote?.delta ?? null,
          gamma: resolvedQuote?.gamma ?? null,
          theta: resolvedQuote?.theta ?? null,
          vega: resolvedQuote?.vega ?? null,
          impliedVolatility: resolvedQuote?.impliedVolatility ?? null,
          openInterest: resolvedQuote?.openInterest ?? null,
          volume: resolvedQuote?.volume ?? null,
          unrealizedPnlCents,
          unrealizedPnlPct,
          marketValueCents,
          quoteAsOfMs: resolvedQuote?.quoteAsOfMs ?? nowMs,
          dte: computeDte(expirationDate, nowMs),
          tradable: instHint?.tradable ?? true,
        };
        this.stateProvider.updateOptionPositions([synthesizedPos, ...existingPositions], accountNumber);
      }
      return;
    }

    const pos = existingPositions[posIdx]!;

    if (positionEffect === 'close') {
      const nextQty = Math.max(0, pos.quantity - filledDelta);
      if (nextQty <= 0) {
        this.stateProvider.updateOptionPositions(
          existingPositions.filter((_, i) => i !== posIdx),
          accountNumber,
        );
      } else {
        const nextWorkingCloseQty =
          mode === 'submit'
            ? pos.workingCloseQty + workingDelta
            : Math.max(0, pos.workingCloseQty - filledDelta);
        const maxUnencumbered = Math.max(
          0,
          nextQty - nextWorkingCloseQty - pos.collateralHeldQty - pos.pendingExerciseQty,
        );
        const nextAvailableQty =
          mode === 'submit'
            ? Math.max(0, Math.min(pos.availableQty - filledDelta - workingDelta, maxUnencumbered))
            : Math.max(0, Math.min(pos.availableQty, maxUnencumbered));
        const updatedPos: OptionPosition = {
          ...pos,
          quantity: nextQty,
          workingCloseQty: nextWorkingCloseQty,
          availableQty: nextAvailableQty,
        };
        this.stateProvider.updateOptionPositions(
          existingPositions.map((p, i) => (i === posIdx ? updatedPos : p)),
          accountNumber,
        );
      }
      return;
    }

    if (filledDelta > 0) {
      const matchesDirection =
        (side === 'buy' && pos.positionType === 'long') ||
        (side === 'sell' && pos.positionType === 'short');
      if (matchesDirection) {
        const updatedPos: OptionPosition = {
          ...pos,
          quantity: pos.quantity + filledDelta,
          availableQty: pos.availableQty + filledDelta,
        };
        this.stateProvider.updateOptionPositions(
          existingPositions.map((p, i) => (i === posIdx ? updatedPos : p)),
          accountNumber,
        );
      }
    }
  }

  /**
   * Synchronously updates in-memory brokerOrders & optionPositions right after placeOptionOrder ACK
   * so rapid consecutive clicks cannot over-close or double-submit within the async refresh window.
   */
  private applyOptimisticPostSubmitCache(
    intent: SingleLegOrderIntent,
    brokerOrder: BrokerOrder,
    quote?: OptionContractQuote | null,
  ): void {
    this.upsertBrokerOrderInCache(brokerOrder, intent.accountNumber);

    const { side, positionEffect } = actionToSideEffect(intent.action);
    const rawMappedState = OrderFSM.mapBrokerOrderState(brokerOrder);
    const filledDelta = Math.max(
      0,
      rawMappedState === 'FILLED'
        ? Math.max(brokerOrder.processedQuantity, brokerOrder.quantity)
        : brokerOrder.processedQuantity,
    );
    const workingDelta = isBrokerOrderOpen(brokerOrder) ? Math.max(0, brokerOrder.remainingQuantity) : 0;

    this.applyOptimisticPositionDelta({
      mode: 'submit',
      accountNumber: intent.accountNumber,
      optionId: intent.optionId,
      symbol: intent.symbol,
      strikeSubCents: intent.strikeSubCents,
      expirationDate: intent.expirationDate,
      optionType: intent.optionType,
      side,
      positionEffect,
      filledDelta,
      workingDelta,
      brokerOrder,
      fallbackLimitPriceSubCents: intent.limitPriceSubCents,
      quote,
    });
  }

  /**
   * Synchronously applies an optimistic optionPositions delta when a native replace_option_order
   * returns an immediate fill delta (`filledDelta > 0`), matching `applyOptimisticPostSubmitCache`
   * semantics for closing vs opening fills before broadcasting optimistic state.
   */
  private applyOptimisticReplaceFillPosition(params: {
    accountNumber: string;
    optionId: string;
    symbol: string;
    strikeSubCents: number;
    expirationDate: string;
    optionType: 'call' | 'put';
    side: OptionSide;
    positionEffect: 'open' | 'close';
    filledDelta: number;
    brokerOrder: BrokerOrder;
    fallbackLimitPriceSubCents: number;
    quote?: OptionContractQuote | null;
  }): void {
    this.applyOptimisticPositionDelta({
      ...params,
      mode: 'replace',
      workingDelta: 0,
    });
  }

  private quoteAuditSnapshot(quote: OptionContractQuote | null): Record<string, unknown> | null {
    if (!quote) return null;
    return {
      optionId: quote.optionId,
      bidSubCents: quote.bidSubCents,
      askSubCents: quote.askSubCents,
      markSubCents: quote.markSubCents,
      bidSize: quote.bidSize ?? null,
      askSize: quote.askSize ?? null,
      highFillRateBuySubCents: quote.highFillRateBuySubCents ?? null,
      highFillRateSellSubCents: quote.highFillRateSellSubCents ?? null,
      overnightMarkOnly: Boolean(quote.overnightMarkOnly),
      quoteAsOfMs: quote.quoteAsOfMs,
      minTicks: quote.minTicks,
      multiplier: quote.multiplier,
    };
  }

  // -------------------------------------------------------------------------
  // Preview Order
  // -------------------------------------------------------------------------

  async previewOrder(intent: SingleLegOrderIntent): Promise<PreviewOrderResult> {
    const quote = await this.ensureFreshQuote(
      intent.optionId,
      intent.accountNumber,
      undefined,
      RequestLane.INTERACTIVE,
    );
    const evaluation = this.buildGuardEvaluation(intent, quote);

    let brokerReview: Record<string, unknown> | null = null;
    if (
      evaluation.allowed &&
      !intent.skipBrokerReview &&
      this.mcpClient.getCapabilities()?.hasReviewOptionOrder
    ) {
      const { side, positionEffect } = actionToSideEffect(intent.action);
      const previewRouting = resolveOptionSessionRouting({
        nowMs: this.clock.now(),
        symbol: intent.symbol,
        expirationDate: intent.expirationDate,
        settleOnOpen: quote?.settleOnOpen,
        ignoreMarketClosed: this.ignoreMarketClosed,
      });
      const effectiveMarketHours: 'regular_hours' | 'regular_curb_hours' =
        previewRouting.isExtendedOrAllHours ? 'regular_curb_hours' : intent.marketHours;
      const previewOrderType = intent.orderType ?? 'limit';
      try {
        brokerReview = await this.mcpClient.reviewOptionOrder({
          accountNumber: intent.accountNumber,
          refId: randomUUID(),
          optionId: intent.optionId,
          symbol: intent.symbol,
          side,
          positionEffect,
          quantity: intent.quantity,
          limitPriceDecimal: formatSubCentsToBrokerPrice(intent.limitPriceSubCents, quote?.minTicks),
          direction: side === 'buy' ? 'debit' : 'credit',
          timeInForce: intent.timeInForce,
          marketHours: previewOrderType === 'market' ? 'regular_hours' : effectiveMarketHours,
        });
      } catch {
        // Non-fatal in preview; local guards remain authoritative
      }
    }

    return { evaluation, quote, brokerReview };
  }

  // -------------------------------------------------------------------------
  // Write-Ahead Idempotent Order Submission
  // -------------------------------------------------------------------------

  async submitOrder(
    rawReq: OrderSubmitRequest,
    internalOpts?: {
      parentOrderId?: string | null;
      sagaId?: string | null;
      excludeLockOrderIds?: ReadonlySet<string>;
      expectedCancelEpoch?: number;
      suppressStateMutated?: boolean;
      preFetchedQuote?: OptionContractQuote | null;
      telemetryCtx?: OrderTelemetryContext;
      skipFastFillWatch?: boolean;
      replacingBrokerOrderId?: string;
      replacingCloseQty?: number;
    },
  ): Promise<SubmitOrderResult> {
    if (this.isStartupReconciling()) {
      throw new ExecutionError(
        'Startup reconciliation in progress; trading temporarily locked until complete',
        'STARTUP_RECONCILING',
        503,
      );
    }

    if (this.mcpClient.getTransportState() === 'SCHEMA_MISMATCH') {
      throw new McpSchemaMismatchError(
        this.mcpClient.getTransportMessage() ?? 'Trading locked due to MCP schema mismatch',
      );
    }

    const req = OrderSubmitRequestSchema.parse(rawReq);
    const { intent, refId } = req;
    const payloadHash = computeIntentPayloadHash(intent);
    const correlationId = randomUUID();
    const entryCancelEpoch =
      internalOpts?.expectedCancelEpoch ?? this.getEffectiveCancelEpoch(intent.optionId);
    const reqOrderType = intent.orderType ?? 'limit';
    const quoteMaxAgeMs =
      reqOrderType === 'smart_chase' || reqOrderType === 'market'
        ? this.getUrgentQuoteMaxAgeMs(intent.expirationDate)
        : undefined;

    // Pre-submit Lane 0 fresh quote check if stale/missing (reuses caller's freshly fetched quote when valid)
    const preQuote = internalOpts?.preFetchedQuote ?? null;
    const effectiveThresholdMs = quoteMaxAgeMs ?? this.ledger.getRiskPolicy().staleQuoteWarningMs;
    const quote =
      preQuote && this.clock.now() - preQuote.quoteAsOfMs <= effectiveThresholdMs
        ? preQuote
        : await this.ensureFreshQuote(
            intent.optionId,
            intent.accountNumber,
            quoteMaxAgeMs,
            RequestLane.URGENT_TRADING,
          );

    type TxOutcome =
      | { kind: 'replay'; order: LocalOrderRecord; evaluation: GuardEvaluation }
      | {
          kind: 'created';
          order: LocalOrderRecord;
          evaluation: GuardEvaluation;
          submitCancelEpoch: number;
          isExtendedCurb: boolean;
          isAllHoursQueued: boolean;
          isExtendedOrAllHours: boolean;
          submittedMarketHours: 'regular_hours' | 'regular_curb_hours';
          submittedTimeInForce: 'gfd' | 'gtc';
        };

    // Atomic write-ahead idempotency + guardrails + contract lock inside BEGIN IMMEDIATE
    const txOutcome: TxOutcome = this.ledger.runImmediateTransaction(() => {
      const txNow = this.clock.now();
      const existing = this.ledger.findOrderByRefId(refId);
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          this.ledger.appendAuditEvent({
            tsMs: txNow,
            eventType: 'ORDER_IDEMPOTENCY_CONFLICT',
            correlationId,
            refId,
            orderId: existing.id,
            payload: { optionId: intent.optionId, existingHash: existing.payloadHash, incomingHash: payloadHash },
          });
          throw new IdempotencyConflictError(refId);
        }
        return {
          kind: 'replay',
          order: existing,
          evaluation: this.buildGuardEvaluation(intent, quote, new Set([existing.id]), {
            nowMs: txNow,
          }),
        };
      }

      if (this.getEffectiveCancelEpoch(intent.optionId) !== entryCancelEpoch) {
        throw new AbortError('Order cancelled while fetching quote');
      }

      if (
        this.ledger.hasRunningSaga(
          intent.optionId,
          internalOpts?.sagaId ?? undefined,
          intent.accountNumber,
        )
      ) {
        throw new ExecutionError(
          `Contract ${intent.optionId} is locked by an active saga`,
          'CONTRACT_LOCKED',
          409,
        );
      }

      const evaluation = this.buildGuardEvaluation(intent, quote, internalOpts?.excludeLockOrderIds, {
        nowMs: txNow,
        replacingBrokerOrderId: internalOpts?.replacingBrokerOrderId,
        replacingCloseQty: internalOpts?.replacingCloseQty,
      });
      if (!evaluation.allowed) {
        this.ledger.appendAuditEvent({
          tsMs: txNow,
          eventType: 'ORDER_GUARD_REJECTED',
          correlationId,
          refId,
          orderId: null,
          payload: {
            intent,
            checks: evaluation.checks,
            quoteSnapshot: this.quoteAuditSnapshot(quote),
          },
        });
        throw new GuardRejectedError(evaluation);
      }

      const { side, positionEffect } = actionToSideEffect(intent.action);
      const orderType = intent.orderType ?? 'limit';
      const now = txNow;
      const submitRouting = resolveOptionSessionRouting({
        nowMs: txNow,
        symbol: intent.symbol,
        expirationDate: intent.expirationDate,
        settleOnOpen: quote?.settleOnOpen,
        ignoreMarketClosed: this.ignoreMarketClosed,
      });
      const isExtendedCurb = submitRouting.isLiveGth;
      const isAllHoursQueued = submitRouting.isAllHoursQueued;
      const isExtendedOrAllHours = submitRouting.isExtendedOrAllHours;
      const effectiveMarketHours: 'regular_hours' | 'regular_curb_hours' = isExtendedOrAllHours
        ? 'regular_curb_hours'
        : intent.marketHours;
      const submittedMarketHours: 'regular_hours' | 'regular_curb_hours' =
        reqOrderType === 'market' ? 'regular_hours' : effectiveMarketHours;
      const submittedTimeInForce: 'gfd' | 'gtc' =
        reqOrderType === 'market' ? 'gfd' : intent.timeInForce;

      // Determine exact initial price for limit, market (reference NBBO), or smart_chase (MID start)
      let initialPriceSubCents = intent.limitPriceSubCents;
      if (orderType === 'market' && quote) {
        initialPriceSubCents =
          side === 'buy'
            ? (quote.askSubCents || quote.markSubCents || intent.limitPriceSubCents)
            : (quote.bidSubCents || quote.markSubCents || intent.limitPriceSubCents);
      } else if (orderType === 'smart_chase') {
        const ladder = quote
          ? buildSmartChaseLadder(
              side,
              quote.bidSubCents,
              quote.askSubCents,
              quote.minTicks,
              intent.smartMaxSteps ?? 3,
              {
                highFillRateBuySubCents: quote.highFillRateBuySubCents,
                highFillRateSellSubCents: quote.highFillRateSellSubCents,
                bidSize: quote.bidSize,
                askSize: quote.askSize,
                positionEffect,
                smartFastPace: intent.smartFastPace,
                overnightMarkOnly: quote.overnightMarkOnly,
                markSubCents: quote.markSubCents,
              },
            )
          : [];
        if (!ladder[0] || ladder[0] <= 0) {
          throw new ExecutionError(
            'SMART Auto-Walk requires a valid live NBBO quote',
            'SMART_CHASE_NO_VALID_QUOTE',
            422,
          );
        }
        initialPriceSubCents = ladder[0];
      }

      const newOrder: LocalOrderRecord = {
        id: randomUUID(),
        refId,
        payloadHash,
        brokerOrderId: null,
        parentOrderId: internalOpts?.parentOrderId ?? null,
        sagaId: internalOpts?.sagaId ?? null,
        accountNumber: intent.accountNumber,
        assetClass: 'option',
        symbol: intent.symbol,
        optionId: intent.optionId,
        contractLabel: buildContractLabel(intent),
        action: intent.action,
        orderType,
        side,
        positionEffect,
        quantity: intent.quantity,
        filledQuantity: 0,
        limitPriceSubCents: initialPriceSubCents,
        marketHours: submittedMarketHours,
        multiplier: quote?.multiplier ?? 100,
        state: 'SUBMITTING',
        rejectReason: null,
        createdAtMs: now,
        updatedAtMs: now,
      };

      const openingExposureCents =
        positionEffect === 'open'
          ? Math.max(evaluation.estimatedNotionalCents, evaluation.estimatedCollateralCents)
          : 0;

      this.ledger.insertOrder(newOrder, { orderType, openingExposureCents });
      this.ledger.appendAuditEvent({
        tsMs: now,
        eventType: 'ORDER_SUBMITTING',
        correlationId,
        refId,
        orderId: newOrder.id,
        payload: {
          action: intent.action,
          orderType,
          optionId: intent.optionId,
          contractLabel: newOrder.contractLabel,
          quantity: intent.quantity,
          limitPriceSubCents: initialPriceSubCents,
          marketHours: submittedMarketHours,
          timeInForce: submittedTimeInForce,
          estimatedNotionalCents: evaluation.estimatedNotionalCents,
          estimatedCollateralCents: evaluation.estimatedCollateralCents,
          quoteSnapshot: this.quoteAuditSnapshot(quote),
        },
      });

      return {
        kind: 'created',
        order: newOrder,
        evaluation,
        submitCancelEpoch: entryCancelEpoch,
        isExtendedCurb,
        isAllHoursQueued,
        isExtendedOrAllHours,
        submittedMarketHours,
        submittedTimeInForce,
      };
    });

    if (txOutcome.kind === 'replay') {
      return {
        order: txOutcome.order,
        evaluation: txOutcome.evaluation,
        idempotentReplay: true,
        latencyMs: 0,
      };
    }

    const {
      isExtendedCurb,
      isAllHoursQueued,
      isExtendedOrAllHours,
      submittedMarketHours,
      submittedTimeInForce,
    } = txOutcome;
    const localOrder = txOutcome.order;
    this.orderSubmitCancelEpoch.set(localOrder.id, entryCancelEpoch);
    const orderType = intent.orderType ?? 'limit';
    const brokerOrderType: 'limit' | 'market' = orderType === 'market' ? 'market' : 'limit';
    this.onOrderUpdate?.(localOrder);

    // Invoke broker place_option_order ONCE — NEVER retry on timeout/5xx/network error!
    const { side, positionEffect } = actionToSideEffect(intent.action);
    const submitStartMs = performance.now();
    try {
      const brokerOrder = await this.mcpClient.placeOptionOrder({
        accountNumber: intent.accountNumber,
        refId,
        optionId: intent.optionId,
        symbol: intent.symbol,
        side,
        positionEffect,
        orderType: brokerOrderType,
        quantity: intent.quantity,
        limitPriceDecimal:
          brokerOrderType === 'limit'
            ? formatSubCentsToBrokerPrice(localOrder.limitPriceSubCents, quote?.minTicks)
            : undefined,
        direction: side === 'buy' ? 'debit' : 'credit',
        timeInForce: submittedTimeInForce,
        marketHours: submittedMarketHours,
        skipBrokerReview: intent.skipBrokerReview,
      });
      const latencyMs = Math.max(1, Math.round(performance.now() - submitStartMs));
      this.recordBrokerRttMs(latencyMs);

      const nextState = OrderFSM.mapBrokerOrderState(brokerOrder);
      OrderFSM.assertTransition(localOrder.state, nextState);
      const now = this.clock.now();
      const recordedPrice =
        brokerOrder.limitPriceSubCents > 0 ? brokerOrder.limitPriceSubCents : localOrder.limitPriceSubCents;
      const nbboMidAtSubmitSubCents =
        quote && quote.bidSubCents > 0 && quote.askSubCents > 0
          ? Math.round((quote.bidSubCents + quote.askSubCents) / 2)
          : quote && quote.markSubCents > 0
            ? quote.markSubCents
            : null;
      const telemetryCtx: OrderTelemetryContext = internalOpts?.telemetryCtx
        ? { ...internalOpts.telemetryCtx }
        : {
            rootOrderId: localOrder.id,
            submitStartMs: localOrder.createdAtMs,
            firstAckLatencyMs: latencyMs,
            nbboMidAtSubmitSubCents,
            chaseSteps: 0,
            side,
            executionStyle: orderType,
          };
      this.recordOrderTelemetry(localOrder.id, telemetryCtx);

      const fillTelemetry =
        nextState === 'FILLED'
          ? this.buildFillTelemetryPayload(localOrder, brokerOrder, now, latencyMs)
          : {};

      let updated = this.ledger.updateOrderWithAudit(
        localOrder.id,
        {
          brokerOrderId: brokerOrder.brokerOrderId,
          limitPriceSubCents: recordedPrice,
          state: nextState,
          filledQuantity: brokerOrder.processedQuantity,
          rejectReason: brokerOrder.rejectReason ?? null,
          updatedAtMs: now,
        },
        {
          tsMs: now,
          eventType: `ORDER_${nextState}`,
          correlationId,
          refId,
          orderId: localOrder.id,
          payload: {
            brokerOrderId: brokerOrder.brokerOrderId,
            orderType,
            brokerState: brokerOrder.state,
            filledQuantity: brokerOrder.processedQuantity,
            priceSubCents: recordedPrice,
            rejectReason: brokerOrder.rejectReason ?? null,
            latencyMs,
            ...fillTelemetry,
          },
        },
      ).order!;

      // Synchronously update local broker cache BEFORE returning so rapid double-clicks see updated availableQty!
      this.applyOptimisticPostSubmitCache(intent, brokerOrder, quote);

      this.onOrderUpdate?.(updated);
      this.notifyOptimisticStateChanged();

      // Kill-switch race protection: if Cancel/Cancel-All bumped cancelEpoch while quote fetch or
      // placeOptionOrder was in flight, immediately best-effort cancel the newly ACKed open order and skip SMART chase!
      const preemptedByCancel =
        this.getEffectiveCancelEpoch(intent.optionId) !== entryCancelEpoch;
      const preemptBrokerOrderId = updated.brokerOrderId;
      if (preemptedByCancel && preemptBrokerOrderId && isBrokerOrderOpen(brokerOrder)) {
        try {
          if (OrderFSM.canTransition(updated.state, 'CANCEL_REQUESTED')) {
            const cancelling = this.ledger.updateOrder(updated.id, {
              state: 'CANCEL_REQUESTED',
              updatedAtMs: this.clock.now(),
            });
            if (cancelling) {
              updated = cancelling;
              this.onOrderUpdate?.(updated);
            }
          }
          const cancelResp = await this.mcpClient.cancelOptionOrder(
            preemptBrokerOrderId,
            intent.accountNumber,
          );
          let cancelSettledTerminal = false;
          if ('state' in cancelResp) {
            this.upsertBrokerOrderInCache(cancelResp, intent.accountNumber);
            const postCancelState = OrderFSM.mapBrokerOrderState(cancelResp);
            if (TERMINAL_ORDER_STATES.has(postCancelState)) {
              cancelSettledTerminal = true;
              if (
                !TERMINAL_ORDER_STATES.has(updated.state) &&
                OrderFSM.canTransition(updated.state, postCancelState)
              ) {
                const postCancel = this.ledger.updateOrder(updated.id, {
                  state: postCancelState,
                  filledQuantity: Math.max(updated.filledQuantity, cancelResp.processedQuantity),
                  updatedAtMs: this.clock.now(),
                });
                if (postCancel) {
                  updated = postCancel;
                  this.onOrderUpdate?.(updated);
                }
              }
            }
          }
          if (!cancelSettledTerminal) {
            this.watchPendingCancelSettlement(preemptBrokerOrderId, intent.accountNumber);
          }
        } catch (cancelErr) {
          const msg = cancelErr instanceof Error ? cancelErr.message : String(cancelErr);
          const recovered = await this.recoverOrderAfterFailedCancelOrReplace(
            updated.id,
            preemptBrokerOrderId,
            intent.accountNumber,
            `Preemption cancel failed: ${msg}`,
          );
          if (recovered) {
            updated = recovered;
          }
        }
        this.notifyOptimisticStateChanged();
      }
      this.clearOrderSubmitEpochIfTerminal(updated);

      const modePrefix = orderType === 'market' ? 'MKT ' : orderType === 'smart_chase' ? 'SMART ' : '';
      const rawNbboTouch = quote
        ? side === 'buy'
          ? (quote.askSubCents || quote.bidSubCents)
          : (quote.bidSubCents || quote.askSubCents)
        : 0;
      const initialTouchSubCents =
        rawNbboTouch > 0
          ? rawNbboTouch
          : quote && quote.overnightMarkOnly && quote.markSubCents > 0
            ? roundToTick(quote.markSubCents, quote.minTicks, side === 'buy' ? 'up' : 'down')
            : 0;
      const executedPriceForNote =
        brokerOrder.averageFillPriceSubCents && brokerOrder.averageFillPriceSubCents > 0
          ? brokerOrder.averageFillPriceSubCents
          : recordedPrice;
      const savingsNote =
        orderType === 'smart_chase' &&
        initialTouchSubCents > 0 &&
        (nextState === 'FILLED' || nextState === 'ACCEPTED_WORKING' || nextState === 'PARTIALLY_FILLED')
          ? formatPriceImprovementNote({
              side,
              initialTouchSubCents,
              executedPriceSubCents: executedPriceForNote,
              quantity: updated.quantity,
              multiplier: updated.multiplier,
              filled: nextState === 'FILLED',
            })
          : '';

      this.emitToast(
        nextState === 'FILLED' ? 'success' : nextState === 'REJECTED' ? 'error' : 'info',
        `${modePrefix}${updated.action} ${updated.quantity}x ${updated.contractLabel} · ${updated.state === 'FILLED' ? 'FILLED' : updated.state === 'ACCEPTED_WORKING' ? 'WORKING' : updated.state}`,
        preemptedByCancel
          ? `ACK in ${latencyMs}ms @ $${formatSubCentsToBrokerPrice(recordedPrice)} · Preempted by Cancel All`
          : `ACK in ${latencyMs}ms @ $${formatSubCentsToBrokerPrice(executedPriceForNote)}${savingsNote}${isExtendedCurb ? ' · GTH/Curb Live' : isAllHoursQueued ? ' · GTH/All-Hours Queued' : ''}`,
      );

      // Compute whether SMART best-price chase will launch background auto-walk.
      // During Cboe GTH/Curb (`EXTENDED_CURB`), matching is live so SMART auto-walk runs live,
      // but market-order fallback is suppressed since market orders are rejected outside 9:30–16:15 ET.
      // During between-session all-hours gaps (`isAllHoursQueued`), orders queue at Robinhood for the
      // next GTH/RTH open, so leave the queued limit untouched instead of burning cancel/replace hops.
      const smartFallbackToMarket =
        isExtendedOrAllHours || Boolean(quote?.overnightMarkOnly)
          ? false
          : Boolean(intent.smartFallbackToMarket);
      let remainingSmartSteps: number[] = [];
      let isTouchRepriceCheck = false;
      let willStartSmartChase = false;
      if (
        !preemptedByCancel &&
        !isAllHoursQueued &&
        orderType === 'smart_chase' &&
        (nextState === 'ACCEPTED_WORKING' || nextState === 'PARTIALLY_FILLED') &&
        updated.brokerOrderId &&
        quote
      ) {
        const ladder = buildSmartChaseLadder(
          side,
          quote.bidSubCents,
          quote.askSubCents,
          quote.minTicks,
          intent.smartMaxSteps ?? 3,
          {
            highFillRateBuySubCents: quote.highFillRateBuySubCents,
            highFillRateSellSubCents: quote.highFillRateSellSubCents,
            bidSize: quote.bidSize,
            askSize: quote.askSize,
            positionEffect,
            smartFastPace: intent.smartFastPace,
            overnightMarkOnly: quote.overnightMarkOnly,
            markSubCents: quote.markSubCents,
          },
        );
        remainingSmartSteps = ladder.filter((px) =>
          side === 'buy' ? px > updated.limitPriceSubCents : px < updated.limitPriceSubCents,
        );
        // Tight 1-tick spread (or touch-submitted order) whose NBBO moved during submit RTT:
        // run 1 collar-bounded live re-price check unless caller explicitly pinned smartMaxSteps=1
        // (clean no-op if NBBO stayed put; chases if NBBO moved within collar).
        if (
          remainingSmartSteps.length === 0 &&
          initialTouchSubCents > 0 &&
          !quote.overnightMarkOnly &&
          (intent.smartMaxSteps ?? 3) > 1
        ) {
          remainingSmartSteps = [initialTouchSubCents];
          isTouchRepriceCheck = true;
        }
        willStartSmartChase = remainingSmartSteps.length > 0 || smartFallbackToMarket;
      }

      // Suppress onStateMutated on intermediate SMART chase submits/hops; when suppressStateMutated
      // is set (internal chase loop), the chase loop itself fires onStateMutated once on terminal exit.
      const shouldFireStateMutated =
        !internalOpts?.suppressStateMutated &&
        (TERMINAL_ORDER_STATES.has(updated.state) || !willStartSmartChase);
      if (shouldFireStateMutated) {
        this.onStateMutated?.(intent.accountNumber);
      }

      // Launch abort-safe SMART background auto-walk if still resting with steps/fallback remaining
      if (willStartSmartChase && updated.brokerOrderId) {
        this.startSmartChaseBackgroundWalk({
          initialBrokerOrderId: updated.brokerOrderId,
          initialLocalOrderId: updated.id,
          optionId: intent.optionId,
          accountNumber: intent.accountNumber,
          contractLabel: updated.contractLabel,
          intent,
          side,
          positionEffect,
          initialRestingPriceSubCents: recordedPrice,
          initialFilledQty: updated.filledQuantity,
          initialAverageFillPriceSubCents:
            brokerOrder.averageFillPriceSubCents && brokerOrder.averageFillPriceSubCents > 0
              ? brokerOrder.averageFillPriceSubCents
              : recordedPrice,
          initialTouchSubCents,
          multiplier: updated.multiplier,
          steps: remainingSmartSteps,
          explicitIntervalMs: intent.smartStepIntervalMs,
          initialSpreadTicks: computeQuoteSpreadTicks(quote),
          initialOvernightMarkOnly: Boolean(quote?.overnightMarkOnly),
          isTouchRepriceCheck,
          smartFastPace: Boolean(intent.smartFastPace),
          smartFallbackToMarket,
          marketHours: submittedMarketHours,
          startEpoch: entryCancelEpoch,
          telemetryCtx,
        });
      } else if (
        !preemptedByCancel &&
        !isAllHoursQueued &&
        !internalOpts?.suppressStateMutated &&
        !internalOpts?.skipFastFillWatch &&
        updated.brokerOrderId &&
        (nextState === 'ACCEPTED_WORKING' || nextState === 'PARTIALLY_FILLED')
      ) {
        const isMarketable =
          orderType === 'market' ||
          orderType === 'smart_chase' ||
          Boolean(internalOpts?.sagaId) ||
          (quote !== null &&
            ((!quote.overnightMarkOnly &&
              ((side === 'buy' && quote.askSubCents > 0 && recordedPrice >= quote.askSubCents) ||
                (side === 'sell' && quote.bidSubCents > 0 && recordedPrice <= quote.bidSubCents))) ||
              (quote.overnightMarkOnly &&
                !quote.overnightStaleRth &&
                quote.markSubCents > 0 &&
                ((side === 'buy' && recordedPrice >= quote.markSubCents) ||
                  (side === 'sell' && recordedPrice <= quote.markSubCents)))));
        if (isMarketable) {
          this.watchFastFillSettlement(
            updated.brokerOrderId,
            intent.accountNumber,
            intent.optionId,
            entryCancelEpoch,
          );
        }
      }

      return { order: updated, evaluation: txOutcome.evaluation, idempotentReplay: false, latencyMs };
    } catch (err) {
      const latencyMs = Math.max(1, Math.round(performance.now() - submitStartMs));
      const now = this.clock.now();
      const isDeterministicReject =
        err instanceof McpToolError && err.isDeterministicReject;

      if (isDeterministicReject) {
        OrderFSM.assertTransition(localOrder.state, 'REJECTED');
        const updated = this.ledger.updateOrderWithAudit(
          localOrder.id,
          {
            state: 'REJECTED',
            rejectReason: err.message,
            updatedAtMs: now,
          },
          {
            tsMs: now,
            eventType: 'ORDER_REJECTED',
            correlationId,
            refId,
            orderId: localOrder.id,
            payload: { rejectReason: err.message, latencyMs },
          },
        ).order!;
        this.onOrderUpdate?.(updated);
        this.clearOrderSubmitEpochIfTerminal(updated);
        if (!internalOpts?.suppressStateMutated) {
          this.onStateMutated?.(intent.accountNumber);
        }
        this.emitToast('error', `Order Rejected: ${updated.contractLabel}`, `${err.message} (${latencyMs}ms)`);
        return { order: updated, evaluation: txOutcome.evaluation, idempotentReplay: false, latencyMs };
      }

      // Ambiguous outcome (timeout, 5xx, network drop, 429, unknown payload):
      // Transition to RECONCILING — NEVER retry placeOptionOrder!
      OrderFSM.assertTransition(localOrder.state, 'RECONCILING');
      const reconciling = this.ledger.updateOrderWithAudit(
        localOrder.id,
        {
          state: 'RECONCILING',
          rejectReason: err instanceof Error ? err.message : String(err),
          updatedAtMs: now,
        },
        {
          tsMs: now,
          eventType: 'ORDER_RECONCILING',
          correlationId,
          refId,
          orderId: localOrder.id,
          payload: {
            error: err instanceof Error ? err.message : String(err),
            optionId: localOrder.optionId,
            latencyMs,
          },
        },
      ).order!;
      this.onOrderUpdate?.(reconciling);
      this.emitToast(
        'warning',
        `Reconciling Order: ${reconciling.contractLabel}`,
        'Submit response was ambiguous; reconciling broker orders before unlocking contract.',
      );

      // Kick off immediate reconciliation attempt
      const reconciled = await this.reconcileOrder(reconciling.id);
      return { order: reconciled ?? reconciling, evaluation: txOutcome.evaluation, idempotentReplay: false, latencyMs };
    }
  }

  // -------------------------------------------------------------------------
  // Reconciler (Ambiguous Submit & Crash Recovery)
  // -------------------------------------------------------------------------

  async reconcileOnStartup(): Promise<void> {
    this.rehydrateMultiLegOrdersFromLedger();
    const activeSagas = this.ledger.listActiveSagas();
    const pending = this.ledger
      .findReconcilingOrSubmittingOrders()
      .filter((o) => o.assetClass !== 'equity' && !o.optionId.startsWith('eq:'));
    if (pending.length === 0 && activeSagas.length === 0) return;

    this.startupReconciling = true;
    try {
      const now = this.clock.now();
      for (const saga of activeSagas) {
        this.ledger.updateSaga(saga.id, {
          state: 'ABORTED',
          context: {
            ...saga.context,
            recoveryReason: 'Aborted incomplete saga after server restart',
          },
          updatedAtMs: now,
        });
        this.ledger.appendAuditEvent({
          tsMs: now,
          eventType: 'STARTUP_RECOVERY_SAGA_ABORTED',
          correlationId: randomUUID(),
          refId: null,
          orderId: null,
          payload: {
            sagaId: saga.id,
            sagaType: saga.sagaType,
            optionId: saga.optionId,
            accountNumber: saga.accountNumber,
          },
        });
      }

      for (const order of pending) {
        if (!this.orderSubmitCancelEpoch.has(order.id)) {
          this.orderSubmitCancelEpoch.set(order.id, this.getEffectiveCancelEpoch(order.optionId));
        }
        if (order.state === 'SUBMITTING' || order.state === 'REPLACING' || order.state === 'CANCEL_REQUESTED') {
          OrderFSM.assertTransition(order.state, 'RECONCILING');
          const moved = this.ledger.updateOrder(order.id, {
            state: 'RECONCILING',
            rejectReason: `Recovered in-flight ${order.state} order after restart`,
            updatedAtMs: now,
          });
          if (moved) {
            this.ledger.appendAuditEvent({
              tsMs: now,
              eventType: 'STARTUP_RECOVERY_RECONCILING',
              correlationId: randomUUID(),
              refId: moved.refId,
              orderId: moved.id,
              payload: { optionId: moved.optionId, previousState: order.state },
            });
            this.onOrderUpdate?.(moved);
          }
        }
      }

      if (this.mcpClient.getTransportState() === 'READY') {
        for (const order of pending) {
          await this.reconcileOrder(order.id, { maxAttempts: 2 });
        }
      }
    } finally {
      this.startupReconciling = false;
    }
  }

  async reconcileOrder(
    orderId: string,
    opts?: { maxAttempts?: number },
  ): Promise<LocalOrderRecord | null> {
    if (this.activeReconciles.has(orderId)) {
      return this.ledger.findOrderById(orderId);
    }
    this.activeReconciles.add(orderId);
    const maxAttempts = opts?.maxAttempts ?? 3;
    const correlationId = randomUUID();

    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const order = this.ledger.findOrderById(orderId);
        if (
          order?.state !== 'RECONCILING' ||
          order.assetClass === 'equity' ||
          order.optionId.startsWith('eq:')
        ) {
          return order;
        }

        const boundBrokerIds = this.ledger.getBoundBrokerOrderIds(order.id);
        let brokerOrders: BrokerOrder[];
        let fetchedFullRecentList = false;
        try {
          const single = order.brokerOrderId
            ? await this.fetchSingleBrokerOrder(order.brokerOrderId, order.accountNumber, {
                syncToLedger: false,
                skipListFallback: true,
              })
            : null;
          if (single && !boundBrokerIds.has(single.brokerOrderId)) {
            brokerOrders = [single];
          } else {
            brokerOrders = await this.mcpClient.getOptionOrders(
              order.accountNumber,
              RequestLane.URGENT_TRADING,
              { maxPages: 2 },
            );
            fetchedFullRecentList = true;
            this.stateProvider.updateBrokerOrders(brokerOrders, order.accountNumber);
          }
        } catch {
          if (attempt < maxAttempts - 1) {
            await this.clock.sleep(this.reconcilePollDelayMs);
            continue;
          }
          return order;
        }

        const clockOffsetMs = this.mcpClient.getServerClockOffsetMs();

        // 0. Exact brokerOrderId match (for recovered REPLACING / CANCEL_REQUESTED orders)
        const byBrokerId = order.brokerOrderId
          ? brokerOrders.filter(
              (bo) => bo.brokerOrderId === order.brokerOrderId && !boundBrokerIds.has(bo.brokerOrderId),
            )
          : [];

        // 1. Primary: exact ref_id echo match
        const byRef = brokerOrders.filter(
          (bo) => bo.refId && bo.refId === order.refId && !boundBrokerIds.has(bo.brokerOrderId),
        );

        let matches: BrokerOrder[];
        let matchStrategy: 'broker_order_id' | 'ref_id' | 'fallback_tuple';
        if (byBrokerId.length > 0) {
          matches = byBrokerId;
          matchStrategy = 'broker_order_id';
        } else if (byRef.length > 0) {
          matches = byRef;
          matchStrategy = 'ref_id';
        } else {
          // 2. Fallback: unbound orders matching tuple + clock-skew-calibrated ±60s window
          const calibratedLocalCreatedMs = order.createdAtMs + clockOffsetMs;
          const isMultiLegLocal =
            order.id.startsWith('ml-') || this.multiLegLegsByOrderId.has(order.id);
          const expectedMultiLegLegs = this.multiLegLegsByOrderId.get(order.id);
          matches = brokerOrders.filter((bo) => {
            if (boundBrokerIds.has(bo.brokerOrderId)) return false;
            if (bo.accountNumber !== order.accountNumber) return false;
            if (bo.quantity !== order.quantity) return false;
            if (order.orderType !== 'market' && bo.limitPriceSubCents !== order.limitPriceSubCents) {
              return false;
            }
            if (Math.abs(bo.createdAtMs - calibratedLocalCreatedMs) > 60_000) {
              return false;
            }
            if (isMultiLegLocal) {
              if (!bo.isMultiLeg || bo.legs.length < 2) return false;
              if (expectedMultiLegLegs) {
                if (bo.legs.length !== expectedMultiLegLegs.length) return false;
                return expectedMultiLegLegs.every((expLeg) => {
                  const se = actionToSideEffect(expLeg.action);
                  const expOptLower = expLeg.optionId.trim().toLowerCase();
                  return bo.legs.some(
                    (bl) =>
                      bl.optionId.trim().toLowerCase() === expOptLower &&
                      bl.side === se.side &&
                      bl.positionEffect === se.positionEffect &&
                      bl.ratioQuantity === expLeg.ratioQuantity,
                  );
                });
              }
              const orderOptLower = order.optionId.trim().toLowerCase();
              return (
                (!order.symbol ||
                  bo.chainSymbol.trim().toUpperCase() === order.symbol.trim().toUpperCase()) &&
                bo.legs.some(
                  (bl) =>
                    bl.optionId.trim().toLowerCase() === orderOptLower &&
                    bl.side === order.side &&
                    bl.positionEffect === order.positionEffect,
                )
              );
            }
            if (bo.isMultiLeg || bo.legs.length !== 1) return false;
            const leg = bo.legs[0]!;
            if (leg.optionId !== order.optionId) return false;
            if (leg.side !== order.side || leg.positionEffect !== order.positionEffect) return false;
            return true;
          });
          matchStrategy = 'fallback_tuple';
        }

        const now = this.clock.now();

        if (matches.length === 1) {
          const matched = matches[0]!;
          const nextState = OrderFSM.mapBrokerOrderState(matched);
          const recordedSubmitEpoch = this.orderSubmitCancelEpoch.get(order.id);
          const recordedMlEpochs = this.multiLegSubmitEpochs.get(order.id);
          const multiLegPreempted =
            recordedMlEpochs !== undefined &&
            (this.globalCancelEpoch !== recordedMlEpochs.globalEpoch ||
              [...recordedMlEpochs.legEpochs.entries()].some(
                ([normId, ep]) => this.getEffectiveCancelEpoch(normId) !== ep,
              ));
          const preemptedByCancel =
            multiLegPreempted ||
            (recordedSubmitEpoch !== undefined &&
              this.getEffectiveCancelEpoch(order.optionId) !== recordedSubmitEpoch);

          // Startup crash recovery safety (P1-S1): when a recovered REPLACING order's old
          // brokerOrderId shows CANCELLED, inspect recent broker orders (open + filled) for a
          // matching replacement brk-new before finalizing to CANCELLED and unlocking the contract.
          const sagaForOrder = order.sagaId ? this.ledger.getSaga(order.sagaId) : null;
          const isRecoveredReplace =
            matchStrategy === 'broker_order_id' &&
            nextState === 'CANCELLED' &&
            ((typeof order.rejectReason === 'string' &&
              order.rejectReason.includes('Recovered in-flight REPLACING')) ||
              (sagaForOrder?.sagaType === 'REPLACE' &&
                sagaForOrder.state !== 'COMPLETED' &&
                !(
                  typeof order.rejectReason === 'string' &&
                  (order.rejectReason.includes('Recovered in-flight CANCEL_REQUESTED') ||
                    order.rejectReason.includes('Recovered in-flight SUBMITTING'))
                )));
          if (isRecoveredReplace) {
            const replaceRecovery = await this.recoverCancelledReplaceOrder({
              current: order,
              cancelledOldOrder: matched,
              accountNumber: order.accountNumber,
              saga: sagaForOrder,
              correlationId,
              prefetchedRecentOrders: fetchedFullRecentList ? brokerOrders : undefined,
            });
            if (replaceRecovery.handled) {
              let recoveredOrder = replaceRecovery.order;
              if (
                preemptedByCancel &&
                recoveredOrder &&
                recoveredOrder.brokerOrderId &&
                !TERMINAL_ORDER_STATES.has(recoveredOrder.state) &&
                recoveredOrder.state !== 'NEEDS_MANUAL_INTERVENTION'
              ) {
                try {
                  const cancelRes = await this.cancelOrder(recoveredOrder.brokerOrderId, {
                    suppressStateMutated: true,
                    enforceAccountNumber: order.accountNumber,
                  });
                  if (cancelRes.order) recoveredOrder = cancelRes.order;
                } catch {
                  // cancelOrder already routes recovery on failure
                }
              }
              this.clearOrderSubmitEpochIfTerminal(recoveredOrder);
              this.onStateMutated?.(order.accountNumber);
              return recoveredOrder;
            }
          }

          const isOpenNextState =
            nextState === 'ACCEPTED_WORKING' ||
            nextState === 'PARTIALLY_FILLED' ||
            nextState === 'AWAITING_BROKER_APPROVAL';

          if (preemptedByCancel && isOpenNextState && isBrokerOrderOpen(matched)) {
            OrderFSM.assertTransition(order.state, 'CANCEL_REQUESTED');
            let updated = this.ledger.updateOrderWithAudit(
              order.id,
              {
                brokerOrderId: matched.brokerOrderId,
                state: 'CANCEL_REQUESTED',
                filledQuantity: matched.processedQuantity,
                rejectReason: 'Preempted by Cancel All during reconciliation',
                updatedAtMs: now,
              },
              {
                tsMs: now,
                eventType: 'ORDER_RECONCILED_PREEMPTED_CANCEL',
                correlationId,
                refId: order.refId,
                orderId: order.id,
                payload: {
                  matchStrategy,
                  brokerOrderId: matched.brokerOrderId,
                  brokerState: matched.state,
                  filledQuantity: matched.processedQuantity,
                },
              },
            ).order!;
            this.onOrderUpdate?.(updated);

            try {
              const cancelResp = await this.mcpClient.cancelOptionOrder(
                matched.brokerOrderId,
                order.accountNumber,
              );
              let cancelSettledTerminal = false;
              if ('state' in cancelResp) {
                this.upsertBrokerOrderInCache(cancelResp, order.accountNumber);
                const postCancelState = OrderFSM.mapBrokerOrderState(cancelResp);
                if (TERMINAL_ORDER_STATES.has(postCancelState)) {
                  cancelSettledTerminal = true;
                  if (
                    !TERMINAL_ORDER_STATES.has(updated.state) &&
                    OrderFSM.canTransition(updated.state, postCancelState)
                  ) {
                    const postCancel = this.ledger.updateOrder(updated.id, {
                      state: postCancelState,
                      filledQuantity: Math.max(updated.filledQuantity, cancelResp.processedQuantity),
                      updatedAtMs: this.clock.now(),
                    });
                    if (postCancel) {
                      updated = postCancel;
                      this.onOrderUpdate?.(updated);
                    }
                  }
                }
              }
              if (!cancelSettledTerminal) {
                this.watchPendingCancelSettlement(matched.brokerOrderId, order.accountNumber);
              }
            } catch (cancelErr) {
              const msg = cancelErr instanceof Error ? cancelErr.message : String(cancelErr);
              const recovered = await this.recoverOrderAfterFailedCancelOrReplace(
                updated.id,
                matched.brokerOrderId,
                order.accountNumber,
                `Reconciliation preemption cancel failed: ${msg}`,
              );
              if (recovered) {
                updated = recovered;
              }
            }

            this.clearOrderSubmitEpochIfTerminal(updated);
            this.onStateMutated?.(order.accountNumber);
            return updated;
          }

          OrderFSM.assertTransition(order.state, nextState);
          const fillTelemetry =
            nextState === 'FILLED' ? this.buildFillTelemetryPayload(order, matched, now) : {};
          const updated = this.ledger.updateOrderWithAudit(
            order.id,
            {
              brokerOrderId: matched.brokerOrderId,
              state: nextState,
              filledQuantity: matched.processedQuantity,
              rejectReason: matched.rejectReason ?? null,
              updatedAtMs: now,
            },
            {
              tsMs: now,
              eventType: 'ORDER_RECONCILED',
              correlationId,
              refId: order.refId,
              orderId: order.id,
              payload: {
                matchStrategy,
                brokerOrderId: matched.brokerOrderId,
                resolvedState: nextState,
                filledQuantity: matched.processedQuantity,
                ...fillTelemetry,
              },
            },
          ).order!;
          this.onOrderUpdate?.(updated);
          this.clearOrderSubmitEpochIfTerminal(updated);
          this.onStateMutated?.(order.accountNumber);
          return updated;
        }

        if (matches.length > 1) {
          OrderFSM.assertTransition(order.state, 'NEEDS_MANUAL_INTERVENTION');
          const stuck = this.ledger.updateOrderWithAudit(
            order.id,
            {
              state: 'NEEDS_MANUAL_INTERVENTION',
              rejectReason: `Ambiguous reconciliation: ${matches.length} candidate broker orders matched (${matches.map((m) => m.brokerOrderId).join(', ')})`,
              updatedAtMs: now,
            },
            {
              tsMs: now,
              eventType: 'RECONCILE_AMBIGUOUS',
              correlationId,
              refId: order.refId,
              orderId: order.id,
              payload: {
                candidateBrokerOrderIds: matches.map((m) => m.brokerOrderId),
                optionId: order.optionId,
              },
            },
          ).order!;
          this.onOrderUpdate?.(stuck);
          this.emitToast(
            'error',
            `Manual Intervention Needed: ${stuck.contractLabel}`,
            `Multiple matching broker orders (${matches.length}) found during reconciliation. Contract locked.`,
          );
          this.onStateMutated?.(order.accountNumber);
          return stuck;
        }

        // 0 matches
        if (attempt < maxAttempts - 1) {
          await this.clock.sleep(this.reconcilePollDelayMs);
        } else if (maxAttempts === 1 && now - order.createdAtMs < 15_000) {
          // Guard single-attempt background reconciliation with a 15s grace window from order creation
          // so broker eventual-consistency lag never prematurely expires an order and unlocks duplicate fills.
          this.lastReconcileAttemptMs.set(order.id, now);
          return order;
        } else {
          OrderFSM.assertTransition(order.state, 'NOT_FOUND_EXPIRED');
          const expired = this.ledger.updateOrderWithAudit(
            order.id,
            {
              state: 'NOT_FOUND_EXPIRED',
              rejectReason: 'Order not found at broker after reconciliation window',
              updatedAtMs: now,
            },
            {
              tsMs: now,
              eventType: 'ORDER_NOT_FOUND_EXPIRED',
              correlationId,
              refId: order.refId,
              orderId: order.id,
              payload: { optionId: order.optionId },
            },
          ).order!;
          this.lastReconcileAttemptMs.delete(order.id);
          this.onOrderUpdate?.(expired);
          this.clearOrderSubmitEpochIfTerminal(expired);
          this.onStateMutated?.(order.accountNumber);
          return expired;
        }
      }

      return this.ledger.findOrderById(orderId);
    } finally {
      this.activeReconciles.delete(orderId);
    }
  }

  private readonly lastReconcileAttemptMs = new Map<string, number>();

  /**
   * Periodic sweep for any orders stuck in RECONCILING for >= minAgeMs (default 10s).
   * Safe to invoke from background poll loops; skips orders already being reconciled.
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
          o.assetClass !== 'equity' &&
          !o.optionId.startsWith('eq:') &&
          !this.activeReconciles.has(o.id) &&
          now - o.updatedAtMs >= minAgeMs &&
          now - (this.lastReconcileAttemptMs.get(o.id) ?? 0) >= 5_000,
      );
    for (const order of stuck) {
      this.lastReconcileAttemptMs.set(order.id, now);
      await this.reconcileOrder(order.id, { maxAttempts: 1 });
    }
  }

  /**
   * Synchronizes local non-terminal orders with fresh broker orders polled from Robinhood.
   * Always honors authoritative broker terminal states and preserves filledQuantity on CANCELLED.
   */
  syncBrokerOrdersToLedger(brokerOrders: BrokerOrder[]): void {
    const byBrokerId = new Map<string, BrokerOrder>();
    const byRefId = new Map<string, BrokerOrder>();
    for (const bo of brokerOrders) {
      byBrokerId.set(bo.brokerOrderId, bo);
      if (bo.refId) byRefId.set(bo.refId, bo);
    }

    const nonTerminals = this.ledger.findNonTerminalOrders();
    if (nonTerminals.length === 0) return;
    const now = this.clock.now();
    const updatedRecords: LocalOrderRecord[] = [];

    this.ledger.runInTransaction(() => {
      for (const local of nonTerminals) {
        if (local.assetClass === 'equity' || local.optionId.startsWith('eq:')) continue;
        const bo =
          (local.brokerOrderId ? byBrokerId.get(local.brokerOrderId) : undefined) ??
          byRefId.get(local.refId);
        if (!bo || bo.accountNumber !== local.accountNumber) continue;

        const mapped = OrderFSM.mapBrokerOrderState(bo);
        const isAuthoritativeTerminal = AUTHORITATIVE_BROKER_TERMINALS.has(mapped);
        const boProcessed =
          mapped === 'FILLED' ? Math.max(bo.processedQuantity, bo.quantity) : bo.processedQuantity;
        const cumulativeBoFilled =
          bo.quantity > 0 && bo.quantity < local.quantity
            ? Math.min(local.quantity, local.quantity - bo.quantity + boProcessed)
            : boProcessed;
        const nextFilledQuantity = Math.max(local.filledQuantity, cumulativeBoFilled);

        // Do not overwrite CANCEL_REQUESTED or REPLACING with ACCEPTED_WORKING while cancel is in flight
        if (
          !isAuthoritativeTerminal &&
          (local.state === 'CANCEL_REQUESTED' || local.state === 'REPLACING')
        ) {
          if (nextFilledQuantity !== local.filledQuantity) {
            const updated = this.ledger.updateOrder(local.id, {
              brokerOrderId: bo.brokerOrderId,
              filledQuantity: nextFilledQuantity,
              updatedAtMs: now,
            });
            if (updated) updatedRecords.push(updated);
          }
          continue;
        }

        if (
          OrderFSM.canTransition(local.state, mapped) &&
          (local.state !== mapped ||
            local.filledQuantity !== nextFilledQuantity ||
            local.brokerOrderId !== bo.brokerOrderId)
        ) {
          const updated = this.ledger.updateOrder(local.id, {
            brokerOrderId: bo.brokerOrderId,
            state: mapped,
            filledQuantity: nextFilledQuantity,
            rejectReason: bo.rejectReason ?? local.rejectReason,
            updatedAtMs: now,
          })!;
          if (isAuthoritativeTerminal) {
            const fillTelemetry =
              mapped === 'FILLED' ? this.buildFillTelemetryPayload(local, bo, now) : {};
            this.ledger.appendAuditEvent({
              tsMs: now,
              eventType: `ORDER_${mapped}`,
              correlationId: randomUUID(),
              refId: updated.refId,
              orderId: updated.id,
              payload: {
                brokerOrderId: bo.brokerOrderId,
                filledQuantity: nextFilledQuantity,
                quantity: bo.quantity,
                rejectReason: bo.rejectReason ?? null,
                ...fillTelemetry,
              },
            });
          }
          updatedRecords.push(updated);
        }
      }
    });

    for (const updated of updatedRecords) {
      this.onOrderUpdate?.(updated);
      this.clearOrderSubmitEpochIfTerminal(updated);
    }
  }

  // -------------------------------------------------------------------------
  // Best-effort Deadlock Recovery after Failed/Aborted Cancel or Replace
  // -------------------------------------------------------------------------

  /**
   * Shared unbound replacement-candidate lookup & rebind for a `REPLACING` (or startup-recovered
   * `RECONCILING` from `REPLACING`) order whose old `brokerOrderId` shows `CANCELLED`.
   * Queries recent option orders (open + filled/closed) without restricting to open-only so an
   * already-filled replacement `brk-new` is discovered, bound, audited with `ORDER_FILLED`, and
   * reflected in optimistic option positions instead of falsely finalizing to `CANCELLED`.
   */
  private async recoverCancelledReplaceOrder(params: {
    current: LocalOrderRecord;
    cancelledOldOrder: BrokerOrder;
    accountNumber: string;
    saga: ReturnType<SqliteLedger['getSaga']>;
    correlationId: string;
    prefetchedRecentOrders?: BrokerOrder[];
  }): Promise<{ handled: boolean; order: LocalOrderRecord | null }> {
    const { current, cancelledOldOrder: bo, accountNumber, saga, correlationId } = params;
    let recentOrders: BrokerOrder[];
    if (params.prefetchedRecentOrders) {
      recentOrders = params.prefetchedRecentOrders;
    } else {
      try {
        recentOrders = await this.mcpClient.getOptionOrders(
          accountNumber,
          RequestLane.URGENT_TRADING,
          { maxPages: 2 },
        );
      } catch (fetchErr) {
        const fetchErrMsg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
        const manualReason = `Native replace recovery failed to verify recent orders after ${bo.brokerOrderId} cancelled: ${fetchErrMsg}`;
        if (OrderFSM.canTransition(current.state, 'NEEDS_MANUAL_INTERVENTION')) {
          const manual = this.ledger.updateOrder(current.id, {
            state: 'NEEDS_MANUAL_INTERVENTION',
            rejectReason: manualReason,
            updatedAtMs: this.clock.now(),
          });
          if (manual) {
            this.onOrderUpdate?.(manual);
            this.emitToast('error', `Manual Intervention Needed: ${manual.contractLabel}`, manualReason);
          }
          return { handled: true, order: manual };
        }
        return { handled: true, order: current };
      }
      const recentIds = new Set(recentOrders.map((o) => o.brokerOrderId));
      const preservedCached = this.stateProvider
        .getBrokerOrders(accountNumber)
        .filter((o) => !recentIds.has(o.brokerOrderId));
      this.stateProvider.updateBrokerOrders([...recentOrders, ...preservedCached], accountNumber);
    }

    const clockOffsetMs = this.mcpClient.getServerClockOffsetMs();
    const calibratedAnchorMs =
      saga?.createdAtMs !== undefined
        ? saga.createdAtMs + clockOffsetMs
        : bo.updatedAtMs > 0
          ? bo.updatedAtMs
          : current.updatedAtMs + clockOffsetMs;
    const boundBrokerIds = this.ledger.getBoundBrokerOrderIds(current.id);
    const targetOptLower = current.optionId.trim().toLowerCase();

    const boCumulativeFilled =
      bo.quantity > 0 && bo.quantity < current.quantity
        ? Math.min(current.quantity, current.quantity - bo.quantity + bo.processedQuantity)
        : bo.processedQuantity;
    const expectedRemainingQty = Math.max(
      0,
      current.quantity - Math.max(current.filledQuantity, boCumulativeFilled),
    );
    let candidates = recentOrders.filter((cand) => {
      if (cand.brokerOrderId === bo.brokerOrderId) return false;
      if (boundBrokerIds.has(cand.brokerOrderId)) return false;
      if (cand.accountNumber !== current.accountNumber) return false;
      const candMapped = OrderFSM.mapBrokerOrderState(cand);
      if (!isBrokerOrderOpen(cand) && candMapped !== 'FILLED' && candMapped !== 'PARTIALLY_FILLED') {
        return false;
      }
      if (cand.isMultiLeg || cand.legs.length !== 1) return false;
      const candLeg = cand.legs[0]!;
      if (candLeg.optionId.trim().toLowerCase() !== targetOptLower) return false;
      if (candLeg.side !== current.side || candLeg.positionEffect !== current.positionEffect) {
        return false;
      }
      const matchesTotal = cand.quantity === current.quantity;
      const matchesRemaining = expectedRemainingQty > 0 && cand.quantity === expectedRemainingQty;
      if (!matchesTotal && !matchesRemaining) {
        return false;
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
      const candMapped = OrderFSM.mapBrokerOrderState(brkNew);
      const brkNewProcessed =
        candMapped === 'FILLED'
          ? Math.max(brkNew.processedQuantity, brkNew.quantity)
          : brkNew.processedQuantity;
      const priorFilled = Math.max(current.filledQuantity, boCumulativeFilled);
      const reboundFilled =
        brkNew.quantity > 0 && brkNew.quantity < current.quantity
          ? Math.max(
              priorFilled,
              Math.min(
                current.quantity,
                current.quantity - brkNew.quantity + brkNewProcessed,
              ),
            )
          : Math.max(priorFilled, brkNewProcessed);
      const reboundState: OrderState =
        candMapped === 'FILLED'
          ? 'FILLED'
          : candMapped === 'PARTIALLY_FILLED' ||
              (candMapped === 'ACCEPTED_WORKING' && reboundFilled > 0)
            ? 'PARTIALLY_FILLED'
            : candMapped === 'AWAITING_BROKER_APPROVAL'
              ? 'AWAITING_BROKER_APPROVAL'
              : 'ACCEPTED_WORKING';
      const nowMs = this.clock.now();
      const rebound = this.ledger.updateOrderWithAudit(
        current.id,
        {
          brokerOrderId: brkNew.brokerOrderId,
          state: reboundState,
          filledQuantity: reboundFilled,
          limitPriceSubCents:
            brkNew.limitPriceSubCents > 0
              ? brkNew.limitPriceSubCents
              : current.limitPriceSubCents,
          rejectReason: null,
          updatedAtMs: nowMs,
        },
        {
          tsMs: nowMs,
          eventType: 'ORDER_REPLACE_REBOUND',
          correlationId,
          refId: current.refId,
          orderId: current.id,
          payload: {
            oldBrokerOrderId: bo.brokerOrderId,
            newBrokerOrderId: brkNew.brokerOrderId,
            state: reboundState,
            filledQuantity: reboundFilled,
          },
        },
      ).order;

      if (reboundState === 'FILLED' && rebound) {
        const fillTelemetry = this.buildFillTelemetryPayload(rebound, brkNew, nowMs);
        this.ledger.appendAuditEvent({
          tsMs: nowMs,
          eventType: 'ORDER_FILLED',
          correlationId,
          refId: rebound.refId,
          orderId: rebound.id,
          payload: {
            brokerOrderId: brkNew.brokerOrderId,
            filledQuantity: reboundFilled,
            quantity: brkNew.quantity,
            ...fillTelemetry,
          },
        });
      }

      const optimisticFillDelta = Math.max(0, reboundFilled - current.filledQuantity);
      if (optimisticFillDelta > 0) {
        const brkLeg = brkNew.legs[0];
        const quote = this.stateProvider.getQuote(current.optionId);
        const existingPos = this.stateProvider
          .getOptionPositions(accountNumber)
          .find(
            (p) =>
              p.optionId.trim().toLowerCase() === targetOptLower &&
              p.accountNumber === accountNumber,
          );
        const instHint = this.stateProvider.getInstrumentHint?.(current.optionId);
        this.applyOptimisticReplaceFillPosition({
          accountNumber,
          optionId: current.optionId,
          symbol:
            brkNew.chainSymbol ||
            current.symbol ||
            quote?.symbol ||
            existingPos?.symbol ||
            instHint?.symbol ||
            '',
          strikeSubCents:
            brkLeg?.strikeSubCents ??
            quote?.strikeSubCents ??
            existingPos?.strikeSubCents ??
            instHint?.strikeSubCents ??
            0,
          expirationDate:
            brkLeg?.expirationDate ??
            quote?.expirationDate ??
            existingPos?.expirationDate ??
            instHint?.expirationDate ??
            '',
          optionType:
            brkLeg?.optionType ??
            quote?.optionType ??
            existingPos?.optionType ??
            instHint?.optionType ??
            'call',
          side: current.side,
          positionEffect: current.positionEffect,
          filledDelta: optimisticFillDelta,
          brokerOrder: brkNew,
          fallbackLimitPriceSubCents:
            brkNew.limitPriceSubCents > 0
              ? brkNew.limitPriceSubCents
              : current.limitPriceSubCents,
          quote,
        });
        this.notifyOptimisticStateChanged();
      }

      if (rebound) this.onOrderUpdate?.(rebound);
      this.clearOrderSubmitEpochIfTerminal(rebound);
      return { handled: true, order: rebound };
    }

    if (candidates.length > 1) {
      const manualReason = `Native replace recovery found ${candidates.length} replacement candidates (${candidates.map((c) => c.brokerOrderId).join(', ')}) after ${bo.brokerOrderId} cancelled`;
      if (OrderFSM.canTransition(current.state, 'NEEDS_MANUAL_INTERVENTION')) {
        const manual = this.ledger.updateOrder(current.id, {
          state: 'NEEDS_MANUAL_INTERVENTION',
          rejectReason: manualReason,
          updatedAtMs: this.clock.now(),
        });
        if (manual) {
          this.onOrderUpdate?.(manual);
          this.emitToast('error', `Manual Intervention Needed: ${manual.contractLabel}`, manualReason);
        }
        return { handled: true, order: manual };
      }
      return { handled: true, order: current };
    }

    return { handled: false, order: null };
  }

  private async recoverOrderAfterFailedCancelOrReplace(
    localOrderId: string,
    brokerOrderId: string,
    accountNumber: string | undefined,
    reason: string,
  ): Promise<LocalOrderRecord | null> {
    const current = this.ledger.findOrderById(localOrderId);
    if (!current || TERMINAL_ORDER_STATES.has(current.state)) {
      return current;
    }
    if (current.state !== 'CANCEL_REQUESTED' && current.state !== 'REPLACING') {
      return current;
    }

    if (accountNumber && this.mcpClient.getTransportState() === 'READY') {
      try {
        let bo = brokerOrderId
          ? await this.fetchSingleBrokerOrder(brokerOrderId, accountNumber, {
              syncToLedger: false,
              skipListFallback: true,
            })
          : null;
        let prefetchedRecentOrders: BrokerOrder[] | undefined;
        if (!bo) {
          const orders = await this.mcpClient.getOptionOrders(
            accountNumber,
            RequestLane.URGENT_TRADING,
            { maxPages: 2 },
          );
          prefetchedRecentOrders = orders;
          this.stateProvider.updateBrokerOrders(orders, accountNumber);
          bo =
            orders.find((o) => o.brokerOrderId === brokerOrderId) ??
            orders.find((o) => o.refId && o.refId === current.refId) ??
            null;
        }
        if (bo) {
          const mapped = OrderFSM.mapBrokerOrderState(bo);
          // Native replace timeout/5xx safety (H-4 / P0-1): when recovering a REPLACING order whose
          // old brokerOrderId shows CANCELLED, the broker may have atomically created (and even
          // already filled) brk-new before the timeout/5xx. ALWAYS inspect recent broker orders
          // (open + filled) before finalizing to CANCELLED and unlocking!
          if (current.state === 'REPLACING' && mapped === 'CANCELLED') {
            const saga = current.sagaId ? this.ledger.getSaga(current.sagaId) : null;
            const replaceRecovery = await this.recoverCancelledReplaceOrder({
              current,
              cancelledOldOrder: bo,
              accountNumber,
              saga,
              correlationId: randomUUID(),
              prefetchedRecentOrders,
            });
            if (replaceRecovery.handled) {
              return replaceRecovery.order;
            }
          }

          // Keep explicit broker pending_cancel / cancelling in CANCEL_REQUESTED (do NOT escalate
          // to NEEDS_MANUAL_INTERVENTION) so flattenPosition's wait loop polls until terminal.
          const targetState: OrderState =
            mapped === 'CANCEL_REQUESTED'
              ? 'CANCEL_REQUESTED'
              : CONTRACT_LOCKING_STATES.has(mapped)
                ? 'NEEDS_MANUAL_INTERVENTION'
                : mapped;
          if (OrderFSM.canTransition(current.state, targetState)) {
            const updated = this.ledger.updateOrder(current.id, {
              brokerOrderId: bo.brokerOrderId,
              state: targetState,
              filledQuantity: Math.max(current.filledQuantity, bo.processedQuantity),
              rejectReason:
                targetState === 'NEEDS_MANUAL_INTERVENTION' ? reason : (bo.rejectReason ?? current.rejectReason),
              updatedAtMs: this.clock.now(),
            });
            if (updated) this.onOrderUpdate?.(updated);
            this.clearOrderSubmitEpochIfTerminal(updated);
            return updated;
          }
        }
      } catch {
        // Broker unreachable — fall through to NEEDS_MANUAL_INTERVENTION
      }
    }

    if (OrderFSM.canTransition(current.state, 'NEEDS_MANUAL_INTERVENTION')) {
      const manual = this.ledger.updateOrder(current.id, {
        state: 'NEEDS_MANUAL_INTERVENTION',
        rejectReason: reason,
        updatedAtMs: this.clock.now(),
      });
      if (manual) {
        this.onOrderUpdate?.(manual);
        this.emitToast('error', `Manual Intervention Needed: ${manual.contractLabel}`, reason);
      }
      return manual;
    }

    return current;
  }

  // -------------------------------------------------------------------------
  // Cancel & Cancel All (Immediate CancelEpoch bump + AbortController)
  // -------------------------------------------------------------------------

  async cancelOrder(
    brokerOrderId: string,
    internalOpts?: {
      suppressStateMutated?: boolean;
      suppressOptimisticBroadcast?: boolean;
      enforceAccountNumber?: string;
    },
  ): Promise<{ brokerOrderId: string; brokerState: string | null; order: LocalOrderRecord | null }> {
    const correlationId = randomUUID();
    const localOrder = this.ledger.findOrderByBrokerOrderId(brokerOrderId);
    const brokerOrder = this.stateProvider
      .getBrokerOrders(localOrder?.accountNumber)
      .find((o) => o.brokerOrderId === brokerOrderId);
    const ownerAcct = brokerOrder?.accountNumber ?? localOrder?.accountNumber;
    if (
      internalOpts?.enforceAccountNumber &&
      ownerAcct &&
      ownerAcct !== internalOpts.enforceAccountNumber
    ) {
      throw new ExecutionError(
        `Order account (${ownerAcct}) does not match active cockpit account (${internalOpts.enforceAccountNumber})`,
        'ACCOUNT_MISMATCH',
        409,
      );
    }
    const optionId = brokerOrder?.legs[0]?.optionId ?? localOrder?.optionId;
    const accountNumber =
      brokerOrder?.accountNumber ??
      localOrder?.accountNumber ??
      this.stateProvider.getActiveAccountNumber() ??
      undefined;

    // IMMEDIATELY preempt any active ReplaceSaga — NEVER wait on ReplaceSaga!
    this.bumpCancelEpoch(optionId);

    const now = this.clock.now();
    let cancelRequestedUpdate: LocalOrderRecord | null = null;
    this.ledger.runInTransaction(() => {
      if (localOrder && !TERMINAL_ORDER_STATES.has(localOrder.state)) {
        if (OrderFSM.canTransition(localOrder.state, 'CANCEL_REQUESTED')) {
          cancelRequestedUpdate = this.ledger.updateOrder(localOrder.id, {
            state: 'CANCEL_REQUESTED',
            updatedAtMs: now,
          });
        }
      }

      this.ledger.appendAuditEvent({
        tsMs: now,
        eventType: 'ORDER_CANCEL_REQUESTED',
        correlationId,
        refId: localOrder?.refId ?? null,
        orderId: localOrder?.id ?? null,
        payload: { brokerOrderId, optionId: optionId ?? null },
      });
    });
    if (cancelRequestedUpdate) {
      this.onOrderUpdate?.(cancelRequestedUpdate);
    }

    let cancelResp: BrokerOrder | { cancelled: true; brokerOrderId: string };
    try {
      cancelResp = await this.mcpClient.cancelOptionOrder(brokerOrderId, accountNumber);
    } catch (err) {
      if (
        isCancelAlreadyTerminalError(err) &&
        accountNumber &&
        this.mcpClient.getTransportState() === 'READY'
      ) {
        const alreadyTerminal = await this.fetchSingleBrokerOrder(
          brokerOrderId,
          accountNumber,
        ).catch(() => null);
        if (alreadyTerminal) {
          const mapped = OrderFSM.mapBrokerOrderState(alreadyTerminal);
          if (mapped === 'FILLED' || mapped === 'CANCELLED' || mapped === 'REJECTED') {
            const syncedLocal = localOrder ? this.ledger.findOrderById(localOrder.id) : null;
            if (!internalOpts?.suppressOptimisticBroadcast) {
              this.notifyOptimisticStateChanged();
            }
            if (!internalOpts?.suppressStateMutated) {
              this.onStateMutated?.(accountNumber);
            }
            return { brokerOrderId, brokerState: alreadyTerminal.state, order: syncedLocal };
          }
        }
      }
      if (localOrder) {
        const msg = err instanceof Error ? err.message : String(err);
        const recovered = await this.recoverOrderAfterFailedCancelOrReplace(
          localOrder.id,
          brokerOrderId,
          accountNumber,
          `Cancel failed: ${msg}`,
        );
        if (
          isCancelAlreadyTerminalError(err) &&
          recovered &&
          (recovered.state === 'FILLED' ||
            recovered.state === 'CANCELLED' ||
            recovered.state === 'REJECTED')
        ) {
          if (!internalOpts?.suppressOptimisticBroadcast) {
            this.notifyOptimisticStateChanged();
          }
          if (!internalOpts?.suppressStateMutated) {
            this.onStateMutated?.(accountNumber);
          }
          return { brokerOrderId, brokerState: recovered.state.toLowerCase(), order: recovered };
        }
      }
      throw err;
    }

    let resolvedBrokerState: string | null = null;
    let cancelConfirmedTerminal = false;
    if ('state' in cancelResp && accountNumber) {
      this.upsertBrokerOrderInCache(cancelResp, accountNumber);
      resolvedBrokerState = cancelResp.state;
      cancelConfirmedTerminal = !isBrokerOrderOpen(cancelResp);
    } else if ('state' in cancelResp) {
      resolvedBrokerState = cancelResp.state;
      cancelConfirmedTerminal = !isBrokerOrderOpen(cancelResp);
    } else if (accountNumber) {
      const existingBroker = this.stateProvider
        .getBrokerOrders(accountNumber)
        .find((o) => o.brokerOrderId === brokerOrderId);
      if (existingBroker && !isBrokerOrderOpen(existingBroker)) {
        resolvedBrokerState = existingBroker.state;
        cancelConfirmedTerminal = true;
      } else if (existingBroker && existingBroker.state.toLowerCase() !== 'pending_cancel') {
        this.upsertBrokerOrderInCache(
          {
            ...existingBroker,
            state: 'pending_cancel',
            updatedAtMs: this.clock.now(),
          },
          accountNumber,
        );
        resolvedBrokerState = 'pending_cancel';
      } else if (existingBroker) {
        resolvedBrokerState = existingBroker.state;
      }
    }
    let updatedLocal = localOrder ? this.ledger.findOrderById(localOrder.id) : null;
    if ('state' in cancelResp && updatedLocal && !TERMINAL_ORDER_STATES.has(updatedLocal.state)) {
      const nextState = OrderFSM.mapBrokerOrderState(cancelResp);
      if (OrderFSM.canTransition(updatedLocal.state, nextState)) {
        updatedLocal = this.ledger.updateOrder(updatedLocal.id, {
          state: nextState,
          filledQuantity: Math.max(updatedLocal.filledQuantity, cancelResp.processedQuantity),
          updatedAtMs: this.clock.now(),
        });
        if (updatedLocal) this.onOrderUpdate?.(updatedLocal);
        this.clearOrderSubmitEpochIfTerminal(updatedLocal);
      }
    }

    if (!cancelConfirmedTerminal && accountNumber) {
      this.watchPendingCancelSettlement(brokerOrderId, accountNumber);
    }

    if (!internalOpts?.suppressOptimisticBroadcast) {
      this.notifyOptimisticStateChanged();
    }
    if (!internalOpts?.suppressStateMutated) {
      this.onStateMutated?.(accountNumber);
    }
    return { brokerOrderId, brokerState: resolvedBrokerState, order: updatedLocal };
  }

  async cancelAllOrders(accountNumber?: string): Promise<CancelAllResult> {
    // IMMEDIATELY preempt ALL active ReplaceSagas across every contract
    this.bumpCancelEpoch();

    const trimmedAccount = accountNumber?.trim();
    const acct =
      (trimmedAccount && trimmedAccount.length > 0 ? trimmedAccount : undefined) ??
      this.stateProvider.getActiveAccountNumber() ??
      undefined;
    const cachedOpen = this.stateProvider
      .getBrokerOrders(acct)
      .filter((o) => isBrokerOrderOpen(o) && (!acct || o.accountNumber === acct));

    const attemptedIds = new Set<string>(cachedOpen.map((o) => o.brokerOrderId));

    // Fire cancels for ALL currently known open orders at t=0ms in parallel, while concurrently
    // fetching fresh broker open orders to sweep any external/phone-app orders!
    const [cachedOutcomes, freshOrdersRes] = await Promise.all([
      Promise.allSettled(
        cachedOpen.map((o) =>
          this.cancelOrder(o.brokerOrderId, {
            suppressStateMutated: true,
            suppressOptimisticBroadcast: true,
          }),
        ),
      ),
      acct && this.mcpClient.getTransportState() === 'READY'
        ? this.mcpClient
            .getOptionOrders(acct, RequestLane.URGENT_TRADING, {
              stateGroup: 'open',
              maxPages: 3,
            })
            .then((orders) => {
              this.mergeOpenBrokerOrdersIntoCache(orders, acct);
              return orders;
            })
            .catch(() => null)
        : Promise.resolve(null),
    ]);

    const extraOpen = (freshOrdersRes ?? []).filter(
      (o) => isBrokerOrderOpen(o) && (!acct || o.accountNumber === acct) && !attemptedIds.has(o.brokerOrderId),
    );
    const extraOutcomes =
      extraOpen.length > 0
        ? await Promise.allSettled(
            extraOpen.map((o) =>
              this.cancelOrder(o.brokerOrderId, {
                suppressStateMutated: true,
                suppressOptimisticBroadcast: true,
              }),
            ),
          )
        : [];

    const allTargets = [...cachedOpen, ...extraOpen];
    const allResults = [...cachedOutcomes, ...extraOutcomes];

    const cancelledIds: string[] = [];
    const failedIds: Array<{ brokerOrderId: string; error: string }> = [];
    for (let i = 0; i < allTargets.length; i++) {
      const target = allTargets[i]!;
      const outcome = allResults[i]!;
      if (outcome.status === 'fulfilled') {
        cancelledIds.push(target.brokerOrderId);
      } else {
        failedIds.push({
          brokerOrderId: target.brokerOrderId,
          error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
        });
      }
    }

    this.ledger.appendAuditEvent({
      tsMs: this.clock.now(),
      eventType: 'ORDER_CANCEL_ALL',
      correlationId: randomUUID(),
      refId: null,
      orderId: null,
      payload: { accountNumber: acct ?? null, cancelledCount: cancelledIds.length, failedCount: failedIds.length },
    });

    if (allTargets.length > 0) {
      this.notifyOptimisticStateChanged();
      this.onStateMutated?.(acct);
    }

    return { cancelledIds, failedIds };
  }

  // -------------------------------------------------------------------------
  // ReplaceSaga (Limit Walk)
  // -------------------------------------------------------------------------

  async walkOrder(
    rawReq: OrderWalkRequest,
    internalOpts?: {
      suppressStateMutated?: boolean;
      preFetchedQuote?: OptionContractQuote | null;
      telemetryCtx?: OrderTelemetryContext;
      marketHours?: 'regular_hours' | 'regular_curb_hours';
      enforceAccountNumber?: string;
      clampToFavorablePostCancelNbbo?: boolean;
      panicFloorSubCents?: number;
      panicCeilingSubCents?: number;
    },
  ): Promise<WalkOrderResult> {
    return this.withUrgentSaga(() => this.walkOrderInternal(rawReq, internalOpts));
  }

  private async walkOrderInternal(
    rawReq: OrderWalkRequest,
    internalOpts?: {
      suppressStateMutated?: boolean;
      preFetchedQuote?: OptionContractQuote | null;
      telemetryCtx?: OrderTelemetryContext;
      marketHours?: 'regular_hours' | 'regular_curb_hours';
      enforceAccountNumber?: string;
      clampToFavorablePostCancelNbbo?: boolean;
      panicFloorSubCents?: number;
      panicCeilingSubCents?: number;
    },
  ): Promise<WalkOrderResult> {
    if (this.isStartupReconciling()) {
      throw new ExecutionError(
        'Startup reconciliation in progress; trading temporarily locked until complete',
        'STARTUP_RECONCILING',
        503,
      );
    }

    const req = OrderWalkRequestSchema.parse(rawReq);
    const policy = this.ledger.getRiskPolicy();
    if (policy.mode !== 'LIVE') {
      throw new ExecutionError('Cannot walk order in READ_ONLY mode', 'READ_ONLY_MODE', 422);
    }
    if (this.mcpClient.getTransportState() === 'SCHEMA_MISMATCH') {
      throw new McpSchemaMismatchError(
        this.mcpClient.getTransportMessage() ?? 'Trading locked due to MCP schema mismatch',
      );
    }

    let localParent = this.ledger.findOrderByBrokerOrderId(req.brokerOrderId);
    const foundBrokerOrder = this.stateProvider
      .getBrokerOrders(localParent?.accountNumber)
      .find((o) => o.brokerOrderId === req.brokerOrderId);
    if (!foundBrokerOrder) {
      throw new ExecutionError(`Broker order ${req.brokerOrderId} not found`, 'ORDER_NOT_FOUND', 404);
    }
    if (
      internalOpts?.enforceAccountNumber &&
      foundBrokerOrder.accountNumber !== internalOpts.enforceAccountNumber
    ) {
      throw new ExecutionError(
        `Order account (${foundBrokerOrder.accountNumber}) does not match active cockpit account (${internalOpts.enforceAccountNumber})`,
        'ACCOUNT_MISMATCH',
        409,
      );
    }
    let brokerOrder: BrokerOrder = foundBrokerOrder;
    if (brokerOrder.isMultiLeg || brokerOrder.legs.length !== 1) {
      throw new ExecutionError(
        'Limit walk is only supported for single-leg option orders',
        'MULTI_LEG_UNSUPPORTED',
        422,
      );
    }
    if (!isBrokerOrderOpen(brokerOrder)) {
      throw new ExecutionError(
        `Order ${req.brokerOrderId} is not open (state=${brokerOrder.state})`,
        'ORDER_NOT_OPEN',
        409,
      );
    }

    const leg = brokerOrder.legs[0]!;
    const optionId = leg.optionId;
    const action: OptionAction = sideEffectToAction(leg.side, leg.positionEffect);

    const sagaId = randomUUID();
    const correlationId = randomUUID();
    const startEpoch = this.getEffectiveCancelEpoch(optionId);
    const controller = new AbortController();
    const unregisterController = this.registerReplaceController(optionId, controller);

    // Atomic contract lock + active saga check + ReplaceSaga insert inside BEGIN IMMEDIATE
    const now = this.clock.now();
    this.ledger.runImmediateTransaction(() => {
      const locks = this.ledger.findLockingOrdersByOptionId(
        optionId,
        localParent ? new Set([localParent.id]) : undefined,
        brokerOrder.accountNumber,
      );
      if (
        locks.length > 0 ||
        (localParent && localParent.state === 'REPLACING') ||
        this.ledger.hasRunningSaga(optionId, undefined, brokerOrder.accountNumber)
      ) {
        throw new ExecutionError(
          `Contract ${optionId} is currently locked by another in-flight order or active saga`,
          'CONTRACT_LOCKED',
          409,
        );
      }
      this.ledger.insertSaga({
        id: sagaId,
        sagaType: 'REPLACE',
        accountNumber: brokerOrder.accountNumber,
        optionId,
        state: 'RUNNING',
        context: {
          brokerOrderId: req.brokerOrderId,
          oldPriceSubCents: brokerOrder.limitPriceSubCents,
          newLimitPriceSubCents: req.newLimitPriceSubCents,
        },
        createdAtMs: now,
        updatedAtMs: now,
      });
    });

    try {
      // Pre-validate fresh quote, tick, and ALL guardrails BEFORE touching/cancelling the resting order!
      const suppliedQuote = internalOpts?.preFetchedQuote ?? null;
      const walkQuoteMaxAgeMs = this.getUrgentQuoteMaxAgeMs(
        suppliedQuote?.expirationDate ?? leg.expirationDate,
      );
      const preQuote =
        suppliedQuote &&
        this.clock.now() - suppliedQuote.quoteAsOfMs <= walkQuoteMaxAgeMs
          ? suppliedQuote
          : await this.ensureFreshQuote(
              optionId,
              brokerOrder.accountNumber,
              walkQuoteMaxAgeMs,
              RequestLane.URGENT_TRADING,
            );
      if (!preQuote) {
        throw new ExecutionError('Cannot walk order without a live quote', 'QUOTE_UNAVAILABLE', 422);
      }
      if (!isValidTickPrice(req.newLimitPriceSubCents, preQuote.minTicks)) {
        throw new ExecutionError(
          `New limit price violates min_ticks for ${preQuote.symbol}`,
          'INVALID_TICK_INCREMENT',
          422,
        );
      }

      const preservedParentMarketHours: 'regular_hours' | 'regular_curb_hours' =
        internalOpts?.marketHours ??
        (localParent?.marketHours === 'regular_curb_hours'
          ? 'regular_curb_hours'
          : 'regular_hours');
      const walkRouting = resolveOptionSessionRouting({
        nowMs: this.clock.now(),
        symbol: preQuote.symbol,
        expirationDate: preQuote.expirationDate,
        settleOnOpen: preQuote.settleOnOpen,
        ignoreMarketClosed: this.ignoreMarketClosed,
      });
      const walkMarketHours: 'regular_hours' | 'regular_curb_hours' = walkRouting.isExtendedOrAllHours
        ? 'regular_curb_hours'
        : preservedParentMarketHours;
      const preWalkIntent: SingleLegOrderIntent = {
        accountNumber: brokerOrder.accountNumber,
        optionId,
        symbol: preQuote.symbol,
        strikeSubCents: preQuote.strikeSubCents,
        expirationDate: preQuote.expirationDate,
        optionType: preQuote.optionType,
        action,
        quantity: brokerOrder.remainingQuantity,
        limitPriceSubCents: req.newLimitPriceSubCents,
        timeInForce: brokerOrder.timeInForce === 'gtc' ? 'gtc' : 'gfd',
        marketHours: walkMarketHours,
        skipBrokerReview: true,
        ack0dte: true,
        ackWideSpread: true,
        ackCollarOverride: req.ackCollarOverride,
        panicFloorSubCents: internalOpts?.panicFloorSubCents,
        panicCeilingSubCents: internalOpts?.panicCeilingSubCents,
      };
      const preEvalRes = this.buildGuardEvaluation(
        preWalkIntent,
        preQuote,
        localParent ? new Set([localParent.id]) : undefined,
        {
          replacingCloseQty: leg.positionEffect === 'close' ? brokerOrder.remainingQuantity : 0,
          replacingBrokerOrderId: req.brokerOrderId,
        },
      );
      if (!preEvalRes.allowed) {
        throw new GuardRejectedError(preEvalRes);
      }

      // Path A: Native replace_option_order if broker supports it and order is replaceable
      if (this.mcpClient.getCapabilities()?.hasReplaceOptionOrder && brokerOrder.isReplaceable) {
        if (controller.signal.aborted || this.getEffectiveCancelEpoch(optionId) !== startEpoch) {
          throw new AbortError('ReplaceSaga aborted by CancelEpoch before native replace');
        }

        if (localParent && !TERMINAL_ORDER_STATES.has(localParent.state)) {
          OrderFSM.assertTransition(localParent.state, 'REPLACING');
          const marking = this.ledger.updateOrder(localParent.id, {
            state: 'REPLACING',
            sagaId,
            updatedAtMs: this.clock.now(),
          });
          if (marking) {
            localParent = marking;
            this.onOrderUpdate?.(marking);
          }
        }

        const replaceStartMs = performance.now();
        let replaced: BrokerOrder | null = null;
        try {
          replaced = await this.mcpClient.replaceOptionOrder({
            brokerOrderId: req.brokerOrderId,
            accountNumber: brokerOrder.accountNumber,
            limitPriceDecimal: formatSubCentsToBrokerPrice(req.newLimitPriceSubCents, preQuote.minTicks),
            quantity: brokerOrder.remainingQuantity,
          });
          this.recordBrokerRttMs(Math.max(1, Math.round(performance.now() - replaceStartMs)));
        } catch (replaceErr) {
          const isDeterministic =
            replaceErr instanceof McpToolError && replaceErr.isDeterministicReject;
          const isReplaceUnsupported =
            isDeterministic &&
            /not.?replaceable|unsupported|cannot.?replace|replace.*not/i.test(replaceErr.message);
          const isAlreadyTerminal = isCancelAlreadyTerminalError(replaceErr);
          if (
            (!isReplaceUnsupported && !isDeterministic && !isAlreadyTerminal) ||
            controller.signal.aborted ||
            this.getEffectiveCancelEpoch(optionId) !== startEpoch
          ) {
            throw replaceErr;
          }
          const liveOrder = await this.fetchSingleBrokerOrder(
            req.brokerOrderId,
            brokerOrder.accountNumber,
          ).catch(() => null);
          if (controller.signal.aborted || this.getEffectiveCancelEpoch(optionId) !== startEpoch) {
            throw new AbortError('ReplaceSaga aborted by CancelEpoch during native-replace fallback check');
          }
          if (liveOrder) {
            const liveMapped = OrderFSM.mapBrokerOrderState(liveOrder);
            if (liveMapped === 'FILLED') {
              this.ledger.updateSaga(sagaId, {
                state: 'COMPLETED',
                context: {
                  mode: isReplaceUnsupported ? 'native_replace_fallback' : 'native_replace',
                  reason: 'Original order already filled before fallback cancel-replace',
                  filledQuantity: liveOrder.processedQuantity || liveOrder.quantity,
                },
                updatedAtMs: this.clock.now(),
              });
              if (!internalOpts?.suppressStateMutated) {
                this.onStateMutated?.(brokerOrder.accountNumber);
              }
              return { sagaId, aborted: true, reason: 'Original order already filled completely' };
            }
            if (liveMapped === 'CANCELLED') {
              if (!internalOpts?.suppressStateMutated) {
                this.onStateMutated?.(brokerOrder.accountNumber);
              }
              throw replaceErr;
            }
          }
          if (!isReplaceUnsupported || !liveOrder || !isBrokerOrderOpen(liveOrder)) {
            throw replaceErr;
          }
          brokerOrder = liveOrder;
          if (localParent) {
            localParent = this.ledger.findOrderById(localParent.id) ?? localParent;
          }
        }

        if (replaced) {
          const existingOrders = this.stateProvider.getBrokerOrders(brokerOrder.accountNumber);
          const filteredOrders = existingOrders.filter(
            (o) => o.brokerOrderId !== replaced.brokerOrderId && o.brokerOrderId !== req.brokerOrderId,
          );
          this.stateProvider.updateBrokerOrders([replaced, ...filteredOrders], brokerOrder.accountNumber);

          const rawReplacedState = OrderFSM.mapBrokerOrderState(replaced);
          const replacedProcessedQty =
            rawReplacedState === 'FILLED'
              ? Math.max(replaced.processedQuantity, replaced.quantity)
              : replaced.processedQuantity;
          const isRemainingOnlyPosDelta =
            replaced.quantity > 0 && replaced.quantity < brokerOrder.quantity;
          const localLegPriorFilled =
            localParent && brokerOrder.quantity > 0 && brokerOrder.quantity < localParent.quantity
              ? Math.max(0, localParent.filledQuantity - (localParent.quantity - brokerOrder.quantity))
              : (localParent?.filledQuantity ?? 0);
          const priorProcessedQty = isRemainingOnlyPosDelta
            ? 0
            : Math.max(brokerOrder.processedQuantity, localLegPriorFilled);
          const optimisticFillDelta = Math.max(0, replacedProcessedQty - priorProcessedQty);
          if (optimisticFillDelta > 0) {
            this.applyOptimisticReplaceFillPosition({
              accountNumber: brokerOrder.accountNumber,
              optionId,
              symbol: preQuote.symbol,
              strikeSubCents: preQuote.strikeSubCents,
              expirationDate: preQuote.expirationDate,
              optionType: preQuote.optionType,
              side: leg.side,
              positionEffect: leg.positionEffect,
              filledDelta: optimisticFillDelta,
              brokerOrder: replaced,
              fallbackLimitPriceSubCents: req.newLimitPriceSubCents,
              quote: preQuote,
            });
          }

          // Kill-switch race protection: if Cancel/Cancel-All fired while replaceOptionOrder was in flight,
          // immediately cancel the replacement order instead of leaving it working!
          if (controller.signal.aborted || this.getEffectiveCancelEpoch(optionId) !== startEpoch) {
            const reason = 'CancelEpoch bumped during native replace';
            let updatedLocal = localParent;
            const isRemainingOnlyReplace =
              localParent !== null && replaced.quantity > 0 && replaced.quantity < localParent.quantity;
            if (localParent) {
              const rawMappedState = OrderFSM.mapBrokerOrderState(replaced);
              const replacedProcessed =
                rawMappedState === 'FILLED'
                  ? Math.max(replaced.processedQuantity, replaced.quantity)
                  : replaced.processedQuantity;
              const preservedFilledQty = isRemainingOnlyReplace
                ? Math.max(
                    localParent.filledQuantity,
                    Math.min(localParent.quantity, localParent.quantity - replaced.quantity + replacedProcessed),
                  )
                : Math.max(localParent.filledQuantity, replacedProcessed);
              const nextState: OrderState = TERMINAL_ORDER_STATES.has(rawMappedState)
                ? rawMappedState
                : 'CANCEL_REQUESTED';
              updatedLocal = this.ledger.updateOrder(localParent.id, {
                brokerOrderId: replaced.brokerOrderId,
                limitPriceSubCents: req.newLimitPriceSubCents,
                state: nextState,
                filledQuantity: preservedFilledQty,
                updatedAtMs: this.clock.now(),
              });
              if (updatedLocal) this.onOrderUpdate?.(updatedLocal);
            }

            if (isBrokerOrderOpen(replaced)) {
              try {
                const cancelAccountNumber = localParent?.accountNumber ?? brokerOrder.accountNumber;
                const cancelResp = await this.mcpClient.cancelOptionOrder(
                  replaced.brokerOrderId,
                  cancelAccountNumber,
                );
                let cancelSettledTerminal = false;
                if ('state' in cancelResp) {
                  this.upsertBrokerOrderInCache(cancelResp, cancelAccountNumber);
                  const postCancelState = OrderFSM.mapBrokerOrderState(cancelResp);
                  if (TERMINAL_ORDER_STATES.has(postCancelState)) {
                    cancelSettledTerminal = true;
                    if (
                      updatedLocal &&
                      !TERMINAL_ORDER_STATES.has(updatedLocal.state) &&
                      OrderFSM.canTransition(updatedLocal.state, postCancelState)
                    ) {
                      const postCancelProcessed =
                        postCancelState === 'FILLED'
                          ? Math.max(cancelResp.processedQuantity, cancelResp.quantity)
                          : cancelResp.processedQuantity;
                      const postCancelFilledQty =
                        isRemainingOnlyReplace && localParent
                          ? Math.max(
                              updatedLocal.filledQuantity,
                              Math.min(
                                localParent.quantity,
                                localParent.quantity - replaced.quantity + postCancelProcessed,
                              ),
                            )
                          : Math.max(updatedLocal.filledQuantity, postCancelProcessed);
                      updatedLocal = this.ledger.updateOrder(updatedLocal.id, {
                        state: postCancelState,
                        filledQuantity: postCancelFilledQty,
                        updatedAtMs: this.clock.now(),
                      });
                      if (updatedLocal) this.onOrderUpdate?.(updatedLocal);
                    }
                  }
                }
                if (!cancelSettledTerminal) {
                  this.watchPendingCancelSettlement(replaced.brokerOrderId, cancelAccountNumber);
                }
              } catch (cancelErr) {
                if (updatedLocal) {
                  const msg = cancelErr instanceof Error ? cancelErr.message : String(cancelErr);
                  const recovered = await this.recoverOrderAfterFailedCancelOrReplace(
                    updatedLocal.id,
                    replaced.brokerOrderId,
                    localParent?.accountNumber ?? brokerOrder.accountNumber,
                    `Native replace preemption cancel failed: ${msg}`,
                  );
                  if (recovered) {
                    updatedLocal = recovered;
                  }
                }
              }
            }

            this.clearOrderSubmitEpochIfTerminal(updatedLocal);
            const abortNow = this.clock.now();
            this.ledger.runInTransaction(() => {
              this.ledger.updateSaga(sagaId, {
                state: 'ABORTED',
                context: {
                  mode: 'native_replace',
                  newBrokerOrderId: replaced.brokerOrderId,
                  reason,
                },
                updatedAtMs: abortNow,
              });
              this.ledger.appendAuditEvent({
                tsMs: abortNow,
                eventType: 'SAGA_REPLACE_ABORTED',
                correlationId,
                refId: updatedLocal?.refId ?? null,
                orderId: updatedLocal?.id ?? null,
                payload: {
                  sagaId,
                  mode: 'native_replace',
                  newBrokerOrderId: replaced.brokerOrderId,
                  reason,
                  optionId,
                },
              });
            });
            this.notifyOptimisticStateChanged();
            this.onStateMutated?.(brokerOrder.accountNumber);
            return { sagaId, aborted: true, reason };
          }

          let updatedLocal = localParent;
          const doneNow = this.clock.now();
          this.ledger.runInTransaction(() => {
            if (localParent) {
              const rawMappedState = OrderFSM.mapBrokerOrderState(replaced);
              const replacedProcessed =
                rawMappedState === 'FILLED'
                  ? Math.max(replaced.processedQuantity, replaced.quantity)
                  : replaced.processedQuantity;
              const isRemainingOnlyReplace =
                replaced.quantity > 0 && replaced.quantity < localParent.quantity;
              const preservedFilledQty = isRemainingOnlyReplace
                ? Math.max(
                    localParent.filledQuantity,
                    Math.min(localParent.quantity, localParent.quantity - replaced.quantity + replacedProcessed),
                  )
                : Math.max(localParent.filledQuantity, replacedProcessed);
              const nextState =
                rawMappedState === 'ACCEPTED_WORKING' && preservedFilledQty > 0
                  ? 'PARTIALLY_FILLED'
                  : rawMappedState;
              if (internalOpts?.telemetryCtx) {
                this.recordOrderTelemetry(localParent.id, {
                  ...internalOpts.telemetryCtx,
                  chaseSteps: internalOpts.telemetryCtx.chaseSteps + 1,
                });
              }
              updatedLocal = this.ledger.updateOrder(localParent.id, {
                brokerOrderId: replaced.brokerOrderId,
                limitPriceSubCents: req.newLimitPriceSubCents,
                state: nextState,
                filledQuantity: preservedFilledQty,
                updatedAtMs: doneNow,
              });
              if (nextState === 'FILLED' && updatedLocal) {
                const fillTelemetry = this.buildFillTelemetryPayload(updatedLocal, replaced, doneNow);
                this.ledger.appendAuditEvent({
                  tsMs: doneNow,
                  eventType: 'ORDER_FILLED',
                  correlationId,
                  refId: updatedLocal.refId,
                  orderId: updatedLocal.id,
                  payload: {
                    brokerOrderId: replaced.brokerOrderId,
                    filledQuantity: preservedFilledQty,
                    quantity: replaced.quantity,
                    ...fillTelemetry,
                  },
                });
              }
            }

            this.ledger.updateSaga(sagaId, {
              state: 'COMPLETED',
              context: { mode: 'native_replace', newBrokerOrderId: replaced.brokerOrderId },
              updatedAtMs: doneNow,
            });
            this.ledger.appendAuditEvent({
              tsMs: doneNow,
              eventType: 'SAGA_REPLACE_COMPLETED',
              correlationId,
              refId: updatedLocal?.refId ?? null,
              orderId: updatedLocal?.id ?? null,
              payload: { sagaId, mode: 'native_replace', newLimitPriceSubCents: req.newLimitPriceSubCents },
            });
          });
          if (updatedLocal) this.onOrderUpdate?.(updatedLocal);
          this.clearOrderSubmitEpochIfTerminal(updatedLocal);
          this.notifyOptimisticStateChanged();
          if (!internalOpts?.suppressStateMutated) {
            this.onStateMutated?.(brokerOrder.accountNumber);
          }
          return { sagaId, aborted: false, order: updatedLocal ?? undefined };
        }
      }

      // Path B: Cancel-then-replace saga
      if (controller.signal.aborted || this.getEffectiveCancelEpoch(optionId) !== startEpoch) {
        throw new AbortError('ReplaceSaga aborted by CancelEpoch before cancel-and-replace');
      }
      if (localParent && !TERMINAL_ORDER_STATES.has(localParent.state)) {
        OrderFSM.assertTransition(localParent.state, 'REPLACING');
        const marking = this.ledger.updateOrder(localParent.id, {
          state: 'REPLACING',
          sagaId,
          updatedAtMs: this.clock.now(),
        })!;
        this.onOrderUpdate?.(marking);
      }

      if (controller.signal.aborted || this.getEffectiveCancelEpoch(optionId) !== startEpoch) {
        throw new AbortError('ReplaceSaga aborted by CancelEpoch before broker cancel');
      }
      let cancelResp: BrokerOrder | { cancelled: true; brokerOrderId: string } | null = null;
      let terminalOld: BrokerOrder | null = null;
      let cancelRejectedAlreadyTerminal = false;
      try {
        cancelResp = await this.mcpClient.cancelOptionOrder(
          req.brokerOrderId,
          brokerOrder.accountNumber,
          controller.signal,
        );
      } catch (cancelErr) {
        if (!isCancelAlreadyTerminalError(cancelErr)) {
          throw cancelErr;
        }
        const liveOrder = await this.fetchSingleBrokerOrder(
          req.brokerOrderId,
          brokerOrder.accountNumber,
        ).catch(() => null);
        if (liveOrder && TERMINAL_ORDER_STATES.has(OrderFSM.mapBrokerOrderState(liveOrder))) {
          terminalOld = liveOrder;
          cancelRejectedAlreadyTerminal = true;
        } else {
          throw cancelErr;
        }
      }

      // Skip pollCancelledOrderTerminal when cancelOptionOrder already returns a terminal BrokerOrder
      terminalOld =
        terminalOld ??
        (cancelResp ? this.extractTerminalCancelOrder(cancelResp, brokerOrder.accountNumber) : null) ??
        (await this.pollCancelledOrderTerminal({
          brokerOrderId: req.brokerOrderId,
          accountNumber: brokerOrder.accountNumber,
          optionId,
          controller,
          startEpoch,
          abortMessage: 'ReplaceSaga aborted by user cancel',
        }));

      // Atomic CancelEpoch check before submitting replacement!
      if (controller.signal.aborted || this.getEffectiveCancelEpoch(optionId) !== startEpoch) {
        throw new AbortError('ReplaceSaga aborted by CancelEpoch before replacement submit');
      }

      if (!terminalOld) {
        this.ledger.updateSaga(sagaId, {
          state: 'FAILED',
          context: { reason: 'Old order did not reach terminal cancel state in time' },
          updatedAtMs: this.clock.now(),
        });
        throw new ExecutionError(
          'Old order did not reach terminal state in time; replacement not submitted',
          'CANCEL_TIMEOUT',
          504,
        );
      }

      const localLegFilled =
        localParent && terminalOld.quantity > 0 && terminalOld.quantity < localParent.quantity
          ? Math.max(0, localParent.filledQuantity - (localParent.quantity - terminalOld.quantity))
          : (localParent?.filledQuantity ?? 0);
      const confirmedFilled =
        OrderFSM.mapBrokerOrderState(terminalOld) === 'FILLED'
          ? terminalOld.quantity
          : Math.max(terminalOld.processedQuantity, brokerOrder.processedQuantity, localLegFilled);
      const remainingQty = Math.max(0, terminalOld.quantity - confirmedFilled);
      if (remainingQty <= 0) {
        this.syncBrokerOrdersToLedger([terminalOld]);
        this.ledger.updateSaga(sagaId, {
          state: 'COMPLETED',
          context: { reason: 'Old order already completely filled before replace', filledQuantity: confirmedFilled },
          updatedAtMs: this.clock.now(),
        });
        this.notifyOptimisticStateChanged();
        if (!internalOpts?.suppressStateMutated) {
          this.emitToast('info', 'Walk Skipped', 'Original order filled completely during cancel.');
          this.onStateMutated?.(brokerOrder.accountNumber);
        }
        return { sagaId, aborted: true, reason: 'Original order already filled completely' };
      }
      if (cancelRejectedAlreadyTerminal) {
        this.ledger.updateSaga(sagaId, {
          state: 'ABORTED',
          context: {
            reason: 'Old order was already terminal before cancel',
            brokerState: terminalOld.state,
            filledQuantity: confirmedFilled,
          },
          updatedAtMs: this.clock.now(),
        });
        if (!internalOpts?.suppressStateMutated) {
          this.onStateMutated?.(brokerOrder.accountNumber);
        }
        return { sagaId, aborted: true, reason: `Original order already ${terminalOld.state}` };
      }

      this.upsertBrokerOrderInCache(terminalOld, brokerOrder.accountNumber);
      this.syncBrokerOrdersToLedger([terminalOld]);

      // Refresh broker option positions after cancel confirmation (skipped on open legs; option_ids filtered on close legs)
      // When close-leg position convergence runs and preQuote age exceeds 50% of urgentQuoteMaxAgeMs,
      // refresh the live quote in parallel to eliminate a sequential post-cancel quote RTT.
      const urgentQuoteMaxAgeMs = this.getUrgentQuoteMaxAgeMs(preQuote.expirationDate);
      const shouldParallelRefreshQuote =
        leg.positionEffect === 'close' &&
        this.clock.now() - preQuote.quoteAsOfMs > urgentQuoteMaxAgeMs * 0.5;
      const [, parallelQuote] = await Promise.all([
        this.refreshPositionsAfterCancel({
          accountNumber: brokerOrder.accountNumber,
          optionId,
          positionEffect: leg.positionEffect,
          requiredAvailableQty: remainingQty,
          replacingBrokerOrderId: req.brokerOrderId,
          controller,
          startEpoch,
          abortMessage: 'ReplaceSaga aborted by CancelEpoch during position convergence',
        }),
        shouldParallelRefreshQuote
          ? this.ensureFreshQuote(
              optionId,
              brokerOrder.accountNumber,
              Math.floor(urgentQuoteMaxAgeMs * 0.5),
              RequestLane.URGENT_TRADING,
            )
          : Promise.resolve(null),
      ]);

      // Reuse parallelQuote/cached/preQuote if still fresh (within urgent staleness budget), else refresh on Lane 0
      const latestCachedQuote = this.stateProvider.getQuote(optionId);
      let candidateQuote = parallelQuote ?? preQuote;
      if (latestCachedQuote && latestCachedQuote.quoteAsOfMs > candidateQuote.quoteAsOfMs) {
        candidateQuote = latestCachedQuote;
      }
      const freshQuote =
        this.clock.now() - candidateQuote.quoteAsOfMs <= urgentQuoteMaxAgeMs
          ? candidateQuote
          : ((await this.ensureFreshQuote(
              optionId,
              brokerOrder.accountNumber,
              urgentQuoteMaxAgeMs,
              RequestLane.URGENT_TRADING,
            )) ?? candidateQuote);

      // Guard against stale pre-cancel price leak on Path-B cancel-then-replace:
      // if live NBBO improved favorably during cancel/position-convergence, clamp limit favorably
      // so sells never undercut the live post-cancel bid and buys never overpay above live ask.
      let effectiveLimitPriceSubCents = req.newLimitPriceSubCents;
      if (
        internalOpts?.clampToFavorablePostCancelNbbo &&
        freshQuote &&
        this.clock.now() - freshQuote.quoteAsOfMs <= urgentQuoteMaxAgeMs &&
        !freshQuote.overnightMarkOnly &&
        !freshQuote.overnightStaleRth
      ) {
        const minFloor = Math.max(1, freshQuote.minTicks.belowTickSubCents);
        const isCrossed =
          freshQuote.bidSubCents > 0 &&
          freshQuote.askSubCents > 0 &&
          freshQuote.bidSubCents > freshQuote.askSubCents;
        if (!isCrossed) {
          if (leg.side === 'sell' && freshQuote.bidSubCents > 0) {
            const freshBid = Math.max(
              minFloor,
              roundToTick(freshQuote.bidSubCents, freshQuote.minTicks, 'down'),
            );
            if (freshBid > effectiveLimitPriceSubCents) {
              effectiveLimitPriceSubCents = freshBid;
            }
          } else if (leg.side === 'buy' && freshQuote.askSubCents > 0) {
            const freshAsk = Math.max(
              minFloor,
              roundToTick(freshQuote.askSubCents, freshQuote.minTicks, 'up'),
            );
            if (freshAsk < effectiveLimitPriceSubCents) {
              effectiveLimitPriceSubCents = freshAsk;
            }
          }
        }
      }

      const childRefId = deriveDeterministicUuidV4(
        `walk:${req.brokerOrderId}:${effectiveLimitPriceSubCents}:${remainingQty}:${sagaId}`,
      );
      const childRouting = resolveOptionSessionRouting({
        nowMs: this.clock.now(),
        symbol: freshQuote.symbol,
        expirationDate: freshQuote.expirationDate,
        settleOnOpen: freshQuote.settleOnOpen,
        ignoreMarketClosed: this.ignoreMarketClosed,
      });
      const childMarketHours: 'regular_hours' | 'regular_curb_hours' =
        childRouting.isExtendedOrAllHours ? 'regular_curb_hours' : preservedParentMarketHours;
      const childIntent: SingleLegOrderIntent = {
        accountNumber: brokerOrder.accountNumber,
        optionId,
        symbol: freshQuote.symbol,
        strikeSubCents: freshQuote.strikeSubCents,
        expirationDate: freshQuote.expirationDate,
        optionType: freshQuote.optionType,
        action,
        quantity: remainingQty,
        limitPriceSubCents: effectiveLimitPriceSubCents,
        timeInForce: brokerOrder.timeInForce === 'gtc' ? 'gtc' : 'gfd',
        marketHours: childMarketHours,
        skipBrokerReview: true,
        ack0dte: true,
        ackWideSpread: true,
        ackCollarOverride:
          req.ackCollarOverride || effectiveLimitPriceSubCents !== req.newLimitPriceSubCents,
        panicFloorSubCents: internalOpts?.panicFloorSubCents,
        panicCeilingSubCents: internalOpts?.panicCeilingSubCents,
      };

      // Final CancelEpoch check right before write-ahead submit
      if (controller.signal.aborted || this.getEffectiveCancelEpoch(optionId) !== startEpoch) {
        throw new AbortError('ReplaceSaga aborted by CancelEpoch immediately before submit');
      }

      const nextTelemetryCtx = internalOpts?.telemetryCtx
        ? {
            ...internalOpts.telemetryCtx,
            chaseSteps: internalOpts.telemetryCtx.chaseSteps + 1,
          }
        : undefined;

      const submitRes = await this.submitOrder(
        { refId: childRefId, intent: childIntent },
        {
          parentOrderId: localParent?.id ?? null,
          sagaId,
          excludeLockOrderIds: localParent ? new Set([localParent.id]) : undefined,
          expectedCancelEpoch: startEpoch,
          suppressStateMutated: internalOpts?.suppressStateMutated,
          preFetchedQuote: freshQuote,
          telemetryCtx: nextTelemetryCtx,
          replacingBrokerOrderId: req.brokerOrderId,
        },
      );

      const pathBNow = this.clock.now();
      const childOrder = submitRes.order;
      const childFailed =
        childOrder.state === 'REJECTED' ||
        childOrder.state === 'GUARD_REJECTED' ||
        childOrder.state === 'NOT_FOUND_EXPIRED' ||
        childOrder.state === 'NEEDS_MANUAL_INTERVENTION' ||
        (childOrder.state === 'CANCELLED' && childOrder.filledQuantity === 0);

      if (childFailed) {
        const failReason = `Original order was cancelled, and replacement order ended in ${childOrder.state}${childOrder.rejectReason ? `: ${childOrder.rejectReason}` : ''} — NO resting order remains on broker book.`;
        this.ledger.runInTransaction(() => {
          this.ledger.updateSaga(sagaId, {
            state: 'FAILED',
            context: {
              oldBrokerOrderId: req.brokerOrderId,
              childOrderId: childOrder.id,
              childRefId,
              childState: childOrder.state,
              remainingQty,
              newLimitPriceSubCents: effectiveLimitPriceSubCents,
              reason: failReason,
            },
            updatedAtMs: pathBNow,
          });
          this.ledger.appendAuditEvent({
            tsMs: pathBNow,
            eventType: 'SAGA_REPLACE_FAILED',
            correlationId,
            refId: childRefId,
            orderId: childOrder.id,
            payload: {
              sagaId,
              oldBrokerOrderId: req.brokerOrderId,
              childState: childOrder.state,
              remainingQty,
              newLimitPriceSubCents: effectiveLimitPriceSubCents,
              reason: failReason,
            },
          });
        });
        return { sagaId, aborted: true, reason: failReason, order: childOrder };
      }

      this.ledger.runInTransaction(() => {
        this.ledger.updateSaga(sagaId, {
          state: 'COMPLETED',
          context: {
            oldBrokerOrderId: req.brokerOrderId,
            childOrderId: childOrder.id,
            childRefId,
            remainingQty,
            newLimitPriceSubCents: effectiveLimitPriceSubCents,
          },
          updatedAtMs: pathBNow,
        });
        this.ledger.appendAuditEvent({
          tsMs: pathBNow,
          eventType: 'SAGA_REPLACE_COMPLETED',
          correlationId,
          refId: childRefId,
          orderId: childOrder.id,
          payload: {
            sagaId,
            oldBrokerOrderId: req.brokerOrderId,
            remainingQty,
            newLimitPriceSubCents: effectiveLimitPriceSubCents,
          },
        });
      });

      return { sagaId, aborted: false, order: childOrder };
    } catch (err) {
      if (localParent) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.recoverOrderAfterFailedCancelOrReplace(
          localParent.id,
          req.brokerOrderId,
          brokerOrder.accountNumber,
          `Replace interrupted: ${msg}`,
        );
      }
      if (err instanceof AbortError) {
        const abortNow = this.clock.now();
        this.ledger.runInTransaction(() => {
          this.ledger.updateSaga(sagaId, {
            state: 'ABORTED',
            context: { reason: err.message },
            updatedAtMs: abortNow,
          });
          this.ledger.appendAuditEvent({
            tsMs: abortNow,
            eventType: 'SAGA_REPLACE_ABORTED',
            correlationId,
            refId: localParent?.refId ?? null,
            orderId: localParent?.id ?? null,
            payload: { sagaId, reason: err.message, optionId },
          });
        });
        return { sagaId, aborted: true, reason: err.message };
      }
      this.ledger.updateSaga(sagaId, {
        state: 'FAILED',
        context: { error: err instanceof Error ? err.message : String(err) },
        updatedAtMs: this.clock.now(),
      });
      throw err;
    } finally {
      unregisterController();
    }
  }

  // -------------------------------------------------------------------------
  // FlattenSaga (Eventual-Consistency-Safe Panic Exit for Long & Short)
  // -------------------------------------------------------------------------

  async flattenPosition(
    rawReq: OrderFlattenRequest & { refId?: string },
    internalOpts?: { refId?: string; onBeforeCancelOrders?: () => number | undefined },
  ): Promise<FlattenResult> {
    return this.withUrgentSaga(() => this.flattenPositionInternal(rawReq, internalOpts));
  }

  private async flattenPositionInternal(
    rawReq: OrderFlattenRequest & { refId?: string },
    internalOpts?: { refId?: string; onBeforeCancelOrders?: () => number | undefined },
  ): Promise<FlattenResult> {
    if (this.isStartupReconciling()) {
      throw new ExecutionError(
        'Startup reconciliation in progress; trading temporarily locked until complete',
        'STARTUP_RECONCILING',
        503,
      );
    }

    const req = OrderFlattenRequestSchema.parse(rawReq);
    const explicitRefId = internalOpts?.refId ?? rawReq.refId;
    const policy = this.ledger.getRiskPolicy();
    if (policy.mode !== 'LIVE') {
      throw new ExecutionError('Cannot flatten position in READ_ONLY mode', 'READ_ONLY_MODE', 422);
    }
    const transportState = this.mcpClient.getTransportState();
    if (transportState === 'SCHEMA_MISMATCH') {
      throw new McpSchemaMismatchError(
        this.mcpClient.getTransportMessage() ?? 'Trading locked due to MCP schema mismatch',
      );
    }
    if (transportState !== 'READY') {
      throw new ExecutionError(
        `Cannot flatten while MCP transport is not ready (${transportState})`,
        'TRANSPORT_NOT_READY',
        503,
      );
    }

    const account =
      this.stateProvider.getAccounts().find((a) => a.accountNumber === req.accountNumber) ?? null;
    if (!account) {
      throw new ExecutionError(
        `Account ${req.accountNumber} was not found in connected Robinhood accounts`,
        'ACCOUNT_NOT_FOUND',
        404,
      );
    }
    if (!account.agenticAllowed) {
      throw new ExecutionError(
        `Account ${req.accountNumber} is read-only (agentic_allowed is disabled)`,
        'ACCOUNT_READ_ONLY',
        422,
      );
    }

    const sagaId = randomUUID();
    const correlationId = randomUUID();

    if (this.ledger.hasRunningFlattenSaga(req.optionId, undefined, req.accountNumber)) {
      throw new ExecutionError(
        `Contract ${req.optionId} is already locked by an active flatten saga`,
        'CONTRACT_LOCKED',
        409,
      );
    }

    // Preempt any running SMART chase / REPLACE saga so Panic Flatten is never blocked by 409 CONTRACT_LOCKED
    this.bumpCancelEpoch(req.optionId);
    const readPreemptableLocks = () => {
      const hasReplaceSaga = this.ledger
        .listActiveSagasForOption(req.optionId, req.accountNumber)
        .some((s) => s.sagaType === 'REPLACE');
      const locks = this.ledger.findLockingOrdersByOptionId(
        req.optionId,
        undefined,
        req.accountNumber,
      );
      const hasReplacingLock = locks.some((o) => o.state === 'REPLACING');
      const cancelRequestedLocks = locks.filter((o) => o.state === 'CANCEL_REQUESTED');
      const hasCancelRequestedLock = cancelRequestedLocks.length > 0;
      return { hasReplaceSaga, hasReplacingLock, hasCancelRequestedLock, cancelRequestedLocks };
    };
    for (let wait = 0; wait < 7; wait++) {
      if (this.ledger.hasRunningFlattenSaga(req.optionId, undefined, req.accountNumber)) {
        break;
      }
      let lockState = readPreemptableLocks();
      if (!lockState.hasReplaceSaga && !lockState.hasReplacingLock && !lockState.hasCancelRequestedLock) {
        break;
      }
      await Promise.resolve();
      lockState = readPreemptableLocks();
      if (!lockState.hasReplaceSaga && !lockState.hasReplacingLock && !lockState.hasCancelRequestedLock) {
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
                this.fetchSingleBrokerOrder(boId, req.accountNumber, { skipListFallback: true }),
              ),
            );
            resolvedAllViaSingle = singleResults.every((r) => r !== null);
          }
          if (!resolvedAllViaSingle) {
            const orders = await this.mcpClient.getOptionOrders(
              req.accountNumber,
              RequestLane.URGENT_TRADING,
              { maxPages: 2 },
            );
            this.stateProvider.updateBrokerOrders(orders, req.accountNumber);
            this.syncBrokerOrdersToLedger(orders);
          }
        } catch {
          // Best-effort sync while waiting for preempted cancel to settle terminal
        }
        lockState = readPreemptableLocks();
        if (!lockState.hasReplaceSaga && !lockState.hasReplacingLock && !lockState.hasCancelRequestedLock) {
          break;
        }
      }
      if (wait < 6) {
        await this.clock.sleep(
          lockState.hasCancelRequestedLock
            ? this.getFlattenCancelPollDelayMs(wait)
            : this.getSagaPollDelayMs(wait),
        );
      }
    }

    const now = this.clock.now();

    // Atomic contract lock + concurrent active saga guard inside BEGIN IMMEDIATE
    this.ledger.runImmediateTransaction(() => {
      const locks = this.ledger.findLockingOrdersByOptionId(
        req.optionId,
        undefined,
        req.accountNumber,
      );
      if (
        locks.length > 0 ||
        this.ledger.hasRunningSaga(req.optionId, undefined, req.accountNumber)
      ) {
        throw new ExecutionError(
          `Contract ${req.optionId} is locked by an in-flight local order or active saga`,
          'CONTRACT_LOCKED',
          409,
        );
      }
      this.ledger.insertSaga({
        id: sagaId,
        sagaType: 'FLATTEN',
        accountNumber: req.accountNumber,
        optionId: req.optionId,
        state: 'RUNNING',
        context: { aggressionTicks: req.aggressionTicks, maxQuantity: req.maxQuantity ?? null },
        createdAtMs: now,
        updatedAtMs: now,
      });
    });

    let cancelledTriggersCount = 0;
    const formatDisarmNote = (n: number): string =>
      n > 0
        ? ` Note: ${n} armed ${n === 1 ? 'trigger was' : 'triggers were'} disarmed — re-arm TP/SL if still open.`
        : '';

    try {
      // 1. Pre-cancel snapshot of target position (option_ids-filtered to isolate concurrent Flatten-All calls),
      //    open orders, AND live quote concurrently on Lane 0.
      //    Use 750ms maxAge upfront so 0DTE contracts never accept an 800-1000ms cached quote in Step 1
      //    only to fail Step 2's 750ms freshness check and trigger a sequential double-fetch!
      const initialQuoteMaxAgeMs = 750;
      const [prePositions, preOrders, preQuoteInitial] = await Promise.all([
        this.mcpClient.getOptionPositions(
          req.accountNumber,
          RequestLane.URGENT_TRADING,
          undefined,
          [req.optionId],
        ),
        this.mcpClient.getOptionOrders(req.accountNumber, RequestLane.URGENT_TRADING, {
          stateGroup: 'open',
          maxPages: 3,
        }),
        this.ensureFreshQuote(
          req.optionId,
          req.accountNumber,
          initialQuoteMaxAgeMs,
          RequestLane.URGENT_TRADING,
        ),
      ]);
      const targetOptionIdLower = req.optionId.trim().toLowerCase();
      const cachedOpenTouchingBeforeMerge = this.stateProvider
        .getBrokerOrders(req.accountNumber)
        .filter(
          (o) =>
            isBrokerOrderOpen(o) &&
            o.legs.some((l) => l.optionId.trim().toLowerCase() === targetOptionIdLower),
        );
      const mergedPrePositions = this.mergeFilteredPositions(
        req.accountNumber,
        req.optionId,
        prePositions,
      );
      this.stateProvider.updateOptionPositions(mergedPrePositions, req.accountNumber);
      this.mergeOpenBrokerOrdersIntoCache(preOrders, req.accountNumber);
      this.syncBrokerOrdersToLedger(preOrders);

      const prePos =
        mergedPrePositions.find(
          (p) => p.optionId.trim().toLowerCase() === targetOptionIdLower,
        ) ?? null;
      if (!prePos || prePos.quantity <= 0) {
        this.ledger.updateSaga(sagaId, {
          state: 'COMPLETED',
          context: { reason: 'Already flat before flatten started' },
          updatedAtMs: this.clock.now(),
        });
        return { sagaId, alreadyFlat: true, haltedForManual: false, qtyClosed: 0 };
      }

      const canonicalOptionId = prePos.optionId;
      // Pre-validate market session, expiration, fresh non-frozen quote, and transport
      // BEFORE cancelling any resting protective orders!
      const preValidateNow = this.clock.now();
      if (!this.ignoreMarketClosed) {
        const preQuote =
          this.stateProvider.getQuote(canonicalOptionId) ?? this.stateProvider.getQuote(req.optionId);
        const market = getMarketSessionStatus(
          preValidateNow,
          prePos.symbol,
          prePos.expirationDate,
          preQuote?.settleOnOpen ?? prePos.settleOnOpen,
        );
        const canFlattenAllHours =
          market.state === 'CLOSED' &&
          isAllHoursIndexOrderEligible(
            preValidateNow,
            prePos.symbol,
            prePos.expirationDate,
            preQuote?.settleOnOpen ?? prePos.settleOnOpen,
          );
        if (market.state === 'CLOSED' && !canFlattenAllHours) {
          throw new ExecutionError(
            `Cannot flatten while US options market is closed (${market.label}); resting orders were not cancelled`,
            'MARKET_CLOSED',
            422,
          );
        }
      }
      const dte = computeDte(prePos.expirationDate, preValidateNow);
      if (dte < 0) {
        throw new ExecutionError(
          `Cannot flatten expired contract ${prePos.symbol} (${prePos.expirationDate}, DTE=${dte}); resting orders were not cancelled`,
          'CONTRACT_EXPIRED',
          422,
        );
      }
      const flattenQuoteMaxAgeMs = this.getUrgentQuoteMaxAgeMs(prePos.expirationDate);
      const preQuote =
        preQuoteInitial &&
        (this.clock.now() - preQuoteInitial.quoteAsOfMs <= flattenQuoteMaxAgeMs ||
          this.clock.now() - preQuoteInitial.quoteAsOfMs > policy.frozenQuoteBlockMs)
          ? preQuoteInitial
          : await this.ensureFreshQuote(
              canonicalOptionId,
              req.accountNumber,
              flattenQuoteMaxAgeMs,
              RequestLane.URGENT_TRADING,
            );
      if (!preQuote) {
        throw new ExecutionError(
          'Cannot flatten without live option quote; resting orders were not cancelled',
          'QUOTE_UNAVAILABLE',
          422,
        );
      }
      const preQuoteAgeMs = Math.max(0, this.clock.now() - preQuote.quoteAsOfMs);
      if (preQuoteAgeMs > policy.frozenQuoteBlockMs) {
        throw new ExecutionError(
          `Cannot flatten with frozen quote (${(preQuoteAgeMs / 1000).toFixed(1)}s old > ${(policy.frozenQuoteBlockMs / 1000).toFixed(0)}s limit); resting orders were not cancelled`,
          'QUOTE_FROZEN',
          422,
        );
      }
      if (preQuote.overnightStaleRth) {
        throw new ExecutionError(
          'Cannot flatten with unenriched stale overnight RTH quote; resting orders were not cancelled',
          'STALE_OVERNIGHT_RTH_QUOTE',
          422,
        );
      }
      if (
        preQuote.bidSubCents > 0 &&
        preQuote.askSubCents > 0 &&
        preQuote.bidSubCents > preQuote.askSubCents
      ) {
        throw new ExecutionError(
          'Cannot flatten with crossed option quote (bid > ask); resting orders were not cancelled',
          'CROSSED_QUOTE',
          422,
        );
      }
      const preAnchor =
        prePos.positionType === 'long'
          ? preQuote.bidSubCents > 0
            ? preQuote.bidSubCents
            : preQuote.markSubCents
          : preQuote.askSubCents > 0
            ? preQuote.askSubCents
            : preQuote.markSubCents > 0
              ? preQuote.markSubCents
              : preQuote.bidSubCents;
      if (preAnchor <= 0) {
        throw new ExecutionError(
          'Cannot flatten without a positive live option quote; resting orders were not cancelled',
          'QUOTE_UNAVAILABLE',
          422,
        );
      }
      if (this.mcpClient.getTransportState() !== 'READY') {
        throw new ExecutionError(
          `Cannot flatten while MCP transport is not ready (${this.mcpClient.getTransportState()}); resting orders were not cancelled`,
          'TRANSPORT_NOT_READY',
          503,
        );
      }

      const preQty = prePos.quantity;
      const positionType = prePos.positionType; // 'long' | 'short'

      // Identify ALL open orders touching this optionId (BOTH sells AND buys!),
      // including any locally-tracked non-terminal orders with a brokerOrderId not yet reflected in preOrders!
      const openTouchingOrders: BrokerOrder[] = preOrders.filter(
        (o) =>
          isBrokerOrderOpen(o) &&
          o.legs.some((l) => l.optionId.trim().toLowerCase() === targetOptionIdLower),
      );
      const seenBrokerIds = new Set(preOrders.map((o) => o.brokerOrderId));
      const unmatchedLocalOrders = this.ledger
        .findNonTerminalOrdersByOptionId(req.optionId, req.accountNumber)
        .filter((lo) => lo.brokerOrderId && !seenBrokerIds.has(lo.brokerOrderId));
      const unmatchedLocalByBrokerId = new Map<string, LocalOrderRecord>();
      for (const lo of unmatchedLocalOrders) {
        const boId = lo.brokerOrderId!;
        seenBrokerIds.add(boId);
        unmatchedLocalByBrokerId.set(boId, lo);
        openTouchingOrders.push({
          brokerOrderId: boId,
          refId: lo.refId,
          accountNumber: lo.accountNumber,
          chainSymbol: prePos.symbol,
          legs: [{ optionId: lo.optionId, side: lo.side, positionEffect: lo.positionEffect, ratioQuantity: 1 }],
          isMultiLeg: false,
          quantity: lo.quantity,
          processedQuantity: lo.filledQuantity,
          remainingQuantity: Math.max(0, lo.quantity - lo.filledQuantity),
          limitPriceSubCents: lo.limitPriceSubCents,
          orderType: lo.orderType ?? 'limit',
          timeInForce: 'gfd',
          state: 'confirmed',
          isReplaceable: false,
          createdAtMs: lo.createdAtMs,
          updatedAtMs: lo.updatedAtMs,
        });
      }

      // Deep-scan fallback: if broker position reports contracts locked by open closing orders
      // beyond what bounded 3-page preOrders discovered (e.g. older resting order past page 3),
      // scan deeper and verify previously cached open orders so zero locking orders are missed.
      const expectedUnencumberedPre = Math.max(
        0,
        prePos.quantity - prePos.collateralHeldQty - prePos.pendingExerciseQty,
      );
      const brokerLockedQty = Math.max(0, expectedUnencumberedPre - prePos.availableQty);
      const countClosingTouchQty = (orders: readonly BrokerOrder[]): number => {
        let total = 0;
        for (const o of orders) {
          if (!isBrokerOrderOpen(o)) continue;
          for (const l of o.legs) {
            if (
              l.optionId.trim().toLowerCase() === targetOptionIdLower &&
              l.positionEffect === 'close'
            ) {
              total += Math.max(0, o.remainingQuantity) * Math.max(1, l.ratioQuantity);
            }
          }
        }
        return total;
      };
      let usedDeepScan = false;
      if (brokerLockedQty > 0 && countClosingTouchQty(openTouchingOrders) < brokerLockedQty) {
        usedDeepScan = true;
        try {
          const deepOrders = await this.mcpClient.getOptionOrders(
            req.accountNumber,
            RequestLane.URGENT_TRADING,
            { stateGroup: 'open', maxPages: 10 },
          );
          this.mergeOpenBrokerOrdersIntoCache(deepOrders, req.accountNumber);
          this.syncBrokerOrdersToLedger(deepOrders);
          for (const o of deepOrders) {
            if (
              !seenBrokerIds.has(o.brokerOrderId) &&
              isBrokerOrderOpen(o) &&
              o.legs.some((l) => l.optionId.trim().toLowerCase() === targetOptionIdLower)
            ) {
              seenBrokerIds.add(o.brokerOrderId);
              openTouchingOrders.push(o);
            }
          }
        } catch {
          // Best-effort deep scan; fall through to cached verification
        }
        if (countClosingTouchQty(openTouchingOrders) < brokerLockedQty) {
          for (const cached of cachedOpenTouchingBeforeMerge) {
            if (seenBrokerIds.has(cached.brokerOrderId)) continue;
            const single = await this.fetchSingleBrokerOrder(
              cached.brokerOrderId,
              req.accountNumber,
              { skipListFallback: true },
            );
            if (
              single &&
              isBrokerOrderOpen(single) &&
              single.legs.some((l) => l.optionId.trim().toLowerCase() === targetOptionIdLower)
            ) {
              seenBrokerIds.add(single.brokerOrderId);
              openTouchingOrders.push(single);
            }
          }
        }
      }

      const preProcessedMap = new Map<
        string,
        { preProcessed: number; side: 'buy' | 'sell'; ratioQuantity: number }
      >();
      for (const o of openTouchingOrders) {
        const leg = o.legs.find((l) => l.optionId.trim().toLowerCase() === targetOptionIdLower)!;
        preProcessedMap.set(o.brokerOrderId, {
          preProcessed: o.processedQuantity,
          side: leg.side,
          ratioQuantity: Math.max(1, leg.ratioQuantity),
        });
      }

      // 2. Disarm armed local triggers (TP/SL/Trail/Entry) on this contract, preempt active ReplaceSagas,
      //    and cancel ALL open broker orders on this optionId BEFORE submitting the closing order!
      const rawCancelledTriggers = internalOpts?.onBeforeCancelOrders?.();
      cancelledTriggersCount =
        typeof rawCancelledTriggers === 'number' && Number.isFinite(rawCancelledTriggers)
          ? Math.max(0, Math.trunc(rawCancelledTriggers))
          : 0;
      this.bumpCancelEpoch(req.optionId);
      const finalOrderStateById = new Map<string, BrokerOrder>();
      const cancelSucceededIds = new Set<string>();
      const alreadyTerminalCancelErrorIds = new Set<string>();
      if (openTouchingOrders.length > 0) {
        const cancelResults = await Promise.allSettled(
          openTouchingOrders.map((o) =>
            this.mcpClient.cancelOptionOrder(o.brokerOrderId, req.accountNumber),
          ),
        );
        for (let i = 0; i < openTouchingOrders.length; i++) {
          const outcome = cancelResults[i];
          const targetId = openTouchingOrders[i]?.brokerOrderId;
          if (!targetId) continue;
          if (outcome && outcome.status === 'fulfilled') {
            cancelSucceededIds.add(targetId);
            const terminal = this.extractTerminalCancelOrder(outcome.value, req.accountNumber);
            if (terminal) {
              finalOrderStateById.set(targetId, terminal);
            }
          } else if (
            outcome &&
            outcome.status === 'rejected' &&
            isCancelAlreadyTerminalError(outcome.reason)
          ) {
            // Broker rejected cancel as already terminal (could be FILLED OR CANCELLED!):
            // require an authoritative terminal BrokerOrder record in Step 3 so fill deltas are never lost!
            alreadyTerminalCancelErrorIds.add(targetId);
          }
        }
      }

      // 3. Wait for terminal confirmation of any cancelled orders not yet confirmed terminal & sum fill deltas
      let sellFilledDelta = 0;
      let buyFilledDelta = 0;
      if (openTouchingOrders.length > 0) {
        const pendingOrders = openTouchingOrders.filter(
          (o) => !finalOrderStateById.has(o.brokerOrderId),
        );
        let allTerminal = pendingOrders.length === 0;
        const hasSingleLookup =
          typeof (
            this.mcpClient as {
              getOptionOrderById?: (
                brokerOrderId: string,
                accountNumber: string,
              ) => Promise<BrokerOrder | null | undefined>;
            }
          ).getOptionOrderById === 'function';

        const mergeOpenAndClosedOrders = (
          openOrders: BrokerOrder[],
          closedOrders: BrokerOrder[],
        ): BrokerOrder[] => {
          const byId = new Map<string, BrokerOrder>();
          for (const lo of openOrders) {
            byId.set(lo.brokerOrderId, lo);
          }
          for (const co of closedOrders) {
            const prev = byId.get(co.brokerOrderId);
            if (!prev || TERMINAL_ORDER_STATES.has(OrderFSM.mapBrokerOrderState(co))) {
              byId.set(co.brokerOrderId, co);
            }
          }
          const combined = [...byId.values()];
          this.mergeOpenBrokerOrdersIntoCache(
            combined.filter((o) => isBrokerOrderOpen(o)),
            req.accountNumber,
          );
          for (const co of closedOrders) {
            if (TERMINAL_ORDER_STATES.has(OrderFSM.mapBrokerOrderState(co))) {
              this.upsertBrokerOrderInCache(co, req.accountNumber);
            }
          }
          this.syncBrokerOrdersToLedger(combined);
          return combined;
        };

        if (!allTerminal) {
          for (let poll = 0; poll < 7; poll++) {
            const remainingPending = pendingOrders.filter((target) => {
              const cur = finalOrderStateById.get(target.brokerOrderId);
              return !cur || !TERMINAL_ORDER_STATES.has(OrderFSM.mapBrokerOrderState(cur));
            });
            if (remainingPending.length === 0) {
              allTerminal = true;
              break;
            }

            let pollAllTerminal = true;
            if (pendingOrders.length <= 3 && hasSingleLookup) {
              const singleResults = await Promise.all(
                remainingPending.map((target) =>
                  this.fetchSingleBrokerOrder(target.brokerOrderId, req.accountNumber, {
                    skipListFallback: true,
                  }),
                ),
              );
              const missingTargets: BrokerOrder[] = [];
              for (let i = 0; i < remainingPending.length; i++) {
                const target = remainingPending[i]!;
                const current = singleResults[i];
                if (current) {
                  finalOrderStateById.set(target.brokerOrderId, current);
                  if (!TERMINAL_ORDER_STATES.has(OrderFSM.mapBrokerOrderState(current))) {
                    pollAllTerminal = false;
                  }
                } else {
                  missingTargets.push(target);
                }
              }

              if (missingTargets.length > 0) {
                const [openOutcome, closedOutcome] = await Promise.allSettled([
                  this.mcpClient.getOptionOrders(req.accountNumber, RequestLane.URGENT_TRADING, {
                    stateGroup: 'open',
                    maxPages: usedDeepScan ? 10 : 3,
                  }),
                  this.mcpClient.getOptionOrders(req.accountNumber, RequestLane.URGENT_TRADING, {
                    stateGroup: 'closed',
                    maxPages: 3,
                  }),
                ]);
                if (openOutcome.status === 'rejected') {
                  throw openOutcome.reason;
                }
                const latestOrders = mergeOpenAndClosedOrders(
                  openOutcome.value,
                  closedOutcome.status === 'fulfilled' ? closedOutcome.value : [],
                );

                for (const target of missingTargets) {
                  const current = latestOrders.find((o) => o.brokerOrderId === target.brokerOrderId);
                  if (!current) {
                    // NEVER assume an order is terminal if its cancel call failed (including already-terminal
                    // rejects where the order could have FILLED!) and broker hasn't returned the authoritative record!
                    if (!cancelSucceededIds.has(target.brokerOrderId)) {
                      pollAllTerminal = false;
                    }
                    continue;
                  }
                  finalOrderStateById.set(target.brokerOrderId, current);
                  if (!TERMINAL_ORDER_STATES.has(OrderFSM.mapBrokerOrderState(current))) {
                    pollAllTerminal = false;
                  }
                }
              }
            } else {
              const [openOutcome, closedOutcome] = await Promise.allSettled([
                this.mcpClient.getOptionOrders(req.accountNumber, RequestLane.URGENT_TRADING, {
                  stateGroup: 'open',
                  maxPages: usedDeepScan ? 10 : 3,
                }),
                this.mcpClient.getOptionOrders(req.accountNumber, RequestLane.URGENT_TRADING, {
                  stateGroup: 'closed',
                  maxPages: 3,
                }),
              ]);
              if (openOutcome.status === 'rejected') {
                throw openOutcome.reason;
              }
              const latestOrders = mergeOpenAndClosedOrders(
                openOutcome.value,
                closedOutcome.status === 'fulfilled' ? closedOutcome.value : [],
              );

              for (const target of remainingPending) {
                let current = latestOrders.find((o) => o.brokerOrderId === target.brokerOrderId);
                if (!current && hasSingleLookup) {
                  current =
                    (await this.fetchSingleBrokerOrder(target.brokerOrderId, req.accountNumber, {
                      skipListFallback: true,
                    })) ?? undefined;
                }
                if (!current) {
                  // NEVER assume an order is terminal if its cancel call failed (including already-terminal
                  // rejects where the order could have FILLED!) and broker hasn't returned the authoritative record!
                  if (!cancelSucceededIds.has(target.brokerOrderId)) {
                    pollAllTerminal = false;
                  }
                  continue;
                }
                finalOrderStateById.set(target.brokerOrderId, current);
                if (!TERMINAL_ORDER_STATES.has(OrderFSM.mapBrokerOrderState(current))) {
                  pollAllTerminal = false;
                }
              }
            }
            if (pollAllTerminal) {
              allTerminal = true;
              break;
            }
            if (poll < 6) {
              await this.clock.sleep(this.getFlattenCancelPollDelayMs(poll));
            }
          }
        }

        if (!allTerminal) {
          const openIds = openTouchingOrders
            .filter((target) => {
              const cur = finalOrderStateById.get(target.brokerOrderId);
              if (!cur) {
                return !cancelSucceededIds.has(target.brokerOrderId);
              }
              return !TERMINAL_ORDER_STATES.has(OrderFSM.mapBrokerOrderState(cur));
            })
            .map((target) => target.brokerOrderId);
          const reason = `Touching order(s) did not confirm cancellation in time (${openIds.join(', ') || 'unknown'}). Halted for manual verification to prevent accidental flip/over-close.${formatDisarmNote(cancelledTriggersCount)}`;
          const haltNow = this.clock.now();
          this.ledger.runInTransaction(() => {
            this.ledger.updateSaga(sagaId, {
              state: 'NEEDS_MANUAL_INTERVENTION',
              context: {
                reason,
                openBrokerOrderIds: openIds,
                cancelledTriggersCount,
              },
              updatedAtMs: haltNow,
            });
            this.ledger.appendAuditEvent({
              tsMs: haltNow,
              eventType: 'SAGA_FLATTEN_HALTED_CANCEL_TIMEOUT',
              correlationId,
              refId: null,
              orderId: null,
              payload: {
                sagaId,
                optionId: req.optionId,
                openBrokerOrderIds: openIds,
                cancelledTriggersCount,
              },
            });
          });
          this.emitToast('error', `Flatten Halted: ${prePos.symbol}`, reason);
          this.onStateMutated?.(req.accountNumber);
          return {
            sagaId,
            alreadyFlat: false,
            haltedForManual: true,
            reason,
            qtyClosed: 0,
            cancelledOrdersCount: openTouchingOrders.length - openIds.length,
            cancelledTriggersCount,
          };
        }

        // If any cancelled touching order's cancel was explicitly ACKed (`{ cancelled: true }`)
        // without returning a full BrokerOrder payload and the broker no longer reports it open,
        // finalize its local ledger row to CANCELLED and clear any stale open entry from stateProvider
        // so Step 6 guardrails never see a ghost working close order!
        const cacheClearedBrokerIds = new Set<string>();
        for (const target of openTouchingOrders) {
          const boId = target.brokerOrderId;
          if (!finalOrderStateById.has(boId) && cancelSucceededIds.has(boId)) {
            cacheClearedBrokerIds.add(boId);
            const localRec =
              unmatchedLocalByBrokerId.get(boId) ?? this.ledger.findOrderByBrokerOrderId(boId);
            if (localRec) {
              const latestLocal = this.ledger.findOrderById(localRec.id);
              if (
                latestLocal &&
                !TERMINAL_ORDER_STATES.has(latestLocal.state) &&
                OrderFSM.canTransition(latestLocal.state, 'CANCELLED')
              ) {
                const finalized = this.ledger.updateOrder(latestLocal.id, {
                  state: 'CANCELLED',
                  updatedAtMs: this.clock.now(),
                });
                if (finalized) {
                  this.onOrderUpdate?.(finalized);
                  this.clearOrderSubmitEpochIfTerminal(finalized);
                }
              }
            }
          }
        }
        if (cacheClearedBrokerIds.size > 0) {
          const cachedNow = this.stateProvider.getBrokerOrders(req.accountNumber);
          let cacheChanged = false;
          const nextCached = cachedNow.map((o) => {
            if (cacheClearedBrokerIds.has(o.brokerOrderId) && isBrokerOrderOpen(o)) {
              cacheChanged = true;
              return {
                ...o,
                state: 'cancelled',
                remainingQuantity: 0,
                updatedAtMs: this.clock.now(),
              };
            }
            return o;
          });
          if (cacheChanged) {
            this.stateProvider.updateBrokerOrders(nextCached, req.accountNumber);
          }
        }

        for (const [boid, snap] of preProcessedMap.entries()) {
          const finalOrder = finalOrderStateById.get(boid);
          if (!finalOrder) continue;
          const delta = Math.max(0, finalOrder.processedQuantity - snap.preProcessed) * snap.ratioQuantity;
          if (snap.side === 'sell') sellFilledDelta += delta;
          else buyFilledDelta += delta;
        }
      }

      // 4. Compute expectedQty from pre-cancel position + confirmed cancel fill deltas
      const expectedQty =
        positionType === 'long'
          ? Math.max(0, preQty - sellFilledDelta + buyFilledDelta)
          : Math.max(0, preQty - buyFilledDelta + sellFilledDelta);

      // 5. Skip unlock-polling when no closing order was cancelled (opening-only or none existed),
      //    zero cancel-phase fills occurred, and prePos.availableQty already covers targetNeeded;
      //    otherwise poll get_option_positions up to 4 times until broker position converges to expectedQty
      //    (running ensureFreshQuote in parallel when preQuote age exceeds 50% of flattenQuoteMaxAgeMs).
      const cancelledClosingOrder = openTouchingOrders.some((o) =>
        o.legs.some(
          (l) =>
            l.optionId.trim().toLowerCase() === targetOptionIdLower &&
            l.positionEffect === 'close',
        ),
      );
      const preExpectedUnencumbered = Math.max(
        0,
        expectedQty - prePos.collateralHeldQty - prePos.pendingExerciseQty,
      );
      const preTargetNeeded =
        req.maxQuantity !== undefined
          ? Math.min(preExpectedUnencumbered, req.maxQuantity)
          : preExpectedUnencumbered;
      const needsPositionConvergence =
        openTouchingOrders.length > 0 &&
        (cancelledClosingOrder ||
          sellFilledDelta > 0 ||
          buyFilledDelta > 0 ||
          prePos.availableQty < preTargetNeeded);

      let latestPos: OptionPosition | null = prePos;
      let converged = !needsPositionConvergence;
      let parallelQuote: OptionContractQuote | null = null;
      if (needsPositionConvergence) {
        const shouldParallelRefreshQuote =
          this.clock.now() - preQuote.quoteAsOfMs > flattenQuoteMaxAgeMs * 0.5;
        const convergePositions = async (): Promise<void> => {
          for (let attempt = 0; attempt < 5; attempt++) {
            const positions = await this.mcpClient.getOptionPositions(
              req.accountNumber,
              RequestLane.URGENT_TRADING,
              undefined,
              [canonicalOptionId],
            );
            const mergedPositions = this.mergeFilteredPositions(
              req.accountNumber,
              canonicalOptionId,
              positions,
            );
            this.stateProvider.updateOptionPositions(mergedPositions, req.accountNumber);
            latestPos =
              mergedPositions.find(
                (p) => p.optionId.trim().toLowerCase() === targetOptionIdLower,
              ) ?? null;
            const latestQty = latestPos?.quantity ?? 0;
            const expectedUnencumbered = latestPos
              ? Math.max(0, expectedQty - latestPos.collateralHeldQty - latestPos.pendingExerciseQty)
              : 0;
            const targetNeeded =
              req.maxQuantity !== undefined
                ? Math.min(expectedUnencumbered, req.maxQuantity)
                : expectedUnencumbered;
            const latestAvailable = latestPos?.availableQty ?? 0;

            if (latestQty === expectedQty && (expectedQty === 0 || latestAvailable >= targetNeeded)) {
              converged = true;
              break;
            }
            if (attempt < 4) {
              await this.clock.sleep(this.getFlattenConvergePollDelayMs(attempt));
            }
          }
        };
        const [, fetchedParallelQuote] = await Promise.all([
          convergePositions(),
          shouldParallelRefreshQuote
            ? this.ensureFreshQuote(
                canonicalOptionId,
                req.accountNumber,
                Math.floor(flattenQuoteMaxAgeMs * 0.5),
                RequestLane.URGENT_TRADING,
              )
            : Promise.resolve(null),
        ]);
        parallelQuote = fetchedParallelQuote;
      }

      const latestQty = latestPos?.quantity ?? 0;
      let qtyToClose: number;

      if (converged) {
        qtyToClose = expectedQty;
      } else {
        // Check if divergence involves unexpected opening fills (buy fills on long OR sell fills on short)
        const hasUnexpectedOpeningFill =
          (positionType === 'long' && buyFilledDelta > 0) ||
          (positionType === 'short' && sellFilledDelta > 0);

        if (hasUnexpectedOpeningFill || (latestPos && latestPos.positionType !== positionType)) {
          const reason = `Position divergence after cancel with opening fills (expected=${expectedQty}, broker=${latestQty}, buyDelta=${buyFilledDelta}, sellDelta=${sellFilledDelta}). Halted for manual verification.${formatDisarmNote(cancelledTriggersCount)}`;
          this.ledger.updateSaga(sagaId, {
            state: 'NEEDS_MANUAL_INTERVENTION',
            context: {
              preQty,
              expectedQty,
              latestQty,
              buyFilledDelta,
              sellFilledDelta,
              cancelledTriggersCount,
              reason,
            },
            updatedAtMs: this.clock.now(),
          });
          this.ledger.appendAuditEvent({
            tsMs: this.clock.now(),
            eventType: 'SAGA_FLATTEN_HALTED_DIVERGENCE',
            correlationId,
            refId: null,
            orderId: null,
            payload: { sagaId, optionId: req.optionId, preQty, expectedQty, latestQty, buyFilledDelta, sellFilledDelta },
          });
          this.emitToast('error', `Flatten Halted: ${prePos.symbol}`, reason);
          this.onStateMutated?.(req.accountNumber);
          return {
            sagaId,
            alreadyFlat: false,
            haltedForManual: true,
            reason,
            qtyClosed: 0,
            cancelledOrdersCount: openTouchingOrders.length,
            cancelledTriggersCount,
          };
        }

        // Safe close-only divergence: clamp to min(expectedQty, latestQty) to guarantee zero flip!
        qtyToClose = Math.min(expectedQty, latestQty);
      }

      // Respect collateral/pending exercise holds on latest position
      const closeableBeforeHolds = qtyToClose;
      if (latestPos) {
        const unencumbered = Math.max(
          0,
          latestPos.quantity - latestPos.collateralHeldQty - latestPos.pendingExerciseQty,
        );
        qtyToClose = Math.min(qtyToClose, unencumbered);
      }

      if (req.maxQuantity !== undefined) {
        qtyToClose = Math.min(qtyToClose, req.maxQuantity);
      }

      if (qtyToClose <= 0) {
        if (closeableBeforeHolds > 0 && latestPos && latestPos.quantity > 0) {
          const reason = `No unencumbered contracts available to close (held for collateral or pending exercise).${formatDisarmNote(cancelledTriggersCount)}`;
          this.ledger.updateSaga(sagaId, {
            state: 'NEEDS_MANUAL_INTERVENTION',
            context: {
              reason,
              latestQty: latestPos.quantity,
              sellFilledDelta,
              buyFilledDelta,
              cancelledTriggersCount,
            },
            updatedAtMs: this.clock.now(),
          });
          this.emitToast('error', 'Flatten Blocked · Contracts Encumbered', reason);
          this.onStateMutated?.(req.accountNumber);
          return {
            sagaId,
            alreadyFlat: false,
            haltedForManual: true,
            qtyClosed: 0,
            cancelledOrdersCount: openTouchingOrders.length,
            cancelledTriggersCount,
            reason,
          };
        }
        this.ledger.updateSaga(sagaId, {
          state: 'COMPLETED',
          context: {
            reason: 'Position already closed during cancel phase',
            sellFilledDelta,
            buyFilledDelta,
            cancelledOrdersCount: openTouchingOrders.length,
            cancelledTriggersCount,
          },
          updatedAtMs: this.clock.now(),
        });
        this.emitToast('info', 'Already Flat', `${prePos.symbol} closed during open-order cancellation.`);
        this.onStateMutated?.(req.accountNumber);
        return {
          sagaId,
          alreadyFlat: true,
          haltedForManual: false,
          qtyClosed: 0,
          cancelledOrdersCount: openTouchingOrders.length,
          cancelledTriggersCount,
        };
      }

      // 6. Compute tick-valid marketable limit closing price (STC for long, BTC for short)
      //    Reuse parallelQuote/preQuote when still within urgent staleness threshold to avoid redundant RTT
      const candidateQuote = parallelQuote ?? preQuote;
      const freshQuote =
        this.clock.now() - candidateQuote.quoteAsOfMs <= flattenQuoteMaxAgeMs
          ? candidateQuote
          : await this.ensureFreshQuote(
              canonicalOptionId,
              req.accountNumber,
              flattenQuoteMaxAgeMs,
              RequestLane.URGENT_TRADING,
            );
      if (!freshQuote) {
        throw new ExecutionError('Cannot flatten without live option quote', 'QUOTE_UNAVAILABLE', 422);
      }

      const closingAction: OptionAction = positionType === 'long' ? 'STC' : 'BTC';
      const isSmartProtective = Boolean(req.smartProtective);
      const effectiveInitialAggressionTicks = isSmartProtective ? 0 : req.aggressionTicks;
      let limitPriceSubCents: number;
      let validPanicFloor: number | undefined;
      let validPanicCeiling: number | undefined;

      if (positionType === 'long') {
        const anchor = freshQuote.bidSubCents > 0 ? freshQuote.bidSubCents : freshQuote.markSubCents;
        if (anchor <= 0) {
          throw new ExecutionError(
            'Cannot flatten long position without a positive live bid or mark quote',
            'QUOTE_UNAVAILABLE',
            422,
          );
        }
        const stepped = stepPriceByTicks(anchor, -effectiveInitialAggressionTicks, freshQuote.minTicks);
        if (req.panicFloorSubCents !== undefined) {
          validPanicFloor = roundToTick(req.panicFloorSubCents, freshQuote.minTicks, 'up');
          limitPriceSubCents = Math.max(validPanicFloor, stepped);
        } else {
          limitPriceSubCents = stepped;
        }
      } else {
        const anchor =
          freshQuote.askSubCents > 0
            ? freshQuote.askSubCents
            : freshQuote.markSubCents > 0
              ? freshQuote.markSubCents
              : freshQuote.bidSubCents;
        if (anchor <= 0) {
          throw new ExecutionError(
            'Cannot flatten short position without a positive live ask, mark, or bid quote',
            'QUOTE_UNAVAILABLE',
            422,
          );
        }
        const stepped = stepPriceByTicks(anchor, effectiveInitialAggressionTicks, freshQuote.minTicks);
        if (req.panicCeilingSubCents !== undefined) {
          validPanicCeiling = roundToTick(req.panicCeilingSubCents, freshQuote.minTicks, 'down');
          limitPriceSubCents = Math.min(validPanicCeiling, stepped);
        } else {
          limitPriceSubCents = stepped;
        }
      }

      limitPriceSubCents = roundToTick(
        limitPriceSubCents,
        freshQuote.minTicks,
        positionType === 'long' ? 'down' : 'up',
      );

      const flattenRouting = resolveOptionSessionRouting({
        nowMs: this.clock.now(),
        symbol: freshQuote.symbol,
        expirationDate: freshQuote.expirationDate,
        settleOnOpen: freshQuote.settleOnOpen ?? prePos.settleOnOpen,
        ignoreMarketClosed: this.ignoreMarketClosed,
      });
      const isFlattenAllHoursQueued = flattenRouting.isAllHoursQueued;
      const flattenMarketHours = flattenRouting.marketHours;
      const flattenIntent: SingleLegOrderIntent = {
        accountNumber: req.accountNumber,
        optionId: canonicalOptionId,
        symbol: freshQuote.symbol,
        strikeSubCents: freshQuote.strikeSubCents,
        expirationDate: freshQuote.expirationDate,
        optionType: freshQuote.optionType,
        action: closingAction,
        quantity: qtyToClose,
        limitPriceSubCents,
        timeInForce: 'gfd',
        marketHours: flattenMarketHours,
        skipBrokerReview: true,
        ack0dte: true,
        ackWideSpread: true,
        ackCollarOverride: validPanicFloor === undefined && validPanicCeiling === undefined,
        panicFloorSubCents: validPanicFloor,
        panicCeilingSubCents: validPanicCeiling,
      };

      const flattenSubmitEpoch = this.getEffectiveCancelEpoch(canonicalOptionId);
      const submitRes = await this.submitOrder(
        { refId: explicitRefId ?? randomUUID(), intent: flattenIntent },
        { sagaId, preFetchedQuote: freshQuote, skipFastFillWatch: isSmartProtective },
      );

      const orderRejected =
        submitRes.order.state === 'REJECTED' || submitRes.order.state === 'NOT_FOUND_EXPIRED';
      const effectiveQtyClosed = orderRejected ? 0 : qtyToClose;

      const flatDoneNow = this.clock.now();
      this.ledger.runInTransaction(() => {
        this.ledger.updateSaga(sagaId, {
          state: orderRejected ? 'FAILED' : 'COMPLETED',
          context: {
            closingAction,
            qtyToClose,
            qtyClosed: effectiveQtyClosed,
            limitPriceSubCents,
            smartProtective: isSmartProtective,
            cancelledOrdersCount: openTouchingOrders.length,
            cancelledTriggersCount,
            orderId: submitRes.order.id,
            orderState: submitRes.order.state,
            rejectReason: submitRes.order.rejectReason ?? null,
          },
          updatedAtMs: flatDoneNow,
        });
        this.ledger.appendAuditEvent({
          tsMs: flatDoneNow,
          eventType: orderRejected ? 'SAGA_FLATTEN_REJECTED' : 'SAGA_FLATTEN_COMPLETED',
          correlationId,
          refId: submitRes.order.refId,
          orderId: submitRes.order.id,
          payload: {
            sagaId,
            optionId: req.optionId,
            closingAction,
            qtyToClose,
            qtyClosed: effectiveQtyClosed,
            limitPriceSubCents,
            smartProtective: isSmartProtective,
            cancelledOrdersCount: openTouchingOrders.length,
            cancelledTriggersCount,
            sellFilledDelta,
            buyFilledDelta,
            converged,
            orderState: submitRes.order.state,
            rejectReason: submitRes.order.rejectReason ?? null,
          },
        });
      });

      // Smart Protective Flatten: Step 1 submitted at live Touch (zero worse-than-touch charity!).
      // If still working after a short dwell (180ms RTH / 900ms GTH mark-only), escalate 1 tick
      // through live touch so protective exits never hang on a dropping bid.
      if (
        isSmartProtective &&
        !orderRejected &&
        !isFlattenAllHoursQueued &&
        submitRes.order.brokerOrderId &&
        (submitRes.order.state === 'ACCEPTED_WORKING' ||
          submitRes.order.state === 'PARTIALLY_FILLED')
      ) {
        this.watchProtectiveFlattenEscalation({
          brokerOrderId: submitRes.order.brokerOrderId,
          accountNumber: req.accountNumber,
          optionId: canonicalOptionId,
          contractLabel: submitRes.order.contractLabel,
          side: positionType === 'long' ? 'sell' : 'buy',
          expirationDate: freshQuote.expirationDate,
          initialLimitPriceSubCents: submitRes.order.limitPriceSubCents,
          escalationTicks: Math.max(1, req.aggressionTicks || 1),
          panicFloorSubCents: validPanicFloor,
          panicCeilingSubCents: validPanicCeiling,
          marketHours: flattenMarketHours,
          isOvernightMarkOnly: Boolean(freshQuote.overnightMarkOnly),
          startEpoch: flattenSubmitEpoch,
        });
      }

      return {
        sagaId,
        alreadyFlat: false,
        haltedForManual: false,
        reason: orderRejected
          ? `${submitRes.order.rejectReason ?? `Flatten order ${submitRes.order.state}`}${formatDisarmNote(cancelledTriggersCount)}`
          : undefined,
        qtyClosed: effectiveQtyClosed,
        cancelledOrdersCount: openTouchingOrders.length,
        cancelledTriggersCount,
        order: submitRes.order,
      };
    } catch (err) {
      const baseErrMsg = err instanceof Error ? err.message : String(err);
      const errWithNote = `${baseErrMsg}${formatDisarmNote(cancelledTriggersCount)}`;
      this.ledger.updateSaga(sagaId, {
        state: 'FAILED',
        context: { error: errWithNote, cancelledTriggersCount },
        updatedAtMs: this.clock.now(),
      });
      if (cancelledTriggersCount > 0) {
        if (err instanceof Error) {
          err.message = errWithNote;
          throw err;
        }
        throw new Error(errWithNote);
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Force Unlock Contract (Manual Resolution of Stuck Reconciliations)
  // -------------------------------------------------------------------------

  forceUnlockContract(
    optionId: string,
    reason: string,
    specificOrderId?: string,
    accountNumber?: string,
  ): LocalOrderRecord[] {
    const cleanReason = reason.trim() || 'Operator verified broker state and unlocked contract';
    const locks = this.ledger.findLockingOrdersByOptionId(optionId, undefined, accountNumber);
    const targets = specificOrderId ? locks.filter((o) => o.id === specificOrderId) : locks;
    const now = this.clock.now();
    const correlationId = randomUUID();
    const unlocked: LocalOrderRecord[] = [];
    const stuckSagas = this.ledger.listActiveSagasForOption(optionId, accountNumber);

    this.ledger.runInTransaction(() => {
      for (const order of targets) {
        if (!CONTRACT_LOCKING_STATES.has(order.state)) continue;
        const updated = this.ledger.updateOrder(order.id, {
          state: 'NOT_FOUND_EXPIRED',
          rejectReason: `Manual unlock: ${cleanReason}`,
          updatedAtMs: now,
        })!;
        unlocked.push(updated);
        this.ledger.appendAuditEvent({
          tsMs: now,
          eventType: 'CONTRACT_FORCE_UNLOCKED',
          correlationId,
          refId: updated.refId,
          orderId: updated.id,
          payload: { optionId, accountNumber: order.accountNumber, previousState: order.state, reason: cleanReason },
        });
      }

      for (const saga of stuckSagas) {
        this.ledger.updateSaga(saga.id, {
          state: 'ABORTED',
          context: { ...saga.context, manualUnlockReason: cleanReason },
          updatedAtMs: now,
        });
        this.ledger.appendAuditEvent({
          tsMs: now,
          eventType: 'SAGA_FORCE_UNLOCKED',
          correlationId,
          refId: null,
          orderId: null,
          payload: { optionId, sagaId: saga.id, sagaType: saga.sagaType, reason: cleanReason },
        });
      }
    });

    for (const updated of unlocked) {
      this.clearOrderSubmitEpochIfTerminal(updated);
      this.onOrderUpdate?.(updated);
    }

    if (unlocked.length > 0 || stuckSagas.length > 0) {
      this.emitToast(
        'warning',
        'Contract Unlocked',
        `Unlocked ${unlocked.length} order(s)${stuckSagas.length > 0 ? ` and ${stuckSagas.length} saga(s)` : ''} on ${optionId}: ${cleanReason}`,
      );
      this.onStateMutated?.(accountNumber ?? unlocked[0]?.accountNumber ?? stuckSagas[0]?.accountNumber);
    }

    return unlocked;
  }

  // -------------------------------------------------------------------------
  // SMART Best-Price Auto-Walk (MID -> Touch, fully abortable via CancelEpoch)
  // -------------------------------------------------------------------------

  private startSmartChaseBackgroundWalk(params: {
    initialBrokerOrderId: string;
    initialLocalOrderId: string;
    optionId: string;
    accountNumber: string;
    contractLabel: string;
    intent: SingleLegOrderIntent;
    side: OptionSide;
    positionEffect: 'open' | 'close';
    initialRestingPriceSubCents: number;
    initialFilledQty?: number;
    initialAverageFillPriceSubCents?: number;
    initialTouchSubCents: number;
    multiplier: number;
    steps: number[];
    explicitIntervalMs?: number;
    initialSpreadTicks: number;
    initialOvernightMarkOnly?: boolean;
    isTouchRepriceCheck?: boolean;
    smartFastPace?: boolean;
    smartFallbackToMarket: boolean;
    marketHours?: 'regular_hours' | 'regular_curb_hours';
    startEpoch?: number;
    telemetryCtx?: OrderTelemetryContext;
  }): void {
    const startEpoch = params.startEpoch ?? this.getEffectiveCancelEpoch(params.optionId);
    const controller = new AbortController();
    const unregister = this.registerReplaceController(params.optionId, controller);

    const emitFillTelemetry = (filledPriceSubCents: number, qty: number) => {
      const note = formatPriceImprovementNote({
        side: params.side,
        initialTouchSubCents: params.initialTouchSubCents,
        executedPriceSubCents: filledPriceSubCents,
        quantity: qty,
        multiplier: params.multiplier,
        filled: true,
      });
      if (note) {
        this.emitToast(
          'success',
          `SMART Filled · ${params.contractLabel}`,
          `Filled ${qty}x @ $${formatSubCentsToBrokerPrice(filledPriceSubCents)}${note}`,
        );
      }
    };

    // Acquire urgent saga guard immediately before spawning background IIFE so Lane 2 stays paused synchronously
    this.rateGovernor?.beginUrgentSaga();

    void (async () => {
      let currentBrokerOrderId = params.initialBrokerOrderId;
      let currentLocalOrderId = params.initialLocalOrderId;
      let currentRestingPriceSubCents = params.initialRestingPriceSubCents;
      // Track completed child orders separately from the active order so cumulative averageFillPriceSubCents
      // on multi-fill orders never double-counts or distorts VWAP!
      let completedFilledQty = 0;
      let completedFilledNotionalSubCents = 0;
      let currentOrderFilledQty = Math.max(0, params.initialFilledQty ?? 0);
      let currentOrderNotionalSubCents =
        currentOrderFilledQty *
        (params.initialAverageFillPriceSubCents && params.initialAverageFillPriceSubCents > 0
          ? params.initialAverageFillPriceSubCents
          : currentRestingPriceSubCents);
      let fallbackCancelConfirmed = false;
      let chaseTelemetryCtx = params.telemetryCtx ? { ...params.telemetryCtx } : undefined;
      let terminalMutatedFired = false;
      const totalSteps = params.steps.length;

      const fireTerminalStateMutatedOnce = (): void => {
        if (!terminalMutatedFired) {
          terminalMutatedFired = true;
          this.onStateMutated?.(params.accountNumber);
        }
      };

      const updateCurrentOrderFills = (
        observedFilledQty: number,
        avgFillPriceSubCents: number | null | undefined,
        fallbackPriceSubCents: number,
      ): void => {
        const safeQty = Math.max(currentOrderFilledQty, observedFilledQty);
        if (safeQty <= 0) return;
        if (avgFillPriceSubCents && avgFillPriceSubCents > 0) {
          currentOrderFilledQty = safeQty;
          currentOrderNotionalSubCents = safeQty * avgFillPriceSubCents;
        } else if (safeQty > currentOrderFilledQty && fallbackPriceSubCents > 0) {
          const delta = safeQty - currentOrderFilledQty;
          currentOrderFilledQty = safeQty;
          currentOrderNotionalSubCents += delta * fallbackPriceSubCents;
        }
      };

      const commitCurrentOrderToCompleted = (): void => {
        if (currentOrderFilledQty > 0) {
          completedFilledQty += currentOrderFilledQty;
          completedFilledNotionalSubCents += currentOrderNotionalSubCents;
        }
        currentOrderFilledQty = 0;
        currentOrderNotionalSubCents = 0;
      };

      const emitCombinedFillTelemetry = (fallbackPriceSubCents: number, fallbackQty: number): void => {
        const totalQty = completedFilledQty + currentOrderFilledQty;
        const totalNotional = completedFilledNotionalSubCents + currentOrderNotionalSubCents;
        if (totalQty > 0 && totalNotional > 0) {
          const vwapSubCents = Math.round(totalNotional / totalQty);
          emitFillTelemetry(vwapSubCents, totalQty);
        } else if (fallbackQty > 0 && fallbackPriceSubCents > 0) {
          emitFillTelemetry(fallbackPriceSubCents, fallbackQty);
        }
      };

      try {
        const resolveDwellMs = (stepIndex: number): number => {
          const curQuote = this.stateProvider.getQuote(params.optionId);
          const spreadTicks = curQuote ? computeQuoteSpreadTicks(curQuote) : params.initialSpreadTicks;
          const isOvernightMarkOnly = Boolean(
            curQuote ? curQuote.overnightMarkOnly : params.initialOvernightMarkOnly,
          );
          return computeAdaptiveSmartDwellMs({
            explicitIntervalMs: params.explicitIntervalMs,
            positionEffect: params.positionEffect,
            spreadTicks,
            stepIndex,
            smartFastPace: params.smartFastPace,
            brokerRttEwmaMs: this.brokerRttEwmaMs,
            availableTotalTokens: this.rateGovernor?.getAvailableTotalTokens?.(),
            isTouchRepriceCheck: Boolean(
              (params.isTouchRepriceCheck && stepIndex === 0) || stepIndex >= totalSteps,
            ),
            isOvernightMarkOnly,
            hasNativeReplace: Boolean(this.mcpClient.getCapabilities?.()?.hasReplaceOptionOrder),
          });
        };

        const pauseIfCrossedIntoClosedGap = (q?: OptionContractQuote | null): boolean => {
          if (this.ignoreMarketClosed) return false;
          const st = getMarketSessionStatus(
            this.clock.now(),
            params.intent.symbol,
            params.intent.expirationDate,
            q?.settleOnOpen ?? this.stateProvider.getQuote(params.optionId)?.settleOnOpen,
          ).state;
          if (st !== 'CLOSED') return false;
          this.emitToast(
            'info',
            `SMART Paused · ${params.contractLabel}`,
            `Session closed — resting limit kept queued at $${formatSubCentsToBrokerPrice(currentRestingPriceSubCents)}`,
          );
          return true;
        };

        for (let i = 0; i < totalSteps; i++) {
          const stepDwellMs = resolveDwellMs(i);
          await this.clock.sleep(stepDwellMs, controller.signal);

          if (controller.signal.aborted || this.getEffectiveCancelEpoch(params.optionId) !== startEpoch) {
            return;
          }
          if (pauseIfCrossedIntoClosedGap()) {
            return;
          }

          // Parallelize single-order status lookup and fresh live NBBO fetch (1 RTT instead of 2!).
          // Force the aggressive 150ms fresh-quote check only when the rate-limit bucket has >=3 tokens
          // (covering status check + quote fetch + immediate replace without throttling); otherwise reuse
          // the standard urgent quote maxAgeMs so a drained bucket never adds wait latency.
          const availTokens = this.rateGovernor?.getAvailableTotalTokens?.();
          const hasBucketHeadroom = availTokens === undefined || availTokens >= 3;
          const walkQuoteMaxAgeMs = hasBucketHeadroom
            ? Math.min(150, Math.max(50, stepDwellMs - 25))
            : this.getUrgentQuoteMaxAgeMs(params.intent.expirationDate);
          let effectiveWalkQuoteMaxAgeMs = walkQuoteMaxAgeMs;
          let fetchStartedMs = this.clock.now();
          const prevObservedFilledQty = currentOrderFilledQty;
          let [cur, fetchedQuote] = await Promise.all([
            this.fetchSingleBrokerOrder(currentBrokerOrderId, params.accountNumber),
            this.ensureFreshQuote(
              params.optionId,
              params.accountNumber,
              walkQuoteMaxAgeMs,
              RequestLane.URGENT_TRADING,
            ),
          ]);

          if (!cur || !isBrokerOrderOpen(cur)) {
            this.notifyOptimisticStateChanged();
            if (cur) {
              const curFallbackPx =
                cur.limitPriceSubCents > 0 ? cur.limitPriceSubCents : currentRestingPriceSubCents;
              updateCurrentOrderFills(cur.processedQuantity, cur.averageFillPriceSubCents, curFallbackPx);
              const mappedCur = OrderFSM.mapBrokerOrderState(cur);
              if (mappedCur === 'FILLED') {
                emitCombinedFillTelemetry(
                  cur.averageFillPriceSubCents && cur.averageFillPriceSubCents > 0
                    ? cur.averageFillPriceSubCents
                    : curFallbackPx,
                  cur.processedQuantity || cur.quantity,
                );
              }
            }
            return;
          }
          if (cur.limitPriceSubCents > 0) {
            currentRestingPriceSubCents = cur.limitPriceSubCents;
          }
          updateCurrentOrderFills(cur.processedQuantity, cur.averageFillPriceSubCents, currentRestingPriceSubCents);

          // Automatic Partial-Fill Momentum Grace: if new contracts JUST filled on our resting midpoint,
          // hold the order for 1 bounded grace window instead of cancelling mid-sweep and stepping worse.
          if (cur.processedQuantity > prevObservedFilledQty) {
            this.notifyOptimisticStateChanged();
            const graceMs = Math.min(params.positionEffect === 'close' ? 250 : 350, stepDwellMs);
            await this.clock.sleep(graceMs, controller.signal);
            if (controller.signal.aborted || this.getEffectiveCancelEpoch(params.optionId) !== startEpoch) {
              return;
            }
            if (pauseIfCrossedIntoClosedGap(fetchedQuote)) {
              return;
            }
            const graceAvailTokens = this.rateGovernor?.getAvailableTotalTokens?.();
            const graceQuoteMaxAgeMs =
              graceAvailTokens === undefined || graceAvailTokens >= 3
                ? Math.min(150, Math.max(50, stepDwellMs - 25))
                : this.getUrgentQuoteMaxAgeMs(params.intent.expirationDate);
            fetchStartedMs = this.clock.now();
            const [graceCur, graceQuote] = await Promise.all([
              this.fetchSingleBrokerOrder(currentBrokerOrderId, params.accountNumber),
              this.ensureFreshQuote(
                params.optionId,
                params.accountNumber,
                graceQuoteMaxAgeMs,
                RequestLane.URGENT_TRADING,
              ),
            ]);
            if (!graceCur || !isBrokerOrderOpen(graceCur)) {
              this.notifyOptimisticStateChanged();
              if (graceCur) {
                const graceFallbackPx =
                  graceCur.limitPriceSubCents > 0
                    ? graceCur.limitPriceSubCents
                    : currentRestingPriceSubCents;
                updateCurrentOrderFills(
                  graceCur.processedQuantity,
                  graceCur.averageFillPriceSubCents,
                  graceFallbackPx,
                );
                const mappedGrace = OrderFSM.mapBrokerOrderState(graceCur);
                if (mappedGrace === 'FILLED') {
                  emitCombinedFillTelemetry(
                    graceCur.averageFillPriceSubCents && graceCur.averageFillPriceSubCents > 0
                      ? graceCur.averageFillPriceSubCents
                      : graceFallbackPx,
                    graceCur.processedQuantity || graceCur.quantity,
                  );
                }
              }
              return;
            }
            cur = graceCur;
            fetchedQuote = graceQuote ?? fetchedQuote;
            effectiveWalkQuoteMaxAgeMs = graceQuoteMaxAgeMs;
            if (cur.limitPriceSubCents > 0) {
              currentRestingPriceSubCents = cur.limitPriceSubCents;
            }
            updateCurrentOrderFills(
              cur.processedQuantity,
              cur.averageFillPriceSubCents,
              currentRestingPriceSubCents,
            );
          }

          if (controller.signal.aborted || this.getEffectiveCancelEpoch(params.optionId) !== startEpoch) {
            return;
          }
          if (pauseIfCrossedIntoClosedGap(fetchedQuote)) {
            return;
          }

          const liveQuote = fetchedQuote ?? this.stateProvider.getQuote(params.optionId);
          const nowForWalk = this.clock.now();
          const urgentMaxAgeMs = this.getUrgentQuoteMaxAgeMs(params.intent.expirationDate);
          // Validate BOTH:
          // 1. Quote was fresh relative to step fetch start (rejects stale cached fallbacks when ensureFreshQuote fails)
          // 2. Quote wall-clock age stays within urgent limit (tolerates Promise.all RTT skew vs fetchSingleBrokerOrder)
          if (
            !liveQuote ||
            fetchStartedMs - liveQuote.quoteAsOfMs > effectiveWalkQuoteMaxAgeMs ||
            nowForWalk - liveQuote.quoteAsOfMs > urgentMaxAgeMs ||
            liveQuote.overnightStaleRth ||
            (liveQuote.bidSubCents > 0 &&
              liveQuote.askSubCents > 0 &&
              liveQuote.bidSubCents > liveQuote.askSubCents)
          ) {
            continue;
          }
          const liveTarget = computeLiveSmartChaseTarget({
            side: params.side,
            positionEffect: params.positionEffect,
            liveBidSubCents: liveQuote.bidSubCents,
            liveAskSubCents: liveQuote.askSubCents,
            minTicks: liveQuote.minTicks,
            initialTouchSubCents: params.initialTouchSubCents,
            stepIndex: i,
            totalSteps,
            currentRestingPriceSubCents,
            liveHighFillRateBuySubCents: liveQuote.highFillRateBuySubCents,
            liveHighFillRateSellSubCents: liveQuote.highFillRateSellSubCents,
            liveBidSize: liveQuote.bidSize,
            liveAskSize: liveQuote.askSize,
            liveOvernightMarkOnly: liveQuote.overnightMarkOnly,
            liveMarkSubCents: liveQuote.markSubCents,
          });
          // Never fall back to stale static ladder prices when live quote is missing/stale or has no valid touch!
          if (liveTarget === null) {
            continue;
          }
          const nextPrice = liveTarget;

          // NEVER cancel-replace backwards: Reg NMS fills at better NBBO automatically and
          // cancelling risks losing an in-flight fill. Only walk when strictly improving fill probability.
          const improvesFillProbability =
            params.side === 'buy'
              ? nextPrice > currentRestingPriceSubCents
              : nextPrice < currentRestingPriceSubCents;
          if (!improvesFillProbability) {
            continue;
          }

          // Pass ackCollarOverride=true when walk step is inside tick-rounded live NBBO [safeBid, safeAsk]
          // or within the asymmetric GTH overnightMarkOnly collar.
          let withinLiveNbbo = false;
          if (liveQuote) {
            const minFloor = Math.max(1, liveQuote.minTicks.belowTickSubCents);
            const safeBid =
              liveQuote.bidSubCents > 0
                ? Math.max(minFloor, roundToTick(liveQuote.bidSubCents, liveQuote.minTicks, 'down'))
                : 0;
            const safeAsk =
              liveQuote.askSubCents > 0
                ? Math.max(minFloor, roundToTick(liveQuote.askSubCents, liveQuote.minTicks, 'up'))
                : 0;
            if (safeBid > 0 && safeAsk >= safeBid) {
              withinLiveNbbo = nextPrice >= safeBid && nextPrice <= safeAsk;
            } else if (params.side === 'buy' && safeBid === 0 && safeAsk > 0) {
              withinLiveNbbo = nextPrice <= safeAsk;
            } else if (params.side === 'sell' && safeAsk === 0 && safeBid > 0) {
              withinLiveNbbo = nextPrice >= safeBid;
            } else if (
              liveQuote.overnightMarkOnly &&
              !liveQuote.overnightStaleRth &&
              liveQuote.markSubCents > 0
            ) {
              const liveAnchor =
                params.initialTouchSubCents > 0
                  ? params.initialTouchSubCents
                  : Math.max(
                      minFloor,
                      roundToTick(
                        liveQuote.markSubCents,
                        liveQuote.minTicks,
                        params.side === 'buy' ? 'up' : 'down',
                      ),
                    );
              const collarBound = computeOvernightMarkCollarBound({
                side: params.side,
                positionEffect: params.positionEffect,
                anchorSubCents: liveAnchor,
                minTicks: liveQuote.minTicks,
              });
              withinLiveNbbo =
                params.side === 'buy'
                  ? nextPrice >= minFloor && nextPrice <= collarBound
                  : nextPrice >= collarBound;
            }
          }

          this.emitToast(
            'info',
            `SMART Chase ${params.contractLabel}`,
            `Walking limit → $${formatSubCentsToBrokerPrice(nextPrice)} (step ${i + 2}/${totalSteps + 1})`,
          );

          const prevBrokerOrderId = currentBrokerOrderId;
          const prevLocalOrderId = currentLocalOrderId;
          const prevRestingPriceSubCents = currentRestingPriceSubCents;

          const walkRes = await this.walkOrder(
            {
              brokerOrderId: currentBrokerOrderId,
              newLimitPriceSubCents: nextPrice,
              ackCollarOverride: withinLiveNbbo,
            },
            {
              suppressStateMutated: true,
              preFetchedQuote: liveQuote,
              telemetryCtx: chaseTelemetryCtx,
              marketHours: params.marketHours,
              clampToFavorablePostCancelNbbo: true,
            },
          );
          if (chaseTelemetryCtx && !walkRes.aborted) {
            chaseTelemetryCtx = {
              ...chaseTelemetryCtx,
              chaseSteps: chaseTelemetryCtx.chaseSteps + 1,
            };
          }

          if (walkRes.order && walkRes.order.id === prevLocalOrderId) {
            // Path A (native replace): same local order updated in place
            currentRestingPriceSubCents = walkRes.order.limitPriceSubCents;
            const replacedBroker = walkRes.order.brokerOrderId
              ? this.stateProvider
                  .getBrokerOrders(params.accountNumber)
                  .find((o) => o.brokerOrderId === walkRes.order?.brokerOrderId)
              : undefined;
            const isRemainingOnlyReplace =
              replacedBroker !== undefined &&
              replacedBroker.quantity > 0 &&
              replacedBroker.quantity < walkRes.order.quantity;
            if (isRemainingOnlyReplace && replacedBroker) {
              commitCurrentOrderToCompleted();
              const legFilled =
                OrderFSM.mapBrokerOrderState(replacedBroker) === 'FILLED'
                  ? Math.max(replacedBroker.processedQuantity, replacedBroker.quantity)
                  : replacedBroker.processedQuantity;
              updateCurrentOrderFills(
                legFilled,
                replacedBroker.averageFillPriceSubCents,
                currentRestingPriceSubCents,
              );
            } else {
              updateCurrentOrderFills(
                walkRes.order.filledQuantity,
                replacedBroker?.averageFillPriceSubCents,
                currentRestingPriceSubCents,
              );
            }
            if (!walkRes.order.brokerOrderId || walkRes.aborted) {
              if (walkRes.order.state === 'FILLED') {
                emitCombinedFillTelemetry(
                  replacedBroker?.averageFillPriceSubCents || walkRes.order.limitPriceSubCents,
                  walkRes.order.filledQuantity || walkRes.order.quantity,
                );
              }
              return;
            }
            if (walkRes.order.state === 'FILLED') {
              emitCombinedFillTelemetry(
                replacedBroker?.averageFillPriceSubCents || walkRes.order.limitPriceSubCents,
                walkRes.order.filledQuantity || walkRes.order.quantity,
              );
              return;
            }
            if (TERMINAL_ORDER_STATES.has(walkRes.order.state)) {
              return;
            }
            currentBrokerOrderId = walkRes.order.brokerOrderId;
          } else {
            // Path B (cancel-then-replace) or aborted: account for any final fills on the previous order first
            const prevLocal = this.ledger.findOrderById(prevLocalOrderId);
            const prevBroker = this.stateProvider
              .getBrokerOrders(params.accountNumber)
              .find((o) => o.brokerOrderId === prevBrokerOrderId);
            const prevLocalLegFilled =
              prevLocal &&
              prevBroker &&
              prevBroker.quantity > 0 &&
              prevBroker.quantity < prevLocal.quantity
                ? Math.max(
                    0,
                    prevLocal.filledQuantity - (prevLocal.quantity - prevBroker.quantity),
                  )
                : (prevLocal?.filledQuantity ?? 0);
            const oldFinalFilled = Math.max(
              prevLocalLegFilled,
              prevBroker?.processedQuantity ?? 0,
            );
            const oldFallbackPrice =
              prevBroker && prevBroker.limitPriceSubCents > 0
                ? prevBroker.limitPriceSubCents
                : prevRestingPriceSubCents;
            updateCurrentOrderFills(
              oldFinalFilled,
              prevBroker?.averageFillPriceSubCents,
              oldFallbackPrice,
            );

            if (walkRes.aborted || !walkRes.order?.brokerOrderId) {
              if (
                prevLocal?.state === 'FILLED' ||
                (prevBroker && OrderFSM.mapBrokerOrderState(prevBroker) === 'FILLED')
              ) {
                emitCombinedFillTelemetry(
                  prevBroker?.averageFillPriceSubCents || oldFallbackPrice,
                  oldFinalFilled,
                );
              } else if (
                walkRes.order &&
                (walkRes.order.state === 'REJECTED' ||
                  walkRes.order.state === 'GUARD_REJECTED' ||
                  walkRes.order.state === 'NOT_FOUND_EXPIRED' ||
                  walkRes.order.state === 'NEEDS_MANUAL_INTERVENTION' ||
                  (walkRes.order.state === 'CANCELLED' && walkRes.order.filledQuantity === 0))
              ) {
                this.emitToast(
                  'error',
                  `SMART Chase Failed · ${params.contractLabel}`,
                  walkRes.reason ??
                    `Previous order was cancelled and replacement ended in ${walkRes.order.state} — NO resting order remains on broker book.`,
                );
              }
              return;
            }

            // Finalize previous order fills before switching to the new child order
            commitCurrentOrderToCompleted();
            currentBrokerOrderId = walkRes.order.brokerOrderId;
            currentLocalOrderId = walkRes.order.id;
            currentRestingPriceSubCents = walkRes.order.limitPriceSubCents;
            const childBroker = this.stateProvider
              .getBrokerOrders(params.accountNumber)
              .find((o) => o.brokerOrderId === currentBrokerOrderId);
            updateCurrentOrderFills(
              walkRes.order.filledQuantity,
              childBroker?.averageFillPriceSubCents,
              currentRestingPriceSubCents,
            );

            if (walkRes.order.state === 'FILLED') {
              emitCombinedFillTelemetry(
                childBroker?.averageFillPriceSubCents || walkRes.order.limitPriceSubCents,
                walkRes.order.filledQuantity || walkRes.order.quantity,
              );
              return;
            }
            if (TERMINAL_ORDER_STATES.has(walkRes.order.state)) {
              return;
            }
          }
        }

        // Hand off the final resting Touch child order for sub-second 1-token fill confirmation
        // (intermediate chase hops skip watchFastFillSettlement via suppressStateMutated: true).
        if (
          !params.smartFallbackToMarket &&
          !controller.signal.aborted &&
          this.getEffectiveCancelEpoch(params.optionId) === startEpoch &&
          currentBrokerOrderId
        ) {
          this.watchFastFillSettlement(
            currentBrokerOrderId,
            params.accountNumber,
            params.optionId,
            startEpoch,
          );
        }

        // Optional final fallback to MARKET order if still open after final touch step
        if (params.smartFallbackToMarket) {
          await this.clock.sleep(resolveDwellMs(totalSteps), controller.signal);

          if (controller.signal.aborted || this.getEffectiveCancelEpoch(params.optionId) !== startEpoch) {
            return;
          }
          if (pauseIfCrossedIntoClosedGap()) {
            return;
          }
          if (!this.ledger.getRiskPolicy().allowMarketOrders) {
            return;
          }

          const quoteMaxAgeMs = this.getUrgentQuoteMaxAgeMs(params.intent.expirationDate);
          const [cur, fetchedFallbackQuote] = await Promise.all([
            this.fetchSingleBrokerOrder(currentBrokerOrderId, params.accountNumber),
            this.ensureFreshQuote(
              params.optionId,
              params.accountNumber,
              quoteMaxAgeMs,
              RequestLane.URGENT_TRADING,
            ),
          ]);

          if (!cur || !isBrokerOrderOpen(cur)) {
            this.notifyOptimisticStateChanged();
            if (cur) {
              const curFallbackPx =
                cur.limitPriceSubCents > 0 ? cur.limitPriceSubCents : currentRestingPriceSubCents;
              updateCurrentOrderFills(cur.processedQuantity, cur.averageFillPriceSubCents, curFallbackPx);
              const mappedCur = OrderFSM.mapBrokerOrderState(cur);
              if (mappedCur === 'FILLED') {
                emitCombinedFillTelemetry(
                  cur.averageFillPriceSubCents && cur.averageFillPriceSubCents > 0
                    ? cur.averageFillPriceSubCents
                    : curFallbackPx,
                  cur.processedQuantity || cur.quantity,
                );
              }
            }
            return;
          }
          if (cur.limitPriceSubCents > 0) {
            currentRestingPriceSubCents = cur.limitPriceSubCents;
          }
          updateCurrentOrderFills(cur.processedQuantity, cur.averageFillPriceSubCents, currentRestingPriceSubCents);

          if (controller.signal.aborted || this.getEffectiveCancelEpoch(params.optionId) !== startEpoch) {
            return;
          }

          const localCur = this.ledger.findOrderByBrokerOrderId(currentBrokerOrderId);
          const remainingEstQty = Math.max(
            1,
            cur.remainingQuantity || cur.quantity - cur.processedQuantity,
          );
          const evaluateSmartFallbackStubReason = (
            quote: OptionContractQuote,
            checkOpts?: { requireLiveTouch?: boolean },
          ): string | null => {
            if (quote.overnightStaleRth || quote.overnightMarkOnly) {
              return 'Overnight mark-only / stale RTH quote has no live two-sided NBBO for market fallback';
            }
            const liveBid = quote.bidSubCents;
            const liveAsk = quote.askSubCents;
            if (liveBid > 0 && liveAsk > 0 && liveBid > liveAsk) {
              return `Crossed option quote ($${formatSubCentsToBrokerPrice(liveBid)}×$${formatSubCentsToBrokerPrice(liveAsk)})`;
            }
            const liveTouch = params.side === 'sell' ? liveBid : liveAsk;
            if (liveTouch <= 0) {
              if (!checkOpts?.requireLiveTouch) {
                return null;
              }
              return params.side === 'sell'
                ? 'Live bid dropped to $0.00 (no resting buyers)'
                : 'Live ask dropped to $0.00 (no resting sellers)';
            }
            if (params.initialTouchSubCents <= 0) {
              return null;
            }
            const tick = getTickForPrice(params.initialTouchSubCents, quote.minTicks);
            // Distinguish an abnormal flash stub quote (e.g. $0.05 x $3.10) from a genuine
            // tight-spread directional move (e.g. BTC $1.00 -> $1.18 x $1.20 or 0DTE STC drop).
            const hasTwoSidedQuote = liveBid > 0 && liveAsk > liveBid;
            const liveMid = hasTwoSidedQuote ? (liveBid + liveAsk) / 2 : 0;
            const spreadPctOfMid = liveMid > 0 ? (liveAsk - liveBid) / liveMid : 1;
            const isAbnormalStubSpread =
              !hasTwoSidedQuote || liveAsk >= liveBid * 3 || spreadPctOfMid >= 0.6;

            if (params.positionEffect === 'close') {
              // On close legs (including stop-loss exits), ONLY block when the quote shows
              // an abnormal stub spread so genuine fast directional moves still exit to market.
              if (isAbnormalStubSpread) {
                if (params.side === 'sell') {
                  const minSafeBid = Math.max(
                    2 * tick,
                    Math.round(params.initialTouchSubCents * 0.5),
                  );
                  if (liveTouch < minSafeBid) {
                    return `Live bid $${formatSubCentsToBrokerPrice(liveTouch)} fell below stub-quote floor $${formatSubCentsToBrokerPrice(minSafeBid)} on blown-out spread ($${formatSubCentsToBrokerPrice(liveBid)}×$${formatSubCentsToBrokerPrice(liveAsk)}; initial touch $${formatSubCentsToBrokerPrice(params.initialTouchSubCents)})`;
                  }
                } else {
                  const maxSafeAsk =
                    params.initialTouchSubCents +
                    Math.max(5 * tick, Math.round(params.initialTouchSubCents * 0.15));
                  if (liveTouch > maxSafeAsk) {
                    return `Live ask $${formatSubCentsToBrokerPrice(liveTouch)} exceeded stub-quote ceiling $${formatSubCentsToBrokerPrice(maxSafeAsk)} on blown-out spread ($${formatSubCentsToBrokerPrice(liveBid)}×$${formatSubCentsToBrokerPrice(liveAsk)}; initial touch $${formatSubCentsToBrokerPrice(params.initialTouchSubCents)})`;
                  }
                }
              }
            } else {
              const openAllowance = Math.max(
                2 * tick,
                Math.round(params.initialTouchSubCents * 0.03),
              );
              if (
                params.side === 'buy' &&
                liveTouch > params.initialTouchSubCents + openAllowance
              ) {
                return `Live ask $${formatSubCentsToBrokerPrice(liveTouch)} breached open runaway ceiling $${formatSubCentsToBrokerPrice(params.initialTouchSubCents + openAllowance)} (initial touch $${formatSubCentsToBrokerPrice(params.initialTouchSubCents)})`;
              }
              if (
                params.side === 'sell' &&
                liveTouch < params.initialTouchSubCents - openAllowance
              ) {
                return `Live bid $${formatSubCentsToBrokerPrice(liveTouch)} breached open stub floor $${formatSubCentsToBrokerPrice(params.initialTouchSubCents - openAllowance)} (initial touch $${formatSubCentsToBrokerPrice(params.initialTouchSubCents)})`;
              }
            }
            return null;
          };

          const fallbackQuote = fetchedFallbackQuote ?? this.stateProvider.getQuote(params.optionId);
          if (!fallbackQuote || this.clock.now() - fallbackQuote.quoteAsOfMs > quoteMaxAgeMs) {
            this.emitToast(
              'warning',
              `SMART Market Fallback Skipped · ${params.contractLabel}`,
              `Live quote unavailable or stale before market fallback. Resting limit kept untouched @ $${formatSubCentsToBrokerPrice(currentRestingPriceSubCents)}.`,
            );
            return;
          }
          // Flash stub/runaway quote protection BEFORE cancelling the collar-protected resting limit
          // for an uncollared MARKET order!
          const preStubBlockedReason = evaluateSmartFallbackStubReason(fallbackQuote);
          if (preStubBlockedReason) {
            this.emitToast(
              'warning',
              'SMART Market Fallback Blocked · Stub/Runaway Quote',
              `${params.contractLabel}: ${preStubBlockedReason}. Resting limit kept untouched @ $${formatSubCentsToBrokerPrice(currentRestingPriceSubCents)}.`,
            );
            return;
          }

          const preFallbackMarketIntent: SingleLegOrderIntent = {
            ...params.intent,
            orderType: 'market',
            quantity: remainingEstQty,
            timeInForce: 'gfd',
            marketHours: 'regular_hours',
            smartFallbackToMarket: false,
          };
          const preFallbackEval = this.buildGuardEvaluation(
            preFallbackMarketIntent,
            fallbackQuote,
            localCur ? new Set([localCur.id]) : undefined,
            {
              replacingCloseQty: params.positionEffect === 'close' ? remainingEstQty : 0,
              replacingBrokerOrderId: currentBrokerOrderId,
            },
          );
          if (!preFallbackEval.allowed) {
            const firstBlock = preFallbackEval.checks.find((c) => c.severity === 'BLOCK');
            this.emitToast(
              'warning',
              `SMART Market Fallback Skipped · ${params.contractLabel}`,
              `${firstBlock?.message ?? 'Market order blocked by risk guardrails'}. Resting limit order remains on broker book.`,
            );
            return;
          }

          const fallbackSagaId = randomUUID();
          const sagaAcquired = this.ledger.runImmediateTransaction(() => {
            if (controller.signal.aborted || this.getEffectiveCancelEpoch(params.optionId) !== startEpoch) {
              return false;
            }
            const locks = this.ledger.findLockingOrdersByOptionId(
              params.optionId,
              localCur ? new Set([localCur.id]) : undefined,
              params.accountNumber,
            );
            if (
              locks.length > 0 ||
              this.ledger.hasRunningSaga(params.optionId, undefined, params.accountNumber)
            ) {
              return false;
            }
            const nowMs = this.clock.now();
            this.ledger.insertSaga({
              id: fallbackSagaId,
              sagaType: 'REPLACE',
              accountNumber: params.accountNumber,
              optionId: params.optionId,
              state: 'RUNNING',
              context: {
                mode: 'smart_market_fallback',
                brokerOrderId: currentBrokerOrderId,
              },
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
            });
            return true;
          });
          if (!sagaAcquired) {
            return;
          }

          try {
            if (controller.signal.aborted || this.getEffectiveCancelEpoch(params.optionId) !== startEpoch) {
              throw new AbortError('SMART market fallback aborted by CancelEpoch before replacing');
            }
            if (
              localCur &&
              !TERMINAL_ORDER_STATES.has(localCur.state) &&
              OrderFSM.canTransition(localCur.state, 'REPLACING')
            ) {
              const marking = this.ledger.updateOrder(localCur.id, {
                state: 'REPLACING',
                sagaId: fallbackSagaId,
                updatedAtMs: this.clock.now(),
              });
              if (marking) this.onOrderUpdate?.(marking);
            }

            let cancelResp: BrokerOrder | { cancelled: true; brokerOrderId: string } | null = null;
            let terminalOld: BrokerOrder | null = null;
            let cancelRejectedAlreadyTerminal = false;
            try {
              cancelResp = await this.mcpClient.cancelOptionOrder(
                currentBrokerOrderId,
                params.accountNumber,
                controller.signal,
              );
            } catch (cancelErr) {
              if (!isCancelAlreadyTerminalError(cancelErr)) {
                throw cancelErr;
              }
              const liveOrder = await this.fetchSingleBrokerOrder(
                currentBrokerOrderId,
                params.accountNumber,
              ).catch(() => null);
              if (liveOrder && TERMINAL_ORDER_STATES.has(OrderFSM.mapBrokerOrderState(liveOrder))) {
                terminalOld = liveOrder;
                cancelRejectedAlreadyTerminal = true;
              } else {
                throw cancelErr;
              }
            }

            terminalOld =
              terminalOld ??
              (cancelResp ? this.extractTerminalCancelOrder(cancelResp, params.accountNumber) : null) ??
              (await this.pollCancelledOrderTerminal({
                brokerOrderId: currentBrokerOrderId,
                accountNumber: params.accountNumber,
                optionId: params.optionId,
                controller,
                startEpoch,
                abortMessage: 'SMART market fallback aborted by CancelEpoch',
              }));

            if (controller.signal.aborted || this.getEffectiveCancelEpoch(params.optionId) !== startEpoch) {
              throw new AbortError('SMART market fallback aborted by CancelEpoch before submit');
            }
            if (!terminalOld) {
              throw new ExecutionError(
                'Resting SMART limit order did not confirm cancellation before market fallback',
                'CANCEL_TIMEOUT',
                504,
              );
            }

            const localCurLegFilled =
              localCur && terminalOld.quantity > 0 && terminalOld.quantity < localCur.quantity
                ? Math.max(0, localCur.filledQuantity - (localCur.quantity - terminalOld.quantity))
                : (localCur?.filledQuantity ?? 0);
            const confirmedOldFilled =
              OrderFSM.mapBrokerOrderState(terminalOld) === 'FILLED'
                ? terminalOld.quantity
                : Math.max(terminalOld.processedQuantity, cur.processedQuantity, localCurLegFilled);
            const oldFallbackPrice =
              terminalOld.limitPriceSubCents > 0
                ? terminalOld.limitPriceSubCents
                : currentRestingPriceSubCents;
            updateCurrentOrderFills(
              confirmedOldFilled,
              terminalOld.averageFillPriceSubCents,
              oldFallbackPrice,
            );

            const remainingQty = Math.max(0, terminalOld.quantity - confirmedOldFilled);
            if (remainingQty <= 0) {
              this.syncBrokerOrdersToLedger([terminalOld]);
              this.ledger.updateSaga(fallbackSagaId, {
                state: 'COMPLETED',
                context: { mode: 'smart_market_fallback', reason: 'Filled before market fallback' },
                updatedAtMs: this.clock.now(),
              });
              this.notifyOptimisticStateChanged();
              emitCombinedFillTelemetry(
                terminalOld.averageFillPriceSubCents || oldFallbackPrice,
                confirmedOldFilled,
              );
              return;
            }
            if (cancelRejectedAlreadyTerminal) {
              this.syncBrokerOrdersToLedger([terminalOld]);
              this.ledger.updateSaga(fallbackSagaId, {
                state: 'ABORTED',
                context: {
                  mode: 'smart_market_fallback',
                  reason: `Resting order already ${terminalOld.state} before market fallback`,
                },
                updatedAtMs: this.clock.now(),
              });
              this.notifyOptimisticStateChanged();
              return;
            }
            if (OrderFSM.mapBrokerOrderState(terminalOld) === 'CANCELLED') {
              fallbackCancelConfirmed = true;
            }
            this.upsertBrokerOrderInCache(terminalOld, params.accountNumber);
            this.syncBrokerOrdersToLedger([terminalOld]);
            this.notifyOptimisticStateChanged();
            if (!this.ledger.getRiskPolicy().allowMarketOrders) {
              this.ledger.updateSaga(fallbackSagaId, {
                state: 'ABORTED',
                context: { mode: 'smart_market_fallback', reason: 'Market orders disabled before fallback submit' },
                updatedAtMs: this.clock.now(),
              });
              this.emitToast(
                'warning',
                `SMART Market Fallback Aborted · ${params.contractLabel}`,
                `Market orders were disabled after cancelling the resting limit order — NO resting order remains on broker book for remaining ${remainingQty}x.`,
              );
              return;
            }

            await this.refreshPositionsAfterCancel({
              accountNumber: params.accountNumber,
              optionId: params.optionId,
              positionEffect: params.positionEffect,
              requiredAvailableQty: remainingQty,
              replacingBrokerOrderId: currentBrokerOrderId,
              controller,
              startEpoch,
              abortMessage: 'SMART market fallback aborted by CancelEpoch during position convergence',
            });

            // Re-fetch a fresh live quote AFTER cancel + position convergence so an uncollared MARKET order
            // NEVER fires into a stale or blown-out post-cancel spread!
            const postCancelQuote = await this.ensureFreshQuote(
              params.optionId,
              params.accountNumber,
              quoteMaxAgeMs,
              RequestLane.URGENT_TRADING,
              true,
            );
            if (controller.signal.aborted || this.getEffectiveCancelEpoch(params.optionId) !== startEpoch) {
              throw new AbortError('SMART market fallback aborted by CancelEpoch during post-cancel quote check');
            }
            const postCancelAgeMs = postCancelQuote
              ? this.clock.now() - postCancelQuote.quoteAsOfMs
              : Number.POSITIVE_INFINITY;
            const postCancelStubReason =
              !postCancelQuote
                ? 'Live quote refresh failed after cancelling resting limit order'
                : postCancelAgeMs > quoteMaxAgeMs
                  ? `Post-cancel quote is stale (${Math.round(postCancelAgeMs)}ms > ${quoteMaxAgeMs}ms)`
                  : evaluateSmartFallbackStubReason(postCancelQuote, { requireLiveTouch: true });
            if (postCancelStubReason) {
              this.ledger.updateSaga(fallbackSagaId, {
                state: 'ABORTED',
                context: {
                  mode: 'smart_market_fallback',
                  remainingQty,
                  reason: postCancelStubReason,
                },
                updatedAtMs: this.clock.now(),
              });
              this.notifyOptimisticStateChanged();
              this.emitToast(
                'warning',
                `SMART Market Fallback Aborted · ${params.contractLabel}`,
                `${postCancelStubReason} — NO resting order remains on broker book for remaining ${remainingQty}x.`,
              );
              return;
            }

            const mktRefId = deriveDeterministicUuidV4(
              `smart-market-fallback:${currentBrokerOrderId}:${remainingQty}`,
            );
            this.emitToast(
              'info',
              `SMART Chase Market Fallback · ${params.contractLabel}`,
              `Submitting MARKET order for remaining ${remainingQty}x`,
            );

            commitCurrentOrderToCompleted();
            const fallbackTelemetryCtx = chaseTelemetryCtx
              ? { ...chaseTelemetryCtx, chaseSteps: chaseTelemetryCtx.chaseSteps + 1 }
              : undefined;
            const fallbackRes = await this.submitOrder(
              {
                refId: mktRefId,
                intent: {
                  ...params.intent,
                  orderType: 'market',
                  quantity: remainingQty,
                  timeInForce: 'gfd',
                  marketHours: 'regular_hours',
                  smartFallbackToMarket: false,
                },
              },
              {
                parentOrderId: localCur?.id ?? params.initialLocalOrderId,
                sagaId: fallbackSagaId,
                excludeLockOrderIds: localCur ? new Set([localCur.id]) : undefined,
                expectedCancelEpoch: startEpoch,
                suppressStateMutated: true,
                preFetchedQuote: postCancelQuote,
                telemetryCtx: fallbackTelemetryCtx,
                replacingBrokerOrderId: currentBrokerOrderId,
              },
            );
            const fallbackOrder = fallbackRes.order;
            const fallbackFailed =
              fallbackOrder.state === 'REJECTED' ||
              fallbackOrder.state === 'GUARD_REJECTED' ||
              fallbackOrder.state === 'NOT_FOUND_EXPIRED' ||
              fallbackOrder.state === 'NEEDS_MANUAL_INTERVENTION' ||
              (fallbackOrder.state === 'CANCELLED' && fallbackOrder.filledQuantity === 0);

            if (fallbackFailed) {
              const failReason = `Original SMART limit order was cancelled, and market fallback ended in ${fallbackOrder.state}${fallbackOrder.rejectReason ? `: ${fallbackOrder.rejectReason}` : ''} — NO resting order remains on broker book.`;
              this.ledger.updateSaga(fallbackSagaId, {
                state: 'FAILED',
                context: {
                  mode: 'smart_market_fallback',
                  childOrderId: fallbackOrder.id,
                  childState: fallbackOrder.state,
                  remainingQty,
                  reason: failReason,
                },
                updatedAtMs: this.clock.now(),
              });
              this.emitToast(
                'error',
                `SMART Market Fallback Failed · ${params.contractLabel}`,
                failReason,
              );
            } else {
              if (fallbackOrder.state === 'FILLED') {
                const mktQty = fallbackOrder.filledQuantity || fallbackOrder.quantity;
                const mktBroker = fallbackOrder.brokerOrderId
                  ? this.stateProvider
                      .getBrokerOrders(params.accountNumber)
                      .find((o) => o.brokerOrderId === fallbackOrder.brokerOrderId)
                  : undefined;
                updateCurrentOrderFills(
                  mktQty,
                  mktBroker?.averageFillPriceSubCents,
                  fallbackOrder.limitPriceSubCents,
                );
                emitCombinedFillTelemetry(
                  mktBroker?.averageFillPriceSubCents || fallbackOrder.limitPriceSubCents,
                  mktQty,
                );
              }
              this.ledger.updateSaga(fallbackSagaId, {
                state: 'COMPLETED',
                context: {
                  mode: 'smart_market_fallback',
                  childOrderId: fallbackOrder.id,
                  remainingQty,
                },
                updatedAtMs: this.clock.now(),
              });
            }
          } catch (fallbackErr) {
            if (localCur) {
              const msg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
              await this.recoverOrderAfterFailedCancelOrReplace(
                localCur.id,
                currentBrokerOrderId,
                params.accountNumber,
                `SMART market fallback interrupted: ${msg}`,
              );
            }
            this.ledger.updateSaga(fallbackSagaId, {
              state: fallbackErr instanceof AbortError ? 'ABORTED' : 'FAILED',
              context: {
                mode: 'smart_market_fallback',
                error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
              },
              updatedAtMs: this.clock.now(),
            });
            throw fallbackErr;
          }
        }
      } catch (err) {
        if (err instanceof AbortError) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        let priorLocal =
          this.ledger.findOrderById(currentLocalOrderId) ??
          this.ledger.findOrderByBrokerOrderId(currentBrokerOrderId);
        let priorBroker = this.stateProvider
          .getBrokerOrders(params.accountNumber)
          .find((o) => o.brokerOrderId === currentBrokerOrderId);
        let priorBrokerMapped = priorBroker ? OrderFSM.mapBrokerOrderState(priorBroker) : null;
        let priorFilled =
          priorLocal?.state === 'FILLED' || priorBrokerMapped === 'FILLED';

        if (!priorFilled && isCancelAlreadyTerminalError(err)) {
          const liveCur = await this.fetchSingleBrokerOrder(
            currentBrokerOrderId,
            params.accountNumber,
          ).catch(() => null);
          if (liveCur) {
            priorBroker = liveCur;
            priorBrokerMapped = OrderFSM.mapBrokerOrderState(liveCur);
            priorLocal =
              this.ledger.findOrderById(currentLocalOrderId) ??
              this.ledger.findOrderByBrokerOrderId(currentBrokerOrderId);
            priorFilled = priorLocal?.state === 'FILLED' || priorBrokerMapped === 'FILLED';
          }
        }

        if (priorFilled) {
          if (priorBroker && priorLocal && !TERMINAL_ORDER_STATES.has(priorLocal.state)) {
            this.syncBrokerOrdersToLedger([priorBroker]);
          }
          const fillPx =
            priorBroker?.averageFillPriceSubCents && priorBroker.averageFillPriceSubCents > 0
              ? priorBroker.averageFillPriceSubCents
              : priorBroker?.limitPriceSubCents && priorBroker.limitPriceSubCents > 0
                ? priorBroker.limitPriceSubCents
                : currentRestingPriceSubCents;
          const localCurLegFilled =
            priorLocal &&
            priorBroker &&
            priorBroker.quantity > 0 &&
            priorBroker.quantity < priorLocal.quantity
              ? Math.max(0, priorLocal.filledQuantity - (priorLocal.quantity - priorBroker.quantity))
              : (priorLocal?.filledQuantity ?? 0);
          const fillQty = Math.max(
            localCurLegFilled,
            priorBroker?.processedQuantity ?? 0,
            priorBroker?.quantity ?? 0,
          );
          updateCurrentOrderFills(fillQty, priorBroker?.averageFillPriceSubCents, fillPx);
          emitCombinedFillTelemetry(fillPx, fillQty);
          return;
        }

        this.ledger.appendAuditEvent({
          tsMs: this.clock.now(),
          eventType: 'SAGA_SMART_CHASE_FAILED',
          correlationId: randomUUID(),
          refId: null,
          orderId: null,
          payload: {
            optionId: params.optionId,
            accountNumber: params.accountNumber,
            contractLabel: params.contractLabel,
            brokerOrderId: currentBrokerOrderId,
            error: msg,
          },
        });
        const priorConfirmedCancelled =
          fallbackCancelConfirmed ||
          priorLocal?.state === 'CANCELLED' ||
          priorBrokerMapped === 'CANCELLED';
        const priorBrokerConfirmedOpen =
          priorBroker !== undefined && isBrokerOrderOpen(priorBroker);
        const hasLiveOrUnresolvedChild = this.ledger
          .listRecentOrders(20, params.accountNumber)
          .some(
            (o) =>
              o.optionId === params.optionId &&
              o.id !== (priorLocal?.id ?? '') &&
              !TERMINAL_ORDER_STATES.has(o.state),
          );

        let failureDetail: string;
        if (priorConfirmedCancelled && !hasLiveOrUnresolvedChild) {
          failureDetail = `${msg}. Previous order was cancelled and replacement ${err instanceof GuardRejectedError ? 'was rejected' : 'failed'} — NO resting order remains on broker book.`;
        } else if (priorBrokerConfirmedOpen) {
          failureDetail = `${msg}. Resting order may still be working on broker book.`;
        } else {
          failureDetail = `${msg}. Order status is unconfirmed — check your broker orders immediately.`;
        }
        this.emitToast(
          'error',
          `SMART Chase Failed · ${params.contractLabel}`,
          failureDetail,
        );
      } finally {
        fireTerminalStateMutatedOnce();
        this.rateGovernor?.endUrgentSaga();
        unregister();
      }
    })();
  }

  /**
   * Evaluates risk guardrails for a 2–4 leg option spread order.
   */
  public evaluateMultiLegGuards(
    intent: MultiLegOrderIntent,
    excludeOrderIds?: ReadonlySet<string>,
    nowMsOverride?: number,
  ): GuardEvaluation {
    const nowMs = nowMsOverride ?? this.clock.now();
    const policy = this.ledger.getRiskPolicy();
    const rawPortfolio = this.stateProvider.getPortfolio(intent.accountNumber);
    const portfolio =
      rawPortfolio && rawPortfolio.accountNumber === intent.accountNumber ? rawPortfolio : null;
    const effectiveCaps = resolveEffectiveRiskCaps(policy, portfolio);
    const checks: GuardCheckResult[] = [];

    const account =
      this.stateProvider
        .getAccounts()
        .find((a) => a.accountNumber === intent.accountNumber) ?? null;

    evaluateCommonGuardPreamble(
      {
        policy,
        transportState: this.mcpClient.getTransportState(),
        account,
        accountNumber: intent.accountNumber,
        subject: 'multi-leg',
      },
      checks,
    );

    const caps = this.mcpClient.getCapabilities();
    if (caps && !caps.hasPlaceMultiLegOptionOrder) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.MULTI_LEG_UNSUPPORTED,
        severity: 'BLOCK',
        message: 'Connected broker MCP does not advertise place_multi_leg_option_order.',
      });
    }

    // Per-leg contract locks (both direct single-leg locks and overlapping multi-leg locks) & active sagas
    for (const leg of intent.legs) {
      const directLocks = this.ledger.findLockingOrdersByOptionId(
        leg.optionId,
        excludeOrderIds,
        intent.accountNumber,
      );
      const multiLegLocks = this.findLockingMultiLegOrdersForOption(
        leg.optionId,
        intent.accountNumber,
        excludeOrderIds,
      );
      const hasActiveSaga = this.ledger.hasRunningSaga(leg.optionId, undefined, intent.accountNumber);
      if (directLocks.length > 0 || multiLegLocks.length > 0 || hasActiveSaga) {
        const states = [
          ...new Set([
            ...directLocks.map((o) => o.state),
            ...multiLegLocks.map((o) => o.state),
            ...(hasActiveSaga ? ['ACTIVE_SAGA'] : []),
          ]),
        ].join(', ');
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.CONTRACT_LOCKED,
          severity: 'BLOCK',
          message: `Leg ${leg.optionId} is locked by an in-flight order or active saga (${states}).`,
        });
      }
    }

    // Enforce expiration (dte < 0) on every leg
    for (const leg of intent.legs) {
      const legDte = computeDte(leg.expirationDate, nowMs);
      if (legDte < 0) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.CONTRACT_EXPIRED,
          severity: 'BLOCK',
          message: `Option leg ${leg.optionId} expired on ${leg.expirationDate} (DTE=${legDte}).`,
        });
      }
    }

    // Block multi-leg submission when any leg still has a stale frozen RTH quote during overnight GTH,
    // and check every leg's quote for crossed NBBO, frozen quote, and stale quote freshness.
    let maxQuoteAgeMs = -1;
    const staleOvernightLeg = intent.legs.find((leg) =>
      Boolean(this.stateProvider.getQuote(leg.optionId)?.overnightStaleRth),
    );
    if (staleOvernightLeg) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.STALE_OVERNIGHT_RTH_QUOTE,
        severity: 'BLOCK',
        message: `Leg ${staleOvernightLeg.optionId} has a stale frozen RTH quote during overnight GTH — wait for live 24/5 marks before submitting.`,
      });
    }

    for (const leg of intent.legs) {
      const legQuote = this.stateProvider.getQuote(leg.optionId);
      if (!legQuote) continue;
      const freshness = evaluateQuoteFreshnessAndCrossed(
        {
          quoteAsOfMs: legQuote.quoteAsOfMs,
          bidSubCents: legQuote.bidSubCents,
          askSubCents: legQuote.askSubCents,
          nowMs,
          policy,
          label: `Leg ${leg.optionId} quote`,
        },
        checks,
      );
      maxQuoteAgeMs = Math.max(maxQuoteAgeMs, freshness.quoteAgeMs);
    }

    // Symbol-aware market session check across legs (allows Cboe GTH/Curb & All-Hours index routing)
    if (!this.ignoreMarketClosed) {
      let closedMessage: string | null = null;
      let extendedLabel: string | null = null;
      let allHoursLabel: string | null = null;
      for (const leg of intent.legs) {
        const legQuote = this.stateProvider.getQuote(leg.optionId);
        const legHint = this.stateProvider.getInstrumentHint?.(leg.optionId);
        const legRouting = resolveOptionSessionRouting({
          nowMs,
          symbol: intent.symbol,
          expirationDate: leg.expirationDate,
          settleOnOpen: legQuote?.settleOnOpen ?? legHint?.settleOnOpen,
          ignoreMarketClosed: this.ignoreMarketClosed,
        });
        if (legRouting.session.state === 'CLOSED' && !legRouting.allHoursEligible) {
          closedMessage = legRouting.session.label || 'Options market is currently closed.';
          break;
        }
        if (legRouting.session.state === 'EXTENDED_CURB') {
          extendedLabel = extendedLabel ?? legRouting.session.label;
        } else if (legRouting.isAllHoursQueued) {
          allHoursLabel = allHoursLabel ?? legRouting.session.label;
        }
      }
      if (closedMessage) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.MARKET_CLOSED,
          severity: 'BLOCK',
          message: closedMessage,
        });
      } else if (extendedLabel || allHoursLabel) {
        checks.push({
          allowed: true,
          code: GUARD_CHECK_CODES.PRE_MARKET_QUEUED,
          severity: 'WARN',
          message: extendedLabel
            ? `${extendedLabel} — routing live extended-hours multi-leg limit order.`
            : `All-Hours Index Routing (${allHoursLabel}) — routing extended/overnight multi-leg limit order.`,
        });
      }
    }

    // Tick increment validation derived from leg quotes / instruments / positions
    const spreadMinTicks = this.resolveMultiLegMinTicks(intent);
    if (!isValidTickPrice(intent.limitPriceSubCents, spreadMinTicks)) {
      const tick = getTickForPrice(intent.limitPriceSubCents, spreadMinTicks);
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.INVALID_TICK_INCREMENT,
        severity: 'BLOCK',
        message: `Spread limit price $${formatSubCentsToBrokerPrice(intent.limitPriceSubCents)} violates required tick increment ($${(tick / 10_000).toFixed(2)}).`,
      });
    }

    // Enforce available closeable inventory on EVERY STC / BTC closing leg
    const positions = this.stateProvider.getOptionPositions(intent.accountNumber);
    const brokerOrders = this.stateProvider.getBrokerOrders(intent.accountNumber);
    for (const leg of intent.legs) {
      if (leg.action !== 'STC' && leg.action !== 'BTC') continue;
      const expectedType: 'long' | 'short' = leg.action === 'STC' ? 'long' : 'short';
      const legOptLower = leg.optionId.trim().toLowerCase();
      const pos =
        positions.find(
          (p) =>
            p.optionId.trim().toLowerCase() === legOptLower &&
            p.accountNumber === intent.accountNumber,
        ) ?? null;
      const requiredCloseQty = intent.quantity * leg.ratioQuantity;

      if (!pos || pos.positionType !== expectedType) {
        checks.push({
          allowed: false,
          code:
            expectedType === 'long'
              ? GUARD_CHECK_CODES.NO_LONG_POSITION_TO_CLOSE
              : GUARD_CHECK_CODES.NO_SHORT_POSITION_TO_CLOSE,
          severity: 'BLOCK',
          message: `Cannot ${leg.action} ${requiredCloseQty}x ${leg.optionId}: no ${expectedType} position held in account ${intent.accountNumber}.`,
        });
        continue;
      }

      const multiLegClosing = this.findNonTerminalMultiLegClosingOrdersForOption(
        leg.optionId,
        intent.accountNumber,
        excludeOrderIds,
      );
      const multiLegCloseIds = new Set(multiLegClosing.map((o) => o.id));
      const localClosing = this.ledger
        .findNonTerminalClosingOrdersByOptionId(leg.optionId, intent.accountNumber, excludeOrderIds)
        .filter((o) => !multiLegCloseIds.has(o.id));
      const localLocking = this.ledger
        .findLockingOrdersByOptionId(leg.optionId, excludeOrderIds, intent.accountNumber)
        .filter(
          (o) =>
            o.positionEffect === 'close' &&
            !multiLegCloseIds.has(o.id) &&
            !this.multiLegLegsByOrderId.has(o.id),
        );
      const availableCloseQty = computeAvailableCloseQty(pos, expectedType, brokerOrders, {
        localClosingOrders: [...multiLegClosing, ...localClosing, ...localLocking],
      });
      if (requiredCloseQty > availableCloseQty) {
        checks.push({
          allowed: false,
          code:
            expectedType === 'long'
              ? GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_LONG_QTY
              : GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHORT_QTY,
          severity: 'BLOCK',
          message: `Cannot ${leg.action} ${requiredCloseQty}x ${leg.optionId}: only ${availableCloseQty} available to close (held=${pos.quantity}, workingClose=${pos.workingCloseQty}, collateral=${pos.collateralHeldQty}).`,
        });
      }
    }

    const hasOpeningLeg = intent.legs.some((l) => l.action === 'BTO' || l.action === 'STO');
    const hasShortOpen = intent.legs.some((l) => l.action === 'STO');

    if (hasShortOpen && !policy.allowShortOptions) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.SHORT_OPTIONS_DISABLED,
        severity: 'BLOCK',
        message: 'Short option legs (STO) are disabled in your risk settings.',
      });
    }

    const has0dteLeg = intent.legs.some((l) => computeDte(l.expirationDate, nowMs) === 0);
    if (has0dteLeg) {
      checks.push({
        allowed: true,
        code: GUARD_CHECK_CODES.ZERO_DTE_ACKNOWLEDGED,
        severity: 'WARN',
        message: 'Spread contains a 0DTE leg expiring today.',
      });
    }

    const maxLegContracts = intent.legs.reduce(
      (max, l) => Math.max(max, intent.quantity * l.ratioQuantity),
      intent.quantity,
    );
    if (
      hasOpeningLeg &&
      policy.maxContractsPerOrder !== null &&
      maxLegContracts > policy.maxContractsPerOrder
    ) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.MAX_CONTRACTS_EXCEEDED,
        severity: 'BLOCK',
        message: `Order leg contracts (${maxLegContracts}) exceeds max contracts per order (${policy.maxContractsPerOrder}).`,
      });
    }

    // Estimate max capital at risk in cents:
    // - ONLY count BTO legs of matching optionType with expirationDate >= shortLeg.expirationDate
    //   and valid wing strike orientation as defined-risk wings; NEVER count BTC as covering STO!
    // - For calls: BTO call covers STO call (width = max(0, longStrike - shortStrike); bull call debit has width 0).
    // - For puts: BTO put covers STO put (width = max(0, shortStrike - longStrike); bear put debit has width 0).
    // - Any STO unit without an eligible BTO wing requires full naked short collateral via computeEstimatedShortCollateralCents.
    const baseNotionalCents = computeNotionalCents(intent.limitPriceSubCents, intent.quantity, 100) as number;
    let estimatedRiskCents = baseNotionalCents;
    let estimatedCollateralCents = 0;
    if (intent.direction === 'credit' || hasShortOpen) {
      let callGrossDefinedRiskCents = 0;
      let putGrossDefinedRiskCents = 0;
      const callCoveredExps = new Set<string>();
      const putCoveredExps = new Set<string>();
      let uncoveredCallCollateralCents = 0;
      let uncoveredPutCollateralCents = 0;

      for (const optType of ['call', 'put'] as const) {
        const sideLegs = intent.legs.filter((l) => l.optionType === optType);
        const shortOpenLegs = sideLegs.filter((l) => l.action === 'STO');
        if (shortOpenLegs.length === 0) continue;

        const shortUnits: Array<{ strikeSubCents: number; expirationDate: string }> = [];
        for (const sl of shortOpenLegs) {
          const exp = sl.expirationDate.trim().slice(0, 10);
          for (let i = 0; i < sl.ratioQuantity; i++) {
            shortUnits.push({ strikeSubCents: sl.strikeSubCents, expirationDate: exp });
          }
        }
        const longUnits: Array<{ strikeSubCents: number; expirationDate: string; used: boolean }> = [];
        for (const ll of sideLegs) {
          if (ll.action !== 'BTO') continue;
          const exp = ll.expirationDate.trim().slice(0, 10);
          for (let i = 0; i < ll.ratioQuantity; i++) {
            longUnits.push({ strikeSubCents: ll.strikeSubCents, expirationDate: exp, used: false });
          }
        }

        // Pair farthest-expiring shorts first so shorter-dated longs are never misallocated
        shortUnits.sort((a, b) =>
          b.expirationDate !== a.expirationDate
            ? b.expirationDate.localeCompare(a.expirationDate)
            : optType === 'call'
              ? a.strikeSubCents - b.strikeSubCents
              : b.strikeSubCents - a.strikeSubCents,
        );

        let sideCoveredWidthSubCents = 0;
        let coveredCount = 0;
        const sideExps = optType === 'call' ? callCoveredExps : putCoveredExps;
        for (const su of shortUnits) {
          let bestIdx = -1;
          let bestWidth = Number.POSITIVE_INFINITY;
          let bestExp = '';
          for (let i = 0; i < longUnits.length; i++) {
            const lu = longUnits[i]!;
            if (lu.used) continue;
            if (lu.expirationDate < su.expirationDate) continue;
            const width =
              optType === 'call'
                ? Math.max(0, lu.strikeSubCents - su.strikeSubCents)
                : Math.max(0, su.strikeSubCents - lu.strikeSubCents);
            if (
              bestIdx === -1 ||
              width < bestWidth ||
              (width === bestWidth && lu.expirationDate < bestExp)
            ) {
              bestIdx = i;
              bestWidth = width;
              bestExp = lu.expirationDate;
            }
          }

          if (bestIdx >= 0) {
            const matchedLong = longUnits[bestIdx]!;
            matchedLong.used = true;
            coveredCount += 1;
            sideCoveredWidthSubCents += bestWidth;
            if (bestWidth > 0) {
              sideExps.add(su.expirationDate);
              sideExps.add(matchedLong.expirationDate);
            }
          } else {
            // Compute gross per-unit short collateral with limitPriceSubCents: 0 so package credit
            // is NEVER subtracted multiple times across uncovered units and covered wings.
            const unitGross = computeEstimatedShortCollateralCents({
              optionType: optType,
              strikeSubCents: su.strikeSubCents,
              limitPriceSubCents: 0,
              quantity: intent.quantity,
              multiplier: 100,
            }) as number;
            if (optType === 'call') {
              uncoveredCallCollateralCents += unitGross;
            } else {
              uncoveredPutCollateralCents += unitGross;
            }
          }
        }

        if (coveredCount > 0 && sideCoveredWidthSubCents > 0) {
          const grossSideRisk = computeNotionalCents(
            sideCoveredWidthSubCents,
            intent.quantity,
            100,
          ) as number;
          if (optType === 'call') {
            callGrossDefinedRiskCents = grossSideRisk;
          } else {
            putGrossDefinedRiskCents = grossSideRisk;
          }
        }
      }

      // Only combine call & put defined-risk sides via Math.max when both sides share the SAME
      // expirationDate (e.g., same-expiry iron condor); if expirations differ, sum them!
      const sharesSameExpiration =
        callGrossDefinedRiskCents > 0 &&
        putGrossDefinedRiskCents > 0 &&
        callCoveredExps.size === 1 &&
        putCoveredExps.size === 1 &&
        [...callCoveredExps][0] === [...putCoveredExps][0];
      const definedSideGrossRiskCents = sharesSameExpiration
        ? Math.max(callGrossDefinedRiskCents, putGrossDefinedRiskCents)
        : callGrossDefinedRiskCents + putGrossDefinedRiskCents;

      // Subtract single package net credit ONCE from total creditable gross risk
      // (defined-risk spreads + uncovered cash-secured puts), floored at $1/ct;
      // uncovered short call margin (20% strike) is added without credit reduction.
      const minFloorCents = intent.quantity * 100;
      const packageCreditCents = intent.direction === 'credit' ? baseNotionalCents : 0;
      const packageDebitCents = intent.direction === 'debit' ? baseNotionalCents : 0;
      const creditableGrossCents = definedSideGrossRiskCents + uncoveredPutCollateralCents;
      let netCreditableRiskCents = 0;
      if (creditableGrossCents > 0) {
        netCreditableRiskCents =
          intent.direction === 'credit'
            ? Math.max(minFloorCents, creditableGrossCents - packageCreditCents)
            : creditableGrossCents + (definedSideGrossRiskCents > 0 ? packageDebitCents : 0);
      }

      estimatedCollateralCents = Math.max(
        intent.direction === 'credit' ? baseNotionalCents : 0,
        netCreditableRiskCents + uncoveredCallCollateralCents,
      );
      estimatedRiskCents = Math.max(baseNotionalCents, estimatedCollateralCents);
    }

    if (hasOpeningLeg) {
      if (estimatedRiskCents > effectiveCaps.maxOrderNotionalCents) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.MAX_ORDER_NOTIONAL_EXCEEDED,
          severity: 'BLOCK',
          message: `Estimated spread risk ($${(estimatedRiskCents / 100).toFixed(2)}) exceeds max order cap ($${(effectiveCaps.maxOrderNotionalCents / 100).toFixed(2)}).`,
        });
      }
      if (!portfolio) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.PORTFOLIO_UNAVAILABLE,
          severity: 'BLOCK',
          message: 'Portfolio telemetry unavailable — cannot verify options buying power for opening spread.',
        });
      } else if (estimatedRiskCents > portfolio.optionsBuyingPowerCents) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.INSUFFICIENT_OPTIONS_BUYING_POWER,
          severity: 'BLOCK',
          message: `Estimated spread risk ($${(estimatedRiskCents / 100).toFixed(2)}) exceeds available options buying power ($${(portfolio.optionsBuyingPowerCents / 100).toFixed(2)}).`,
        });
      }
    }

    const allowed = checks.every((c) => c.allowed);
    return {
      allowed,
      checks,
      estimatedNotionalCents: baseNotionalCents,
      estimatedCollateralCents,
      spreadBps: 0,
      quoteAgeMs: maxQuoteAgeMs,
      effectiveMaxOrderNotionalCents: effectiveCaps.maxOrderNotionalCents,
    };
  }

  /**
   * Submits a 2–4 leg option spread order with atomic idempotency, per-leg contract locks,
   * risk guardrails, cache updates, and ambiguous-submit reconciliation.
   */
  public async submitMultiLegOrder(
    req: MultiLegOrderSubmitRequest,
  ): Promise<SubmitMultiLegOrderResult> {
    if (this.isStartupReconciling()) {
      throw new ExecutionError(
        'Startup reconciliation in progress; trading temporarily locked until complete',
        'STARTUP_RECONCILING',
        503,
      );
    }

    if (this.mcpClient.getTransportState() === 'SCHEMA_MISMATCH') {
      throw new McpSchemaMismatchError(
        this.mcpClient.getTransportMessage() ?? 'Trading locked due to MCP schema mismatch',
      );
    }

    const startMs = this.clock.now();
    const parsed = MultiLegOrderSubmitRequestSchema.parse(req);
    const { refId, intent } = parsed;
    const correlationId = randomUUID();
    const hasOpeningLeg = intent.legs.some((l) => l.action === 'BTO' || l.action === 'STO');

    const entryGlobalEpoch = this.globalCancelEpoch;
    const entryLegEpochs = new Map<string, number>();
    for (const leg of intent.legs) {
      const normOptId = leg.optionId.trim().toLowerCase();
      if (!entryLegEpochs.has(normOptId)) {
        entryLegEpochs.set(normOptId, this.getEffectiveCancelEpoch(leg.optionId));
      }
    }
    const isPreemptedByCancel = (): boolean => {
      if (this.globalCancelEpoch !== entryGlobalEpoch) return true;
      for (const [normOptId, ep] of entryLegEpochs.entries()) {
        if (this.getEffectiveCancelEpoch(normOptId) !== ep) return true;
      }
      return false;
    };

    const payloadHash = createHash('sha256')
      .update(
        JSON.stringify({
          type: 'multi_leg',
          accountNumber: intent.accountNumber,
          symbol: intent.symbol,
          strategy: intent.strategy,
          direction: intent.direction,
          quantity: intent.quantity,
          limitPriceSubCents: intent.limitPriceSubCents,
          timeInForce: intent.timeInForce,
          marketHours: intent.marketHours,
          legs: intent.legs.map((l) => ({
            optionId: l.optionId,
            action: l.action,
            ratioQuantity: l.ratioQuantity,
          })),
        }),
      )
      .digest('hex');

    const firstLeg = intent.legs[0]!;
    const firstSideEffect = actionToSideEffect(firstLeg.action);
    const strikesSummary = intent.legs
      .map(
        (l) =>
          `${(l.strikeSubCents / 10_000).toFixed(l.strikeSubCents % 10_000 === 0 ? 0 : 1)}${l.optionType === 'call' ? 'C' : 'P'}`,
      )
      .join('/');
    const contractLabel = `${intent.symbol} ${intent.strategy.replace(/_/g, ' ')} (${strikesSummary})`;
    const spreadMinTicks = this.resolveMultiLegMinTicks(intent);

    // Pre-submit Lane-0 batch quote refresh for any missing or stale leg quotes before entering SQLite tx
    if (
      !this.ledger.findOrderByRefId(refId) &&
      this.mcpClient.getTransportState() === 'READY'
    ) {
      if (isPreemptedByCancel()) {
        throw new AbortError('Multi-leg order cancelled before submission');
      }
      const policy = this.ledger.getRiskPolicy();
      const preTxNow = this.clock.now();
      const staleLegIds: string[] = [];
      const seenLegIds = new Set<string>();
      const hints = new Map<string, OptionInstrumentInfo>();
      for (const leg of intent.legs) {
        if (seenLegIds.has(leg.optionId)) continue;
        seenLegIds.add(leg.optionId);
        const existingQuote = this.stateProvider.getQuote(leg.optionId);
        if (!existingQuote || preTxNow - existingQuote.quoteAsOfMs >= policy.staleQuoteWarningMs) {
          staleLegIds.push(leg.optionId);
          const cachedInst = this.stateProvider.getInstrumentHint?.(leg.optionId);
          if (cachedInst && cachedInst.symbol !== 'UNKNOWN') {
            hints.set(leg.optionId, cachedInst);
          } else if (existingQuote && existingQuote.symbol !== 'UNKNOWN') {
            hints.set(leg.optionId, {
              optionId: existingQuote.optionId,
              chainId: existingQuote.chainId,
              symbol: existingQuote.symbol,
              expirationDate: existingQuote.expirationDate,
              strikeSubCents: existingQuote.strikeSubCents,
              optionType: existingQuote.optionType,
              multiplier: existingQuote.multiplier,
              minTicks: existingQuote.minTicks,
              tradable: true,
              state: 'active',
              ...(existingQuote.settleOnOpen !== undefined
                ? { settleOnOpen: existingQuote.settleOnOpen }
                : {}),
            });
          } else {
            hints.set(leg.optionId, {
              optionId: leg.optionId,
              chainId: '',
              symbol: intent.symbol,
              expirationDate: leg.expirationDate,
              strikeSubCents: leg.strikeSubCents,
              optionType: leg.optionType,
              multiplier: 100,
              minTicks: spreadMinTicks,
              tradable: true,
              state: 'active',
            });
          }
        }
      }
      if (staleLegIds.length > 0) {
        try {
          const fetched = await this.mcpClient.getOptionQuotes(
            staleLegIds,
            RequestLane.URGENT_TRADING,
            hints.size > 0 ? hints : undefined,
          );
          for (const q of fetched.values()) {
            this.stateProvider.upsertQuote(q);
          }
        } catch (err) {
          if (err instanceof AbortError) throw err;
          // Non-fatal: fall through to evaluateMultiLegGuards so frozen/stale leg quotes still block
        }
        if (isPreemptedByCancel()) {
          throw new AbortError('Multi-leg order cancelled while refreshing leg quotes');
        }
      }
    }

    type MultiLegTxOutcome =
      | { kind: 'replay'; order: LocalOrderRecord; evaluation: GuardEvaluation }
      | {
          kind: 'created';
          order: LocalOrderRecord;
          evaluation: GuardEvaluation;
          effectiveMarketHours: 'regular_hours' | 'regular_curb_hours';
        };

    // Atomic idempotency + per-leg contract lock + active-saga + guardrail check + write-ahead SUBMITTING insert
    const txOutcome: MultiLegTxOutcome = this.ledger.runImmediateTransaction(() => {
      const txNow = this.clock.now();
      const existing = this.ledger.findOrderByRefId(refId);
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          this.ledger.appendAuditEvent({
            tsMs: txNow,
            eventType: 'ORDER_IDEMPOTENCY_CONFLICT',
            correlationId,
            refId,
            orderId: existing.id,
            payload: {
              symbol: intent.symbol,
              existingHash: existing.payloadHash,
              incomingHash: payloadHash,
            },
          });
          throw new IdempotencyConflictError(refId);
        }
        return {
          kind: 'replay',
          order: existing,
          evaluation: this.evaluateMultiLegGuards(intent, new Set([existing.id]), txNow),
        };
      }

      if (isPreemptedByCancel()) {
        throw new AbortError('Multi-leg order cancelled before submission');
      }

      for (const leg of intent.legs) {
        const directLocks = this.ledger.findLockingOrdersByOptionId(
          leg.optionId,
          undefined,
          intent.accountNumber,
        );
        const multiLegLocks = this.findLockingMultiLegOrdersForOption(
          leg.optionId,
          intent.accountNumber,
        );
        if (
          directLocks.length > 0 ||
          multiLegLocks.length > 0 ||
          this.ledger.hasRunningSaga(leg.optionId, undefined, intent.accountNumber)
        ) {
          throw new ExecutionError(
            `Contract ${leg.optionId} is locked by an in-flight order or active saga`,
            'CONTRACT_LOCKED',
            409,
          );
        }
      }

      const evaluation = this.evaluateMultiLegGuards(intent, undefined, txNow);
      if (!evaluation.allowed) {
        this.ledger.appendAuditEvent({
          tsMs: txNow,
          eventType: 'MULTI_LEG_ORDER_GUARD_REJECTED',
          correlationId,
          refId,
          orderId: null,
          payload: {
            symbol: intent.symbol,
            strategy: intent.strategy,
            checks: evaluation.checks,
          },
        });
        throw new GuardRejectedError(evaluation);
      }

      const isExtendedOrAllHoursMultiLeg =
        !this.ignoreMarketClosed &&
        intent.legs.some((leg) => {
          const legQuote = this.stateProvider.getQuote(leg.optionId);
          const legHint = this.stateProvider.getInstrumentHint?.(leg.optionId);
          return resolveOptionSessionRouting({
            nowMs: txNow,
            symbol: intent.symbol,
            expirationDate: leg.expirationDate,
            settleOnOpen: legQuote?.settleOnOpen ?? legHint?.settleOnOpen,
            ignoreMarketClosed: this.ignoreMarketClosed,
          }).isExtendedOrAllHours;
        });
      const effectiveMarketHours: 'regular_hours' | 'regular_curb_hours' =
        isExtendedOrAllHoursMultiLeg ? 'regular_curb_hours' : intent.marketHours;

      const localId = `ml-${randomUUID()}`;
      const nowMs = txNow;
      const submittingOrder: LocalOrderRecord = {
        id: localId,
        refId,
        payloadHash,
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: intent.accountNumber,
        assetClass: 'option',
        symbol: intent.symbol,
        optionId: firstLeg.optionId,
        contractLabel,
        action: firstLeg.action,
        orderType: 'limit',
        side: firstSideEffect.side,
        positionEffect: firstSideEffect.positionEffect,
        quantity: intent.quantity,
        filledQuantity: 0,
        limitPriceSubCents: intent.limitPriceSubCents,
        marketHours: effectiveMarketHours,
        multiplier: 100,
        state: 'SUBMITTING',
        rejectReason: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };

      this.ledger.insertOrder(submittingOrder, {
        orderType: 'limit',
        openingExposureCents: hasOpeningLeg
          ? Math.max(evaluation.estimatedNotionalCents, evaluation.estimatedCollateralCents)
          : 0,
        multiLegLegs: intent.legs,
      });
      this.ledger.appendAuditEvent({
        tsMs: nowMs,
        eventType: 'MULTI_LEG_ORDER_SUBMITTING',
        correlationId,
        refId,
        orderId: localId,
        payload: {
          symbol: intent.symbol,
          strategy: intent.strategy,
          direction: intent.direction,
          quantity: intent.quantity,
          limitPriceSubCents: intent.limitPriceSubCents,
          marketHours: effectiveMarketHours,
          timeInForce: intent.timeInForce,
          legs: intent.legs.map((l) => ({
            optionId: l.optionId,
            action: l.action,
            ratioQuantity: l.ratioQuantity,
          })),
        },
      });
      return { kind: 'created', order: submittingOrder, evaluation, effectiveMarketHours };
    });

    if (txOutcome.kind === 'replay') {
      const cachedBroker =
        this.stateProvider
          .getBrokerOrders(intent.accountNumber)
          .find(
            (b) =>
              (txOutcome.order.brokerOrderId && b.brokerOrderId === txOutcome.order.brokerOrderId) ||
              (b.refId && b.refId === refId),
          ) ?? null;
      return {
        order: txOutcome.order,
        brokerOrder: cachedBroker,
        evaluation: txOutcome.evaluation,
        idempotentReplay: true,
        latencyMs: this.clock.now() - startMs,
      };
    }

    const { effectiveMarketHours } = txOutcome;
    const submittingOrder = txOutcome.order;
    const evaluation = txOutcome.evaluation;
    this.multiLegLegsByOrderId.set(submittingOrder.id, intent.legs);
    this.multiLegSubmitEpochs.set(submittingOrder.id, {
      globalEpoch: entryGlobalEpoch,
      legEpochs: new Map(entryLegEpochs),
    });
    this.orderSubmitCancelEpoch.set(
      submittingOrder.id,
      entryLegEpochs.get(firstLeg.optionId.trim().toLowerCase()) ??
        this.getEffectiveCancelEpoch(firstLeg.optionId),
    );
    this.onOrderUpdate?.(submittingOrder);

    try {
      const limitPriceDecimal = formatSubCentsToBrokerPrice(intent.limitPriceSubCents, spreadMinTicks);
      const brokerOrder = await this.mcpClient.placeMultiLegOptionOrder({
        accountNumber: intent.accountNumber,
        refId,
        symbol: intent.symbol,
        direction: intent.direction,
        quantity: intent.quantity,
        limitPriceDecimal,
        timeInForce: intent.timeInForce,
        marketHours: effectiveMarketHours,
        openingStrategy: intent.strategy,
        legs: intent.legs.map((l) => {
          const se = actionToSideEffect(l.action);
          return {
            optionId: l.optionId,
            side: se.side,
            positionEffect: se.positionEffect,
            ratioQuantity: l.ratioQuantity,
          };
        }),
      });

      const mappedState = OrderFSM.mapBrokerOrderState(brokerOrder);
      const filledSpreadQty = Math.max(
        0,
        mappedState === 'FILLED'
          ? Math.max(brokerOrder.processedQuantity, brokerOrder.quantity)
          : brokerOrder.processedQuantity,
      );
      const workingSpreadQty = isBrokerOrderOpen(brokerOrder)
        ? Math.max(0, brokerOrder.remainingQuantity)
        : 0;
      let updated: LocalOrderRecord =
        this.ledger.updateOrder(submittingOrder.id, {
          brokerOrderId: brokerOrder.brokerOrderId,
          filledQuantity: filledSpreadQty,
          state: mappedState,
          rejectReason: brokerOrder.rejectReason ?? null,
          updatedAtMs: this.clock.now(),
        }) ?? {
          ...submittingOrder,
          brokerOrderId: brokerOrder.brokerOrderId,
          filledQuantity: filledSpreadQty,
          state: mappedState,
          rejectReason: brokerOrder.rejectReason ?? null,
          updatedAtMs: this.clock.now(),
        };
      // Synchronously apply per-leg optimistic position deltas on ACK/fill so rapid follow-up
      // closes cannot double-close/flip during the async post-ACK refresh window, and so
      // stateProvider.updateOptionPositions synchronously triggers reconcileOptionExitTriggers.
      // NOTE: upsertBrokerOrderInCache MUST run AFTER this loop so Leg 1's updateOptionPositions
      // -> reconcileOptionPositionsWorkingClose does not pre-add workingCloseQty to Leg 2..N
      // before their loop iterations add workingDelta again.
      if (filledSpreadQty > 0 || workingSpreadQty > 0) {
        for (const leg of intent.legs) {
          const { side, positionEffect } = actionToSideEffect(leg.action);
          const legQuote = this.stateProvider.getQuote(leg.optionId);
          this.applyOptimisticPositionDelta({
            mode: 'submit',
            accountNumber: intent.accountNumber,
            optionId: leg.optionId,
            symbol: leg.symbol,
            strikeSubCents: leg.strikeSubCents,
            expirationDate: leg.expirationDate,
            optionType: leg.optionType,
            side,
            positionEffect,
            filledDelta: filledSpreadQty * leg.ratioQuantity,
            workingDelta: workingSpreadQty * leg.ratioQuantity,
            brokerOrder,
            fallbackLimitPriceSubCents:
              legQuote?.markSubCents ||
              legQuote?.lastTradeSubCents ||
              intent.limitPriceSubCents,
            quote: legQuote,
          });
        }
      }
      this.upsertBrokerOrderInCache(brokerOrder, intent.accountNumber);
      this.ledger.appendAuditEvent({
        tsMs: this.clock.now(),
        eventType: 'MULTI_LEG_ORDER_SUBMITTED',
        correlationId,
        refId,
        orderId: submittingOrder.id,
        payload: {
          brokerOrderId: brokerOrder.brokerOrderId,
          symbol: intent.symbol,
          strategy: intent.strategy,
          direction: intent.direction,
          quantity: intent.quantity,
          limitPriceSubCents: intent.limitPriceSubCents,
          legCount: intent.legs.length,
          state: mappedState,
        },
      });
      this.onOrderUpdate?.(updated);

      // Kill-switch / CancelEpoch preemption (H-2 & M-3): if any leg's or global cancelEpoch
      // bumped while placeMultiLegOptionOrder was in flight, immediately best-effort cancel!
      const preemptedByCancel = isPreemptedByCancel();
      const preemptBrokerOrderId = updated.brokerOrderId;
      let finalBrokerOrder = brokerOrder;
      if (preemptedByCancel && preemptBrokerOrderId && isBrokerOrderOpen(brokerOrder)) {
        try {
          if (OrderFSM.canTransition(updated.state, 'CANCEL_REQUESTED')) {
            const cancelling = this.ledger.updateOrder(updated.id, {
              state: 'CANCEL_REQUESTED',
              updatedAtMs: this.clock.now(),
            });
            if (cancelling) {
              updated = cancelling;
              this.onOrderUpdate?.(updated);
            }
          }
          const cancelResp = await this.mcpClient.cancelOptionOrder(
            preemptBrokerOrderId,
            intent.accountNumber,
          );
          let cancelSettledTerminal = false;
          if ('state' in cancelResp) {
            finalBrokerOrder = cancelResp;
            this.upsertBrokerOrderInCache(cancelResp, intent.accountNumber);
            const postCancelState = OrderFSM.mapBrokerOrderState(cancelResp);
            if (TERMINAL_ORDER_STATES.has(postCancelState)) {
              cancelSettledTerminal = true;
              if (
                !TERMINAL_ORDER_STATES.has(updated.state) &&
                OrderFSM.canTransition(updated.state, postCancelState)
              ) {
                const postCancel = this.ledger.updateOrder(updated.id, {
                  state: postCancelState,
                  filledQuantity: Math.max(updated.filledQuantity, cancelResp.processedQuantity),
                  updatedAtMs: this.clock.now(),
                });
                if (postCancel) {
                  updated = postCancel;
                  this.onOrderUpdate?.(updated);
                }
              }
            }
          }
          if (!cancelSettledTerminal) {
            this.watchPendingCancelSettlement(preemptBrokerOrderId, intent.accountNumber);
          }
        } catch (cancelErr) {
          const cancelMsg = cancelErr instanceof Error ? cancelErr.message : String(cancelErr);
          const recovered = await this.recoverOrderAfterFailedCancelOrReplace(
            updated.id,
            preemptBrokerOrderId,
            intent.accountNumber,
            `Multi-leg preemption cancel failed: ${cancelMsg}`,
          );
          if (recovered) {
            updated = recovered;
          }
        }
      }

      this.clearOrderSubmitEpochIfTerminal(updated);
      this.notifyOptimisticStateChanged();
      this.emitToast(
        updated.state === 'FILLED' ? 'success' : 'info',
        updated.state === 'FILLED' ? `Spread Filled · ${intent.symbol}` : `Spread Working · ${intent.symbol}`,
        preemptedByCancel
          ? `${intent.quantity}× ${strikesSummary} @ $${limitPriceDecimal} ${intent.direction} · Preempted by Cancel`
          : `${intent.quantity}× ${strikesSummary} @ $${limitPriceDecimal} ${intent.direction}`,
      );
      this.onStateMutated?.(intent.accountNumber);

      return {
        order: updated,
        brokerOrder: finalBrokerOrder,
        evaluation,
        idempotentReplay: false,
        latencyMs: this.clock.now() - startMs,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isDeterministic = err instanceof McpToolError && err.isDeterministicReject;
      const now = this.clock.now();

      if (isDeterministic) {
        const failedOrder: LocalOrderRecord =
          this.ledger.updateOrderWithAudit(
            submittingOrder.id,
            {
              state: 'REJECTED',
              rejectReason: msg,
              updatedAtMs: now,
            },
            {
              tsMs: now,
              eventType: 'MULTI_LEG_ORDER_REJECTED',
              correlationId,
              refId,
              orderId: submittingOrder.id,
              payload: { symbol: intent.symbol, strategy: intent.strategy, error: msg },
            },
          ).order ?? {
            ...submittingOrder,
            state: 'REJECTED',
            rejectReason: msg,
            updatedAtMs: now,
          };
        this.onOrderUpdate?.(failedOrder);
        this.clearOrderSubmitEpochIfTerminal(failedOrder);
        this.onStateMutated?.(intent.accountNumber);
        throw err;
      }

      // Ambiguous error (timeout, 5xx, network drop): mark RECONCILING and reconcile immediately
      const reconcilingOrder: LocalOrderRecord =
        this.ledger.updateOrderWithAudit(
          submittingOrder.id,
          {
            state: 'RECONCILING',
            rejectReason: msg,
            updatedAtMs: now,
          },
          {
            tsMs: now,
            eventType: 'MULTI_LEG_ORDER_RECONCILING',
            correlationId,
            refId,
            orderId: submittingOrder.id,
            payload: { symbol: intent.symbol, strategy: intent.strategy, error: msg },
          },
        ).order ?? {
          ...submittingOrder,
          state: 'RECONCILING',
          rejectReason: msg,
          updatedAtMs: now,
        };
      this.onOrderUpdate?.(reconcilingOrder);
      this.emitToast(
        'warning',
        `Reconciling Spread: ${contractLabel}`,
        'Submit response was ambiguous; reconciling broker orders before unlocking legs.',
      );

      const reconciled = (await this.reconcileOrder(reconcilingOrder.id)) ?? reconcilingOrder;
      const matchedBrokerOrder = reconciled.brokerOrderId
        ? (this.stateProvider
            .getBrokerOrders(intent.accountNumber)
            .find((b) => b.brokerOrderId === reconciled.brokerOrderId) ?? null)
        : null;
      return {
        order: reconciled,
        brokerOrder: matchedBrokerOrder,
        evaluation,
        idempotentReplay: false,
        latencyMs: this.clock.now() - startMs,
      };
    }
  }
}
