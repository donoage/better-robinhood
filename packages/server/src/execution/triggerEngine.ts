import { randomUUID } from 'node:crypto';
import {
  CONTRACT_LOCKING_STATES,
  CreatePriceTriggerRequestSchema,
  GUARD_CHECK_CODES,
  computeDte,
  getEquityMarketSessionStatus,
  getMarketSessionStatus,
  isGthCurbEligibleSymbol,
  resolveIndexQuoteSymbol,
  type Account,
  type BrokerOrder,
  type CreatePriceTriggerRequest,
  type EquityBrokerOrder,
  type EquityPosition,
  type LocalOrderRecord,
  type OptionAction,
  type OptionContractQuote,
  type OptionPosition,
  type PriceTrigger,
  type RiskPolicy,
  type TriggerCondition,
  type TriggerPriceBasis,
  type TriggerRole,
} from '@better-robinhood/shared';
import { defaultClock, type Clock } from '../clock.js';
import { OAuthFlowError } from '../auth/oauthManager.js';
import type { SqliteLedger } from '../ledger/sqliteLedger.js';
import { McpToolError } from '../mcp/officialMcpClient.js';
import { RateLimitError } from '../mcp/rateGovernor.js';
import type { EquityExecutionEngine } from './equityExecutionEngine.js';
import {
  sumOpenWorkingEquitySellQty,
} from './equityGuardrails.js';
import {
  deriveDeterministicUuidV4,
  ExecutionError,
  GuardRejectedError,
  type ExecutionEngine,
  type ToastPayload,
} from './executionEngine.js';
import { computeAvailableCloseQty } from './guardrails.js';

export type TriggerQuoteInput = number | { priceSubCents: number; asOfMs?: number };

export interface TriggerEngineOptions {
  ledger: SqliteLedger;
  executionEngine: ExecutionEngine;
  equityExecutionEngine?: EquityExecutionEngine;
  clock?: Clock;
  ignoreMarketClosed?: boolean;
  /** Returns freshly loaded option positions for `accountNumber`, or `null` if not loaded for that account. */
  getPositions?: (accountNumber?: string) => OptionPosition[] | null;
  getEquityPositions?: (accountNumber?: string) => EquityPosition[] | null;
  getEquityOrders?: (accountNumber?: string) => EquityBrokerOrder[];
  getBrokerOrders?: (accountNumber?: string) => BrokerOrder[];
  getQuote?: (optionId: string) => OptionContractQuote | null;
  getActiveAccountNumber?: () => string | null;
  getAccount?: (accountNumber: string) => Account | null;
  onToast?: (toast: ToastPayload) => void;
  onTriggersChanged?: () => void;
}

const EQUITY_EXCEEDS_AVAILABLE_CODES: ReadonlySet<string> = new Set([
  GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHARES,
]);

const OPTION_EXCEEDS_AVAILABLE_CODES: ReadonlySet<string> = new Set([
  GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_LONG_QTY,
  GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHORT_QTY,
]);

const MAX_NOT_FOUND_EXPIRED_RETRIES = 3;

function buildTriggerRefId(triggerId: string, retryAttempt = 0): string {
  return retryAttempt <= 0
    ? deriveDeterministicUuidV4(`price-trigger:${triggerId}`)
    : deriveDeterministicUuidV4(`price-trigger:${triggerId}:retry:${retryAttempt}`);
}

function isTransientTransportOrAuthError(err: unknown): boolean {
  if (err instanceof RateLimitError) return true;
  if (err instanceof OAuthFlowError) return true;
  if (err instanceof McpToolError && !err.isDeterministicReject) return true;
  return false;
}

function getTransientRearmKey(
  err: unknown,
  blockingGuardChecks: readonly { code: string }[],
): string {
  if (err instanceof ExecutionError) return err.code;
  if (err instanceof RateLimitError) return 'RATE_LIMIT_ERROR';
  if (err instanceof OAuthFlowError) return 'OAUTH_FLOW_ERROR';
  if (err instanceof McpToolError) return `MCP_TOOL_ERROR:${err.toolName}`;
  return blockingGuardChecks
    .map((c) => c.code)
    .sort()
    .join(',');
}

function isOnlyGuardBlockCode(err: unknown, allowedCodes: ReadonlySet<string>): boolean {
  if (!(err instanceof GuardRejectedError)) return false;
  const blocks = err.evaluation.checks.filter((c) => c.severity === 'BLOCK' || !c.allowed);
  return blocks.length > 0 && blocks.every((c) => allowedCodes.has(c.code));
}

function formatTriggerContractLabel(contract: {
  symbol: string;
  strikeSubCents: number;
  expirationDate: string;
  optionType: 'call' | 'put';
}): string {
  const strike = (contract.strikeSubCents / 10_000).toFixed(
    contract.strikeSubCents % 10_000 === 0 ? 0 : 2,
  );
  const cp = contract.optionType === 'call' ? 'C' : 'P';
  return `${contract.symbol} ${contract.expirationDate.slice(5)} $${strike}${cp}`;
}

function isOptionStopLossTrigger(
  pos: Pick<OptionPosition, 'positionType' | 'optionType'>,
  trigger: Pick<PriceTrigger, 'priceBasis' | 'condition'>,
): boolean {
  if (trigger.priceBasis === 'OPTION_MARK') {
    return (
      (pos.positionType === 'long' && trigger.condition === 'LTE') ||
      (pos.positionType === 'short' && trigger.condition === 'GTE')
    );
  }
  const bullishExposure =
    (pos.positionType === 'long' && pos.optionType === 'call') ||
    (pos.positionType === 'short' && pos.optionType === 'put');
  return (
    (bullishExposure && trigger.condition === 'LTE') ||
    (!bullishExposure && trigger.condition === 'GTE')
  );
}

function resolveOptionMarkSubCents(
  quote: OptionContractQuote | null,
  pos?: OptionPosition | null,
): { priceSubCents: number; asOfMs: number | undefined } {
  if (quote) {
    if (quote.overnightStaleRth) {
      return { priceSubCents: 0, asOfMs: undefined };
    }
    if (quote.bidSubCents > 0 && quote.askSubCents > 0 && quote.bidSubCents > quote.askSubCents) {
      return { priceSubCents: 0, asOfMs: undefined };
    }
    let priceSubCents = 0;
    if (quote.markSubCents > 0) priceSubCents = quote.markSubCents;
    else if (quote.bidSubCents > 0 && quote.askSubCents > 0) {
      priceSubCents = Math.round((quote.bidSubCents + quote.askSubCents) / 2);
    } else if (quote.lastTradeSubCents > 0) priceSubCents = quote.lastTradeSubCents;
    else if (quote.askSubCents > 0) priceSubCents = quote.askSubCents;
    else if (quote.bidSubCents > 0) priceSubCents = quote.bidSubCents;
    if (priceSubCents > 0) {
      return { priceSubCents, asOfMs: quote.quoteAsOfMs };
    }
  }
  if (pos && !pos.overnightStaleRth) {
    if (pos.bidSubCents > 0 && pos.askSubCents > 0 && pos.bidSubCents > pos.askSubCents) {
      return { priceSubCents: 0, asOfMs: undefined };
    }
    let priceSubCents = 0;
    if (pos.markSubCents > 0) priceSubCents = pos.markSubCents;
    else if (pos.bidSubCents > 0 && pos.askSubCents > 0) {
      priceSubCents = Math.round((pos.bidSubCents + pos.askSubCents) / 2);
    } else if (pos.lastTradeSubCents > 0) priceSubCents = pos.lastTradeSubCents;
    if (priceSubCents > 0) {
      return { priceSubCents, asOfMs: pos.quoteAsOfMs };
    }
  }
  return { priceSubCents: 0, asOfMs: undefined };
}

function fmtDollars(subCents: number): string {
  return `$${(subCents / 10_000).toFixed(2)}`;
}

/**
 * Bulletproof Server-Side Underlying Price Trigger & OCO Bracket Engine.
 * - Evaluated strictly inside the local BFF on every equity quote tick (never browser-tab throttled).
 * - Atomic SQLite BEGIN IMMEDIATE single-fire lock guarantees a trigger (and its OCO sibling) can NEVER double-fire.
 * - Deterministic UUIDv4 ref_id guarantees at-most-once execution even across crashes.
 * - Auto-disarms when the underlying option position is manually closed.
 */
export class TriggerEngine {
  private readonly ledger: SqliteLedger;
  private readonly executionEngine: ExecutionEngine;
  private readonly equityExecutionEngine: EquityExecutionEngine | undefined;
  private readonly clock: Clock;
  private readonly ignoreMarketClosed: boolean;
  private readonly getPositions: ((accountNumber?: string) => OptionPosition[] | null) | undefined;
  private readonly getEquityPositions: ((accountNumber?: string) => EquityPosition[] | null) | undefined;
  private readonly getEquityOrders: (accountNumber?: string) => EquityBrokerOrder[];
  private readonly getBrokerOrders: (accountNumber?: string) => BrokerOrder[];
  private readonly getQuote: ((optionId: string) => OptionContractQuote | null) | undefined;
  private readonly getActiveAccountNumber: (() => string | null) | undefined;
  private readonly getAccount: ((accountNumber: string) => Account | null) | undefined;
  private readonly onToast: ((toast: ToastPayload) => void) | undefined;
  private readonly onTriggersChanged: (() => void) | undefined;
  private readonly executingTriggerIds = new Set<string>();
  private evalQueue: Promise<void> = Promise.resolve();
  private readonly lastEvalPriceMap = new Map<
    string,
    { price: number; tsMs: number; token?: string | number }
  >();
  private readonly warnedMarketDisabledIds = new Set<string>();
  private readonly warnedFractionalExtendedIds = new Set<string>();
  private readonly warnedTransientRearmByTrigger = new Map<string, string>();
  private readonly notFoundExpiredRetryCount = new Map<string, number>();
  private readonly lastObservedOptionQty = new Map<string, number>();
  private readonly lastObservedEquityQty = new Map<string, number>();

  constructor(opts: TriggerEngineOptions) {
    this.ledger = opts.ledger;
    this.executionEngine = opts.executionEngine;
    this.equityExecutionEngine = opts.equityExecutionEngine;
    this.clock = opts.clock ?? defaultClock;
    this.ignoreMarketClosed = opts.ignoreMarketClosed ?? false;
    this.getPositions = opts.getPositions;
    this.getEquityPositions = opts.getEquityPositions;
    this.getEquityOrders = opts.getEquityOrders ?? (() => []);
    this.getBrokerOrders = opts.getBrokerOrders ?? (() => []);
    this.getQuote = opts.getQuote;
    this.getActiveAccountNumber = opts.getActiveAccountNumber;
    this.getAccount = opts.getAccount;
    this.onToast = opts.onToast;
    this.onTriggersChanged = opts.onTriggersChanged;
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

  listTriggers(limit = 100, accountNumber?: string | null): PriceTrigger[] {
    return this.ledger.listPriceTriggers(limit, accountNumber);
  }

  getArmedUnderlyingSymbols(activeAccountNumber?: string | null): string[] {
    if (activeAccountNumber === null) return [];
    const armed = this.ledger.findArmedPriceTriggers();
    const scoped =
      activeAccountNumber !== undefined
        ? armed.filter((t) => t.accountNumber === activeAccountNumber)
        : armed;
    return [
      ...new Set(
        scoped
          .filter((t) => t.priceBasis !== 'OPTION_MARK')
          .map((t) => t.underlyingSymbol.toUpperCase()),
      ),
    ];
  }

  getArmedOptionUnderlyingSymbols(activeAccountNumber?: string | null): string[] {
    if (activeAccountNumber === null) return [];
    const armed = this.ledger.findArmedPriceTriggers();
    const scoped =
      activeAccountNumber !== undefined
        ? armed.filter((t) => t.accountNumber === activeAccountNumber)
        : armed;
    return [
      ...new Set(
        scoped
          .filter(
            (t) =>
              t.priceBasis !== 'OPTION_MARK' &&
              t.assetClass !== 'equity' &&
              !t.optionId.toLowerCase().startsWith('eq:'),
          )
          .map((t) => t.underlyingSymbol.toUpperCase()),
      ),
    ];
  }

  getArmedEquitySymbols(activeAccountNumber?: string | null): string[] {
    if (activeAccountNumber === null) return [];
    const armed = this.ledger.findArmedPriceTriggers();
    const scoped =
      activeAccountNumber !== undefined
        ? armed.filter((t) => t.accountNumber === activeAccountNumber)
        : armed;
    return [
      ...new Set(
        scoped
          .filter((t) => t.assetClass === 'equity' || t.optionId.toLowerCase().startsWith('eq:'))
          .map((t) => t.underlyingSymbol.toUpperCase()),
      ),
    ];
  }

  getArmedOptionIds(activeAccountNumber?: string | null): string[] {
    if (activeAccountNumber === null) return [];
    const armed = this.ledger.findArmedPriceTriggers();
    const scoped =
      activeAccountNumber !== undefined
        ? armed.filter((t) => t.accountNumber === activeAccountNumber)
        : armed;
    return [
      ...new Set(
        scoped
          .filter(
            (t) =>
              t.assetClass !== 'equity' &&
              !t.optionId.toLowerCase().startsWith('eq:') &&
              (t.priceBasis === 'OPTION_MARK' ||
                t.triggerRole === 'ENTRY_BUY' ||
                t.triggerRole === 'ENTRY_SELL'),
          )
          .map((t) => t.optionId)
          .filter(Boolean),
      ),
    ];
  }

  /**
   * Returns all armed trigger optionIds (including UNDERLYING exit triggers) so the 750ms
   * trigger quote tick keeps their option NBBO warm in parallel with underlying equity quotes,
   * avoiding a synchronous pre-submit quote-miss RTT when an underlying stop breaches.
   */
  getArmedOptionIdsForWarmth(activeAccountNumber?: string | null): string[] {
    if (activeAccountNumber === null) return [];
    const armed = this.ledger.findArmedPriceTriggers();
    const scoped =
      activeAccountNumber !== undefined
        ? armed.filter((t) => t.accountNumber === activeAccountNumber)
        : armed;
    return [
      ...new Set(
        scoped
          .filter((t) => t.assetClass !== 'equity' && !t.optionId.toLowerCase().startsWith('eq:'))
          .map((t) => t.optionId)
          .filter(Boolean),
      ),
    ];
  }

  createTriggers(
    rawReq: CreatePriceTriggerRequest,
    positions: OptionPosition[],
    currentUnderlyingSubCents: number | null,
  ): PriceTrigger[] {
    const req = CreatePriceTriggerRequestSchema.parse(rawReq);
    const isEquity =
      req.assetClass === 'equity' || Boolean(req.optionId?.trim().toLowerCase().startsWith('eq:'));
    const equitySymbol = isEquity
      ? (req.symbol ?? req.optionId?.replace(/^eq:/i, '') ?? '').trim().toUpperCase()
      : '';
    const resolvedOptionId = isEquity ? `eq:${equitySymbol}` : (req.optionId ?? '').trim();
    if (!resolvedOptionId || resolvedOptionId === 'eq:') {
      throw new ExecutionError('optionId or symbol is required for price trigger', 'VALIDATION_ERROR', 400);
    }

    const priceBasis: TriggerPriceBasis = isEquity ? 'UNDERLYING' : (req.priceBasis ?? 'UNDERLYING');
    const triggerRole: TriggerRole = req.triggerRole ?? 'EXIT';
    const isEntry = triggerRole === 'ENTRY_BUY' || triggerRole === 'ENTRY_SELL';

    const reqOptLower = resolvedOptionId.toLowerCase();
    const pos = isEquity
      ? null
      : (positions.find(
          (p) =>
            p.optionId.trim().toLowerCase() === reqOptLower &&
            p.accountNumber === req.accountNumber,
        ) ?? null);
    const eqPos = isEquity
      ? (this.getEquityPositions?.(req.accountNumber)?.find(
          (p) => p.symbol.trim().toUpperCase() === equitySymbol && p.accountNumber === req.accountNumber,
        ) ?? null)
      : null;
    const quote = isEquity
      ? null
      : (this.getQuote?.(pos?.optionId ?? resolvedOptionId) ??
        (pos ? this.getQuote?.(resolvedOptionId) : null) ??
        null);

    if (req.exitStyle === 'MKT' && !this.ledger.getRiskPolicy().allowMarketOrders) {
      throw new ExecutionError(
        'Cannot arm MKT trigger while Market Orders are disabled in Risk Policy',
        'MARKET_ORDERS_DISABLED',
        422,
      );
    }

    let underlyingSymbol: string;
    let contractLabel: string;
    let positionType: 'long' | 'short';
    let optionType: 'call' | 'put';
    let quantity: number | null;

    if (isEquity) {
      if (!isEntry) {
        if (!eqPos || eqPos.quantity <= 0) {
          throw new ExecutionError(
            `Cannot arm trigger: ${equitySymbol} shares are not currently held in account ${req.accountNumber}`,
            'POSITION_NOT_FOUND',
            404,
          );
        }
        if (!eqPos.tradable) {
          throw new ExecutionError(
            `Cannot arm trigger on read-only position (${equitySymbol})`,
            'POSITION_READ_ONLY',
            422,
          );
        }
      } else {
        const acctObj = this.getAccount?.(req.accountNumber) ?? null;
        if (acctObj && !acctObj.agenticAllowed) {
          throw new ExecutionError(
            `Cannot arm entry trigger on read-only account (${req.accountNumber})`,
            'ACCOUNT_READ_ONLY',
            422,
          );
        }
        if (req.quantity == null || req.quantity <= 0) {
          throw new ExecutionError(
            'Cannot arm equity entry trigger: quantity must be > 0 shares',
            'INVALID_TRIGGER_QUANTITY',
            422,
          );
        }
      }
      underlyingSymbol = equitySymbol;
      contractLabel = `${equitySymbol} Shares`;
      positionType = 'long';
      optionType = 'call'; // Rising price profits on long shares
      quantity = req.quantity ?? null;
    } else if (!isEntry) {
      if (!pos) {
        throw new ExecutionError(
          `Cannot arm trigger: option position ${resolvedOptionId} is not currently held in account ${req.accountNumber}`,
          'POSITION_NOT_FOUND',
          404,
        );
      }
      if (!pos.tradable) {
        throw new ExecutionError(
          `Cannot arm trigger on read-only position (${pos.symbol})`,
          'POSITION_READ_ONLY',
          422,
        );
      }
      underlyingSymbol = pos.symbol.toUpperCase();
      contractLabel = formatTriggerContractLabel(pos);
      positionType = pos.positionType;
      optionType = pos.optionType;
      quantity = req.quantity ?? null;
    } else {
      const acctObj = this.getAccount?.(req.accountNumber) ?? null;
      if (acctObj && !acctObj.agenticAllowed) {
        throw new ExecutionError(
          `Cannot arm entry trigger on read-only account (${req.accountNumber})`,
          'ACCOUNT_READ_ONLY',
          422,
        );
      }
      if (req.quantity == null || req.quantity < 1) {
        throw new ExecutionError(
          'Cannot arm entry trigger: quantity must be at least 1 contract',
          'INVALID_TRIGGER_QUANTITY',
          422,
        );
      }
      if (!quote?.symbol || quote.symbol === 'UNKNOWN' || quote.strikeSubCents <= 0) {
        throw new ExecutionError(
          `Cannot arm entry trigger: live quote unavailable for option ${resolvedOptionId}`,
          'QUOTE_UNAVAILABLE',
          422,
        );
      }
      const dte = computeDte(quote.expirationDate, this.clock.now());
      if (dte < 0) {
        throw new ExecutionError(
          `Cannot arm entry trigger: option contract expired (${quote.expirationDate}, DTE=${dte})`,
          'CONTRACT_EXPIRED',
          422,
        );
      }
      underlyingSymbol = quote.symbol.toUpperCase();
      contractLabel = formatTriggerContractLabel(quote);
      positionType = triggerRole === 'ENTRY_SELL' ? 'short' : 'long';
      optionType = quote.optionType;
      quantity = req.quantity;
    }

    const trailOffsetSubCents = req.trailOffsetSubCents ?? null;
    const trailPercentBps = req.trailPercentBps ?? null;
    const isTrailing = trailOffsetSubCents != null || trailPercentBps != null;

    if (trailOffsetSubCents != null && trailPercentBps != null) {
      throw new ExecutionError(
        'Specify either trailOffsetSubCents ($) or trailPercentBps (%), not both',
        'CONFLICTING_TRAIL_PARAMS',
        400,
      );
    }
    if (isTrailing && isEntry) {
      throw new ExecutionError(
        'Trailing stops are only supported for EXIT triggers',
        'INVALID_TRAILING_STOP',
        422,
      );
    }

    const staleMaxAgeMs = this.ledger.getRiskPolicy().staleQuoteWarningMs;
    const resolvedOptionMark = resolveOptionMarkSubCents(quote, pos);
    const currentOptionMark =
      resolvedOptionMark.priceSubCents > 0 &&
      resolvedOptionMark.asOfMs != null &&
      this.clock.now() - resolvedOptionMark.asOfMs <= staleMaxAgeMs
        ? resolvedOptionMark.priceSubCents
        : 0;
    const referencePriceSubCents =
      priceBasis === 'OPTION_MARK'
        ? currentOptionMark > 0
          ? currentOptionMark
          : null
        : currentUnderlyingSubCents;
    const referenceLabel = priceBasis === 'OPTION_MARK' ? contractLabel : underlyingSymbol;

    const specs: Array<{
      condition: TriggerCondition;
      targetSubCents: number;
      label: string;
      trailOffsetSubCents: number | null;
      trailPercentBps: number | null;
      trailWatermarkSubCents: number | null;
    }> = [];

    if (isTrailing) {
      if (!referencePriceSubCents || referencePriceSubCents <= 0) {
        throw new ExecutionError(
          `Cannot arm trailing stop: live ${priceBasis === 'OPTION_MARK' ? 'option mark' : 'underlying price'} unavailable for ${referenceLabel}`,
          'QUOTE_UNAVAILABLE',
          422,
        );
      }
      const minFloor = isEquity ? 1 : 100;
      const watermark = referencePriceSubCents;
      const offset =
        trailOffsetSubCents ?? Math.max(minFloor, Math.round(watermark * (trailPercentBps! / 10_000)));
      const profitsOnRise =
        priceBasis === 'OPTION_MARK'
          ? positionType === 'long'
          : (positionType === 'long' && optionType === 'call') ||
            (positionType === 'short' && optionType === 'put');
      const trailCondition: TriggerCondition =
        req.condition ?? (profitsOnRise ? 'LTE' : 'GTE');
      const trailTarget =
        trailCondition === 'LTE'
          ? req.targetUnderlyingSubCents != null && req.targetUnderlyingSubCents < watermark
            ? req.targetUnderlyingSubCents
            : Math.max(minFloor, watermark - offset)
          : req.targetUnderlyingSubCents != null && req.targetUnderlyingSubCents > watermark
            ? req.targetUnderlyingSubCents
            : watermark + offset;

      if (req.takeProfitUnderlyingSubCents && req.takeProfitUnderlyingSubCents > 0) {
        specs.push({
          condition: req.takeProfitCondition ?? (profitsOnRise ? 'GTE' : 'LTE'),
          targetSubCents: req.takeProfitUnderlyingSubCents,
          label: 'Take Profit',
          trailOffsetSubCents: null,
          trailPercentBps: null,
          trailWatermarkSubCents: null,
        });
      }

      specs.push({
        condition: trailCondition,
        targetSubCents: trailTarget,
        label: 'Trailing Stop',
        trailOffsetSubCents,
        trailPercentBps,
        trailWatermarkSubCents: watermark,
      });
    } else if (req.targetUnderlyingSubCents && req.condition) {
      specs.push({
        condition: req.condition,
        targetSubCents: req.targetUnderlyingSubCents,
        label: req.condition === 'GTE' ? 'Above' : 'Below',
        trailOffsetSubCents: null,
        trailPercentBps: null,
        trailWatermarkSubCents: null,
      });
    } else {
      // OCO Bracket mode:
      // - OPTION_MARK: long option profits as option mark rises (TP=GTE, SL=LTE); short profits as mark falls (TP=LTE, SL=GTE).
      // - UNDERLYING: Long Call / Short Put profit as underlying rises (TP=GTE, SL=LTE); Long Put / Short Call profit as underlying falls.
      const profitsOnRise =
        priceBasis === 'OPTION_MARK'
          ? positionType === 'long'
          : (positionType === 'long' && optionType === 'call') ||
            (positionType === 'short' && optionType === 'put');

      if (req.takeProfitUnderlyingSubCents && req.takeProfitUnderlyingSubCents > 0) {
        specs.push({
          condition: req.takeProfitCondition ?? (profitsOnRise ? 'GTE' : 'LTE'),
          targetSubCents: req.takeProfitUnderlyingSubCents,
          label: 'Take Profit',
          trailOffsetSubCents: null,
          trailPercentBps: null,
          trailWatermarkSubCents: null,
        });
      }
      if (req.stopLossUnderlyingSubCents && req.stopLossUnderlyingSubCents > 0) {
        specs.push({
          condition: req.stopLossCondition ?? (profitsOnRise ? 'LTE' : 'GTE'),
          targetSubCents: req.stopLossUnderlyingSubCents,
          label: 'Stop Loss',
          trailOffsetSubCents: null,
          trailPercentBps: null,
          trailWatermarkSubCents: null,
        });
      }
    }

    if (specs.length === 0) {
      throw new ExecutionError(
        priceBasis === 'OPTION_MARK'
          ? 'Specify a target option price (or Take Profit / Stop Loss / Trailing Stop prices)'
          : 'Specify a target underlying price (or Take Profit / Stop Loss / Trailing Stop prices)',
        'MISSING_TRIGGER_PRICE',
        400,
      );
    }

    // Guard against accidentally creating an already-breached trigger unless explicitly allowed
    if (!req.allowImmediateTrigger && referencePriceSubCents && referencePriceSubCents > 0) {
      for (const s of specs) {
        const breached =
          (s.condition === 'GTE' && referencePriceSubCents >= s.targetSubCents) ||
          (s.condition === 'LTE' && referencePriceSubCents <= s.targetSubCents);
        if (breached) {
          throw new ExecutionError(
            `${s.label} trigger (${referenceLabel} ${s.condition === 'GTE' ? '≥' : '≤'} ${fmtDollars(s.targetSubCents)}) is already met at current ${referenceLabel} ${fmtDollars(referencePriceSubCents)}. Adjust level or exit now.`,
            'TRIGGER_ALREADY_BREACHED',
            422,
          );
        }
      }
    }

    const now = this.clock.now();
    const ocoGroupId = specs.length > 1 ? randomUUID() : null;
    const created: PriceTrigger[] = [];

    this.ledger.runImmediateTransaction(() => {
      for (const s of specs) {
        const trigger: PriceTrigger = {
          id: randomUUID(),
          ocoGroupId,
          accountNumber: req.accountNumber,
          assetClass: isEquity ? 'equity' : 'option',
          optionId: resolvedOptionId,
          contractLabel,
          underlyingSymbol,
          positionType,
          priceBasis,
          triggerRole,
          quantity,
          condition: s.condition,
          targetUnderlyingSubCents: s.targetSubCents,
          trailOffsetSubCents: s.trailOffsetSubCents,
          trailPercentBps: s.trailPercentBps,
          trailWatermarkSubCents: s.trailWatermarkSubCents,
          exitPercent: req.exitPercent,
          exitStyle: req.exitStyle,
          confirmTicks: req.confirmTicks,
          consecutiveHits: 0,
          lastObservedUnderlyingSubCents: referencePriceSubCents,
          status: 'ARMED',
          firedOrderId: null,
          statusReason: null,
          createdAtMs: now,
          updatedAtMs: now,
        };
        this.ledger.insertPriceTrigger(trigger);
        this.ledger.appendAuditEvent({
          tsMs: now,
          eventType: 'TRIGGER_ARMED',
          correlationId: randomUUID(),
          refId: null,
          orderId: null,
          payload: {
            triggerId: trigger.id,
            ocoGroupId,
            contractLabel,
            underlyingSymbol: trigger.underlyingSymbol,
            priceBasis: trigger.priceBasis,
            triggerRole: trigger.triggerRole,
            quantity: trigger.quantity,
            condition: trigger.condition,
            targetUnderlyingSubCents: trigger.targetUnderlyingSubCents,
            trailOffsetSubCents: trigger.trailOffsetSubCents,
            trailPercentBps: trigger.trailPercentBps,
            trailWatermarkSubCents: trigger.trailWatermarkSubCents,
            exitPercent: trigger.exitPercent,
            exitStyle: trigger.exitStyle,
            confirmTicks: trigger.confirmTicks,
          },
        });
        created.push(trigger);
      }
    });

    const summary = specs
      .map((s) => `${referenceLabel} ${s.condition === 'GTE' ? '≥' : '≤'} ${fmtDollars(s.targetSubCents)}`)
      .join(' · OCO · ');
    const actionDesc = isEntry
      ? `${triggerRole === 'ENTRY_BUY' ? 'BUY' : 'SELL'} ${quantity}x via ${req.exitStyle}`
      : `${quantity ? `${quantity}x` : `${req.exitPercent}%`} via ${req.exitStyle}`;
    const kindLabel =
      specs.length > 1
        ? priceBasis === 'OPTION_MARK'
          ? 'Option OCO Bracket'
          : 'OCO Bracket'
        : isTrailing
          ? trailPercentBps != null
            ? `Trailing Stop (${(trailPercentBps / 100).toFixed(1).replace(/\.0$/, '')}%)`
            : `Trailing Stop (${fmtDollars(trailOffsetSubCents!)})`
          : isEntry
            ? triggerRole === 'ENTRY_BUY'
              ? 'Buy Stop Entry'
              : 'Sell Stop Entry'
            : priceBasis === 'OPTION_MARK'
              ? 'Option Price Trigger'
              : 'Price Trigger';
    if (!isEntry) {
      if (isEquity && eqPos && eqPos.quantity > 0) {
        this.lastObservedEquityQty.set(`${req.accountNumber}:${equitySymbol}`, eqPos.quantity);
      } else if (!isEquity && pos && pos.quantity > 0) {
        this.lastObservedOptionQty.set(
          `${req.accountNumber}:${resolvedOptionId.toLowerCase()}`,
          pos.quantity,
        );
      }
    }

    this.emitToast('success', `Armed ${kindLabel} · ${contractLabel}`, `${summary} → ${actionDesc}`);
    this.onTriggersChanged?.();
    return created;
  }

  updateTriggerTarget(
    triggerId: string,
    targetUnderlyingSubCents: number,
    allowImmediateTrigger = false,
    currentReferenceSubCents?: number | null,
  ): PriceTrigger {
    if (!Number.isInteger(targetUnderlyingSubCents) || targetUnderlyingSubCents <= 0) {
      throw new ExecutionError(
        'targetUnderlyingSubCents must be a positive integer',
        'INVALID_TRIGGER_PRICE',
        400,
      );
    }

    const now = this.clock.now();
    const updated = this.ledger.runImmediateTransaction(() => {
      const existing = this.ledger.findPriceTriggerById(triggerId);
      if (!existing) {
        throw new ExecutionError(`Trigger ${triggerId} not found`, 'TRIGGER_NOT_FOUND', 404);
      }
      if (existing.status !== 'ARMED') {
        throw new ExecutionError(
          `Cannot modify trigger ${triggerId}: status is ${existing.status}`,
          'TRIGGER_NOT_ARMED',
          409,
        );
      }

      if (!allowImmediateTrigger) {
        let refPx = currentReferenceSubCents ?? null;
        if (refPx == null) {
          if (existing.priceBasis === 'OPTION_MARK') {
            const q = this.getQuote?.(existing.optionId) ?? null;
            const staleMaxAgeMs = this.ledger.getRiskPolicy().staleQuoteWarningMs;
            const resolved = resolveOptionMarkSubCents(q, null);
            const mark =
              resolved.priceSubCents > 0 &&
              resolved.asOfMs != null &&
              now - resolved.asOfMs <= staleMaxAgeMs
                ? resolved.priceSubCents
                : 0;
            refPx = mark > 0 ? mark : existing.lastObservedUnderlyingSubCents;
          } else {
            refPx = existing.lastObservedUnderlyingSubCents;
          }
        }
        if (refPx && refPx > 0) {
          const breached =
            (existing.condition === 'GTE' && refPx >= targetUnderlyingSubCents) ||
            (existing.condition === 'LTE' && refPx <= targetUnderlyingSubCents);
          if (breached) {
            const label =
              existing.priceBasis === 'OPTION_MARK'
                ? existing.contractLabel
                : existing.underlyingSymbol;
            throw new ExecutionError(
              `Trigger (${label} ${existing.condition === 'GTE' ? '≥' : '≤'} ${fmtDollars(targetUnderlyingSubCents)}) is already met at current ${label} ${fmtDollars(refPx)}.`,
              'TRIGGER_ALREADY_BREACHED',
              422,
            );
          }
        }
      }

      const isTrailing =
        existing.trailOffsetSubCents != null || existing.trailPercentBps != null;
      let nextTrailOffsetSubCents: number | undefined;
      let nextTrailPercentBps: number | undefined;
      let nextTrailWatermarkSubCents: number | undefined;
      if (isTrailing) {
        let watermark = existing.trailWatermarkSubCents ?? 0;
        if (watermark <= 0) {
          let refPx = currentReferenceSubCents ?? null;
          if (refPx == null && existing.priceBasis === 'OPTION_MARK') {
            const q = this.getQuote?.(existing.optionId) ?? null;
            const staleMaxAgeMs = this.ledger.getRiskPolicy().staleQuoteWarningMs;
            const resolved = resolveOptionMarkSubCents(q, null);
            const mark =
              resolved.priceSubCents > 0 &&
              resolved.asOfMs != null &&
              now - resolved.asOfMs <= staleMaxAgeMs
                ? resolved.priceSubCents
                : 0;
            refPx = mark > 0 ? mark : existing.lastObservedUnderlyingSubCents;
          }
          watermark = refPx && refPx > 0 ? refPx : (existing.lastObservedUnderlyingSubCents ?? 0);
        }
        if (watermark > 0) {
          const isEquityTrigger =
            existing.assetClass === 'equity' ||
            existing.optionId.trim().toLowerCase().startsWith('eq:');
          const minFloor = isEquityTrigger ? 1 : 100;
          const newDistance =
            existing.condition === 'LTE'
              ? watermark - targetUnderlyingSubCents
              : targetUnderlyingSubCents - watermark;
          if (newDistance > 0) {
            nextTrailWatermarkSubCents = watermark;
            if (existing.trailOffsetSubCents != null) {
              nextTrailOffsetSubCents = Math.max(minFloor, newDistance);
            } else if (existing.trailPercentBps != null) {
              nextTrailPercentBps = Math.max(
                100,
                Math.min(9000, Math.round((newDistance / watermark) * 10_000)),
              );
            }
          }
        }
      }

      const row = this.ledger.updatePriceTrigger(existing.id, {
        targetUnderlyingSubCents,
        ...(nextTrailOffsetSubCents !== undefined
          ? { trailOffsetSubCents: nextTrailOffsetSubCents }
          : {}),
        ...(nextTrailPercentBps !== undefined ? { trailPercentBps: nextTrailPercentBps } : {}),
        ...(nextTrailWatermarkSubCents !== undefined
          ? { trailWatermarkSubCents: nextTrailWatermarkSubCents }
          : {}),
        consecutiveHits: 0,
        updatedAtMs: now,
      });
      if (!row) {
        throw new ExecutionError(`Trigger ${triggerId} not found`, 'TRIGGER_NOT_FOUND', 404);
      }
      this.ledger.appendAuditEvent({
        tsMs: now,
        eventType: 'TRIGGER_MODIFIED',
        correlationId: randomUUID(),
        refId: null,
        orderId: null,
        payload: {
          triggerId: row.id,
          contractLabel: row.contractLabel,
          priceBasis: row.priceBasis,
          previousTargetSubCents: existing.targetUnderlyingSubCents,
          targetUnderlyingSubCents: row.targetUnderlyingSubCents,
        },
      });
      return row;
    });

    this.lastEvalPriceMap.delete(triggerId);
    this.onTriggersChanged?.();
    return updated;
  }

  cancelTriggersForContract(
    accountNumber: string,
    optionId: string,
    onlyEntry = false,
  ): PriceTrigger[] {
    const now = this.clock.now();
    const targetOptionIdLower = optionId.trim().toLowerCase();
    const cancelled: PriceTrigger[] = [];
    let sealedOcoCount = 0;
    this.ledger.runImmediateTransaction(() => {
      const candidates = [
        ...this.ledger.findArmedPriceTriggers(),
        ...this.ledger.findTriggeredPriceTriggers().filter((t) => !t.firedOrderId),
      ].filter((t) => {
        if (
          t.accountNumber !== accountNumber ||
          t.optionId.trim().toLowerCase() !== targetOptionIdLower
        ) {
          return false;
        }
        if (onlyEntry) {
          return t.triggerRole === 'ENTRY_BUY' || t.triggerRole === 'ENTRY_SELL';
        }
        return true;
      });
      for (const t of candidates) {
        const updated = this.ledger.updatePriceTrigger(t.id, {
          status: 'CANCELLED',
          statusReason: onlyEntry
            ? 'Cancelled automatically after position flatten'
            : 'Cancelled automatically by position flatten',
          updatedAtMs: now,
        });
        if (updated) {
          cancelled.push(updated);
          this.lastEvalPriceMap.delete(t.id);
          this.warnedMarketDisabledIds.delete(t.id);
          this.warnedTransientRearmByTrigger.delete(t.id);
        }
      }
      // Also permanently seal any CANCELLED_OCO siblings on this contract to CANCELLED so
      // reconcileOnStartup / restoreCancelledOcoSiblings can never resurrect them after Flatten
      // (excluded from returned armed count so operator notices accurately report disarmed active triggers).
      const ocoSiblings = this.ledger
        .findCancelledOcoPriceTriggersForContract(accountNumber, optionId)
        .filter((t) =>
          onlyEntry ? t.triggerRole === 'ENTRY_BUY' || t.triggerRole === 'ENTRY_SELL' : true,
        );
      for (const sib of ocoSiblings) {
        const sealed = this.ledger.updatePriceTrigger(sib.id, {
          status: 'CANCELLED',
          statusReason: onlyEntry
            ? 'Cancelled automatically after position flatten'
            : 'Cancelled automatically by position flatten',
          updatedAtMs: now,
        });
        if (sealed) {
          sealedOcoCount += 1;
          this.lastEvalPriceMap.delete(sib.id);
          this.warnedMarketDisabledIds.delete(sib.id);
          this.warnedTransientRearmByTrigger.delete(sib.id);
        }
      }
      if (cancelled.length > 0) {
        this.ledger.appendAuditEvent({
          tsMs: now,
          eventType: 'TRIGGER_CANCELLED',
          correlationId: randomUUID(),
          refId: null,
          orderId: null,
          payload: {
            reason: onlyEntry ? 'POST_FLATTEN_ENTRY_DISARM' : 'FLATTEN_DISARM_ALL',
            accountNumber,
            optionId,
            cancelledIds: cancelled.map((c) => c.id),
          },
        });
      }
    });
    if (cancelled.length > 0 || sealedOcoCount > 0) {
      this.onTriggersChanged?.();
    }
    return cancelled;
  }

  cancelTrigger(triggerId: string, cancelGroup = false): PriceTrigger[] {
    const now = this.clock.now();
    const cancelled: PriceTrigger[] = [];

    this.ledger.runImmediateTransaction(() => {
      const existing = this.ledger.findPriceTriggerById(triggerId);
      if (!existing) {
        throw new ExecutionError(`Trigger ${triggerId} not found`, 'TRIGGER_NOT_FOUND', 404);
      }

      const hasInFlightOrFiredOrder = (t: PriceTrigger): boolean =>
        Boolean(
          t.firedOrderId ||
            this.executingTriggerIds.has(t.id) ||
            (t.firedRefId && this.ledger.findOrderByRefId(t.firedRefId)),
        );

      const isCancellable = (t: PriceTrigger): boolean =>
        t.status === 'ARMED' || (t.status === 'TRIGGERED' && !hasInFlightOrFiredOrder(t));

      const cancellableTargets =
        cancelGroup && existing.ocoGroupId
          ? [
              ...this.ledger.findArmedPriceTriggers(),
              ...this.ledger.findTriggeredPriceTriggers().filter((t) => !hasInFlightOrFiredOrder(t)),
            ].filter((t) => t.ocoGroupId === existing.ocoGroupId)
          : isCancellable(existing)
            ? [existing]
            : [];

      if (
        existing.status === 'TRIGGERED' &&
        hasInFlightOrFiredOrder(existing) &&
        cancellableTargets.length === 0
      ) {
        throw new ExecutionError(
          `Trigger ${triggerId} has already fired order ${existing.firedOrderId ?? existing.firedRefId ?? 'in-flight'} and cannot be cancelled`,
          'TRIGGER_ALREADY_FIRED',
          409,
        );
      }

      const cancelledTriggeredOco = cancelled;
      let cancelledPreOrderTriggeredLeg = false;
      for (const t of cancellableTargets) {
        if (t.status === 'TRIGGERED') cancelledPreOrderTriggeredLeg = true;
        const updated = this.ledger.updatePriceTrigger(t.id, {
          status: 'CANCELLED',
          statusReason: 'Cancelled by trader',
          updatedAtMs: now,
        });
        if (updated) {
          cancelledTriggeredOco.push(updated);
          this.lastEvalPriceMap.delete(t.id);
          this.warnedMarketDisabledIds.delete(t.id);
          this.warnedTransientRearmByTrigger.delete(t.id);
          this.ledger.appendAuditEvent({
            tsMs: now,
            eventType: 'TRIGGER_CANCELLED',
            correlationId: randomUUID(),
            refId: null,
            orderId: null,
            payload: { triggerId: t.id, contractLabel: t.contractLabel },
          });
        }
      }

      if (existing.ocoGroupId && cancellableTargets.length > 0) {
        const ocoSiblings = this.ledger
          .findCancelledOcoPriceTriggersForContract(existing.accountNumber, existing.optionId)
          .filter((t) => t.ocoGroupId === existing.ocoGroupId);
        if (cancelGroup) {
          // Seal any CANCELLED_OCO siblings to CANCELLED so in-flight failure recovery cannot resurrect them.
          for (const sib of ocoSiblings) {
            const sealed = this.ledger.updatePriceTrigger(sib.id, {
              status: 'CANCELLED',
              statusReason: 'Cancelled by trader',
              updatedAtMs: now,
            });
            if (sealed) {
              this.lastEvalPriceMap.delete(sib.id);
              this.warnedMarketDisabledIds.delete(sib.id);
              this.warnedTransientRearmByTrigger.delete(sib.id);
            }
          }
        } else if (cancelledPreOrderTriggeredLeg) {
          // Single-leg cancel of a pre-order TRIGGERED OCO leg: restore its CANCELLED_OCO siblings back to ARMED.
          for (const sib of ocoSiblings) {
            this.ledger.updatePriceTrigger(sib.id, {
              status: 'ARMED',
              statusReason: null,
              updatedAtMs: now,
            });
          }
        }
      }
    });

    if (cancelled.length > 0) {
      this.onTriggersChanged?.();
    }
    return cancelled;
  }

  /**
   * Reconciles ARMED option EXIT triggers against the account's current held option positions:
   * - Flat / flipped position: immediately disarms all EXIT triggers on that contract (`CANCELLED_FLAT`).
   * - Reduced position (`pos.quantity < prevQty`): trims or cancels excess fixed-quantity EXIT triggers
   *   independently per exit mechanism (`stop`/`target` × `priceBasis` × static/trailing) so manual/partial
   *   sells never leave orphaned excess stops while preserving OCO symmetry, dual-mechanism stops, and percent exits.
   */
  reconcileOptionExitTriggers(
    accountNumber: string,
    positions: readonly OptionPosition[],
    opts?: { notify?: boolean },
  ): {
    cancelledFlatIds: string[];
    cancelledExcessIds: string[];
    trimmed: Array<{ id: string; previousQty: number; nextQty: number }>;
  } {
    const now = this.clock.now();
    const posByOptLower = new Map<string, OptionPosition>();
    for (const p of positions) {
      if (p.accountNumber !== accountNumber) continue;
      posByOptLower.set(p.optionId.trim().toLowerCase(), p);
    }

    const cancelledFlat: Array<{ id: string; contractLabel: string }> = [];
    const cancelledExcess: Array<{
      id: string;
      contractLabel: string;
      side: 'stop' | 'target';
      positionQty: number;
    }> = [];
    const trimmed: Array<{
      id: string;
      contractLabel: string;
      side: 'stop' | 'target';
      previousQty: number;
      nextQty: number;
      positionQty: number;
    }> = [];

    // Update lastObservedOptionQty for all contracts in this account snapshot and track reductions.
    const reducedContracts = new Set<string>();
    const acctPrefix = `${accountNumber}:`;
    for (const [optLower, p] of posByOptLower.entries()) {
      const key = `${acctPrefix}${optLower}`;
      const prevQty = this.lastObservedOptionQty.get(key);
      if (p.quantity > 0) {
        if (prevQty !== undefined && p.quantity < prevQty) {
          reducedContracts.add(optLower);
        }
        this.lastObservedOptionQty.set(key, p.quantity);
      } else {
        this.lastObservedOptionQty.delete(key);
      }
    }
    for (const existingKey of [...this.lastObservedOptionQty.keys()]) {
      if (!existingKey.startsWith(acctPrefix)) continue;
      const optLower = existingKey.slice(acctPrefix.length);
      if (!posByOptLower.has(optLower)) {
        this.lastObservedOptionQty.delete(existingKey);
      }
    }

    this.ledger.runImmediateTransaction(() => {
      const armedExits = this.ledger
        .findArmedPriceTriggers()
        .filter(
          (t) =>
            t.accountNumber === accountNumber &&
            t.assetClass !== 'equity' &&
            t.triggerRole === 'EXIT' &&
            !this.executingTriggerIds.has(t.id),
        );
      if (armedExits.length === 0) return;

      const byOptionLower = new Map<string, PriceTrigger[]>();
      for (const t of armedExits) {
        const key = t.optionId.trim().toLowerCase();
        let list = byOptionLower.get(key);
        if (!list) {
          list = [];
          byOptionLower.set(key, list);
        }
        list.push(t);
      }

      for (const [optLower, group] of byOptionLower.entries()) {
        const pos = posByOptLower.get(optLower) ?? null;

        for (const t of group) {
          if (!pos || pos.quantity <= 0 || pos.positionType !== t.positionType) {
            this.ledger.updatePriceTrigger(t.id, {
              status: 'CANCELLED_FLAT',
              statusReason: 'Position closed before trigger fired',
              updatedAtMs: now,
            });
            this.ledger.appendAuditEvent({
              tsMs: now,
              eventType: 'TRIGGER_DISARMED_FLAT',
              correlationId: randomUUID(),
              refId: null,
              orderId: null,
              payload: { triggerId: t.id, contractLabel: t.contractLabel },
            });
            this.lastEvalPriceMap.delete(t.id);
            this.warnedMarketDisabledIds.delete(t.id);
            this.warnedTransientRearmByTrigger.delete(t.id);
            cancelledFlat.push({ id: t.id, contractLabel: t.contractLabel });
          }
        }

        if (!pos || pos.quantity <= 0) continue;

        const openFixed = group.filter(
          (t) => pos.positionType === t.positionType && t.quantity != null && t.quantity > 0,
        );
        if (openFixed.length === 0) continue;

        if (reducedContracts.has(optLower)) {
          const buckets = new Map<string, { side: 'stop' | 'target'; items: PriceTrigger[] }>();
          for (const t of openFixed) {
            const side: 'stop' | 'target' = isOptionStopLossTrigger(pos, t) ? 'stop' : 'target';
            const isTrailing = t.trailOffsetSubCents != null || t.trailPercentBps != null;
            const bKey = `${side}:${t.priceBasis}:${isTrailing ? 'trail' : 'static'}`;
            let bucket = buckets.get(bKey);
            if (!bucket) {
              bucket = { side, items: [] };
              buckets.set(bKey, bucket);
            }
            bucket.items.push(t);
          }

          for (const bucket of buckets.values()) {
            this.trimExcessTriggerBucket({
              items: bucket.items,
              side: bucket.side,
              positionQty: pos.quantity,
              isEquity: false,
              now,
              cancelledExcess,
              trimmed,
            });
          }
        } else {
          // Even when prevQty was unavailable (e.g. server restart/update during an external partial sell),
          // ALWAYS cap any individual fixed-qty EXIT trigger whose quantity exceeds held position size.
          for (const t of openFixed) {
            const curQty = t.quantity!;
            if (curQty <= pos.quantity) continue;
            const side: 'stop' | 'target' = isOptionStopLossTrigger(pos, t) ? 'stop' : 'target';
            const nextQty = pos.quantity;
            this.ledger.updatePriceTrigger(t.id, {
              quantity: nextQty,
              exitPercent: 100,
              updatedAtMs: now,
            });
            this.ledger.appendAuditEvent({
              tsMs: now,
              eventType: 'TRIGGER_TRIMMED',
              correlationId: randomUUID(),
              refId: null,
              orderId: null,
              payload: {
                triggerId: t.id,
                contractLabel: t.contractLabel,
                side,
                action: 'REDUCED',
                previousQty: curQty,
                nextQty,
                positionQty: pos.quantity,
              },
            });
            trimmed.push({
              id: t.id,
              contractLabel: t.contractLabel,
              side,
              previousQty: curQty,
              nextQty,
              positionQty: pos.quantity,
            });
          }
        }
      }
    });

    if (cancelledFlat.length > 0) {
      this.emitFlatDisarmToasts(cancelledFlat);
    }
    if (cancelledExcess.length > 0 || trimmed.length > 0) {
      this.emitTrimToasts(cancelledExcess, trimmed, 'x');
    }

    const changed = cancelledFlat.length > 0 || cancelledExcess.length > 0 || trimmed.length > 0;
    if (changed && opts?.notify !== false) {
      this.onTriggersChanged?.();
    }

    return {
      cancelledFlatIds: cancelledFlat.map((c) => c.id),
      cancelledExcessIds: cancelledExcess.map((c) => c.id),
      trimmed: trimmed.map(({ id, previousQty, nextQty }) => ({ id, previousQty, nextQty })),
    };
  }

  /**
   * Reconciles ARMED equity EXIT triggers against the account's current held share positions:
   * - Flat position: disarms all equity EXIT triggers (`CANCELLED_FLAT`).
   * - Reduced share position (`held.quantity < prevQty`): trims or cancels excess fixed-quantity EXIT triggers
   *   independently per exit mechanism (`stop`/`target` × static/trailing).
   */
  reconcileEquityExitTriggers(
    accountNumber: string,
    positions: readonly EquityPosition[],
    opts?: { notify?: boolean },
  ): {
    cancelledFlatIds: string[];
    cancelledExcessIds: string[];
    trimmed: Array<{ id: string; previousQty: number; nextQty: number }>;
  } {
    const now = this.clock.now();
    const EPS = 1e-6;
    const posBySym = new Map<string, EquityPosition>();
    for (const p of positions) {
      if (p.accountNumber !== accountNumber) continue;
      posBySym.set(p.symbol.trim().toUpperCase(), p);
    }

    const cancelledFlat: Array<{ id: string; contractLabel: string }> = [];
    const cancelledExcess: Array<{
      id: string;
      contractLabel: string;
      side: 'stop' | 'target';
      positionQty: number;
    }> = [];
    const trimmed: Array<{
      id: string;
      contractLabel: string;
      side: 'stop' | 'target';
      previousQty: number;
      nextQty: number;
      positionQty: number;
    }> = [];

    const reducedSymbols = new Set<string>();
    const acctPrefix = `${accountNumber}:`;
    for (const [sym, p] of posBySym.entries()) {
      const key = `${acctPrefix}${sym}`;
      const prevQty = this.lastObservedEquityQty.get(key);
      if (p.quantity > EPS) {
        if (prevQty !== undefined && p.quantity < prevQty - EPS) {
          reducedSymbols.add(sym);
        }
        this.lastObservedEquityQty.set(key, p.quantity);
      } else {
        this.lastObservedEquityQty.delete(key);
      }
    }
    for (const existingKey of [...this.lastObservedEquityQty.keys()]) {
      if (!existingKey.startsWith(acctPrefix)) continue;
      const sym = existingKey.slice(acctPrefix.length);
      if (!posBySym.has(sym)) {
        this.lastObservedEquityQty.delete(existingKey);
      }
    }

    this.ledger.runImmediateTransaction(() => {
      const armedExits = this.ledger
        .findArmedPriceTriggers()
        .filter(
          (t) =>
            t.accountNumber === accountNumber &&
            t.assetClass === 'equity' &&
            t.triggerRole === 'EXIT' &&
            !this.executingTriggerIds.has(t.id),
        );
      if (armedExits.length === 0) return;

      const bySym = new Map<string, PriceTrigger[]>();
      for (const t of armedExits) {
        const sym = t.underlyingSymbol.trim().toUpperCase();
        let list = bySym.get(sym);
        if (!list) {
          list = [];
          bySym.set(sym, list);
        }
        list.push(t);
      }

      for (const [sym, group] of bySym.entries()) {
        const held = posBySym.get(sym) ?? null;
        if (!held || held.quantity <= EPS) {
          for (const t of group) {
            this.ledger.updatePriceTrigger(t.id, {
              status: 'CANCELLED_FLAT',
              statusReason: 'Share position closed before trigger fired',
              updatedAtMs: now,
            });
            this.ledger.appendAuditEvent({
              tsMs: now,
              eventType: 'TRIGGER_DISARMED_FLAT',
              correlationId: randomUUID(),
              refId: null,
              orderId: null,
              payload: { triggerId: t.id, contractLabel: t.contractLabel },
            });
            this.lastEvalPriceMap.delete(t.id);
            this.warnedMarketDisabledIds.delete(t.id);
            this.warnedTransientRearmByTrigger.delete(t.id);
            cancelledFlat.push({ id: t.id, contractLabel: t.contractLabel });
          }
          continue;
        }

        const openFixed = group.filter((t) => t.quantity != null && t.quantity > EPS);
        if (openFixed.length === 0) continue;

        if (reducedSymbols.has(sym)) {
          const buckets = new Map<string, { side: 'stop' | 'target'; items: PriceTrigger[] }>();
          for (const t of openFixed) {
            const side: 'stop' | 'target' = t.condition === 'LTE' ? 'stop' : 'target';
            const isTrailing = t.trailOffsetSubCents != null || t.trailPercentBps != null;
            const bKey = `${side}:${isTrailing ? 'trail' : 'static'}`;
            let bucket = buckets.get(bKey);
            if (!bucket) {
              bucket = { side, items: [] };
              buckets.set(bKey, bucket);
            }
            bucket.items.push(t);
          }

          for (const bucket of buckets.values()) {
            this.trimExcessTriggerBucket({
              items: bucket.items,
              side: bucket.side,
              positionQty: held.quantity,
              isEquity: true,
              now,
              cancelledExcess,
              trimmed,
            });
          }
        } else {
          // Even when prevQty was unavailable (e.g. cold restart during external partial sell),
          // ALWAYS cap any individual fixed-qty EXIT trigger whose quantity exceeds held shares.
          for (const t of openFixed) {
            const curQty = t.quantity!;
            if (curQty <= held.quantity + EPS) continue;
            const side: 'stop' | 'target' = t.condition === 'LTE' ? 'stop' : 'target';
            const nextQty = Math.round(held.quantity * 1_000_000) / 1_000_000;
            this.ledger.updatePriceTrigger(t.id, {
              quantity: nextQty,
              exitPercent: 100,
              updatedAtMs: now,
            });
            this.ledger.appendAuditEvent({
              tsMs: now,
              eventType: 'TRIGGER_TRIMMED',
              correlationId: randomUUID(),
              refId: null,
              orderId: null,
              payload: {
                triggerId: t.id,
                contractLabel: t.contractLabel,
                side,
                action: 'REDUCED',
                previousQty: curQty,
                nextQty,
                positionQty: held.quantity,
              },
            });
            trimmed.push({
              id: t.id,
              contractLabel: t.contractLabel,
              side,
              previousQty: curQty,
              nextQty,
              positionQty: held.quantity,
            });
          }
        }
      }
    });

    if (cancelledFlat.length > 0) {
      this.emitFlatDisarmToasts(cancelledFlat);
    }
    if (cancelledExcess.length > 0 || trimmed.length > 0) {
      this.emitTrimToasts(cancelledExcess, trimmed, ' sh');
    }

    const changed = cancelledFlat.length > 0 || cancelledExcess.length > 0 || trimmed.length > 0;
    if (changed && opts?.notify !== false) {
      this.onTriggersChanged?.();
    }

    return {
      cancelledFlatIds: cancelledFlat.map((c) => c.id),
      cancelledExcessIds: cancelledExcess.map((c) => c.id),
      trimmed: trimmed.map(({ id, previousQty, nextQty }) => ({ id, previousQty, nextQty })),
    };
  }

  private trimExcessTriggerBucket(params: {
    items: readonly PriceTrigger[];
    side: 'stop' | 'target';
    positionQty: number;
    isEquity: boolean;
    now: number;
    cancelledExcess: Array<{
      id: string;
      contractLabel: string;
      side: 'stop' | 'target';
      positionQty: number;
    }>;
    trimmed: Array<{
      id: string;
      contractLabel: string;
      side: 'stop' | 'target';
      previousQty: number;
      nextQty: number;
      positionQty: number;
    }>;
  }): void {
    const { items, side, positionQty, isEquity, now, cancelledExcess, trimmed } = params;
    if (items.length === 0) return;
    const eps = isEquity ? 1e-6 : 0;
    const unitSuffix = isEquity ? ' sh' : 'x';
    const totalQty = items.reduce((sum, t) => sum + (t.quantity ?? 0), 0);
    if (totalQty <= positionQty + eps) return;

    let excess = totalQty - positionQty;
    // Trim newest triggers first with OCO-group tie-breaking so linked OCO pairs trim symmetrically.
    const sorted = [...items].sort((a, b) => {
      if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
      const grpCmp = (b.ocoGroupId ?? '').localeCompare(a.ocoGroupId ?? '');
      if (grpCmp !== 0) return grpCmp;
      return b.id.localeCompare(a.id);
    });

    for (const t of sorted) {
      if (excess <= eps) break;
      const curQty = t.quantity!;
      const rawNextQty = isEquity
        ? Math.round((curQty - excess) * 1_000_000) / 1_000_000
        : Math.round(curQty - excess);
      if (curQty <= excess + eps || rawNextQty <= eps) {
        this.ledger.updatePriceTrigger(t.id, {
          status: 'CANCELLED',
          statusReason: `Auto-trimmed after position reduced to ${positionQty}${unitSuffix}`,
          updatedAtMs: now,
        });
        this.ledger.appendAuditEvent({
          tsMs: now,
          eventType: 'TRIGGER_TRIMMED',
          correlationId: randomUUID(),
          refId: null,
          orderId: null,
          payload: {
            triggerId: t.id,
            contractLabel: t.contractLabel,
            side,
            action: 'CANCELLED',
            previousQty: curQty,
            nextQty: 0,
            positionQty,
          },
        });
        this.lastEvalPriceMap.delete(t.id);
        this.warnedMarketDisabledIds.delete(t.id);
        this.warnedTransientRearmByTrigger.delete(t.id);
        cancelledExcess.push({
          id: t.id,
          contractLabel: t.contractLabel,
          side,
          positionQty,
        });
        excess = Math.max(0, excess - curQty);
      } else {
        const nextQty = isEquity ? rawNextQty : Math.max(1, rawNextQty);
        const nextExitPercent = Math.max(
          1,
          Math.min(100, Math.round((nextQty / positionQty) * 100)),
        );
        this.ledger.updatePriceTrigger(t.id, {
          quantity: nextQty,
          exitPercent: nextExitPercent,
          updatedAtMs: now,
        });
        this.ledger.appendAuditEvent({
          tsMs: now,
          eventType: 'TRIGGER_TRIMMED',
          correlationId: randomUUID(),
          refId: null,
          orderId: null,
          payload: {
            triggerId: t.id,
            contractLabel: t.contractLabel,
            side,
            action: 'REDUCED',
            previousQty: curQty,
            nextQty,
            positionQty,
          },
        });
        trimmed.push({
          id: t.id,
          contractLabel: t.contractLabel,
          side,
          previousQty: curQty,
          nextQty,
          positionQty,
        });
        excess = 0;
      }
    }
  }

  private emitFlatDisarmToasts(cancelledFlat: readonly { id: string; contractLabel: string }[]): void {
    const flatByLabel = new Map<string, number>();
    for (const item of cancelledFlat) {
      flatByLabel.set(item.contractLabel, (flatByLabel.get(item.contractLabel) ?? 0) + 1);
    }
    for (const [label, count] of flatByLabel.entries()) {
      this.emitToast(
        'info',
        `Trigger Disarmed · ${label}`,
        count === 1
          ? 'Position is flat — exit trigger auto-cancelled.'
          : `Position is flat — ${count} exit triggers auto-cancelled.`,
      );
    }
  }

  private emitTrimToasts(
    cancelledExcess: Array<{
      id: string;
      contractLabel: string;
      side: 'stop' | 'target';
      positionQty: number;
    }>,
    trimmed: Array<{
      id: string;
      contractLabel: string;
      side: 'stop' | 'target';
      previousQty: number;
      nextQty: number;
      positionQty: number;
    }>,
    unitSuffix: string,
  ): void {
    type Summary = {
      positionQty: number;
      cancelled: Array<{ side: 'stop' | 'target' }>;
      reduced: Array<{ side: 'stop' | 'target'; previousQty: number; nextQty: number }>;
    };
    const byLabel = new Map<string, Summary>();
    for (const c of cancelledExcess) {
      const cur = byLabel.get(c.contractLabel) ?? {
        positionQty: c.positionQty,
        cancelled: [],
        reduced: [],
      };
      cur.cancelled.push({ side: c.side });
      byLabel.set(c.contractLabel, cur);
    }
    for (const r of trimmed) {
      const cur = byLabel.get(r.contractLabel) ?? {
        positionQty: r.positionQty,
        cancelled: [],
        reduced: [],
      };
      cur.reduced.push({ side: r.side, previousQty: r.previousQty, nextQty: r.nextQty });
      byLabel.set(r.contractLabel, cur);
    }
    for (const [label, summary] of byLabel.entries()) {
      const allSides = new Set([
        ...summary.cancelled.map((x) => x.side),
        ...summary.reduced.map((x) => x.side),
      ]);
      const sideWord =
        allSides.size === 1 ? (allSides.has('stop') ? 'stop' : 'target') : 'exit';
      let detail: string;
      if (summary.cancelled.length > 0 && summary.reduced.length === 0) {
        const n = summary.cancelled.length;
        detail = `Position reduced to ${summary.positionQty}${unitSuffix} — removed ${n} excess ${sideWord} ${n === 1 ? 'trigger' : 'triggers'}.`;
      } else if (summary.cancelled.length === 0 && summary.reduced.length === 1) {
        const only = summary.reduced[0]!;
        detail = `Position reduced to ${summary.positionQty}${unitSuffix} — trimmed ${sideWord} trigger from ${only.previousQty}${unitSuffix} to ${only.nextQty}${unitSuffix}.`;
      } else {
        const total = summary.cancelled.length + summary.reduced.length;
        detail = `Position reduced to ${summary.positionQty}${unitSuffix} — auto-adjusted ${total} excess ${sideWord} triggers.`;
      }
      this.emitToast('info', `Trigger Trimmed · ${label}`, detail);
    }
  }

  private getNotFoundExpiredRetryCount(triggerId: string): number {
    let count = this.notFoundExpiredRetryCount.get(triggerId) ?? 0;
    while (count <= MAX_NOT_FOUND_EXPIRED_RETRIES) {
      const candidateRef = buildTriggerRefId(triggerId, count);
      const existing = this.ledger.findOrderByRefId(candidateRef);
      if (existing?.state === 'NOT_FOUND_EXPIRED') {
        count += 1;
      } else {
        break;
      }
    }
    return count;
  }

  /**
   * Reconciles any triggers left in `TRIGGERED` state from an unexpected server crash.
   * Checks whether the deterministic `refId` order exists in the SQLite orders ledger and finalizes
   * the trigger as `EXECUTED`, `FAILED`, or re-armed `ARMED` (bounded retry on `NOT_FOUND_EXPIRED`
   * exit orders) so no trigger stays orphaned as `TRIGGERED`.
   */
  reconcileOnStartup(): PriceTrigger[] {
    const orphaned = this.ledger.findTriggeredPriceTriggers();
    if (orphaned.length === 0) return [];

    const now = this.clock.now();
    const recovered: PriceTrigger[] = [];

    for (const trigger of orphaned) {
      if (this.executingTriggerIds.has(trigger.id)) {
        continue;
      }

      const fallbackRefId = buildTriggerRefId(trigger.id, 0);

      const txResult = this.ledger.runImmediateTransaction(() => {
        const freshTrigger = this.ledger.findPriceTriggerById(trigger.id);
        if (freshTrigger?.status !== 'TRIGGERED') {
          return null;
        }
        if (this.executingTriggerIds.has(freshTrigger.id)) {
          return null;
        }

        const effectiveRefId =
          freshTrigger.firedRefId && freshTrigger.firedRefId.trim().length > 0
            ? freshTrigger.firedRefId.trim()
            : fallbackRefId;

        const order =
          (freshTrigger.firedOrderId ? this.ledger.findOrderById(freshTrigger.firedOrderId) : null) ??
          this.ledger.findOrderByRefId(effectiveRefId);

        if (order && CONTRACT_LOCKING_STATES.has(order.state)) {
          return null;
        }

        let resolvedStatus: 'EXECUTED' | 'FAILED' | 'ARMED';
        let statusReason: string;
        let firedOrderId: string | null = order?.id ?? freshTrigger.firedOrderId ?? null;
        let firedRefIdUpdate: string | null | undefined = undefined;
        let consecutiveHitsUpdate: number | undefined = undefined;
        let nextNotFoundRetry: number | null = null;

        if (!order) {
          resolvedStatus = 'FAILED';
          statusReason =
            'Recovered after server restart: trigger fired before crash but no order was submitted';
        } else if (
          order.state === 'FILLED' ||
          order.state === 'ACCEPTED_WORKING' ||
          order.state === 'PARTIALLY_FILLED' ||
          order.state === 'AWAITING_BROKER_APPROVAL' ||
          (order.state === 'CANCELLED' && order.filledQuantity > 0)
        ) {
          resolvedStatus = 'EXECUTED';
          statusReason = `Recovered after server restart: order ${order.state} (${order.filledQuantity}/${order.quantity})`;
        } else if (order.state === 'NOT_FOUND_EXPIRED' && freshTrigger.triggerRole === 'EXIT') {
          const priorRetries = this.getNotFoundExpiredRetryCount(freshTrigger.id);
          const nextRetry = Math.max(
            priorRetries,
            (this.notFoundExpiredRetryCount.get(freshTrigger.id) ?? 0) + 1,
          );
          if (nextRetry <= MAX_NOT_FOUND_EXPIRED_RETRIES) {
            resolvedStatus = 'ARMED';
            firedOrderId = null;
            firedRefIdUpdate = null;
            consecutiveHitsUpdate = 0;
            nextNotFoundRetry = nextRetry;
            statusReason = `Recovered after server restart: exit order NOT_FOUND_EXPIRED — re-armed (retry ${nextRetry}/${MAX_NOT_FOUND_EXPIRED_RETRIES})`;
          } else {
            resolvedStatus = 'FAILED';
            statusReason = `Recovered after server restart: exit order NOT_FOUND_EXPIRED after ${MAX_NOT_FOUND_EXPIRED_RETRIES} retries${order.rejectReason ? ` (${order.rejectReason})` : ''}`;
          }
        } else {
          resolvedStatus = 'FAILED';
          statusReason = `Recovered after server restart: linked order ${order.state}${order.rejectReason ? ` (${order.rejectReason})` : ''}`;
        }

        const row = this.ledger.updatePriceTrigger(freshTrigger.id, {
          status: resolvedStatus,
          firedOrderId,
          ...(firedRefIdUpdate !== undefined ? { firedRefId: firedRefIdUpdate } : {}),
          ...(consecutiveHitsUpdate !== undefined ? { consecutiveHits: consecutiveHitsUpdate } : {}),
          statusReason,
          updatedAtMs: now,
        });

        const restoredSiblings: PriceTrigger[] = [];
        if (row && (resolvedStatus === 'FAILED' || resolvedStatus === 'ARMED') && freshTrigger.ocoGroupId) {
          const siblings = this.ledger
            .findPriceTriggersByOcoGroup(freshTrigger.ocoGroupId)
            .filter(
              (t) =>
                t.id !== freshTrigger.id &&
                t.accountNumber === freshTrigger.accountNumber &&
                t.status === 'CANCELLED_OCO',
            );
          for (const sib of siblings) {
            const restored = this.ledger.updatePriceTrigger(sib.id, {
              status: 'ARMED',
              consecutiveHits: 0,
              statusReason: null,
              updatedAtMs: now,
            });
            if (restored) {
              restoredSiblings.push(restored);
            }
          }
        }

        if (row) {
          this.ledger.appendAuditEvent({
            tsMs: now,
            eventType: 'TRIGGER_STARTUP_RECOVERED',
            correlationId: randomUUID(),
            refId: order?.refId ?? effectiveRefId,
            orderId: firedOrderId,
            payload: {
              triggerId: freshTrigger.id,
              previousStatus: 'TRIGGERED',
              resolvedStatus,
              statusReason,
              restoredOcoSiblingIds: restoredSiblings.map((s) => s.id),
            },
          });
        }
        return row ? { row, restoredSiblings, nextNotFoundRetry } : null;
      });

      if (txResult) {
        this.lastEvalPriceMap.delete(txResult.row.id);
        this.warnedMarketDisabledIds.delete(txResult.row.id);
        this.warnedTransientRearmByTrigger.delete(txResult.row.id);
        if (txResult.nextNotFoundRetry !== null) {
          this.notFoundExpiredRetryCount.set(txResult.row.id, txResult.nextNotFoundRetry);
        } else {
          this.notFoundExpiredRetryCount.delete(txResult.row.id);
        }
        recovered.push(txResult.row);
        if (txResult.restoredSiblings.length > 0) {
          this.emitToast(
            'warning',
            `OCO Sibling Restored · ${txResult.row.contractLabel}`,
            txResult.row.status === 'ARMED'
              ? `Re-armed exit trigger after NOT_FOUND_EXPIRED and restored ${txResult.restoredSiblings.length} OCO sibling trigger(s).`
              : `Recovered failed trigger and re-armed ${txResult.restoredSiblings.length} OCO sibling trigger(s).`,
          );
        }
      }
    }

    if (recovered.length > 0) {
      this.onTriggersChanged?.();
    }
    return recovered;
  }

  /**
   * Evaluates all ARMED triggers for the active account against fresh underlying equity quotes.
   * Serialized with an async queue so concurrent fast ticks & full refreshes can never
   * double-increment `consecutiveHits` or double-fire.
   */
  async evaluateTick(
    underlyingPricesSubCents: ReadonlyMap<string, TriggerQuoteInput>,
    positions: OptionPosition[] | null,
    policy: RiskPolicy,
    activeAccountNumber?: string | null,
    pollToken?: string | number | ReadonlyMap<string, number>,
    quoteAsOfMsBySymbol?: ReadonlyMap<string, number>,
  ): Promise<void> {
    const priceSnapshot = new Map(underlyingPricesSubCents);
    const posSnapshot = positions ? [...positions] : null;
    const tokenSnapshot = pollToken instanceof Map ? new Map(pollToken) : pollToken;
    const asOfSnapshot = quoteAsOfMsBySymbol ? new Map(quoteAsOfMsBySymbol) : undefined;

    const run = this.evalQueue.then(() =>
      this.evaluateTickSerialized(
        priceSnapshot,
        posSnapshot,
        policy,
        activeAccountNumber,
        tokenSnapshot,
        asOfSnapshot,
      ),
    );
    this.evalQueue = run.catch(() => {});
    return run;
  }

  private async evaluateTickSerialized(
    underlyingPricesSubCents: ReadonlyMap<string, TriggerQuoteInput>,
    positions: OptionPosition[] | null,
    policy: RiskPolicy,
    activeAccountNumber?: string | null,
    pollToken?: string | number | ReadonlyMap<string, number>,
    quoteAsOfMsBySymbol?: ReadonlyMap<string, number>,
  ): Promise<void> {
    const effectiveActiveAccount =
      activeAccountNumber !== undefined
        ? activeAccountNumber
        : this.getActiveAccountNumber
          ? this.getActiveAccountNumber()
          : undefined;

    if (effectiveActiveAccount === null) return;

    const armedAll = this.ledger.findArmedPriceTriggers();
    let armed =
      effectiveActiveAccount !== undefined
        ? armedAll.filter((t) => t.accountNumber === effectiveActiveAccount)
        : armedAll;
    if (armed.length === 0) return;

    const now = this.clock.now();
    const storedPolicy = this.ledger.getRiskPolicy();
    let changed = false;

    // Reconcile armed EXIT triggers against freshly loaded positions BEFORE evaluating/firing
    // so flat positions auto-disarm immediately and reduced positions trim excess fixed-qty stops.
    const accountsWithOptionExits = new Set<string>();
    const accountsWithEquityExits = new Set<string>();
    for (const t of armed) {
      if (t.triggerRole !== 'EXIT' || this.executingTriggerIds.has(t.id)) continue;
      if (t.assetClass === 'equity') {
        accountsWithEquityExits.add(t.accountNumber);
      } else {
        accountsWithOptionExits.add(t.accountNumber);
      }
    }
    let reconciledAny = false;
    for (const acct of accountsWithOptionExits) {
      const acctPositions = this.getPositions ? this.getPositions(acct) : positions;
      if (acctPositions === null) continue;
      const res = this.reconcileOptionExitTriggers(acct, acctPositions, { notify: false });
      if (
        res.cancelledFlatIds.length > 0 ||
        res.cancelledExcessIds.length > 0 ||
        res.trimmed.length > 0
      ) {
        reconciledAny = true;
        changed = true;
      }
    }
    for (const acct of accountsWithEquityExits) {
      const eqPositions = this.getEquityPositions ? this.getEquityPositions(acct) : null;
      if (eqPositions === null) continue;
      const res = this.reconcileEquityExitTriggers(acct, eqPositions, { notify: false });
      if (
        res.cancelledFlatIds.length > 0 ||
        res.cancelledExcessIds.length > 0 ||
        res.trimmed.length > 0
      ) {
        reconciledAny = true;
        changed = true;
      }
    }
    if (reconciledAny) {
      const refreshedAll = this.ledger.findArmedPriceTriggers();
      armed =
        effectiveActiveAccount !== undefined
          ? refreshedAll.filter((t) => t.accountNumber === effectiveActiveAccount)
          : refreshedAll;
      if (armed.length === 0) {
        this.onTriggersChanged?.();
        return;
      }
    }

    const fallbackPosByKey = new Map<string, OptionPosition>();
    if (positions) {
      for (const p of positions) {
        fallbackPosByKey.set(`${p.accountNumber}:${p.optionId.trim().toLowerCase()}`, p);
      }
    }

    const toFire: Array<{
      trigger: PriceTrigger;
      pos: OptionPosition | null;
      optQuote: OptionContractQuote | null;
      observedPx: number;
    }> = [];

    for (const trigger of armed) {
      if (this.executingTriggerIds.has(trigger.id)) continue;

      if (trigger.assetClass === 'equity') {
        const eqTriggered = this.evaluateEquityTriggerCandidate(
          trigger,
          underlyingPricesSubCents,
          pollToken,
          quoteAsOfMsBySymbol,
          policy,
          storedPolicy,
          now,
        );
        if (eqTriggered.changed) changed = true;
        if (eqTriggered.fireObservedPx !== null) {
          toFire.push({
            trigger,
            pos: null,
            optQuote: null,
            observedPx: eqTriggered.fireObservedPx,
          });
        }
        continue;
      }

      const isEntry = trigger.triggerRole === 'ENTRY_BUY' || trigger.triggerRole === 'ENTRY_SELL';

      // Account-scoped position lookup:
      // If `getPositions(accountNumber)` returns `null` (positions not freshly loaded for this account),
      // skip flat-check and evaluation — NEVER declare CANCELLED_FLAT on unloaded account state!
      let pos: OptionPosition | null = null;
      const triggerOptLower = trigger.optionId.trim().toLowerCase();
      if (this.getPositions) {
        const acctPositions = this.getPositions(trigger.accountNumber);
        if (acctPositions === null) {
          continue;
        }
        pos =
          acctPositions.find(
            (p) =>
              p.accountNumber === trigger.accountNumber &&
              p.optionId.trim().toLowerCase() === triggerOptLower,
          ) ?? null;
      } else {
        if (positions === null) {
          continue;
        }
        pos = fallbackPosByKey.get(`${trigger.accountNumber}:${triggerOptLower}`) ?? null;
      }

      const optQuote =
        this.getQuote?.(trigger.optionId) ??
        (pos ? this.getQuote?.(pos.optionId) : null) ??
        null;

      if (!isEntry && (!pos || pos.quantity <= 0 || pos.positionType !== trigger.positionType)) {
        // Already reconciled above; skip defensively if position vanished mid-tick
        continue;
      }

      const expirationDate = optQuote?.expirationDate ?? pos?.expirationDate ?? null;
      const settleOnOpen = optQuote?.settleOnOpen ?? pos?.settleOnOpen;

      // Auto-disarm triggers on expired contracts so they never spin-fire against guardrails
      if (expirationDate) {
        const dte = computeDte(expirationDate, now);
        if (dte < 0) {
          this.ledger.updatePriceTrigger(trigger.id, {
            status: 'FAILED',
            statusReason: `Option contract expired (${expirationDate}, DTE=${dte})`,
            updatedAtMs: now,
          });
          this.ledger.appendAuditEvent({
            tsMs: now,
            eventType: 'TRIGGER_EXPIRED',
            correlationId: randomUUID(),
            refId: null,
            orderId: null,
            payload: {
              triggerId: trigger.id,
              contractLabel: trigger.contractLabel,
              expirationDate,
              dte,
            },
          });
          this.emitToast(
            'warning',
            `Trigger Disarmed · ${trigger.contractLabel}`,
            `Contract expired (${expirationDate}) — trigger disarmed.`,
          );
          this.lastEvalPriceMap.delete(trigger.id);
          this.warnedMarketDisabledIds.delete(trigger.id);
          this.warnedTransientRearmByTrigger.delete(trigger.id);
          changed = true;
          continue;
        }
      }

      const hasStaleOvernightRthQuote = Boolean(
        optQuote?.overnightStaleRth || (!optQuote && pos?.overnightStaleRth),
      );
      if (hasStaleOvernightRthQuote) {
        continue;
      }

      // Evaluate during regular hours, AND allow non-MKT OPTION_MARK triggers (SMART/LMT) on Cboe
      // GTH/Curb eligible index contracts (SPX, SPXW, XSP, VIX, VIXW, RUT, RUTW) during live EXTENDED_CURB.
      // UNDERLYING triggers stay RTH-only because cash SPX/VIX spot does not print during overnight GTH.
      if (!this.ignoreMarketClosed) {
        const sessionState = getMarketSessionStatus(
          now,
          trigger.underlyingSymbol,
          expirationDate ?? undefined,
          settleOnOpen,
        ).state;
        const allowedExtendedTrigger =
          sessionState === 'EXTENDED_CURB' &&
          trigger.priceBasis === 'OPTION_MARK' &&
          isGthCurbEligibleSymbol(trigger.underlyingSymbol) &&
          trigger.exitStyle !== 'MKT' &&
          !hasStaleOvernightRthQuote &&
          (!isEntry || (optQuote !== null && !optQuote.overnightMarkOnly));
        if (
          sessionState !== 'REGULAR_OPEN' &&
          sessionState !== 'EARLY_CLOSE_SOON' &&
          !allowedExtendedTrigger
        ) {
          continue;
        }
      }

      let observedPx = 0;
      let symToken: string | number | undefined;
      let quoteAsOfMs: number | undefined;

      if (trigger.priceBasis === 'OPTION_MARK') {
        const resolvedMark = resolveOptionMarkSubCents(optQuote, pos);
        observedPx = resolvedMark.priceSubCents;
        if (observedPx <= 0) continue;
        quoteAsOfMs = resolvedMark.asOfMs;
        symToken =
          pollToken instanceof Map
            ? (pollToken.get(trigger.optionId) ?? quoteAsOfMs)
            : pollToken;
      } else {
        const sym = trigger.underlyingSymbol.toUpperCase();
        const canonicalSym = resolveIndexQuoteSymbol(sym);
        const quoteKey = underlyingPricesSubCents.has(sym)
          ? sym
          : underlyingPricesSubCents.has(canonicalSym)
            ? canonicalSym
            : sym;
        const rawQuote = underlyingPricesSubCents.get(quoteKey);
        if (rawQuote === undefined) continue;
        observedPx = typeof rawQuote === 'number' ? rawQuote : rawQuote.priceSubCents;
        if (observedPx <= 0) continue;

        symToken = pollToken instanceof Map ? pollToken.get(quoteKey) : pollToken;
        quoteAsOfMs =
          typeof rawQuote === 'object' && rawQuote.asOfMs != null
            ? rawQuote.asOfMs
            : (quoteAsOfMsBySymbol?.get(quoteKey) ??
              (pollToken instanceof Map && typeof symToken === 'number' && symToken >= 1_000_000_000_000
                ? symToken
                : undefined));
      }

      // Skip stale / frozen quotes — never fire or increment consecutiveHits on frozen data
      if (quoteAsOfMs != null && now - quoteAsOfMs > policy.frozenQuoteBlockMs) {
        continue;
      }

      // Prevent concurrent refreshAll + fast tick from double-counting the exact same quote
      const prevEval = this.lastEvalPriceMap.get(trigger.id);
      if (
        prevEval &&
        prevEval.price === observedPx &&
        ((symToken !== undefined && prevEval.token === symToken) ||
          (symToken === undefined && prevEval.tsMs === now))
      ) {
        continue;
      }
      this.lastEvalPriceMap.set(trigger.id, { price: observedPx, tsMs: now, token: symToken });

      // Do NOT increment consecutiveHits or fire when in READ_ONLY mode or when account/position is non-tradable
      const accountObj = this.getAccount?.(trigger.accountNumber) ?? null;
      const isReadOnlyOrNonTradable =
        policy.mode !== 'LIVE' ||
        storedPolicy.mode !== 'LIVE' ||
        (!isEntry && pos !== null && !pos.tradable) ||
        (accountObj !== null && !accountObj.agenticAllowed);
      if (isReadOnlyOrNonTradable) {
        if (
          trigger.consecutiveHits !== 0 ||
          trigger.lastObservedUnderlyingSubCents !== observedPx
        ) {
          this.ledger.updatePriceTrigger(trigger.id, {
            consecutiveHits: 0,
            lastObservedUnderlyingSubCents: observedPx,
            updatedAtMs: now,
          });
          changed = true;
        }
        continue;
      }

      // Programmatic trailing stop ratchet: advance watermark & stop target in SQLite BEFORE hit evaluation!
      if (trigger.trailOffsetSubCents != null || trigger.trailPercentBps != null) {
        if (trigger.condition === 'LTE' && observedPx > (trigger.trailWatermarkSubCents ?? 0)) {
          const newWatermark = observedPx;
          const offset =
            trigger.trailOffsetSubCents ??
            Math.max(100, Math.round(newWatermark * ((trigger.trailPercentBps ?? 1000) / 10_000)));
          const newTarget = Math.max(
            trigger.targetUnderlyingSubCents,
            Math.max(100, newWatermark - offset),
          );
          this.ledger.updatePriceTrigger(trigger.id, {
            trailWatermarkSubCents: newWatermark,
            targetUnderlyingSubCents: newTarget,
            consecutiveHits: 0,
            lastObservedUnderlyingSubCents: observedPx,
            updatedAtMs: now,
          });
          trigger.trailWatermarkSubCents = newWatermark;
          trigger.targetUnderlyingSubCents = newTarget;
          trigger.consecutiveHits = 0;
          trigger.lastObservedUnderlyingSubCents = observedPx;
          changed = true;
        } else if (
          trigger.condition === 'GTE' &&
          observedPx < (trigger.trailWatermarkSubCents ?? Number.POSITIVE_INFINITY)
        ) {
          const newWatermark = observedPx;
          const offset =
            trigger.trailOffsetSubCents ??
            Math.max(100, Math.round(newWatermark * ((trigger.trailPercentBps ?? 1000) / 10_000)));
          const newTarget = Math.min(trigger.targetUnderlyingSubCents, newWatermark + offset);
          this.ledger.updatePriceTrigger(trigger.id, {
            trailWatermarkSubCents: newWatermark,
            targetUnderlyingSubCents: newTarget,
            consecutiveHits: 0,
            lastObservedUnderlyingSubCents: observedPx,
            updatedAtMs: now,
          });
          trigger.trailWatermarkSubCents = newWatermark;
          trigger.targetUnderlyingSubCents = newTarget;
          trigger.consecutiveHits = 0;
          trigger.lastObservedUnderlyingSubCents = observedPx;
          changed = true;
        }
      }

      const hit =
        (trigger.condition === 'GTE' && observedPx >= trigger.targetUnderlyingSubCents) ||
        (trigger.condition === 'LTE' && observedPx <= trigger.targetUnderlyingSubCents);

      if (!hit) {
        if (
          trigger.consecutiveHits !== 0 ||
          trigger.lastObservedUnderlyingSubCents !== observedPx
        ) {
          this.ledger.updatePriceTrigger(trigger.id, {
            consecutiveHits: 0,
            lastObservedUnderlyingSubCents: observedPx,
            updatedAtMs: now,
          });
          changed = true;
        }
        continue;
      }

      const nextHits = trigger.consecutiveHits + 1;
      if (nextHits < trigger.confirmTicks) {
        this.ledger.updatePriceTrigger(trigger.id, {
          consecutiveHits: nextHits,
          lastObservedUnderlyingSubCents: observedPx,
          updatedAtMs: now,
        });
        changed = true;
        continue;
      }

      // If allowMarketOrders was disabled after arming an MKT trigger, skip with warning instead of burning OCO
      if (trigger.exitStyle === 'MKT' && (!policy.allowMarketOrders || !storedPolicy.allowMarketOrders)) {
        if (!this.warnedMarketDisabledIds.has(trigger.id)) {
          this.warnedMarketDisabledIds.add(trigger.id);
          this.emitToast(
            'warning',
            `Trigger Paused · ${trigger.contractLabel}`,
            'MKT trigger met target, but Market Orders are disabled in Risk Policy. Trigger remains armed.',
          );
        }
        continue;
      }
      this.warnedMarketDisabledIds.delete(trigger.id);

      toFire.push({ trigger, pos, optQuote, observedPx });
    }

    if (toFire.length > 0) {
      // Group by optionId so same-contract triggers (e.g., OCO siblings or layered exits)
      // still run sequentially while distinct contracts execute concurrently with zero
      // head-of-line blocking during correlated stop-loss cascades.
      const byOptionId = new Map<string, typeof toFire>();
      for (const item of toFire) {
        const key = item.trigger.optionId.trim().toLowerCase();
        let group = byOptionId.get(key);
        if (!group) {
          group = [];
          byOptionId.set(key, group);
        }
        group.push(item);
      }

      await Promise.allSettled(
        [...byOptionId.values()].map(async (group) => {
          // Coalesce simultaneous same-contract, same-account, same-style option EXIT triggers
          // (e.g., 4x 1-contract stops at the same price on a 4x position) into ONE exit order so
          // sibling SMART-chase/market-fallback sagas never race over contract locks or stale workingClose!
          const consumedIdx = new Set<number>();
          for (let i = 0; i < group.length; i++) {
            if (consumedIdx.has(i)) continue;
            const item = group[i]!;
            if (item.trigger.assetClass === 'equity') {
              if (item.trigger.triggerRole === 'EXIT') {
                const coalescedCandidates: Array<{ idx: number; trigger: PriceTrigger }> = [];
                for (let j = i + 1; j < group.length; j++) {
                  if (consumedIdx.has(j)) continue;
                  const cand = group[j]!;
                  if (
                    cand.trigger.assetClass === 'equity' &&
                    cand.trigger.triggerRole === 'EXIT' &&
                    cand.trigger.accountNumber === item.trigger.accountNumber &&
                    cand.trigger.exitStyle === item.trigger.exitStyle
                  ) {
                    coalescedCandidates.push({ idx: j, trigger: cand.trigger });
                  }
                }
                const claimedExtraIds = await this.executeEquityTrigger(
                  item.trigger,
                  item.observedPx,
                  policy,
                  coalescedCandidates.map((c) => c.trigger),
                );
                for (const cand of coalescedCandidates) {
                  if (claimedExtraIds.has(cand.trigger.id)) {
                    consumedIdx.add(cand.idx);
                  }
                }
              } else {
                await this.executeEquityTrigger(item.trigger, item.observedPx, policy);
              }
              continue;
            }
            if (
              item.trigger.triggerRole === 'ENTRY_BUY' ||
              item.trigger.triggerRole === 'ENTRY_SELL'
            ) {
              await this.executeTriggeredEntry(
                item.trigger,
                item.pos,
                item.optQuote,
                item.observedPx,
                policy,
              );
            } else if (item.pos) {
              const coalescedCandidates: Array<{ idx: number; trigger: PriceTrigger }> = [];
              for (let j = i + 1; j < group.length; j++) {
                if (consumedIdx.has(j)) continue;
                const cand = group[j]!;
                if (
                  cand.trigger.assetClass !== 'equity' &&
                  cand.trigger.triggerRole === 'EXIT' &&
                  cand.trigger.accountNumber === item.trigger.accountNumber &&
                  cand.trigger.exitStyle === item.trigger.exitStyle &&
                  cand.trigger.positionType === item.trigger.positionType &&
                  cand.pos !== null
                ) {
                  coalescedCandidates.push({ idx: j, trigger: cand.trigger });
                }
              }
              const claimedExtraIds = await this.executeTriggeredExit(
                item.trigger,
                item.pos,
                item.observedPx,
                policy,
                coalescedCandidates.map((c) => c.trigger),
              );
              for (const cand of coalescedCandidates) {
                if (claimedExtraIds.has(cand.trigger.id)) {
                  consumedIdx.add(cand.idx);
                }
              }
            }
          }
        }),
      );
      changed = true;
    }

    if (changed) {
      this.onTriggersChanged?.();
    }
  }

  private evaluateEquityTriggerCandidate(
    trigger: PriceTrigger,
    underlyingPricesSubCents: ReadonlyMap<string, TriggerQuoteInput>,
    pollToken: string | number | ReadonlyMap<string, number> | undefined,
    quoteAsOfMsBySymbol: ReadonlyMap<string, number> | undefined,
    policy: RiskPolicy,
    storedPolicy: RiskPolicy,
    now: number,
  ): { changed: boolean; fireObservedPx: number | null } {
    const sym = trigger.underlyingSymbol.trim().toUpperCase();
    const isEntry = trigger.triggerRole === 'ENTRY_BUY' || trigger.triggerRole === 'ENTRY_SELL';

    let held: EquityPosition | null = null;
    if (!isEntry && this.getEquityPositions) {
      const eqList = this.getEquityPositions(trigger.accountNumber);
      if (eqList === null) return { changed: false, fireObservedPx: null };
      held =
        eqList.find(
          (p) => p.accountNumber === trigger.accountNumber && p.symbol.trim().toUpperCase() === sym,
        ) ?? null;
      if (!held || held.quantity <= 0) {
        // Already reconciled above; skip defensively if position vanished mid-tick
        return { changed: false, fireObservedPx: null };
      }
    }

    if (!this.ignoreMarketClosed) {
      const eqSession = getEquityMarketSessionStatus(now);
      if (eqSession.state === 'CLOSED') return { changed: false, fireObservedPx: null };
      if (eqSession.isExtendedHours && !storedPolicy.allowEquityExtendedHours) {
        return { changed: false, fireObservedPx: null };
      }
      if (eqSession.is24HourSession && !storedPolicy.allow24HourMarket) {
        return { changed: false, fireObservedPx: null };
      }
    }

    const rawInput = underlyingPricesSubCents.get(sym);
    const observedPx =
      typeof rawInput === 'number'
        ? rawInput
        : rawInput && typeof rawInput === 'object'
          ? rawInput.priceSubCents
          : 0;
    if (!Number.isFinite(observedPx) || observedPx <= 0) {
      return { changed: false, fireObservedPx: null };
    }

    const symToken = pollToken instanceof Map ? pollToken.get(sym) : pollToken;
    const asOfMs =
      rawInput && typeof rawInput === 'object' && rawInput.asOfMs !== undefined
        ? rawInput.asOfMs
        : (quoteAsOfMsBySymbol?.get(sym) ??
          (pollToken instanceof Map && typeof symToken === 'number' && symToken >= 1_000_000_000_000
            ? symToken
            : undefined));
    if (
      asOfMs !== undefined &&
      (now - asOfMs > policy.frozenQuoteBlockMs || now - asOfMs >= storedPolicy.frozenQuoteBlockMs)
    ) {
      return { changed: false, fireObservedPx: null };
    }

    // Prevent concurrent refreshAll + fast tick from double-counting the exact same quote
    const prevEval = this.lastEvalPriceMap.get(trigger.id);
    if (
      prevEval &&
      prevEval.price === observedPx &&
      ((symToken !== undefined && prevEval.token === symToken) ||
        (symToken === undefined && prevEval.tsMs === now))
    ) {
      return { changed: false, fireObservedPx: null };
    }
    this.lastEvalPriceMap.set(trigger.id, { price: observedPx, tsMs: now, token: symToken });

    // Check LIVE mode, agenticAllowed, and position tradability BEFORE ratcheting trailing stops
    // or incrementing consecutiveHits!
    const accountObj = this.getAccount?.(trigger.accountNumber) ?? null;
    const isReadOnlyOrNonTradable =
      policy.mode !== 'LIVE' ||
      storedPolicy.mode !== 'LIVE' ||
      (!isEntry && held !== null && !held.tradable) ||
      (accountObj !== null && !accountObj.agenticAllowed);
    if (isReadOnlyOrNonTradable) {
      if (
        trigger.consecutiveHits !== 0 ||
        trigger.lastObservedUnderlyingSubCents !== observedPx
      ) {
        this.ledger.updatePriceTrigger(trigger.id, {
          consecutiveHits: 0,
          lastObservedUnderlyingSubCents: observedPx,
          updatedAtMs: now,
        });
        return { changed: true, fireObservedPx: null };
      }
      return { changed: false, fireObservedPx: null };
    }

    // Trailing stop watermark ratchet on long shares
    let targetPx = trigger.targetUnderlyingSubCents;
    let changed = false;
    if (
      !isEntry &&
      trigger.condition === 'LTE' &&
      (trigger.trailOffsetSubCents != null || trigger.trailPercentBps != null)
    ) {
      const prevHigh = trigger.trailWatermarkSubCents ?? observedPx;
      if (observedPx > prevHigh) {
        const newStop =
          trigger.trailOffsetSubCents != null
            ? Math.max(1, observedPx - trigger.trailOffsetSubCents)
            : Math.max(1, Math.round(observedPx * (1 - (trigger.trailPercentBps ?? 500) / 10_000)));
        if (newStop > targetPx) {
          targetPx = newStop;
          this.ledger.updatePriceTrigger(trigger.id, {
            trailWatermarkSubCents: observedPx,
            targetUnderlyingSubCents: newStop,
            consecutiveHits: 0,
            lastObservedUnderlyingSubCents: observedPx,
            updatedAtMs: now,
          });
          trigger.trailWatermarkSubCents = observedPx;
          trigger.targetUnderlyingSubCents = newStop;
          trigger.consecutiveHits = 0;
          trigger.lastObservedUnderlyingSubCents = observedPx;
          changed = true;
        }
      }
    }

    const breached =
      (trigger.condition === 'GTE' && observedPx >= targetPx) ||
      (trigger.condition === 'LTE' && observedPx <= targetPx);
    if (!breached) {
      if (
        trigger.consecutiveHits !== 0 ||
        trigger.lastObservedUnderlyingSubCents !== observedPx
      ) {
        this.ledger.updatePriceTrigger(trigger.id, {
          consecutiveHits: 0,
          lastObservedUnderlyingSubCents: observedPx,
          updatedAtMs: now,
        });
        changed = true;
      }
      return { changed, fireObservedPx: null };
    }

    const nextHits = trigger.consecutiveHits + 1;
    if (nextHits < trigger.confirmTicks) {
      this.ledger.updatePriceTrigger(trigger.id, {
        consecutiveHits: nextHits,
        lastObservedUnderlyingSubCents: observedPx,
        updatedAtMs: now,
      });
      return { changed: true, fireObservedPx: null };
    }

    // Pause (do not fire/fail) when exitStyle === 'MKT' and Market Orders are disabled in Risk Policy
    if (trigger.exitStyle === 'MKT' && (!policy.allowMarketOrders || !storedPolicy.allowMarketOrders)) {
      if (!this.warnedMarketDisabledIds.has(trigger.id)) {
        this.warnedMarketDisabledIds.add(trigger.id);
        this.emitToast(
          'warning',
          `Trigger Paused · ${trigger.contractLabel}`,
          'MKT trigger met target, but Market Orders are disabled in Risk Policy. Trigger remains armed.',
        );
      }
      return { changed, fireObservedPx: null };
    }
    this.warnedMarketDisabledIds.delete(trigger.id);

    return { changed: true, fireObservedPx: observedPx };
  }

  private async executeEquityTrigger(
    trigger: PriceTrigger,
    observedPx: number,
    evalPolicy: RiskPolicy,
    extraCoalescedTriggers: readonly PriceTrigger[] = [],
  ): Promise<ReadonlySet<string>> {
    const claimedExtraIdSet = new Set<string>();
    if (!this.equityExecutionEngine) return claimedExtraIdSet;
    if (this.executingTriggerIds.has(trigger.id)) return claimedExtraIdSet;
    const lockedExtraIds: string[] = [];
    this.executingTriggerIds.add(trigger.id);
    for (const extra of extraCoalescedTriggers) {
      if (!this.executingTriggerIds.has(extra.id)) {
        this.executingTriggerIds.add(extra.id);
        lockedExtraIds.push(extra.id);
      }
    }

    const isEntry = trigger.triggerRole === 'ENTRY_BUY' || trigger.triggerRole === 'ENTRY_SELL';
    const retryAttempt = !isEntry ? this.getNotFoundExpiredRetryCount(trigger.id) : 0;
    const refId = buildTriggerRefId(trigger.id, retryAttempt);
    const sym = trigger.underlyingSymbol.trim().toUpperCase();
    let armedSiblingIds: string[] = [];
    const claimedExtraTriggers: PriceTrigger[] = [];
    let claimed = false;

    const finalizeAllClaimedTriggers = (
      updates: {
        status?: PriceTrigger['status'];
        consecutiveHits?: number;
        firedOrderId?: string | null;
        firedRefId?: string | null;
        statusReason?: string | null;
        updatedAtMs: number;
      },
      clearEvalState = false,
    ) => {
      for (const t of [trigger, ...claimedExtraTriggers]) {
        const latest = this.ledger.findPriceTriggerById(t.id);
        if (latest?.status === 'CANCELLED') {
          if (clearEvalState) {
            this.lastEvalPriceMap.delete(t.id);
            this.warnedMarketDisabledIds.delete(t.id);
            this.warnedFractionalExtendedIds.delete(t.id);
            this.warnedTransientRearmByTrigger.delete(t.id);
            this.notFoundExpiredRetryCount.delete(t.id);
          }
          continue;
        }
        this.ledger.updatePriceTrigger(t.id, updates);
        if (clearEvalState) {
          this.notFoundExpiredRetryCount.delete(t.id);
        }
        if (clearEvalState) {
          this.lastEvalPriceMap.delete(t.id);
          this.warnedMarketDisabledIds.delete(t.id);
          this.warnedFractionalExtendedIds.delete(t.id);
          this.warnedTransientRearmByTrigger.delete(t.id);
        }
      }
    };

    try {
      const now = this.clock.now();
      const freshTrigger = this.ledger.findPriceTriggerById(trigger.id);
      if (freshTrigger?.status !== 'ARMED') {
        this.lastEvalPriceMap.delete(trigger.id);
        this.warnedMarketDisabledIds.delete(trigger.id);
        this.warnedTransientRearmByTrigger.delete(trigger.id);
        return claimedExtraIdSet;
      }
      if (freshTrigger.targetUnderlyingSubCents !== trigger.targetUnderlyingSubCents) {
        return claimedExtraIdSet;
      }

      const storedPolicy = this.ledger.getRiskPolicy();
      const acctObj = this.getAccount?.(trigger.accountNumber) ?? null;
      if (
        evalPolicy.mode !== 'LIVE' ||
        storedPolicy.mode !== 'LIVE' ||
        (acctObj !== null && !acctObj.agenticAllowed)
      ) {
        return claimedExtraIdSet;
      }

      if (
        trigger.exitStyle === 'MKT' &&
        (!evalPolicy.allowMarketOrders || !storedPolicy.allowMarketOrders)
      ) {
        if (!this.warnedMarketDisabledIds.has(trigger.id)) {
          this.warnedMarketDisabledIds.add(trigger.id);
          this.emitToast(
            'warning',
            `Trigger Paused · ${trigger.contractLabel}`,
            'MKT trigger skipped because Market Orders are disabled in Risk Policy.',
          );
        }
        return claimedExtraIdSet;
      }

      let eqPos: EquityPosition | null = null;
      if (!isEntry) {
        const eqList = this.getEquityPositions?.(trigger.accountNumber);
        if (eqList === null) return claimedExtraIdSet;
        eqPos =
          eqList?.find(
            (p) => p.symbol.trim().toUpperCase() === sym && p.accountNumber === trigger.accountNumber,
          ) ?? null;
        if (!eqPos || eqPos.quantity <= 0) {
          this.ledger.runImmediateTransaction(() => {
            const cur = this.ledger.findPriceTriggerById(trigger.id);
            if (cur?.status !== 'ARMED') return;
            this.ledger.updatePriceTrigger(trigger.id, {
              status: 'CANCELLED_FLAT',
              statusReason: 'Share position already closed',
              updatedAtMs: now,
            });
          });
          this.lastEvalPriceMap.delete(trigger.id);
          this.warnedMarketDisabledIds.delete(trigger.id);
          this.warnedTransientRearmByTrigger.delete(trigger.id);
          return claimedExtraIdSet;
        }
        if (!eqPos.tradable) {
          return claimedExtraIdSet;
        }
      }

      const eqSession = getEquityMarketSessionStatus(now);
      const marketHours = this.ignoreMarketClosed
        ? 'regular_hours'
        : eqSession.is24HourSession
          ? 'all_day_hours'
          : eqSession.isExtendedHours
            ? 'extended_hours'
            : 'regular_hours';
      const isOutsideRth = !this.ignoreMarketClosed && !eqSession.isRegularHours;

      const singleExitQty = (t: PriceTrigger, posQty: number): number =>
        t.quantity != null && t.quantity > 0
          ? Math.min(t.quantity, posQty)
          : Number(((posQty * t.exitPercent) / 100).toFixed(6));

      const lockedExtraIdSet = new Set(lockedExtraIds);
      const eligiblePreClaimExtras: PriceTrigger[] = [];
      if (!isEntry && eqPos) {
        for (const extra of extraCoalescedTriggers) {
          if (!lockedExtraIdSet.has(extra.id)) continue;
          const freshExtra = this.ledger.findPriceTriggerById(extra.id);
          if (
            freshExtra &&
            freshExtra.status === 'ARMED' &&
            freshExtra.targetUnderlyingSubCents === extra.targetUnderlyingSubCents &&
            freshExtra.triggerRole === 'EXIT'
          ) {
            eligiblePreClaimExtras.push(freshExtra);
          }
        }
      }

      // Compute effective quantity from freshly loaded trigger row(s) (captures any concurrent auto-trim)
      // BEFORE claiming: outside RTH, floor fractional shares to whole shares and pause if < 1.
      let preResolvedTargetQty: number;
      if (!isEntry && eqPos) {
        const rawCombinedQty = Number(
          Math.min(
            eqPos.quantity,
            [freshTrigger, ...eligiblePreClaimExtras].reduce(
              (sum, t) => sum + singleExitQty(t, eqPos.quantity),
              0,
            ),
          ).toFixed(6),
        );
        preResolvedTargetQty =
          isOutsideRth && Math.abs(rawCombinedQty - Math.round(rawCombinedQty)) > 1e-6
            ? Math.floor(rawCombinedQty)
            : rawCombinedQty;
      } else {
        const rawEntryQty = freshTrigger.quantity ?? 1;
        preResolvedTargetQty =
          isOutsideRth && Math.abs(rawEntryQty - Math.round(rawEntryQty)) > 1e-6
            ? Math.floor(rawEntryQty)
            : rawEntryQty;
      }
      if (isOutsideRth && preResolvedTargetQty < 1) {
        if (!this.warnedFractionalExtendedIds.has(trigger.id)) {
          this.warnedFractionalExtendedIds.add(trigger.id);
          this.emitToast(
            'warning',
            `Equity Trigger Paused · ${sym}`,
            `Fractional share quantity (< 1 whole share) cannot execute outside Regular Market Hours. Trigger remains armed.`,
          );
        }
        return claimedExtraIdSet;
      }
      this.warnedFractionalExtendedIds.delete(trigger.id);

      // Atomic single-fire SQLite lock + coalesced batch claim + OCO sibling cancellation + shared firedRefId
      // persistence in ONE BEGIN IMMEDIATE transaction BEFORE order submission!
      const claimExtras = !isEntry
        ? extraCoalescedTriggers
            .filter((extra) => lockedExtraIdSet.has(extra.id))
            .map((extra) => ({
              id: extra.id,
              ocoGroupId: extra.ocoGroupId,
              expectedTargetSubCents: extra.targetUnderlyingSubCents,
            }))
        : [];
      const batchClaim = this.ledger.tryFirePriceTriggerBatchWithSiblings(
        { id: trigger.id, ocoGroupId: trigger.ocoGroupId },
        claimExtras,
        observedPx,
        refId,
        now,
      );
      if (!batchClaim) return claimedExtraIdSet;
      const activeEqTrigger = batchClaim.primary;
      armedSiblingIds = [...batchClaim.cancelledSiblingIds];
      claimed = true;
      for (const extraRow of batchClaim.extras) {
        claimedExtraTriggers.push(extraRow);
        claimedExtraIdSet.add(extraRow.id);
      }

      const anyStillTriggered = [trigger, ...claimedExtraTriggers].some(
        (t) => this.ledger.findPriceTriggerById(t.id)?.status === 'TRIGGERED',
      );
      if (!anyStillTriggered) {
        return claimedExtraIdSet;
      }

      let submittedOrder: LocalOrderRecord;
      if (!isEntry && eqPos) {
        const allClaimed = [activeEqTrigger, ...claimedExtraTriggers];
        const rawCombinedQty = Number(
          Math.min(
            eqPos.quantity,
            allClaimed.reduce((sum, t) => sum + singleExitQty(t, eqPos.quantity), 0),
          ).toFixed(6),
        );
        const targetQty =
          isOutsideRth && Math.abs(rawCombinedQty - Math.round(rawCombinedQty)) > 1e-6
            ? Math.floor(rawCombinedQty)
            : rawCombinedQty;
        if (targetQty <= 0) {
          finalizeAllClaimedTriggers({
            status: 'ARMED',
            consecutiveHits: 0,
            firedRefId: null,
            statusReason:
              'Re-armed: fractional share quantity (< 1 whole share) cannot execute outside Regular Market Hours',
            updatedAtMs: this.clock.now(),
          });
          this.restoreCancelledOcoSiblings(armedSiblingIds, this.clock.now());
          return claimedExtraIdSet;
        }
        const wantsFullExit =
          targetQty >= eqPos.quantity - 1e-6 ||
          allClaimed.some((t) => t.exitPercent === 100 && t.quantity == null);
        const liveEquityOrders = this.getEquityOrders(activeEqTrigger.accountNumber);
        const eqSellRefPx =
          eqPos.bidSubCents && eqPos.bidSubCents > 0 ? eqPos.bidSubCents : eqPos.lastPriceSubCents;
        const openBrokerSells = sumOpenWorkingEquitySellQty(
          liveEquityOrders,
          sym,
          undefined,
          activeEqTrigger.accountNumber,
          eqSellRefPx,
        );
        const collateralHeld = Math.max(0, eqPos.collateralHeldQty ?? 0);
        const effectiveWorkingSells = Math.max(
          Math.max(0, eqPos.workingCloseQty ?? 0),
          openBrokerSells,
        );
        const computedAvailableQty = Number(
          Math.max(0, eqPos.quantity - collateralHeld - effectiveWorkingSells).toFixed(6),
        );
        const availableQty =
          eqPos.availableQty !== undefined
            ? Number(Math.max(0, Math.min(eqPos.availableQty, computedAvailableQty)).toFixed(6))
            : computedAvailableQty;
        const needsFlatten =
          activeEqTrigger.exitStyle === 'FLATTEN' || targetQty > availableQty + 1e-6;
        const runEquityFlatten = async (): Promise<LocalOrderRecord> => {
          const flatRes = await this.equityExecutionEngine!.flattenEquityPosition({
            refId,
            accountNumber: activeEqTrigger.accountNumber,
            symbol: sym,
            aggressionTicks: 1,
            maxQuantity: wantsFullExit && !isOutsideRth ? undefined : targetQty,
            marketHours,
          });
          return flatRes.order;
        };
        if (needsFlatten) {
          submittedOrder = await runEquityFlatten();
        } else {
          const useMarket =
            trigger.exitStyle === 'MKT' && (this.ignoreMarketClosed || eqSession.isRegularHours);
          try {
            const submitRes = await this.equityExecutionEngine.submitEquityOrder({
              refId,
              intent: {
                accountNumber: trigger.accountNumber,
                symbol: sym,
                side: 'sell',
                orderType: useMarket ? 'market' : 'smart_chase',
                quantity: targetQty,
                limitPriceSubCents: 0,
                timeInForce: 'gfd',
                marketHours,
                skipBrokerReview: true,
                ackWideSpread: true,
                ackCollarOverride: true,
              },
            });
            submittedOrder = submitRes.order;
          } catch (submitErr) {
            if (!isOnlyGuardBlockCode(submitErr, EQUITY_EXCEEDS_AVAILABLE_CODES)) {
              throw submitErr;
            }
            const stillTriggeredBeforeFallback = [trigger, ...claimedExtraTriggers].some(
              (t) => this.ledger.findPriceTriggerById(t.id)?.status === 'TRIGGERED',
            );
            if (!stillTriggeredBeforeFallback) {
              return claimedExtraIdSet;
            }
            submittedOrder = await runEquityFlatten();
          }
        }
      } else {
        const submitRes = await this.equityExecutionEngine.submitEquityOrder({
          refId,
          intent: {
            accountNumber: trigger.accountNumber,
            symbol: sym,
            side: trigger.triggerRole === 'ENTRY_SELL' ? 'sell' : 'buy',
            orderType:
              trigger.exitStyle === 'MKT' && (this.ignoreMarketClosed || eqSession.isRegularHours)
                ? 'market'
                : 'smart_chase',
            quantity: preResolvedTargetQty,
            limitPriceSubCents: 0,
            timeInForce: 'gfd',
            marketHours,
            skipBrokerReview: true,
            ackWideSpread: false,
            ackCollarOverride: false,
          },
        });
        submittedOrder = submitRes.order;
      }

      const anyNotCancelled = [trigger, ...claimedExtraTriggers].some(
        (t) => this.ledger.findPriceTriggerById(t.id)?.status !== 'CANCELLED',
      );
      if (!anyNotCancelled) {
        for (const t of [trigger, ...claimedExtraTriggers]) {
          this.lastEvalPriceMap.delete(t.id);
          this.warnedMarketDisabledIds.delete(t.id);
          this.warnedTransientRearmByTrigger.delete(t.id);
        }
        return claimedExtraIdSet;
      }

      const doneNow = this.clock.now();
      const orderState = submittedOrder.state;
      const isPendingResolution = CONTRACT_LOCKING_STATES.has(orderState);
      const isDeterministicFail =
        orderState === 'REJECTED' ||
        orderState === 'GUARD_REJECTED' ||
        orderState === 'NOT_FOUND_EXPIRED' ||
        (orderState === 'CANCELLED' && (submittedOrder.filledQuantity ?? 0) === 0);

      if (isPendingResolution) {
        finalizeAllClaimedTriggers({
          firedOrderId: submittedOrder.id,
          statusReason: `Equity order ${orderState} — awaiting broker reconciliation`,
          updatedAtMs: doneNow,
        });
        this.emitToast(
          orderState === 'NEEDS_MANUAL_INTERVENTION' ? 'error' : 'warning',
          `Equity Trigger ${orderState === 'NEEDS_MANUAL_INTERVENTION' ? 'Needs Manual Review' : 'Reconciling'} · ${sym}`,
          `Order is ${orderState}; trigger will finalize once broker reconciliation resolves.`,
        );
        return claimedExtraIdSet;
      }

      if (orderState === 'NOT_FOUND_EXPIRED' && !isEntry) {
        const nextRetry = retryAttempt + 1;
        if (nextRetry <= MAX_NOT_FOUND_EXPIRED_RETRIES) {
          for (const t of [trigger, ...claimedExtraTriggers]) {
            this.notFoundExpiredRetryCount.set(t.id, nextRetry);
          }
          finalizeAllClaimedTriggers({
            status: 'ARMED',
            consecutiveHits: 0,
            firedOrderId: null,
            firedRefId: null,
            statusReason: `Re-armed after NOT_FOUND_EXPIRED (retry ${nextRetry}/${MAX_NOT_FOUND_EXPIRED_RETRIES}) — order not found at broker`,
            updatedAtMs: doneNow,
          });
          this.restoreCancelledOcoSiblings(armedSiblingIds, doneNow);
          this.emitToast(
            'warning',
            `Equity Trigger Re-Armed · ${sym}`,
            `Order not found at broker (NOT_FOUND_EXPIRED) — re-armed retry ${nextRetry}/${MAX_NOT_FOUND_EXPIRED_RETRIES}.`,
          );
          return claimedExtraIdSet;
        }
      }

      if (isDeterministicFail) {
        const reason = submittedOrder.rejectReason ?? `Equity order ${orderState}`;
        finalizeAllClaimedTriggers(
          {
            status: 'FAILED',
            firedOrderId: submittedOrder.id,
            statusReason: reason,
            updatedAtMs: doneNow,
          },
          true,
        );
        this.restoreCancelledOcoSiblings(armedSiblingIds, doneNow);
        this.emitToast('error', `Equity Trigger Rejected · ${sym}`, reason);
        return claimedExtraIdSet;
      }

      finalizeAllClaimedTriggers(
        {
          status: 'EXECUTED',
          firedOrderId: submittedOrder.id,
          statusReason:
            claimedExtraTriggers.length > 0
              ? `Executed ${sym} coalesced exit (${1 + claimedExtraTriggers.length} triggers) @ ${fmtDollars(observedPx)}`
              : `Executed ${sym} trigger @ ${fmtDollars(observedPx)}`,
          updatedAtMs: doneNow,
        },
        true,
      );
      this.emitToast(
        'success',
        `Equity Trigger Executed · ${sym}`,
        claimedExtraTriggers.length > 0
          ? `Observed ${fmtDollars(observedPx)} — coalesced ${1 + claimedExtraTriggers.length} exit triggers into one order`
          : `Observed ${fmtDollars(observedPx)} — order routed`,
      );
      this.warnedTransientRearmByTrigger.delete(trigger.id);
      for (const extra of claimedExtraTriggers) {
        this.warnedTransientRearmByTrigger.delete(extra.id);
      }
      return claimedExtraIdSet;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errNow = this.clock.now();
      if (claimed) {
        const anyNotCancelled = [trigger, ...claimedExtraTriggers].some(
          (t) => this.ledger.findPriceTriggerById(t.id)?.status !== 'CANCELLED',
        );
        if (!anyNotCancelled) {
          return claimedExtraIdSet;
        }
        const existingOrder = this.ledger.findOrderByRefId(refId);
        const existingDeterministicallyFailed =
          !existingOrder ||
          existingOrder.state === 'REJECTED' ||
          existingOrder.state === 'GUARD_REJECTED' ||
          existingOrder.state === 'NOT_FOUND_EXPIRED' ||
          (existingOrder.state === 'CANCELLED' && existingOrder.filledQuantity === 0);

        if (!existingDeterministicallyFailed && existingOrder) {
          // Order exists in CONTRACT_LOCKING_STATES or active/filled state — keep TRIGGERED
          // with firedOrderId linked and NEVER restore cancelled OCO siblings!
          finalizeAllClaimedTriggers({
            firedOrderId: existingOrder.id,
            statusReason: `Equity order ${existingOrder.state} — awaiting reconciliation (${msg})`,
            updatedAtMs: errNow,
          });
          this.emitToast(
            'warning',
            `Equity Trigger Reconciling · ${sym}`,
            `Order ${existingOrder.state}; OCO siblings stay cancelled while reconciling.`,
          );
          return claimedExtraIdSet;
        }

        if (existingOrder?.state === 'NOT_FOUND_EXPIRED' && !isEntry) {
          const nextRetry = retryAttempt + 1;
          if (nextRetry <= MAX_NOT_FOUND_EXPIRED_RETRIES) {
            for (const t of [trigger, ...claimedExtraTriggers]) {
              this.notFoundExpiredRetryCount.set(t.id, nextRetry);
            }
            finalizeAllClaimedTriggers({
              status: 'ARMED',
              consecutiveHits: 0,
              firedOrderId: null,
              firedRefId: null,
              statusReason: `Re-armed after NOT_FOUND_EXPIRED (retry ${nextRetry}/${MAX_NOT_FOUND_EXPIRED_RETRIES}): ${msg}`,
              updatedAtMs: errNow,
            });
            this.restoreCancelledOcoSiblings(armedSiblingIds, errNow);
            this.emitToast(
              'warning',
              `Equity Trigger Re-Armed · ${sym}`,
              `Order not found at broker (NOT_FOUND_EXPIRED) — re-armed retry ${nextRetry}/${MAX_NOT_FOUND_EXPIRED_RETRIES}.`,
            );
            return claimedExtraIdSet;
          }
        }

        const transientExecCodes = new Set([
          'CONTRACT_LOCKED',
          'FLATTEN_IN_PROGRESS',
          'QUOTE_UNAVAILABLE',
          'QUOTE_STALE',
          'QUOTE_FROZEN',
          'CROSSED_QUOTE',
          'EQUITY_MARKET_CLOSED',
          'EXTENDED_HOURS_LIMIT_ONLY',
          'FRACTIONAL_EXTENDED_HOURS_BLOCKED',
          'TRANSPORT_NOT_READY',
          'RATE_LIMITED',
          'STARTUP_RECONCILING',
        ]);
        const transientGuardCodes = new Set([
          'CONTRACT_LOCKED',
          'QUOTE_UNAVAILABLE',
          'QUOTE_STALE',
          'QUOTE_FROZEN',
          'CROSSED_QUOTE',
          'EQUITY_MARKET_CLOSED',
          'EXTENDED_HOURS_LIMIT_ONLY',
          'FRACTIONAL_EXTENDED_HOURS_BLOCKED',
          'TRANSPORT_NOT_READY',
        ]);
        const isTransientExecError =
          err instanceof ExecutionError && transientExecCodes.has(err.code);
        const blockingGuardChecks =
          err instanceof GuardRejectedError
            ? err.evaluation.checks.filter((c) => c.severity === 'BLOCK' || !c.allowed)
            : [];
        const isTransientGuardError =
          blockingGuardChecks.length > 0 &&
          blockingGuardChecks.every((c) => transientGuardCodes.has(c.code));
        const isTransientInfraError = isTransientTransportOrAuthError(err);
        if (!existingOrder && (isTransientExecError || isTransientGuardError || isTransientInfraError)) {
          finalizeAllClaimedTriggers({
            status: 'ARMED',
            consecutiveHits: 0,
            firedRefId: null,
            statusReason: `Re-armed after pre-submit error: ${msg}`,
            updatedAtMs: errNow,
          });
          this.restoreCancelledOcoSiblings(armedSiblingIds, errNow);
          const rearmKey = getTransientRearmKey(err, blockingGuardChecks);
          const claimedTriggers = [trigger, ...claimedExtraTriggers];
          const shouldToast = claimedTriggers.some(
            (t) => this.warnedTransientRearmByTrigger.get(t.id) !== rearmKey,
          );
          for (const t of claimedTriggers) {
            this.warnedTransientRearmByTrigger.set(t.id, rearmKey);
          }
          if (shouldToast) {
            this.emitToast(
              'warning',
              `Equity Trigger Re-Armed · ${sym}`,
              `${msg} — trigger and OCO bracket remain armed.`,
            );
          }
          return claimedExtraIdSet;
        }

        finalizeAllClaimedTriggers(
          {
            status: 'FAILED',
            firedOrderId: existingOrder?.id ?? null,
            statusReason: msg,
            updatedAtMs: errNow,
          },
          true,
        );
        this.warnedTransientRearmByTrigger.delete(trigger.id);
        for (const extra of claimedExtraTriggers) {
          this.warnedTransientRearmByTrigger.delete(extra.id);
        }
        this.restoreCancelledOcoSiblings(armedSiblingIds, errNow);
      }
      this.emitToast('error', `Equity Trigger Failed · ${sym}`, msg);
      return claimedExtraIdSet;
    } finally {
      this.executingTriggerIds.delete(trigger.id);
      for (const extraId of lockedExtraIds) {
        this.executingTriggerIds.delete(extraId);
      }
      this.onTriggersChanged?.();
    }
  }

  private resolveFreshPosition(
    trigger: PriceTrigger,
    fallbackPos: OptionPosition | null,
  ): { state: 'loaded'; position: OptionPosition | null } | { state: 'unloaded' } {
    const triggerOptLower = trigger.optionId.trim().toLowerCase();
    if (this.getPositions) {
      const liveList = this.getPositions(trigger.accountNumber);
      if (liveList === null) {
        return { state: 'unloaded' };
      }
      const found =
        liveList.find(
          (p) =>
            p.accountNumber === trigger.accountNumber &&
            p.optionId.trim().toLowerCase() === triggerOptLower,
        ) ?? null;
      return { state: 'loaded', position: found };
    }
    if (typeof this.executionEngine.getOptionPositions === 'function') {
      const liveList = this.executionEngine.getOptionPositions(trigger.accountNumber);
      const found =
        liveList.find(
          (p) =>
            p.accountNumber === trigger.accountNumber &&
            p.optionId.trim().toLowerCase() === triggerOptLower,
        ) ?? null;
      return { state: 'loaded', position: found };
    }
    return { state: 'loaded', position: fallbackPos };
  }

  private restoreCancelledOcoSiblings(siblingIds: readonly string[], nowMs: number): void {
    if (siblingIds.length === 0) return;
    this.ledger.runImmediateTransaction(() => {
      for (const sibId of siblingIds) {
        const sib = this.ledger.findPriceTriggerById(sibId);
        if (sib && sib.status === 'CANCELLED_OCO') {
          this.ledger.updatePriceTrigger(sibId, {
            status: 'ARMED',
            consecutiveHits: 0,
            statusReason: null,
            updatedAtMs: nowMs,
          });
        }
      }
    });
  }

  private async executeTriggeredExit(
    trigger: PriceTrigger,
    fallbackPos: OptionPosition,
    observedPx: number,
    evalPolicy: RiskPolicy,
    extraCoalescedTriggers: readonly PriceTrigger[] = [],
  ): Promise<ReadonlySet<string>> {
    const claimedExtraIdSet = new Set<string>();
    if (this.executingTriggerIds.has(trigger.id)) return claimedExtraIdSet;
    const lockedExtraIds: string[] = [];
    this.executingTriggerIds.add(trigger.id);
    for (const extra of extraCoalescedTriggers) {
      if (!this.executingTriggerIds.has(extra.id)) {
        this.executingTriggerIds.add(extra.id);
        lockedExtraIds.push(extra.id);
      }
    }

    const retryAttempt = this.getNotFoundExpiredRetryCount(trigger.id);
    const refId = buildTriggerRefId(trigger.id, retryAttempt);
    let armedSiblingIds: string[] = [];
    const claimedExtraTriggers: PriceTrigger[] = [];
    let claimedTrigger = false;

    const finalizeAllClaimedTriggers = (
      updates: {
        status?: PriceTrigger['status'];
        consecutiveHits?: number;
        firedOrderId?: string | null;
        firedRefId?: string | null;
        statusReason?: string | null;
        updatedAtMs: number;
      },
      clearEvalState = false,
    ) => {
      for (const t of [trigger, ...claimedExtraTriggers]) {
        const latest = this.ledger.findPriceTriggerById(t.id);
        if (latest?.status === 'CANCELLED') {
          if (clearEvalState) {
            this.lastEvalPriceMap.delete(t.id);
            this.warnedMarketDisabledIds.delete(t.id);
            this.notFoundExpiredRetryCount.delete(t.id);
          }
          continue;
        }
        this.ledger.updatePriceTrigger(t.id, updates);
        if (clearEvalState) {
          this.lastEvalPriceMap.delete(t.id);
          this.notFoundExpiredRetryCount.delete(t.id);
          this.warnedMarketDisabledIds.delete(t.id);
        }
      }
    };

    try {
      const now = this.clock.now();

      // Re-check live trigger status and target price before flat-check so we NEVER overwrite
      // CANCELLED_OCO/CANCELLED or fire against a stale pre-PATCH target!
      const freshTrigger = this.ledger.findPriceTriggerById(trigger.id);
      if (freshTrigger?.status !== 'ARMED') {
        this.lastEvalPriceMap.delete(trigger.id);
        this.warnedMarketDisabledIds.delete(trigger.id);
        this.warnedTransientRearmByTrigger.delete(trigger.id);
        return claimedExtraIdSet;
      }
      if (freshTrigger.targetUnderlyingSubCents !== trigger.targetUnderlyingSubCents) {
        return claimedExtraIdSet;
      }

      // Re-read fresh account-scoped position BEFORE calling tryFirePriceTrigger!
      // If positions for trigger.accountNumber are not loaded (null), skip without firing or cancelling flat.
      const resolved = this.resolveFreshPosition(trigger, fallbackPos);
      if (resolved.state === 'unloaded') {
        return claimedExtraIdSet;
      }
      const pos = resolved.position;
      if (!pos || pos.quantity <= 0 || pos.positionType !== trigger.positionType) {
        this.ledger.runImmediateTransaction(() => {
          const cur = this.ledger.findPriceTriggerById(trigger.id);
          if (cur?.status !== 'ARMED') return;
          this.ledger.updatePriceTrigger(trigger.id, {
            status: 'CANCELLED_FLAT',
            statusReason: 'Position already closed before queued trigger fired',
            updatedAtMs: now,
          });
        });
        this.lastEvalPriceMap.delete(trigger.id);
        this.warnedMarketDisabledIds.delete(trigger.id);
        return claimedExtraIdSet;
      }

      // Guard against expired contract right before claiming trigger
      const posDte = computeDte(pos.expirationDate, now);
      if (posDte < 0) {
        this.ledger.runImmediateTransaction(() => {
          const cur = this.ledger.findPriceTriggerById(trigger.id);
          if (cur?.status !== 'ARMED') return;
          this.ledger.updatePriceTrigger(trigger.id, {
            status: 'FAILED',
            statusReason: `Option contract expired (${pos.expirationDate}, DTE=${posDte})`,
            updatedAtMs: now,
          });
        });
        this.lastEvalPriceMap.delete(trigger.id);
        this.warnedMarketDisabledIds.delete(trigger.id);
        return claimedExtraIdSet;
      }

      // Re-check policy & tradability right before claiming trigger so we never burn OCO if policy changed
      const storedPolicy = this.ledger.getRiskPolicy();
      const accountObj = this.getAccount?.(trigger.accountNumber) ?? null;
      if (
        evalPolicy.mode !== 'LIVE' ||
        storedPolicy.mode !== 'LIVE' ||
        !pos.tradable ||
        (accountObj !== null && !accountObj.agenticAllowed)
      ) {
        return claimedExtraIdSet;
      }
      if (trigger.exitStyle === 'MKT' && (!evalPolicy.allowMarketOrders || !storedPolicy.allowMarketOrders)) {
        if (!this.warnedMarketDisabledIds.has(trigger.id)) {
          this.warnedMarketDisabledIds.add(trigger.id);
          this.emitToast(
            'warning',
            `Trigger Paused · ${trigger.contractLabel}`,
            'MKT exit skipped because Market Orders are disabled in Risk Policy.',
          );
        }
        return claimedExtraIdSet;
      }

      // Atomic single-fire SQLite lock + coalesced batch claim + OCO sibling cancellation + shared firedRefId
      // persistence in ONE BEGIN IMMEDIATE transaction BEFORE order submission!
      const lockedExtraIdSet = new Set(lockedExtraIds);
      const claimExtras = extraCoalescedTriggers
        .filter((extra) => lockedExtraIdSet.has(extra.id))
        .map((extra) => ({
          id: extra.id,
          ocoGroupId: extra.ocoGroupId,
          expectedTargetSubCents: extra.targetUnderlyingSubCents,
        }));
      const batchClaim = this.ledger.tryFirePriceTriggerBatchWithSiblings(
        { id: trigger.id, ocoGroupId: trigger.ocoGroupId },
        claimExtras,
        observedPx,
        refId,
        now,
      );
      if (!batchClaim) {
        return claimedExtraIdSet; // Already fired or cancelled by OCO sibling
      }
      const activeTrigger = batchClaim.primary;
      armedSiblingIds = [...batchClaim.cancelledSiblingIds];
      claimedTrigger = true;
      for (const extraRow of batchClaim.extras) {
        claimedExtraTriggers.push(extraRow);
        claimedExtraIdSet.add(extraRow.id);
      }

      const symOp = activeTrigger.condition === 'GTE' ? '≥' : '≤';
      const triggerTargetLabel =
        activeTrigger.priceBasis === 'OPTION_MARK'
          ? activeTrigger.contractLabel
          : activeTrigger.underlyingSymbol;
      const correlationId = randomUUID();
      const singleTriggerQty = (t: PriceTrigger) =>
        t.quantity != null && t.quantity > 0
          ? Math.min(t.quantity, pos.quantity)
          : Math.max(1, Math.round((pos.quantity * t.exitPercent) / 100));
      const combinedRequestedQty = [activeTrigger, ...claimedExtraTriggers].reduce(
        (sum, t) => sum + singleTriggerQty(t),
        0,
      );
      const desiredQty = Math.min(combinedRequestedQty, pos.quantity);

      this.ledger.appendAuditEvent({
        tsMs: now,
        eventType: 'TRIGGER_FIRED',
        correlationId,
        refId: null,
        orderId: null,
        payload: {
          triggerId: activeTrigger.id,
          ...(claimedExtraTriggers.length > 0
            ? { coalescedTriggerIds: claimedExtraTriggers.map((t) => t.id) }
            : {}),
          ocoGroupId: activeTrigger.ocoGroupId,
          underlyingSymbol: activeTrigger.underlyingSymbol,
          priceBasis: activeTrigger.priceBasis,
          triggerRole: activeTrigger.triggerRole,
          quantity: desiredQty,
          observedUnderlyingSubCents: observedPx,
          targetUnderlyingSubCents: activeTrigger.targetUnderlyingSubCents,
          condition: activeTrigger.condition,
          exitPercent: activeTrigger.exitPercent,
          exitStyle: activeTrigger.exitStyle,
        },
      });

      this.emitToast(
        'warning',
        `⚡ TRIGGER FIRED: ${triggerTargetLabel} ${symOp} ${fmtDollars(activeTrigger.targetUnderlyingSubCents)}`,
        `Observed ${fmtDollars(observedPx)} — executing ${
          claimedExtraTriggers.length > 0
            ? `${desiredQty}x (${1 + claimedExtraTriggers.length} coalesced triggers)`
            : activeTrigger.quantity
              ? `${desiredQty}x`
              : `${activeTrigger.exitPercent}%`
        } ${activeTrigger.exitStyle} exit on ${activeTrigger.contractLabel}`,
      );

      const liveOptQuote = this.getQuote?.(pos.optionId) ?? null;
      const wantsFullExit =
        desiredQty >= pos.quantity ||
        [activeTrigger, ...claimedExtraTriggers].some((t) => t.quantity == null && t.exitPercent === 100);
      // On enriched GTH overnightMarkOnly quotes (bid=0, ask=0, mark>0), smart_chase is blocked by
      // SMART_CHASE_NO_VALID_QUOTE — route via flattenPosition's mark-anchored regular_curb_hours limit
      // so overnight stop-loss/take-profit exits execute cleanly instead of spinning in a re-arm loop.
      const needsOvernightMarkFlatten =
        trigger.exitStyle === 'SMART' &&
        Boolean(liveOptQuote?.overnightMarkOnly) &&
        !liveOptQuote?.overnightStaleRth &&
        (pos.positionType === 'long'
          ? (liveOptQuote?.bidSubCents ?? 0) <= 0
          : (liveOptQuote?.askSubCents ?? 0) <= 0);
      const liveBrokerOrders = this.getBrokerOrders(pos.accountNumber);
      const effectiveAvailableQty = computeAvailableCloseQty(
        pos,
        pos.positionType,
        liveBrokerOrders,
      );
      const needsFlatten =
        trigger.exitStyle === 'FLATTEN' ||
        desiredQty > effectiveAvailableQty ||
        needsOvernightMarkFlatten;

      const executeOptionFlattenAndFinalize = async (): Promise<ReadonlySet<string>> => {
        const flatRes = await this.executionEngine.flattenPosition({
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          aggressionTicks: 1,
          maxQuantity: wantsFullExit ? undefined : desiredQty,
          refId,
        });
        const flatOrderState = flatRes.order?.state;
        const flatPendingResolution =
          flatOrderState !== undefined && CONTRACT_LOCKING_STATES.has(flatOrderState);
        const flatCancelledUnfilled =
          flatOrderState === 'CANCELLED' && (flatRes.order?.filledQuantity ?? 0) === 0;
        const flatRejected =
          flatOrderState === 'REJECTED' ||
          flatOrderState === 'NOT_FOUND_EXPIRED' ||
          flatCancelledUnfilled;
        const flatFailed = flatRes.haltedForManual || flatRejected;
        const doneNow = this.clock.now();
        if (flatPendingResolution && !flatRes.haltedForManual) {
          finalizeAllClaimedTriggers({
            firedOrderId: flatRes.order?.id ?? null,
            statusReason: `Flatten exit order ${flatOrderState} — awaiting broker reconciliation`,
            updatedAtMs: doneNow,
          });
          this.emitToast(
            flatOrderState === 'NEEDS_MANUAL_INTERVENTION' ? 'error' : 'warning',
            `Trigger Exit ${flatOrderState === 'NEEDS_MANUAL_INTERVENTION' ? 'Needs Manual Review' : 'Reconciling'} · ${trigger.contractLabel}`,
            `Flatten order is ${flatOrderState}; trigger will finalize once broker reconciliation resolves.`,
          );
          return claimedExtraIdSet;
        }
        if (flatOrderState === 'NOT_FOUND_EXPIRED' && !flatRes.haltedForManual) {
          const nextRetry = retryAttempt + 1;
          if (nextRetry <= MAX_NOT_FOUND_EXPIRED_RETRIES) {
            for (const t of [trigger, ...claimedExtraTriggers]) {
              this.notFoundExpiredRetryCount.set(t.id, nextRetry);
            }
            finalizeAllClaimedTriggers({
              status: 'ARMED',
              consecutiveHits: 0,
              firedOrderId: null,
              firedRefId: null,
              statusReason: `Re-armed after flatten NOT_FOUND_EXPIRED (retry ${nextRetry}/${MAX_NOT_FOUND_EXPIRED_RETRIES}) — order not found at broker`,
              updatedAtMs: doneNow,
            });
            this.restoreCancelledOcoSiblings(armedSiblingIds, doneNow);
            this.emitToast(
              'warning',
              `Trigger Re-Armed · ${trigger.contractLabel}`,
              `Flatten order not found at broker (NOT_FOUND_EXPIRED) — re-armed retry ${nextRetry}/${MAX_NOT_FOUND_EXPIRED_RETRIES}.`,
            );
            return claimedExtraIdSet;
          }
        }
        finalizeAllClaimedTriggers(
          {
            status: flatFailed ? 'FAILED' : 'EXECUTED',
            firedOrderId: flatRes.order?.id ?? null,
            statusReason: flatRejected
              ? (flatRes.order?.rejectReason ?? flatRes.reason ?? `Flatten order ${flatOrderState}`)
              : flatRes.haltedForManual
                ? (flatRes.reason ?? 'Flatten halted for manual verification')
                : flatRes.alreadyFlat
                  ? 'Already flat on trigger'
                  : `Flattened ${flatRes.qtyClosed}x at ${trigger.underlyingSymbol} ${fmtDollars(observedPx)}`,
            updatedAtMs: doneNow,
          },
          true,
        );
        if (flatFailed) {
          this.restoreCancelledOcoSiblings(armedSiblingIds, doneNow);
          if (flatRejected) {
            this.emitToast(
              'error',
              `Trigger Flatten Rejected · ${trigger.contractLabel}`,
              flatRes.order?.rejectReason ?? flatRes.reason ?? `Flatten order ${flatOrderState}`,
            );
          }
        }
        return claimedExtraIdSet;
      };

      if (needsFlatten) {
        return await executeOptionFlattenAndFinalize();
      }

      const qty = Math.min(desiredQty, effectiveAvailableQty);
      if (qty <= 0) {
        const failNow = this.clock.now();
        const reason = 'No available contracts to exit (all contracts locked in working orders)';
        finalizeAllClaimedTriggers(
          {
            status: 'FAILED',
            statusReason: reason,
            updatedAtMs: failNow,
          },
          true,
        );
        this.restoreCancelledOcoSiblings(armedSiblingIds, failNow);
        this.emitToast('error', `Trigger Exit Failed · ${trigger.contractLabel}`, reason);
        return claimedExtraIdSet;
      }

      const action: OptionAction = pos.positionType === 'short' ? 'BTC' : 'STC';
      const orderType = activeTrigger.exitStyle === 'MKT' ? 'market' : 'smart_chase';
      const isStopLoss = [activeTrigger, ...claimedExtraTriggers].some((t) =>
        isOptionStopLossTrigger(pos, t),
      );

      const limitPriceSubCents =
        liveOptQuote?.markSubCents ||
        liveOptQuote?.bidSubCents ||
        liveOptQuote?.askSubCents ||
        pos.markSubCents ||
        pos.bidSubCents ||
        pos.askSubCents ||
        100;

      // Re-verify at least one claimed trigger wasn't cancelled concurrently before submitting
      const anyStillTriggered = [trigger, ...claimedExtraTriggers].some(
        (t) => this.ledger.findPriceTriggerById(t.id)?.status === 'TRIGGERED',
      );
      if (!anyStillTriggered) {
        return claimedExtraIdSet;
      }

      let res;
      try {
        res = await this.executionEngine.submitOrder({
          refId,
          intent: {
            accountNumber: pos.accountNumber,
            optionId: pos.optionId,
            symbol: pos.symbol,
            strikeSubCents: pos.strikeSubCents,
            expirationDate: pos.expirationDate,
            optionType: pos.optionType,
            action,
            orderType,
            quantity: qty,
            limitPriceSubCents,
            timeInForce: 'gfd',
            marketHours: 'regular_hours',
            skipBrokerReview: true,
            ack0dte: true,
            ackWideSpread: action === 'STC' || action === 'BTC',
            ackCollarOverride: false,
            smartMaxSteps: isStopLoss ? 2 : 3,
            smartFallbackToMarket:
              isStopLoss &&
              orderType === 'smart_chase' &&
              Boolean(this.ledger.getRiskPolicy().allowMarketOrders),
            ...(isStopLoss ? { smartFastPace: true } : {}),
          },
        });
      } catch (submitErr) {
        if (!isOnlyGuardBlockCode(submitErr, OPTION_EXCEEDS_AVAILABLE_CODES)) {
          throw submitErr;
        }
        const stillTriggeredBeforeFallback = [trigger, ...claimedExtraTriggers].some(
          (t) => this.ledger.findPriceTriggerById(t.id)?.status === 'TRIGGERED',
        );
        if (!stillTriggeredBeforeFallback) {
          return claimedExtraIdSet;
        }
        return await executeOptionFlattenAndFinalize();
      }

      const orderPendingResolution =
        res.order.state !== undefined && CONTRACT_LOCKING_STATES.has(res.order.state);
      const orderCancelledUnfilled =
        res.order.state === 'CANCELLED' && (res.order.filledQuantity ?? 0) === 0;
      const orderRejected =
        res.order.state === 'REJECTED' ||
        res.order.state === 'NOT_FOUND_EXPIRED' ||
        orderCancelledUnfilled;
      const doneNow = this.clock.now();
      if (orderPendingResolution) {
        finalizeAllClaimedTriggers({
          firedOrderId: res.order.id,
          statusReason: `Exit order ${res.order.state} — awaiting broker reconciliation`,
          updatedAtMs: doneNow,
        });
        this.emitToast(
          res.order.state === 'NEEDS_MANUAL_INTERVENTION' ? 'error' : 'warning',
          `Trigger Exit ${res.order.state === 'NEEDS_MANUAL_INTERVENTION' ? 'Needs Manual Review' : 'Reconciling'} · ${trigger.contractLabel}`,
          `Exit order is ${res.order.state}; trigger will finalize once broker reconciliation resolves.`,
        );
        return claimedExtraIdSet;
      }
      if (res.order.state === 'NOT_FOUND_EXPIRED') {
        const nextRetry = retryAttempt + 1;
        if (nextRetry <= MAX_NOT_FOUND_EXPIRED_RETRIES) {
          for (const t of [trigger, ...claimedExtraTriggers]) {
            this.notFoundExpiredRetryCount.set(t.id, nextRetry);
          }
          finalizeAllClaimedTriggers({
            status: 'ARMED',
            consecutiveHits: 0,
            firedOrderId: null,
            firedRefId: null,
            statusReason: `Re-armed after NOT_FOUND_EXPIRED (retry ${nextRetry}/${MAX_NOT_FOUND_EXPIRED_RETRIES}) — order not found at broker`,
            updatedAtMs: doneNow,
          });
          this.restoreCancelledOcoSiblings(armedSiblingIds, doneNow);
          this.emitToast(
            'warning',
            `Trigger Re-Armed · ${trigger.contractLabel}`,
            `Exit order not found at broker (NOT_FOUND_EXPIRED) — re-armed retry ${nextRetry}/${MAX_NOT_FOUND_EXPIRED_RETRIES}.`,
          );
          return claimedExtraIdSet;
        }
      }
      if (orderRejected) {
        const reason = res.order.rejectReason ?? `Exit order ${res.order.state}`;
        finalizeAllClaimedTriggers(
          {
            status: 'FAILED',
            firedOrderId: res.order.id,
            statusReason: reason,
            updatedAtMs: doneNow,
          },
          true,
        );
        this.restoreCancelledOcoSiblings(armedSiblingIds, doneNow);
        this.emitToast('error', `Trigger Exit Rejected · ${trigger.contractLabel}`, reason);
        return claimedExtraIdSet;
      }

      finalizeAllClaimedTriggers(
        {
          status: 'EXECUTED',
          firedOrderId: res.order.id,
          statusReason: `Fired ${trigger.exitStyle} ${action} ${qty}x at ${triggerTargetLabel} ${fmtDollars(observedPx)} (${res.latencyMs}ms)`,
          updatedAtMs: doneNow,
        },
        true,
      );
      return claimedExtraIdSet;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errNow = this.clock.now();
      if (claimedTrigger) {
        const existingOrder = this.ledger.findOrderByRefId(refId);
        const existingDeterministicallyFailed =
          !existingOrder ||
          existingOrder.state === 'REJECTED' ||
          existingOrder.state === 'GUARD_REJECTED' ||
          existingOrder.state === 'NOT_FOUND_EXPIRED' ||
          (existingOrder.state === 'CANCELLED' && existingOrder.filledQuantity === 0);

        if (existingOrder && !existingDeterministicallyFailed) {
          finalizeAllClaimedTriggers({
            firedOrderId: existingOrder.id,
            statusReason: `Exit order ${existingOrder.state} — awaiting reconciliation (${msg})`,
            updatedAtMs: errNow,
          });
          this.emitToast(
            existingOrder.state === 'NEEDS_MANUAL_INTERVENTION' ? 'error' : 'warning',
            `Trigger Exit ${existingOrder.state === 'NEEDS_MANUAL_INTERVENTION' ? 'Needs Manual Review' : 'Reconciling'} · ${trigger.contractLabel}`,
            `Order ${existingOrder.state}; OCO siblings stay cancelled while reconciling.`,
          );
          return claimedExtraIdSet;
        }

        if (existingOrder?.state === 'NOT_FOUND_EXPIRED') {
          const nextRetry = retryAttempt + 1;
          if (nextRetry <= MAX_NOT_FOUND_EXPIRED_RETRIES) {
            for (const t of [trigger, ...claimedExtraTriggers]) {
              this.notFoundExpiredRetryCount.set(t.id, nextRetry);
            }
            finalizeAllClaimedTriggers({
              status: 'ARMED',
              consecutiveHits: 0,
              firedOrderId: null,
              firedRefId: null,
              statusReason: `Re-armed after NOT_FOUND_EXPIRED (retry ${nextRetry}/${MAX_NOT_FOUND_EXPIRED_RETRIES}): ${msg}`,
              updatedAtMs: errNow,
            });
            this.restoreCancelledOcoSiblings(armedSiblingIds, errNow);
            this.emitToast(
              'warning',
              `Trigger Re-Armed · ${trigger.contractLabel}`,
              `Exit order not found at broker (NOT_FOUND_EXPIRED) — re-armed retry ${nextRetry}/${MAX_NOT_FOUND_EXPIRED_RETRIES}.`,
            );
            return claimedExtraIdSet;
          }
        }

        const permanentExecCode =
          err instanceof ExecutionError &&
          (err.code === 'CONTRACT_EXPIRED' ||
            err.code === 'POSITION_NOT_FOUND' ||
            err.code === 'ACCOUNT_NOT_FOUND' ||
            err.code === 'ACCOUNT_READ_ONLY');
        const permanentGuardCodes = new Set([
          'CONTRACT_EXPIRED',
          'NO_LONG_POSITION_TO_CLOSE',
          'NO_SHORT_POSITION_TO_CLOSE',
          'ACCOUNT_NOT_FOUND',
          'AGENTIC_TRADING_DISABLED',
        ]);
        const permanentGuardReject =
          err instanceof GuardRejectedError &&
          err.evaluation.checks.some(
            (c) => (c.severity === 'BLOCK' || !c.allowed) && permanentGuardCodes.has(c.code),
          );
        const isTransientInfraError = isTransientTransportOrAuthError(err);
        const isTransientPreSubmitError =
          !existingOrder &&
          !permanentExecCode &&
          !permanentGuardReject &&
          (err instanceof ExecutionError || err instanceof GuardRejectedError || isTransientInfraError);

        if (isTransientPreSubmitError) {
          finalizeAllClaimedTriggers({
            status: 'ARMED',
            consecutiveHits: 0,
            firedRefId: null,
            statusReason: `Re-armed after pre-submit error: ${msg}`,
            updatedAtMs: errNow,
          });
          this.restoreCancelledOcoSiblings(armedSiblingIds, errNow);
          this.emitToast(
            'warning',
            `Trigger Re-Armed · ${trigger.contractLabel}`,
            `${msg} — trigger and OCO bracket remain armed.`,
          );
        } else {
          finalizeAllClaimedTriggers(
            {
              status: 'FAILED',
              firedOrderId: existingOrder?.id ?? null,
              statusReason: msg,
              updatedAtMs: errNow,
            },
            true,
          );
          this.restoreCancelledOcoSiblings(armedSiblingIds, errNow);
          this.emitToast('error', `Trigger Execution Failed · ${trigger.contractLabel}`, msg);
        }
      }
      return claimedExtraIdSet;
    } finally {
      this.executingTriggerIds.delete(trigger.id);
      for (const extraId of lockedExtraIds) {
        this.executingTriggerIds.delete(extraId);
      }
    }
  }

  private async executeTriggeredEntry(
    trigger: PriceTrigger,
    fallbackPos: OptionPosition | null,
    fallbackQuote: OptionContractQuote | null,
    observedPx: number,
    evalPolicy: RiskPolicy,
  ): Promise<void> {
    if (this.executingTriggerIds.has(trigger.id)) return;
    this.executingTriggerIds.add(trigger.id);

    const refId = buildTriggerRefId(trigger.id, 0);
    let armedSiblingIds: string[] = [];
    let claimedTrigger = false;

    try {
      const now = this.clock.now();

      const freshTrigger = this.ledger.findPriceTriggerById(trigger.id);
      if (freshTrigger?.status !== 'ARMED') {
        this.lastEvalPriceMap.delete(trigger.id);
        this.warnedMarketDisabledIds.delete(trigger.id);
        this.warnedTransientRearmByTrigger.delete(trigger.id);
        return;
      }
      if (freshTrigger.targetUnderlyingSubCents !== trigger.targetUnderlyingSubCents) {
        return;
      }

      const resolved = this.resolveFreshPosition(trigger, fallbackPos);
      if (resolved.state === 'unloaded') {
        return;
      }
      const pos = resolved.position;
      const quote = this.getQuote?.(trigger.optionId) ?? fallbackQuote;
      const contract = quote ?? pos;
      if (!contract?.symbol || contract.symbol === 'UNKNOWN' || contract.strikeSubCents <= 0) {
        return;
      }

      const dte = computeDte(contract.expirationDate, now);
      if (dte < 0) {
        this.ledger.runImmediateTransaction(() => {
          const cur = this.ledger.findPriceTriggerById(trigger.id);
          if (cur?.status !== 'ARMED') return;
          this.ledger.updatePriceTrigger(trigger.id, {
            status: 'FAILED',
            statusReason: `Option contract expired (${contract.expirationDate}, DTE=${dte})`,
            updatedAtMs: now,
          });
        });
        this.lastEvalPriceMap.delete(trigger.id);
        this.warnedMarketDisabledIds.delete(trigger.id);
        this.warnedTransientRearmByTrigger.delete(trigger.id);
        return;
      }

      const storedPolicy = this.ledger.getRiskPolicy();
      const accountObj = this.getAccount?.(trigger.accountNumber) ?? null;
      if (
        evalPolicy.mode !== 'LIVE' ||
        storedPolicy.mode !== 'LIVE' ||
        (accountObj !== null && !accountObj.agenticAllowed)
      ) {
        return;
      }
      if (trigger.exitStyle === 'MKT' && (!evalPolicy.allowMarketOrders || !storedPolicy.allowMarketOrders)) {
        if (!this.warnedMarketDisabledIds.has(trigger.id)) {
          this.warnedMarketDisabledIds.add(trigger.id);
          this.emitToast(
            'warning',
            `Trigger Paused · ${trigger.contractLabel}`,
            'MKT entry trigger skipped because Market Orders are disabled in Risk Policy.',
          );
        }
        return;
      }

      const claimRes = this.ledger.tryFirePriceTriggerWithSiblings(
        trigger.id,
        trigger.ocoGroupId,
        observedPx,
        now,
      );
      if (!claimRes) {
        return;
      }
      armedSiblingIds = claimRes.cancelledSiblingIds;
      claimedTrigger = true;

      const qty = trigger.quantity ?? 1;
      const conflictsWithExistingShort =
        trigger.triggerRole === 'ENTRY_BUY' &&
        pos !== null &&
        pos.positionType === 'short' &&
        qty > pos.availableQty;
      const conflictsWithExistingLong =
        trigger.triggerRole === 'ENTRY_SELL' &&
        pos !== null &&
        pos.positionType === 'long' &&
        qty > pos.availableQty;
      if (conflictsWithExistingShort || conflictsWithExistingLong) {
        const failNow = this.clock.now();
        const reason = conflictsWithExistingShort
          ? `Cannot fire ENTRY_BUY ${qty}x while holding ${pos?.quantity}x short (${pos?.availableQty} available to close)`
          : `Cannot fire ENTRY_SELL ${qty}x while holding ${pos?.quantity}x long (${pos?.availableQty} available to close)`;
        this.ledger.updatePriceTrigger(trigger.id, {
          status: 'FAILED',
          statusReason: reason,
          updatedAtMs: failNow,
        });
        this.lastEvalPriceMap.delete(trigger.id);
        this.warnedMarketDisabledIds.delete(trigger.id);
        this.warnedTransientRearmByTrigger.delete(trigger.id);
        this.restoreCancelledOcoSiblings(armedSiblingIds, failNow);
        this.emitToast('error', `Trigger Entry Failed · ${trigger.contractLabel}`, reason);
        return;
      }

      const action: OptionAction =
        trigger.triggerRole === 'ENTRY_BUY'
          ? pos && pos.positionType === 'short' && qty <= pos.availableQty
            ? 'BTC'
            : 'BTO'
          : pos && pos.positionType === 'long' && qty <= pos.availableQty
            ? 'STC'
            : 'STO';
      const orderType = trigger.exitStyle === 'MKT' ? 'market' : 'smart_chase';
      const optionMarkFallback = trigger.priceBasis === 'OPTION_MARK' ? observedPx : 0;
      const limitPriceSubCents =
        trigger.triggerRole === 'ENTRY_BUY'
          ? quote?.askSubCents ||
            quote?.markSubCents ||
            quote?.bidSubCents ||
            pos?.askSubCents ||
            pos?.markSubCents ||
            optionMarkFallback ||
            100
          : quote?.bidSubCents ||
            quote?.markSubCents ||
            quote?.askSubCents ||
            pos?.bidSubCents ||
            pos?.markSubCents ||
            optionMarkFallback ||
            100;

      const symOp = trigger.condition === 'GTE' ? '≥' : '≤';
      const triggerTargetLabel =
        trigger.priceBasis === 'OPTION_MARK' ? trigger.contractLabel : trigger.underlyingSymbol;
      const correlationId = randomUUID();
      this.ledger.appendAuditEvent({
        tsMs: now,
        eventType: 'TRIGGER_FIRED',
        correlationId,
        refId: null,
        orderId: null,
        payload: {
          triggerId: trigger.id,
          ocoGroupId: trigger.ocoGroupId,
          underlyingSymbol: trigger.underlyingSymbol,
          priceBasis: trigger.priceBasis,
          triggerRole: trigger.triggerRole,
          quantity: qty,
          action,
          observedUnderlyingSubCents: observedPx,
          targetUnderlyingSubCents: trigger.targetUnderlyingSubCents,
          condition: trigger.condition,
          exitStyle: trigger.exitStyle,
        },
      });

      this.emitToast(
        'warning',
        `⚡ STOP ENTRY FIRED: ${triggerTargetLabel} ${symOp} ${fmtDollars(trigger.targetUnderlyingSubCents)}`,
        `Observed ${fmtDollars(observedPx)} — submitting ${action} ${qty}x (${orderType}) on ${trigger.contractLabel}`,
      );

      // Re-verify trigger wasn't cancelled concurrently (e.g., by a post-flatten disarm) before submitting
      const preSubmitRow = this.ledger.findPriceTriggerById(trigger.id);
      if (preSubmitRow?.status !== 'TRIGGERED') {
        return;
      }

      const res = await this.executionEngine.submitOrder({
        refId,
        intent: {
          accountNumber: trigger.accountNumber,
          optionId: trigger.optionId,
          symbol: contract.symbol,
          strikeSubCents: contract.strikeSubCents,
          expirationDate: contract.expirationDate,
          optionType: contract.optionType,
          action,
          orderType,
          quantity: qty,
          limitPriceSubCents,
          timeInForce: 'gfd',
          marketHours: 'regular_hours',
          skipBrokerReview: true,
          ack0dte: true,
          ackWideSpread: action === 'STC' || action === 'BTC',
          ackCollarOverride: false,
        },
      });

      const latestEntryRow = this.ledger.findPriceTriggerById(trigger.id);
      if (latestEntryRow?.status === 'CANCELLED') {
        this.lastEvalPriceMap.delete(trigger.id);
        this.warnedMarketDisabledIds.delete(trigger.id);
        this.warnedTransientRearmByTrigger.delete(trigger.id);
        return;
      }

      const orderPendingResolution =
        res.order.state !== undefined && CONTRACT_LOCKING_STATES.has(res.order.state);
      const orderCancelledUnfilled =
        res.order.state === 'CANCELLED' && (res.order.filledQuantity ?? 0) === 0;
      const orderRejected =
        res.order.state === 'REJECTED' ||
        res.order.state === 'NOT_FOUND_EXPIRED' ||
        orderCancelledUnfilled;
      const doneNow = this.clock.now();

      if (orderPendingResolution) {
        this.ledger.updatePriceTrigger(trigger.id, {
          firedOrderId: res.order.id,
          statusReason: `Entry order ${res.order.state} — awaiting broker reconciliation`,
          updatedAtMs: doneNow,
        });
        this.emitToast(
          res.order.state === 'NEEDS_MANUAL_INTERVENTION' ? 'error' : 'warning',
          `Trigger Entry ${res.order.state === 'NEEDS_MANUAL_INTERVENTION' ? 'Needs Manual Review' : 'Reconciling'} · ${trigger.contractLabel}`,
          `Entry order is ${res.order.state}; trigger will finalize once broker reconciliation resolves.`,
        );
        return;
      }
      if (orderRejected) {
        const reason = res.order.rejectReason ?? `Entry order ${res.order.state}`;
        this.ledger.updatePriceTrigger(trigger.id, {
          status: 'FAILED',
          firedOrderId: res.order.id,
          statusReason: reason,
          updatedAtMs: doneNow,
        });
        this.lastEvalPriceMap.delete(trigger.id);
        this.warnedMarketDisabledIds.delete(trigger.id);
        this.warnedTransientRearmByTrigger.delete(trigger.id);
        this.restoreCancelledOcoSiblings(armedSiblingIds, doneNow);
        this.emitToast('error', `Trigger Entry Rejected · ${trigger.contractLabel}`, reason);
        return;
      }

      this.ledger.updatePriceTrigger(trigger.id, {
        status: 'EXECUTED',
        firedOrderId: res.order.id,
        statusReason: `Fired ${trigger.exitStyle} ${action} ${qty}x at ${triggerTargetLabel} ${fmtDollars(observedPx)} (${res.latencyMs}ms)`,
        updatedAtMs: doneNow,
      });
      this.lastEvalPriceMap.delete(trigger.id);
      this.warnedMarketDisabledIds.delete(trigger.id);
      this.warnedTransientRearmByTrigger.delete(trigger.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errNow = this.clock.now();
      if (claimedTrigger) {
        const latestRow = this.ledger.findPriceTriggerById(trigger.id);
        if (latestRow?.status === 'CANCELLED') {
          return;
        }
        const existingOrder = this.ledger.findOrderByRefId(refId);
        const existingDeterministicallyFailed =
          !existingOrder ||
          existingOrder.state === 'REJECTED' ||
          existingOrder.state === 'GUARD_REJECTED' ||
          existingOrder.state === 'NOT_FOUND_EXPIRED' ||
          (existingOrder.state === 'CANCELLED' && existingOrder.filledQuantity === 0);

        if (existingOrder && !existingDeterministicallyFailed) {
          this.ledger.updatePriceTrigger(trigger.id, {
            firedOrderId: existingOrder.id,
            statusReason: `Entry order ${existingOrder.state} — awaiting reconciliation (${msg})`,
            updatedAtMs: errNow,
          });
          this.emitToast(
            existingOrder.state === 'NEEDS_MANUAL_INTERVENTION' ? 'error' : 'warning',
            `Trigger Entry ${existingOrder.state === 'NEEDS_MANUAL_INTERVENTION' ? 'Needs Manual Review' : 'Reconciling'} · ${trigger.contractLabel}`,
            `Order ${existingOrder.state}; OCO siblings stay cancelled while reconciling.`,
          );
          return;
        }

        // Only re-arm entry triggers for genuinely transient pre-submit conditions
        // (never spin-loop every 750ms on buying-power, risk-cap, collar, or account rejections).
        const transientExecCodes = new Set([
          'CONTRACT_LOCKED',
          'QUOTE_UNAVAILABLE',
          'QUOTE_STALE',
          'QUOTE_FROZEN',
          'CROSSED_QUOTE',
          'MARKET_CLOSED',
          'EXTENDED_HOURS_MARKET_ORDER_BLOCKED',
          'TRANSPORT_NOT_READY',
          'RATE_LIMITED',
          'STARTUP_RECONCILING',
        ]);
        const transientGuardCodes = new Set([
          'CONTRACT_LOCKED',
          'QUOTE_UNAVAILABLE',
          'QUOTE_STALE',
          'QUOTE_FROZEN',
          'CROSSED_QUOTE',
          'MARKET_CLOSED',
          'EXTENDED_HOURS_MARKET_ORDER_BLOCKED',
          'TRANSPORT_NOT_READY',
        ]);
        const isTransientExecError =
          err instanceof ExecutionError && transientExecCodes.has(err.code);
        const blockingGuardChecks =
          err instanceof GuardRejectedError
            ? err.evaluation.checks.filter((c) => c.severity === 'BLOCK' || !c.allowed)
            : [];
        const isTransientGuardError =
          blockingGuardChecks.length > 0 &&
          blockingGuardChecks.every((c) => transientGuardCodes.has(c.code));
        const isTransientInfraError = isTransientTransportOrAuthError(err);
        const isTransientPreSubmitError =
          !existingOrder && (isTransientExecError || isTransientGuardError || isTransientInfraError);

        if (isTransientPreSubmitError) {
          this.ledger.updatePriceTrigger(trigger.id, {
            status: 'ARMED',
            consecutiveHits: 0,
            firedRefId: null,
            statusReason: `Re-armed after pre-submit error: ${msg}`,
            updatedAtMs: errNow,
          });
          this.restoreCancelledOcoSiblings(armedSiblingIds, errNow);
          const rearmKey = getTransientRearmKey(err, blockingGuardChecks);
          if (this.warnedTransientRearmByTrigger.get(trigger.id) !== rearmKey) {
            this.warnedTransientRearmByTrigger.set(trigger.id, rearmKey);
            this.emitToast(
              'warning',
              `Trigger Re-Armed · ${trigger.contractLabel}`,
              `${msg} — entry trigger remains armed.`,
            );
          }
        } else {
          this.ledger.updatePriceTrigger(trigger.id, {
            status: 'FAILED',
            firedOrderId: existingOrder?.id ?? null,
            statusReason: msg,
            updatedAtMs: errNow,
          });
          this.lastEvalPriceMap.delete(trigger.id);
          this.warnedMarketDisabledIds.delete(trigger.id);
          this.warnedTransientRearmByTrigger.delete(trigger.id);
          this.restoreCancelledOcoSiblings(armedSiblingIds, errNow);
          this.emitToast('error', `Trigger Entry Failed · ${trigger.contractLabel}`, msg);
        }
      }
    } finally {
      this.executingTriggerIds.delete(trigger.id);
    }
  }
}
