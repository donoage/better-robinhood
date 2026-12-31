import {
  CONTRACT_LOCKING_STATES,
  EQUITY_MIN_TICKS,
  GUARD_CHECK_CODES,
  TERMINAL_ORDER_STATES,
  WORKING_ORDER_STATE_SET,
  computeNotionalCents,
  computeSpreadBps,
  formatCentsDisplay,
  formatSubCentsDisplay,
  getEquityMarketSessionStatus,
  getTickForPrice,
  isValidTickPrice,
  resolveEffectiveEquityRiskCaps,
  type Account,
  type EquityBrokerOrder,
  type EquityOrderIntent,
  type EquityPosition,
  type GuardCheckResult,
  type GuardEvaluation,
  type LocalOrderRecord,
  type PortfolioSummary,
  type RiskPolicy,
  type TransportState,
} from '@better-robinhood/shared';
import {
  evaluateCommonGuardPreamble,
  evaluateQuoteFreshnessAndCrossed,
} from './guardrailHelpers.js';

export interface EquityQuoteSnapshot {
  symbol: string;
  lastPriceSubCents: number;
  bidSubCents: number;
  askSubCents: number;
  quoteAsOfMs: number;
}

export interface EvaluateEquityOrderGuardsInput {
  intent: EquityOrderIntent;
  policy: RiskPolicy;
  transportState: TransportState;
  account: Account | null;
  portfolio: PortfolioSummary | null;
  quote: EquityQuoteSnapshot | null;
  position: EquityPosition | null;
  equityOrders: EquityBrokerOrder[];
  lockingLocalOrders: LocalOrderRecord[];
  localClosingOrders?: LocalOrderRecord[];
  replacingSellQty?: number;
  replacingBrokerOrderId?: string;
  dailyOpenNotionalUsedCents: number;
  nowMs: number;
  hasPlaceEquityOrder?: boolean;
  ignoreMarketClosed?: boolean;
}

export function equityInstrumentKey(symbol: string): string {
  return `eq:${symbol.trim().toUpperCase()}`;
}

export function isEquityBrokerOrderOpen(order: EquityBrokerOrder): boolean {
  const state = order.state.trim().toLowerCase();
  return (
    WORKING_ORDER_STATE_SET.has(state) &&
    (order.remainingQuantity > 0 ||
      (order.quantity === 0 && (order.notionalCents ?? 0) > 0 && order.processedQuantity === 0))
  );
}

function estimateOpenEquityBrokerOrderQty(
  ord: EquityBrokerOrder,
  referencePriceSubCents?: number,
): number {
  if (ord.remainingQuantity > 0) return ord.remainingQuantity;
  if (ord.quantity === 0 && (ord.notionalCents ?? 0) > 0 && ord.processedQuantity === 0) {
    const refPx =
      referencePriceSubCents && referencePriceSubCents > 0
        ? referencePriceSubCents
        : ord.limitPriceSubCents && ord.limitPriceSubCents > 0
          ? ord.limitPriceSubCents
          : 0;
    if (refPx > 0) {
      return (ord.notionalCents! * 100) / refPx;
    }
  }
  return 0;
}

export function sumOpenWorkingEquitySellQty(
  equityOrders: EquityBrokerOrder[],
  symbol: string,
  excludeBrokerOrderId?: string,
  accountNumber?: string,
  referencePriceSubCents?: number,
): number {
  const sym = symbol.trim().toUpperCase();
  let total = 0;
  for (const ord of equityOrders) {
    if (accountNumber && ord.accountNumber !== accountNumber) continue;
    if (excludeBrokerOrderId && ord.brokerOrderId === excludeBrokerOrderId) continue;
    if (ord.symbol.trim().toUpperCase() !== sym || ord.side !== 'sell') continue;
    if (!isEquityBrokerOrderOpen(ord)) continue;
    total += estimateOpenEquityBrokerOrderQty(ord, referencePriceSubCents);
  }
  return Number(total.toFixed(6));
}

export function reconcileEquityPositionsWorkingClose(
  positions: EquityPosition[],
  equityOrders: EquityBrokerOrder[],
): EquityPosition[] {
  if (positions.length === 0) return positions;
  let anyChanged = false;
  const next = positions.map((p) => {
    const refPriceSubCents =
      p.bidSubCents && p.bidSubCents > 0 ? p.bidSubCents : p.lastPriceSubCents;
    const openWorkingSells = sumOpenWorkingEquitySellQty(
      equityOrders,
      p.symbol,
      undefined,
      p.accountNumber,
      refPriceSubCents,
    );
    const workingCloseQty = Number(
      Math.max(Math.max(0, p.workingCloseQty ?? 0), openWorkingSells).toFixed(6),
    );
    const collateralHeld = Math.max(0, p.collateralHeldQty ?? 0);
    const maxAvailFromOrders = Number(
      Math.max(0, p.quantity - collateralHeld - workingCloseQty).toFixed(6),
    );
    const availableQty =
      p.availableQty !== undefined
        ? Number(Math.max(0, Math.min(p.availableQty, maxAvailFromOrders)).toFixed(6))
        : maxAvailFromOrders;
    if (
      Math.abs((p.workingCloseQty ?? 0) - workingCloseQty) <= 1e-6 &&
      Math.abs((p.availableQty ?? maxAvailFromOrders) - availableQty) <= 1e-6
    ) {
      return p;
    }
    anyChanged = true;
    return {
      ...p,
      workingCloseQty,
      availableQty,
    };
  });
  return anyChanged ? next : positions;
}

export function sumUnmatchedLocalEquitySellQty(
  localOrders: LocalOrderRecord[],
  equityOrders: EquityBrokerOrder[],
  symbol: string,
  excludeBrokerOrderId?: string,
  accountNumber?: string,
  referencePriceSubCents?: number,
): number {
  if (localOrders.length === 0) return 0;
  const brokerIds = new Set<string>();
  const brokerRefIds = new Set<string>();
  for (const bo of equityOrders) {
    if (accountNumber && bo.accountNumber !== accountNumber) continue;
    // If an open dollar-notional broker sell could not be estimated from broker data alone
    // (remainingQuantity === 0 and no reference price), do not suppress the matching local
    // order's share reservation.
    if (
      isEquityBrokerOrderOpen(bo) &&
      bo.remainingQuantity === 0 &&
      (bo.notionalCents ?? 0) > 0 &&
      estimateOpenEquityBrokerOrderQty(bo, referencePriceSubCents) <= 0
    ) {
      continue;
    }
    brokerIds.add(bo.brokerOrderId);
    if (bo.refId) brokerRefIds.add(bo.refId);
  }
  const key = equityInstrumentKey(symbol);
  let total = 0;
  const seen = new Set<string>();
  for (const lo of localOrders) {
    if (seen.has(lo.id)) continue;
    seen.add(lo.id);
    if (accountNumber && lo.accountNumber !== accountNumber) continue;
    if (TERMINAL_ORDER_STATES.has(lo.state)) continue;
    if (lo.optionId !== key || lo.side !== 'sell') continue;
    if (excludeBrokerOrderId && lo.brokerOrderId === excludeBrokerOrderId) continue;
    if (lo.brokerOrderId && brokerIds.has(lo.brokerOrderId)) continue;
    if (brokerRefIds.has(lo.refId)) continue;
    const remQty = Math.max(0, lo.quantity - lo.filledQuantity);
    if (remQty > 0) {
      total += remQty;
    } else if (
      lo.filledQuantity === 0 &&
      (lo.notionalCents ?? 0) > 0 &&
      referencePriceSubCents &&
      referencePriceSubCents > 0
    ) {
      total += (lo.notionalCents! * 100) / referencePriceSubCents;
    }
  }
  return Number(total.toFixed(6));
}

function isFractionalQty(qty: number): boolean {
  return Math.abs(qty - Math.round(qty)) > 1e-6;
}

export function evaluateEquityOrderGuards(input: EvaluateEquityOrderGuardsInput): GuardEvaluation {
  const {
    intent,
    policy,
    transportState,
    account,
    portfolio,
    quote,
    position,
    equityOrders,
    lockingLocalOrders,
    localClosingOrders = [],
    replacingSellQty = 0,
    replacingBrokerOrderId,
    dailyOpenNotionalUsedCents,
    nowMs,
    hasPlaceEquityOrder = true,
    ignoreMarketClosed = false,
  } = input;

  const checks: GuardCheckResult[] = [];
  const symbol = intent.symbol.trim().toUpperCase();
  const key = equityInstrumentKey(symbol);
  const effectiveCaps = resolveEffectiveEquityRiskCaps(policy, portfolio);

  // 0. Capability check
  if (!hasPlaceEquityOrder) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.EQUITY_TRADING_UNSUPPORTED,
      severity: 'BLOCK',
      message: 'Connected Robinhood MCP server does not advertise equity order placement tools.',
    });
  }

  // 1-3. Shared live mode, transport/schema, and account/agentic gates
  evaluateCommonGuardPreamble(
    {
      policy,
      transportState,
      account,
      accountNumber: intent.accountNumber,
      subject: 'equity',
    },
    checks,
  );

  // 4. Per-symbol lock
  const activeLock = lockingLocalOrders.find(
    (o) => o.accountNumber === intent.accountNumber && o.optionId === key && CONTRACT_LOCKING_STATES.has(o.state),
  );
  if (activeLock) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.CONTRACT_LOCKED,
      severity: 'BLOCK',
      message: `${symbol} has an in-flight order (${activeLock.state}) awaiting confirmation.`,
    });
  }

  // 5. Market order toggle
  if (intent.orderType === 'market' && !policy.allowMarketOrders) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.MARKET_ORDERS_DISABLED,
      severity: 'BLOCK',
      message: 'Market orders are disabled in Risk Settings. Use Limit or SMART Chase.',
    });
  }

  // 6. Session & Extended / 24-Hour Market rules (enforce on BOTH wall-clock session AND explicit intent.marketHours)
  const session = getEquityMarketSessionStatus(nowMs);
  const requestedExtended = intent.marketHours === 'extended_hours';
  const requested24h = intent.marketHours === 'all_day_hours';
  const effectiveExtended = requestedExtended || (!ignoreMarketClosed && session.isExtendedHours);
  const effective24h = requested24h || (!ignoreMarketClosed && session.is24HourSession);

  if (!ignoreMarketClosed && session.state === 'CLOSED') {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.EQUITY_MARKET_CLOSED,
      severity: 'BLOCK',
      message: `${session.label}. Wait for Pre-Market (07:00 ET) or 24-Hour Market (Sun 20:00 ET).`,
    });
  } else {
    if (effective24h) {
      if (!policy.allow24HourMarket) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.OVERNIGHT_24H_DISABLED,
          severity: 'BLOCK',
          message: '24-Hour Market equity trading is disabled in Risk Settings.',
        });
      }
      if (intent.orderType === 'market' || intent.orderType === 'stop') {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.EXTENDED_HOURS_LIMIT_ONLY,
          severity: 'BLOCK',
          message: '24-Hour Market requires Limit orders only (no Market or Stop-Market orders).',
        });
      }
    } else if (effectiveExtended) {
      if (!policy.allowEquityExtendedHours) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.EXTENDED_HOURS_DISABLED,
          severity: 'BLOCK',
          message: 'Extended-hours equity trading is disabled in Risk Settings.',
        });
      }
      if (intent.orderType === 'market' || intent.orderType === 'stop') {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.EXTENDED_HOURS_LIMIT_ONLY,
          severity: 'BLOCK',
          message: `${requestedExtended ? 'Extended Hours' : session.label}: Market and Stop-Market orders are blocked outside Regular Market Hours. Use Limit or SMART.`,
        });
      }
    } else if (!ignoreMarketClosed && session.state === 'EARLY_CLOSE_SOON') {
      checks.push({
        allowed: true,
        code: GUARD_CHECK_CODES.EARLY_CLOSE_SOON,
        severity: 'WARN',
        message: `${session.label}.`,
      });
    }
  }

  // 7. Quote freshness, spread & pricing
  let quoteAgeMs = Number.MAX_SAFE_INTEGER;
  let spreadBps = 0;
  let refPriceSubCents = intent.limitPriceSubCents || 0;

  if (!quote || (quote.lastPriceSubCents <= 0 && quote.bidSubCents <= 0 && quote.askSubCents <= 0)) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.QUOTE_UNAVAILABLE,
      severity: 'BLOCK',
      message: `Live equity quote unavailable for ${symbol}.`,
    });
  } else {
    const freshness = evaluateQuoteFreshnessAndCrossed(
      {
        quoteAsOfMs: quote.quoteAsOfMs,
        bidSubCents: quote.bidSubCents,
        askSubCents: quote.askSubCents,
        nowMs,
        policy,
        label: `${symbol} quote`,
      },
      checks,
    );
    quoteAgeMs = freshness.quoteAgeMs;

    const bid = quote.bidSubCents > 0 ? quote.bidSubCents : quote.lastPriceSubCents;
    const ask = quote.askSubCents > 0 ? quote.askSubCents : quote.lastPriceSubCents;
    const last = quote.lastPriceSubCents > 0 ? quote.lastPriceSubCents : Math.round((bid + ask) / 2);

    if (quote.bidSubCents > 0 && quote.askSubCents > 0) {
      spreadBps = computeSpreadBps(quote.bidSubCents, quote.askSubCents);
      const eqSpreadThreshold = policy.equitySpreadWarningBps ?? 75;
      if (spreadBps > eqSpreadThreshold) {
        checks.push({
          allowed: true,
          code: GUARD_CHECK_CODES.WIDE_SPREAD_ACKNOWLEDGED,
          severity: 'WARN',
          message: `Wide ${symbol} bid/ask spread: ${(spreadBps / 100).toFixed(2)}% (${spreadBps} bps > ${eqSpreadThreshold} bps threshold).`,
        });
      }
    }

    refPriceSubCents =
      intent.orderType === 'limit' || intent.orderType === 'stop_limit'
        ? intent.limitPriceSubCents || (intent.side === 'buy' ? ask : bid)
        : intent.orderType === 'stop'
          ? intent.stopPriceSubCents || last
          : intent.side === 'buy'
            ? ask
            : bid;

    // Tick increment & fat-finger collar on Limit / Stop-Limit
    if (intent.orderType === 'limit' || intent.orderType === 'stop_limit') {
      if (intent.limitPriceSubCents <= 0 || !isValidTickPrice(intent.limitPriceSubCents, EQUITY_MIN_TICKS)) {
        const tick = getTickForPrice(Math.max(1, intent.limitPriceSubCents), EQUITY_MIN_TICKS);
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.INVALID_TICK_INCREMENT,
          severity: 'BLOCK',
          message: `Limit price ${formatSubCentsDisplay(intent.limitPriceSubCents)} violates equity tick increment (${formatSubCentsDisplay(tick)}).`,
        });
      } else {
        // Tighter equity fat-finger collar: 5% beyond anchor (min $0.25 for sub-$5 stocks).
        // For stop_limit, anchor to intent.stopPriceSubCents so protective Sell Stop-Limits or
        // breakout Buy Stop-Limits away from spot NBBO are collared relative to the stop price.
        const collarPct = 0.05;
        const isStopLimit = intent.orderType === 'stop_limit';
        if (!isStopLimit || (intent.stopPriceSubCents !== undefined && intent.stopPriceSubCents > 0)) {
          const buyAnchor = isStopLimit ? intent.stopPriceSubCents! : ask;
          const sellAnchor = isStopLimit ? intent.stopPriceSubCents! : bid;
          const maxBuy = Math.max(buyAnchor + 2_500, Math.round(buyAnchor * (1 + collarPct)));
          const minSell = Math.max(1, Math.min(sellAnchor - 2_500, Math.round(sellAnchor * (1 - collarPct))));
          const breached =
            (intent.side === 'buy' && intent.limitPriceSubCents > maxBuy) ||
            (intent.side === 'sell' && intent.limitPriceSubCents < minSell);
          if (breached) {
            if (!intent.ackCollarOverride) {
              const anchorDesc = isStopLimit
                ? `stop price (${formatSubCentsDisplay(intent.stopPriceSubCents!)})`
                : `NBBO (${formatSubCentsDisplay(bid)} / ${formatSubCentsDisplay(ask)})`;
              checks.push({
                allowed: false,
                code: GUARD_CHECK_CODES.COLLAR_BREACH,
                severity: 'BLOCK',
                message: `${intent.side.toUpperCase()} limit ${formatSubCentsDisplay(intent.limitPriceSubCents)} exceeds 5% equity collar vs ${anchorDesc}. Confirm override.`,
                requiresAck: 'COLLAR',
              });
            } else {
              checks.push({
                allowed: true,
                code: GUARD_CHECK_CODES.COLLAR_OVERRIDE_ACCEPTED,
                severity: 'WARN',
                message: 'Equity fat-finger collar override acknowledged.',
              });
            }
          }
        }
      }
    }

    // Stop / Stop-Limit price validation
    if (intent.orderType === 'stop' || intent.orderType === 'stop_limit') {
      if (!intent.stopPriceSubCents || intent.stopPriceSubCents <= 0) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.STOP_PRICE_REQUIRED,
          severity: 'BLOCK',
          message: 'Stop price is required for Stop and Stop-Limit orders.',
        });
      } else if (!isValidTickPrice(intent.stopPriceSubCents, EQUITY_MIN_TICKS)) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.INVALID_TICK_INCREMENT,
          severity: 'BLOCK',
          message: `Stop price ${formatSubCentsDisplay(intent.stopPriceSubCents)} violates equity tick increment.`,
        });
      } else if (intent.orderType === 'stop_limit' && intent.limitPriceSubCents > 0) {
        const badSpread =
          (intent.side === 'buy' && intent.limitPriceSubCents < intent.stopPriceSubCents) ||
          (intent.side === 'sell' && intent.limitPriceSubCents > intent.stopPriceSubCents);
        if (badSpread) {
          checks.push({
            allowed: true,
            code: GUARD_CHECK_CODES.STOP_PRICE_INVALID,
            severity: 'WARN',
            message:
              intent.side === 'buy'
                ? 'Buy Stop-Limit has limit below stop price — may not fill after stop triggers.'
                : 'Sell Stop-Limit has limit above stop price — may not fill after stop triggers.',
          });
        }
      }
    }
  }

  // 8. Resolve effective share quantity & notional
  const effectiveQty =
    intent.quantity !== undefined
      ? Number(intent.quantity.toFixed(6))
      : intent.notionalCents !== undefined && refPriceSubCents > 0
        ? Number(((intent.notionalCents * 100) / refPriceSubCents).toFixed(6))
        : 0;
  const estimatedNotionalCents =
    intent.notionalCents !== undefined
      ? intent.notionalCents
      : refPriceSubCents > 0 && effectiveQty > 0
        ? computeNotionalCents(refPriceSubCents, effectiveQty, 1)
        : 0;

  if (effectiveQty <= 0) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.INVALID_SHARE_QUANTITY,
      severity: 'BLOCK',
      message: 'Share quantity must be at least 0.000001 shares.',
    });
  }

  // Fractional & Dollar-Notional rules
  const isFractionalOrNotional = intent.notionalCents !== undefined || isFractionalQty(effectiveQty);
  if (isFractionalOrNotional) {
    if (effectiveExtended || effective24h || (!ignoreMarketClosed && !session.allowsFractionalOrders)) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.FRACTIONAL_EXTENDED_HOURS_BLOCKED,
        severity: 'BLOCK',
        message: 'Fractional share and dollar-notional orders are restricted to Regular Market Hours (9:30–16:00 ET). Use whole shares in Extended / 24-Hour sessions.',
      });
    }
    if (intent.notionalCents !== undefined && intent.orderType !== 'market') {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.FRACTIONAL_NOTIONAL_ORDER_TYPE_UNSUPPORTED,
        severity: 'BLOCK',
        message: 'Dollar-notional ($) orders must use Market execution. Switch to Share quantity for Limit / SMART / Stop orders.',
      });
    }
  }

  // 9. Sell side: Long-only share availability & covered-call collateral protection
  if (intent.side === 'sell') {
    if (!position || position.quantity <= 0) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.NO_EQUITY_POSITION_TO_SELL,
        severity: 'BLOCK',
        message: `No held ${symbol} share position to sell (Robinhood Agentic equities are long-only).`,
      });
    } else {
      const sellRefPriceSubCents =
        quote?.bidSubCents && quote.bidSubCents > 0
          ? quote.bidSubCents
          : quote?.lastPriceSubCents && quote.lastPriceSubCents > 0
            ? quote.lastPriceSubCents
            : position.bidSubCents && position.bidSubCents > 0
              ? position.bidSubCents
              : position.lastPriceSubCents;
      const openBrokerSells = sumOpenWorkingEquitySellQty(
        equityOrders,
        symbol,
        replacingBrokerOrderId,
        intent.accountNumber,
        sellRefPriceSubCents,
      );
      const combinedLocalClosingOrders: LocalOrderRecord[] = [
        ...localClosingOrders,
        ...lockingLocalOrders.filter((o) => o.side === 'sell'),
      ];
      const unmatchedLocalSells = sumUnmatchedLocalEquitySellQty(
        combinedLocalClosingOrders,
        equityOrders,
        symbol,
        replacingBrokerOrderId,
        intent.accountNumber,
        sellRefPriceSubCents,
      );
      const collateralHeld = Math.max(0, position.collateralHeldQty ?? 0);
      const adjustedPosWorkingClose = Math.max(0, (position.workingCloseQty ?? 0) - replacingSellQty);
      const effectiveWorkingSells = Math.max(
        adjustedPosWorkingClose,
        openBrokerSells + unmatchedLocalSells,
      );
      const availableShares = Number(
        Math.max(0, position.quantity - collateralHeld - effectiveWorkingSells).toFixed(6),
      );
      if (effectiveQty > availableShares + 1e-6) {
        if (collateralHeld > 0 && effectiveQty <= position.quantity - effectiveWorkingSells + 1e-6) {
          checks.push({
            allowed: false,
            code: GUARD_CHECK_CODES.SHARES_LOCKED_FOR_COLLATERAL,
            severity: 'BLOCK',
            message: `Cannot sell ${effectiveQty} ${symbol} shares: ${collateralHeld} shares are locked as covered-call options collateral (${availableShares} available). Close your short calls first.`,
          });
        } else {
          checks.push({
            allowed: false,
            code: GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHARES,
            severity: 'BLOCK',
            message: `Sell qty ${effectiveQty} exceeds available ${symbol} shares (${availableShares} available of ${position.quantity} held).`,
          });
        }
      }
    }

    checks.push({
      allowed: true,
      code: GUARD_CHECK_CODES.CLOSING_EXEMPT_FROM_CAPS,
      severity: 'INFO',
      message: 'Selling held shares is exempt from opening notional & share caps.',
    });
  } else {
    // 10. Buy side: Equity Buying Power & Risk Caps
    if (!portfolio) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.PORTFOLIO_UNAVAILABLE,
        severity: 'BLOCK',
        message: 'Portfolio buying power has not loaded yet.',
      });
    } else {
      if (estimatedNotionalCents > portfolio.buyingPowerCents) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.INSUFFICIENT_EQUITY_BUYING_POWER,
          severity: 'BLOCK',
          message: `Estimated buy notional ${formatCentsDisplay(estimatedNotionalCents)} exceeds Equity Buying Power (${formatCentsDisplay(portfolio.buyingPowerCents)}).`,
        });
      }
      if (estimatedNotionalCents > effectiveCaps.maxOrderNotionalCents) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.MAX_ORDER_NOTIONAL_EXCEEDED,
          severity: 'BLOCK',
          message: `Order notional ${formatCentsDisplay(estimatedNotionalCents)} exceeds max per-order cap (${formatCentsDisplay(effectiveCaps.maxOrderNotionalCents)}).`,
        });
      }
      if (effectiveCaps.maxSharesPerOrder !== null && effectiveQty > effectiveCaps.maxSharesPerOrder) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.MAX_SHARES_EXCEEDED,
          severity: 'BLOCK',
          message: `Share quantity (${effectiveQty}) exceeds max shares per order cap (${effectiveCaps.maxSharesPerOrder}).`,
        });
      }
      if (dailyOpenNotionalUsedCents + estimatedNotionalCents > effectiveCaps.maxDailyOpenNotionalCents) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.MAX_DAILY_OPEN_NOTIONAL_EXCEEDED,
          severity: 'BLOCK',
          message: `Daily opening notional (${formatCentsDisplay(dailyOpenNotionalUsedCents + estimatedNotionalCents)}) exceeds cap (${formatCentsDisplay(effectiveCaps.maxDailyOpenNotionalCents)}).`,
        });
      }
    }
  }

  const allowed = checks.every((c) => c.allowed);
  return {
    allowed,
    checks,
    estimatedNotionalCents,
    estimatedCollateralCents: 0,
    spreadBps,
    quoteAgeMs: quoteAgeMs === Number.MAX_SAFE_INTEGER ? -1 : quoteAgeMs,
    effectiveMaxOrderNotionalCents: effectiveCaps.maxOrderNotionalCents,
  };
}
