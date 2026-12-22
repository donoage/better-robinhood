import {
  CONTRACT_LOCKING_STATES,
  GUARD_CHECK_CODES,
  TERMINAL_ORDER_STATES,
  WORKING_ORDER_STATE_SET,
  actionToSideEffect,
  computeDte,
  computeEstimatedShortCollateralCents,
  computeNotionalCents,
  computeSpreadBps,
  formatCentsDisplay,
  formatSubCentsDisplay,
  getTickForPrice,
  isValidTickPrice,
  resolveEffectiveRiskCaps,
  resolveOptionSessionRouting,
  roundToTick,
  type Account,
  type BrokerOrder,
  type GuardCheckResult,
  type GuardEvaluation,
  type LocalOrderRecord,
  type OptionContractQuote,
  type OptionPosition,
  type OptionSide,
  type PortfolioSummary,
  type RiskPolicy,
  type SingleLegOrderIntent,
  type TransportState,
} from '@better-robinhood/shared';

export interface GuardrailInput {
  intent: SingleLegOrderIntent;
  policy: RiskPolicy;
  transportState: TransportState;
  account: Account | null;
  portfolio: PortfolioSummary | null;
  quote: OptionContractQuote | null;
  position: OptionPosition | null;
  brokerOrders: BrokerOrder[];
  lockingLocalOrders: LocalOrderRecord[];
  /** Non-terminal local closing orders on this contract (prevents rapid double-close before async refresh). */
  localClosingOrders?: LocalOrderRecord[];
  /** When evaluating a limit walk / replace of an existing closing order, credit back its qty. */
  replacingCloseQty?: number;
  replacingBrokerOrderId?: string;
  dailyOpenNotionalUsedCents: number;
  nowMs: number;
  /** Used only in simulated/test mode when local wall-clock is outside US regular trading hours. */
  ignoreMarketClosed?: boolean;
}

export type EvaluateOrderGuardsInput = GuardrailInput;

export function isBrokerOrderOpen(order: BrokerOrder): boolean {
  return WORKING_ORDER_STATE_SET.has(order.state.trim().toLowerCase()) && order.remainingQuantity > 0;
}

/**
 * Sums remaining quantity on open single-leg broker closing orders for an option contract.
 */
export function sumOpenWorkingCloseQty(
  brokerOrders: BrokerOrder[],
  optionId: string,
  closeSide: OptionSide,
  excludeBrokerOrderId?: string,
  accountNumber?: string,
): number {
  let total = 0;
  const targetOptLower = optionId.trim().toLowerCase();
  for (const order of brokerOrders) {
    if (accountNumber && order.accountNumber !== accountNumber) continue;
    if (excludeBrokerOrderId && order.brokerOrderId === excludeBrokerOrderId) continue;
    if (!isBrokerOrderOpen(order)) continue;
    for (const leg of order.legs) {
      if (
        leg.optionId.trim().toLowerCase() === targetOptLower &&
        leg.side === closeSide &&
        leg.positionEffect === 'close'
      ) {
        total += order.remainingQuantity * leg.ratioQuantity;
      }
    }
  }
  return total;
}

/**
 * Sums remaining quantity on non-terminal local closing orders not yet reflected in brokerOrders.
 * Prevents double-closing inside the post-ACK async refresh window.
 */
export function sumUnmatchedLocalCloseQty(
  localOrders: LocalOrderRecord[],
  brokerOrders: BrokerOrder[],
  optionId: string,
  closeSide: OptionSide,
  excludeBrokerOrderId?: string,
  accountNumber?: string,
): number {
  if (localOrders.length === 0) return 0;
  const brokerIds = new Set<string>();
  const brokerRefIds = new Set<string>();
  for (const bo of brokerOrders) {
    if (accountNumber && bo.accountNumber !== accountNumber) continue;
    brokerIds.add(bo.brokerOrderId);
    if (bo.refId) brokerRefIds.add(bo.refId);
  }
  let total = 0;
  const targetOptLower = optionId.trim().toLowerCase();
  const seenIds = new Set<string>();
  for (const lo of localOrders) {
    if (accountNumber && lo.accountNumber !== accountNumber) continue;
    if (TERMINAL_ORDER_STATES.has(lo.state)) continue;
    if (
      lo.optionId.trim().toLowerCase() !== targetOptLower ||
      lo.side !== closeSide ||
      lo.positionEffect !== 'close'
    ) {
      continue;
    }
    if (seenIds.has(lo.id)) continue;
    seenIds.add(lo.id);
    if (excludeBrokerOrderId && lo.brokerOrderId === excludeBrokerOrderId) continue;
    if (lo.brokerOrderId && brokerIds.has(lo.brokerOrderId)) continue;
    if (brokerRefIds.has(lo.refId)) continue;
    total += Math.max(0, lo.quantity - lo.filledQuantity);
  }
  return total;
}

/**
 * Computes available closeable quantity for a held option position,
 * deducting working close orders, collateral holds, and pending exercises so
 * closing orders can NEVER accidentally flip a position.
 */
export function computeAvailableCloseQty(
  position: OptionPosition | null,
  expectedType: 'long' | 'short',
  brokerOrders: BrokerOrder[],
  opts?: {
    replacingCloseQty?: number;
    replacingBrokerOrderId?: string;
    localClosingOrders?: LocalOrderRecord[];
  },
): number {
  if (!position || position.positionType !== expectedType) {
    return 0;
  }
  const closeSide: OptionSide = expectedType === 'long' ? 'sell' : 'buy';
  const replacingCloseQty = Math.max(0, opts?.replacingCloseQty ?? 0);
  const brokerWorkingClose = sumOpenWorkingCloseQty(
    brokerOrders,
    position.optionId,
    closeSide,
    opts?.replacingBrokerOrderId,
    position.accountNumber,
  );
  const unmatchedLocalClose = sumUnmatchedLocalCloseQty(
    opts?.localClosingOrders ?? [],
    brokerOrders,
    position.optionId,
    closeSide,
    opts?.replacingBrokerOrderId,
    position.accountNumber,
  );
  const adjustedPosWorkingClose = Math.max(0, position.workingCloseQty - replacingCloseQty);
  const effectiveWorkingClose = Math.max(adjustedPosWorkingClose, brokerWorkingClose + unmatchedLocalClose);
  const unencumberedMax = Math.max(
    0,
    position.quantity - position.collateralHeldQty - position.pendingExerciseQty,
  );
  const computed = Math.max(0, unencumberedMax - effectiveWorkingClose);
  const adjustedPosAvailable = Math.min(unencumberedMax, position.availableQty + replacingCloseQty);
  return Math.max(0, Math.min(adjustedPosAvailable, computed));
}

export function reconcileOptionPositionsWorkingClose(
  positions: OptionPosition[],
  brokerOrders: BrokerOrder[],
): OptionPosition[] {
  if (positions.length === 0) return positions;
  let anyChanged = false;
  const next = positions.map((p) => {
    const closeSide: OptionSide = p.positionType === 'long' ? 'sell' : 'buy';
    const openWorkingClose = sumOpenWorkingCloseQty(
      brokerOrders,
      p.optionId,
      closeSide,
      undefined,
      p.accountNumber,
    );
    const workingCloseQty = Math.max(Math.max(0, p.workingCloseQty), openWorkingClose);
    const unencumberedMax = Math.max(
      0,
      p.quantity - p.collateralHeldQty - p.pendingExerciseQty,
    );
    const computedAvailable = Math.max(0, unencumberedMax - workingCloseQty);
    const availableQty = Math.max(
      0,
      Math.min(Math.min(unencumberedMax, p.availableQty), computedAvailable),
    );
    if (p.workingCloseQty === workingCloseQty && p.availableQty === availableQty) {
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

/**
 * Unbypassable server-side pre-trade risk & safety evaluation.
 * Evaluates all checks so both preview and submit receive full diagnostics.
 */
export function evaluateOrderGuards(input: GuardrailInput): GuardEvaluation {
  const {
    intent,
    policy,
    transportState,
    account,
    portfolio,
    quote,
    position,
    brokerOrders,
    lockingLocalOrders,
    localClosingOrders = [],
    replacingCloseQty = 0,
    replacingBrokerOrderId,
    nowMs,
    ignoreMarketClosed = false,
  } = input;

  const combinedLocalClosingOrders: LocalOrderRecord[] = [
    ...localClosingOrders,
    ...lockingLocalOrders.filter((o) => o.positionEffect === 'close'),
  ];

  const checks: GuardCheckResult[] = [];
  const effectiveCaps = resolveEffectiveRiskCaps(policy, portfolio);
  const { side, positionEffect } = actionToSideEffect(intent.action);
  const isOpening = positionEffect === 'open';
  const isClosing = positionEffect === 'close';

  const multiplier = quote?.multiplier ?? position?.multiplier ?? 100;
  const orderType = intent.orderType ?? 'limit';
  const effectivePriceForSizing =
    orderType === 'market'
      ? side === 'buy'
        ? (quote?.askSubCents || quote?.markSubCents || intent.limitPriceSubCents)
        : (quote?.bidSubCents || quote?.markSubCents || intent.limitPriceSubCents)
      : orderType === 'smart_chase'
        ? quote
          ? side === 'buy'
            ? quote.askSubCents > 0
              ? roundToTick(quote.askSubCents, quote.minTicks, 'up')
              : quote.markSubCents > 0
                ? roundToTick(quote.markSubCents, quote.minTicks, 'up')
                : 0
            : quote.bidSubCents > 0
              ? roundToTick(quote.bidSubCents, quote.minTicks, 'down')
              : quote.markSubCents > 0
                ? roundToTick(quote.markSubCents, quote.minTicks, 'down')
                : 0
          : 0
        : intent.limitPriceSubCents;

  const estimatedNotionalCents = computeNotionalCents(
    effectivePriceForSizing,
    intent.quantity,
    multiplier,
  );
  const estimatedCollateralCents =
    intent.action === 'STO'
      ? computeEstimatedShortCollateralCents({
          optionType: intent.optionType,
          strikeSubCents: intent.strikeSubCents,
          limitPriceSubCents: effectivePriceForSizing,
          quantity: intent.quantity,
          multiplier,
        })
      : 0;

  // 1. Live mode gate
  if (policy.mode !== 'LIVE') {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.READ_ONLY_MODE,
      severity: 'BLOCK',
      message: 'Better Robinhood is in READ_ONLY mode. Switch Risk Policy to LIVE to submit orders.',
    });
  }

  // 2. Transport / SchemaGuard gate
  if (transportState === 'SCHEMA_MISMATCH') {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.SCHEMA_MISMATCH,
      severity: 'BLOCK',
      message: 'Order mutations are hard-locked due to Robinhood MCP schema drift/mismatch.',
    });
  } else if (transportState !== 'READY') {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.TRANSPORT_NOT_READY,
      severity: 'BLOCK',
      message: `MCP transport is not ready (current state: ${transportState}).`,
    });
  }

  // 3. Account & agentic_allowed gate
  if (!account) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.ACCOUNT_NOT_FOUND,
      severity: 'BLOCK',
      message: `Account ${intent.accountNumber} was not found in connected Robinhood accounts.`,
    });
  } else if (!account.agenticAllowed) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.AGENTIC_TRADING_DISABLED,
      severity: 'BLOCK',
      message: `Account ${account.accountNumber} does not have agentic_allowed enabled.`,
    });
  }

  // 4. Hard contract lock check (non-terminal in-flight mutations on same account + optionId)
  const intentOptLower = intent.optionId.trim().toLowerCase();
  const activeLocks = lockingLocalOrders.filter(
    (o) =>
      o.optionId.trim().toLowerCase() === intentOptLower &&
      o.accountNumber === intent.accountNumber &&
      CONTRACT_LOCKING_STATES.has(o.state),
  );
  if (activeLocks.length > 0) {
    const lockStates = [...new Set(activeLocks.map((o) => o.state))].join(', ');
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.CONTRACT_LOCKED,
      severity: 'BLOCK',
      message: `Contract ${intent.optionId} is locked by an in-flight local order (${lockStates}). Wait for completion or resolve manually.`,
    });
  }

  // 5. Market order policy check + quote presence, freshness, liquidity/spread, min_ticks, and tiered collar
  if (orderType === 'market' && !policy.allowMarketOrders) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.MARKET_ORDERS_DISABLED,
      severity: 'BLOCK',
      message: 'Market option orders are disabled in Risk Settings. Enable Market Orders or use SMART / LIMIT.',
    });
  }

  let quoteAgeMs = Number.MAX_SAFE_INTEGER;
  let spreadBps = 10_000;

  if (!quote) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.QUOTE_UNAVAILABLE,
      severity: 'BLOCK',
      message: 'No live option quote available for this contract.',
    });
  } else {
    quoteAgeMs = Math.max(0, nowMs - quote.quoteAsOfMs);
    spreadBps = computeSpreadBps(quote.bidSubCents, quote.askSubCents);

    const isCrossedQuote =
      quote.bidSubCents > 0 &&
      quote.askSubCents > 0 &&
      quote.bidSubCents > quote.askSubCents;
    if (isCrossedQuote) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.CROSSED_QUOTE,
        severity: 'BLOCK',
        message: `Option quote is crossed (bid ${formatSubCentsDisplay(quote.bidSubCents)} > ask ${formatSubCentsDisplay(quote.askSubCents)}). Order blocked until valid NBBO resumes.`,
      });
    }

    if (quote.overnightStaleRth) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.STALE_OVERNIGHT_RTH_QUOTE,
        severity: 'BLOCK',
        message:
          'Overnight GTH quote is still showing a stale RTH close (live 24/5 mark unavailable). Wait for live overnight enrichment before submitting.',
      });
    }

    // Decoupled quote freshness (based strictly on MCP poll timestamp, NOT trade recency)
    if (quoteAgeMs > policy.frozenQuoteBlockMs) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.QUOTE_FROZEN,
        severity: 'BLOCK',
        message: `Quote is frozen (${(quoteAgeMs / 1000).toFixed(1)}s old > ${(policy.frozenQuoteBlockMs / 1000).toFixed(0)}s limit). Refresh before submitting.`,
      });
    } else if (quoteAgeMs > policy.staleQuoteWarningMs) {
      checks.push({
        allowed: true,
        code: GUARD_CHECK_CODES.QUOTE_STALE,
        severity: 'WARN',
        message: `Quote is stale (${(quoteAgeMs / 1000).toFixed(1)}s old > ${(policy.staleQuoteWarningMs / 1000).toFixed(0)}s threshold).`,
      });
    }

    // Decoupled liquidity warnings (never treated as stale quotes)
    if (quote.bidSubCents === 0) {
      checks.push({
        allowed: true,
        code: GUARD_CHECK_CODES.ZERO_BID_ILLIQUID,
        severity: 'WARN',
        message: 'Contract has a $0.00 bid (illiquid market). Verify limit price carefully.',
      });
    }

    if (quote.overnightMarkOnly && !quote.overnightStaleRth) {
      checks.push({
        allowed: true,
        code: GUARD_CHECK_CODES.WIDE_SPREAD_ACKNOWLEDGED,
        severity: 'WARN',
        message: isClosing
          ? 'Overnight GTH quote provides live 15s mark only (NBBO bid/ask paused outside RTH); closing exit permitted.'
          : 'Overnight GTH quote provides live 15s mark only (NBBO bid/ask paused outside RTH). Verify limit price carefully.',
      });
    } else if (!isCrossedQuote && !quote.overnightStaleRth && spreadBps > policy.spreadWarningBps) {
      checks.push({
        allowed: true,
        code: GUARD_CHECK_CODES.WIDE_SPREAD_ACKNOWLEDGED,
        severity: 'WARN',
        message: `Wide bid/ask spread: ${(spreadBps / 100).toFixed(1)}% (${spreadBps} bps > ${policy.spreadWarningBps} bps threshold).`,
      });
    }

    // Market order specific liquidity checks
    if (orderType === 'market') {
      if (side === 'sell' && quote.bidSubCents <= 0) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.MARKET_SELL_ZERO_BID,
          severity: 'BLOCK',
          message: 'Market sell blocked: contract bid is $0.00 (no resting buyers). Use a Limit order instead.',
        });
      }
      if (side === 'buy' && quote.askSubCents <= 0) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.MARKET_BUY_ZERO_ASK,
          severity: 'BLOCK',
          message: 'Market buy blocked: contract ask is $0.00 (no resting sellers). Use a Limit order instead.',
        });
      }
    }

    // SMART Auto-Walk requires a valid live NBBO quote OR an enriched GTH overnightMarkOnly mark
    // outside RTH so sizing/risk caps never evaluate against $0.00 (stale RTH overnight quotes
    // and stale overnightMarkOnly flags lingering into RTH remain blocked).
    const smartSessionRouting = resolveOptionSessionRouting({
      nowMs,
      symbol: intent.symbol,
      expirationDate: intent.expirationDate,
      settleOnOpen: quote.settleOnOpen ?? position?.settleOnOpen,
      overnightMarkOnly: quote.overnightMarkOnly,
      overnightStaleRth: quote.overnightStaleRth,
      markSubCents: quote.markSubCents,
      ignoreMarketClosed,
    });
    const hasEnrichedOvernightMark =
      smartSessionRouting.hasGthLiveMark &&
      (ignoreMarketClosed || !smartSessionRouting.isRthSession);
    if (
      orderType === 'smart_chase' &&
      (effectivePriceForSizing <= 0 ||
        (!hasEnrichedOvernightMark &&
          (side === 'buy' ? quote.askSubCents <= 0 : quote.bidSubCents <= 0)))
    ) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.SMART_CHASE_NO_VALID_QUOTE,
        severity: 'BLOCK',
        message: 'SMART Auto-Walk blocked: contract has no valid live NBBO quote ($0.00). Use a Limit order instead.',
      });
    }

    // 3-field min_ticks & tiered fat-finger collar checks apply to explicit LIMIT orders
    if (orderType === 'limit') {
      if (!isValidTickPrice(intent.limitPriceSubCents, quote.minTicks)) {
        const tick = getTickForPrice(intent.limitPriceSubCents, quote.minTicks);
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.INVALID_TICK_INCREMENT,
          severity: 'BLOCK',
          message: `Limit price ${formatSubCentsDisplay(intent.limitPriceSubCents)} violates contract min_ticks increment (${formatSubCentsDisplay(tick)} at this price level).`,
        });
      }

      if (
        intent.panicFloorSubCents !== undefined &&
        !isValidTickPrice(intent.panicFloorSubCents, quote.minTicks)
      ) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.INVALID_PANIC_FLOOR_TICK,
          severity: 'BLOCK',
          message: `Panic floor ${formatSubCentsDisplay(intent.panicFloorSubCents)} is not a valid tick increment.`,
        });
      }

      if (
        intent.panicCeilingSubCents !== undefined &&
        !isValidTickPrice(intent.panicCeilingSubCents, quote.minTicks)
      ) {
        checks.push({
          allowed: false,
          code: GUARD_CHECK_CODES.INVALID_PANIC_CEILING_TICK,
          severity: 'BLOCK',
          message: `Panic ceiling ${formatSubCentsDisplay(intent.panicCeilingSubCents)} is not a valid tick increment.`,
        });
      }

      // Tiered fat-finger limit collar:
      //   ref < $1.00  -> max(25% of ref, 2 * minTick)
      //   ref >= $1.00 -> max(15% of ref, $0.15)
      const refSubCents =
        quote.bidSubCents > 0 && quote.askSubCents > 0
          ? Math.round((quote.bidSubCents + quote.askSubCents) / 2)
          : quote.markSubCents > 0
            ? quote.markSubCents
            : quote.askSubCents || quote.bidSubCents || quote.lastTradeSubCents;

      if (refSubCents > 0) {
        const refTick = getTickForPrice(refSubCents, quote.minTicks);
        const collarBandSubCents =
          refSubCents < 10_000
            ? Math.max(Math.round(refSubCents * 0.25), 2 * refTick)
            : Math.max(Math.round(refSubCents * 0.15), 1_500);

        const deviation = Math.abs(intent.limitPriceSubCents - refSubCents);
        if (deviation > collarBandSubCents) {
          const coveredByPanicFloor =
            side === 'sell' &&
            intent.panicFloorSubCents !== undefined &&
            isValidTickPrice(intent.panicFloorSubCents, quote.minTicks) &&
            intent.limitPriceSubCents >= intent.panicFloorSubCents;

          const coveredByPanicCeiling =
            side === 'buy' &&
            intent.panicCeilingSubCents !== undefined &&
            isValidTickPrice(intent.panicCeilingSubCents, quote.minTicks) &&
            intent.limitPriceSubCents <= intent.panicCeilingSubCents;

          if (intent.ackCollarOverride || coveredByPanicFloor || coveredByPanicCeiling) {
            checks.push({
              allowed: true,
              code: GUARD_CHECK_CODES.COLLAR_OVERRIDE_ACCEPTED,
              severity: 'WARN',
              message: `Limit ${formatSubCentsDisplay(intent.limitPriceSubCents)} outside fat-finger collar (±${formatSubCentsDisplay(collarBandSubCents)} from ${formatSubCentsDisplay(refSubCents)}); override accepted.`,
            });
          } else {
            checks.push({
              allowed: false,
              code: GUARD_CHECK_CODES.COLLAR_BREACH,
              severity: 'BLOCK',
              message: `Limit ${formatSubCentsDisplay(intent.limitPriceSubCents)} breaches tiered fat-finger collar (±${formatSubCentsDisplay(collarBandSubCents)} around ${formatSubCentsDisplay(refSubCents)}). Confirm collar override or set valid panic bound.`,
              requiresAck: 'COLLAR',
            });
          }
        }
      }
    }
  }

  // 6. Full 4-way position & buying-power checks (BTO / STC / STO / BTC)
  if (intent.action === 'STC') {
    const closeOpts = {
      replacingCloseQty,
      replacingBrokerOrderId,
      localClosingOrders: combinedLocalClosingOrders,
    };
    const availableLongQty = computeAvailableCloseQty(position, 'long', brokerOrders, closeOpts);
    if (position?.positionType !== 'long') {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.NO_LONG_POSITION_TO_CLOSE,
        severity: 'BLOCK',
        message: 'STC blocked: no long position held for this contract (prevents accidental short flip).',
      });
    } else if (intent.quantity > availableLongQty) {
      const workingClose = Math.max(
        Math.max(0, position.workingCloseQty - Math.max(0, replacingCloseQty)),
        sumOpenWorkingCloseQty(brokerOrders, intent.optionId, 'sell', replacingBrokerOrderId, intent.accountNumber) +
          sumUnmatchedLocalCloseQty(
            combinedLocalClosingOrders,
            brokerOrders,
            intent.optionId,
            'sell',
            replacingBrokerOrderId,
            intent.accountNumber,
          ),
      );
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_LONG_QTY,
        severity: 'BLOCK',
        message: `STC qty ${intent.quantity} exceeds available closeable long qty ${availableLongQty} (held=${position.quantity}, workingClose=${workingClose}, collateral=${position.collateralHeldQty}, pendingEx=${position.pendingExerciseQty}).`,
      });
    }
  } else if (intent.action === 'BTC') {
    const closeOpts = {
      replacingCloseQty,
      replacingBrokerOrderId,
      localClosingOrders: combinedLocalClosingOrders,
    };
    const availableShortQty = computeAvailableCloseQty(position, 'short', brokerOrders, closeOpts);
    if (position?.positionType !== 'short') {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.NO_SHORT_POSITION_TO_CLOSE,
        severity: 'BLOCK',
        message: 'BTC blocked: no short position held for this contract (prevents accidental long flip).',
      });
    } else if (intent.quantity > availableShortQty) {
      const workingClose = Math.max(
        Math.max(0, position.workingCloseQty - Math.max(0, replacingCloseQty)),
        sumOpenWorkingCloseQty(brokerOrders, intent.optionId, 'buy', replacingBrokerOrderId, intent.accountNumber) +
          sumUnmatchedLocalCloseQty(
            combinedLocalClosingOrders,
            brokerOrders,
            intent.optionId,
            'buy',
            replacingBrokerOrderId,
            intent.accountNumber,
          ),
      );
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHORT_QTY,
        severity: 'BLOCK',
        message: `BTC qty ${intent.quantity} exceeds available closeable short qty ${availableShortQty} (held=${position.quantity}, workingClose=${workingClose}, collateral=${position.collateralHeldQty}, pendingEx=${position.pendingExerciseQty}).`,
      });
    }
  } else if (intent.action === 'STO') {
    if (
      position &&
      position.optionId.trim().toLowerCase() === intent.optionId.trim().toLowerCase() &&
      position.accountNumber === intent.accountNumber &&
      position.positionType === 'long' &&
      position.quantity > 0
    ) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.CONFLICTING_OPEN_SIDE_EXISTING_LONG,
        severity: 'BLOCK',
        message: `STO blocked: account already holds a long position (${position.quantity}x) in this contract. Close the long position with STC first.`,
      });
    }
    if (!policy.allowShortOptions) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.SHORT_OPTIONS_DISABLED,
        severity: 'BLOCK',
        message: 'Sell-to-Open (STO) is disabled by current Risk Policy.',
      });
    }
    checks.push({
      allowed: true,
      code: GUARD_CHECK_CODES.STO_ESTIMATE,
      severity: 'INFO',
      message: `Estimated credit ${formatCentsDisplay(estimatedNotionalCents)} · estimated collateral ${formatCentsDisplay(estimatedCollateralCents)}.`,
    });
    if (!portfolio) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.PORTFOLIO_UNAVAILABLE,
        severity: 'BLOCK',
        message: 'Account buying power not loaded — refresh before opening new positions.',
      });
    } else if (estimatedCollateralCents > portfolio.optionsBuyingPowerCents) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.INSUFFICIENT_OPTIONS_BUYING_POWER,
        severity: 'BLOCK',
        message: `Estimated collateral ${formatCentsDisplay(estimatedCollateralCents)} exceeds options buying power ${formatCentsDisplay(portfolio.optionsBuyingPowerCents)}.`,
      });
    }
  } else if (intent.action === 'BTO') {
    if (
      position &&
      position.optionId.trim().toLowerCase() === intent.optionId.trim().toLowerCase() &&
      position.accountNumber === intent.accountNumber &&
      position.positionType === 'short' &&
      position.quantity > 0
    ) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.CONFLICTING_OPEN_SIDE_EXISTING_SHORT,
        severity: 'BLOCK',
        message: `BTO blocked: account already holds a short position (${position.quantity}x) in this contract. Close the short position with BTC first.`,
      });
    }
    if (!portfolio) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.PORTFOLIO_UNAVAILABLE,
        severity: 'BLOCK',
        message: 'Account buying power not loaded — refresh before opening new positions.',
      });
    } else if (estimatedNotionalCents > portfolio.optionsBuyingPowerCents) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.INSUFFICIENT_OPTIONS_BUYING_POWER,
        severity: 'BLOCK',
        message: `Order notional ${formatCentsDisplay(estimatedNotionalCents)} exceeds options buying power ${formatCentsDisplay(portfolio.optionsBuyingPowerCents)}.`,
      });
    }
  }

  // 7. Account-size-proportional exposure caps: strictly OPENING (BTO & STO) only!
  // Closing orders (STC & BTC) are ALWAYS exempt so caps never trap exits.
  if (isOpening) {
    const openingExposureCents =
      intent.action === 'STO'
        ? Math.max(estimatedNotionalCents, estimatedCollateralCents)
        : estimatedNotionalCents;

    if (openingExposureCents > effectiveCaps.maxOrderNotionalCents) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.MAX_ORDER_NOTIONAL_EXCEEDED,
        severity: 'BLOCK',
        message: `Opening exposure ${formatCentsDisplay(openingExposureCents)} exceeds effective per-order cap ${formatCentsDisplay(effectiveCaps.maxOrderNotionalCents)} (${effectiveCaps.source}).`,
      });
    }

    if (
      effectiveCaps.maxContractsPerOrder !== null &&
      intent.quantity > effectiveCaps.maxContractsPerOrder
    ) {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.MAX_CONTRACTS_EXCEEDED,
        severity: 'BLOCK',
        message: `Opening qty ${intent.quantity} exceeds max contracts per order (${effectiveCaps.maxContractsPerOrder}).`,
      });
    }
  } else if (isClosing) {
    checks.push({
      allowed: true,
      code: GUARD_CHECK_CODES.CLOSING_EXEMPT_FROM_CAPS,
      severity: 'INFO',
      message: 'Closing order (STC/BTC) is exempt from opening exposure & contract caps.',
    });
  }

  // 8. Market hours / holiday / extended-hours (GTH/Curb) / all-hours index / 0DTE ack gate
  const sessionRouting = resolveOptionSessionRouting({
    nowMs,
    symbol: intent.symbol,
    expirationDate: intent.expirationDate,
    settleOnOpen: quote?.settleOnOpen ?? position?.settleOnOpen,
    overnightMarkOnly: quote?.overnightMarkOnly,
    overnightStaleRth: quote?.overnightStaleRth,
    markSubCents: quote?.markSubCents,
    ignoreMarketClosed,
  });
  const market = sessionRouting.session;
  if (!ignoreMarketClosed && market.state === 'CLOSED' && !sessionRouting.allHoursEligible) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.MARKET_CLOSED,
      severity: 'BLOCK',
      message: `US options market is closed (${market.label}).`,
    });
  } else if (!ignoreMarketClosed && (market.state === 'EXTENDED_CURB' || sessionRouting.isAllHoursQueued)) {
    if (orderType === 'market') {
      checks.push({
        allowed: false,
        code: GUARD_CHECK_CODES.EXTENDED_HOURS_MARKET_ORDER_BLOCKED,
        severity: 'BLOCK',
        message:
          'Extended / All-Hours (GTH/Curb): Market orders are not accepted outside 9:30–16:15 ET. Use Limit or SMART.',
      });
    } else {
      checks.push({
        allowed: true,
        code: GUARD_CHECK_CODES.PRE_MARKET_QUEUED,
        severity: 'WARN',
        message:
          market.state === 'EXTENDED_CURB'
            ? `${market.label} — routing live extended-hours limit order.`
            : `All-Hours Index Routing (${market.label}) — routing extended/overnight limit order.`,
      });
    }
  } else if (market.state === 'EARLY_CLOSE_SOON') {
    checks.push({
      allowed: true,
      code: GUARD_CHECK_CODES.EARLY_CLOSE_SOON,
      severity: 'WARN',
      message: `Market early close approaching (${market.label}).`,
    });
  }

  const dte = computeDte(intent.expirationDate, nowMs);
  if (dte < 0) {
    checks.push({
      allowed: false,
      code: GUARD_CHECK_CODES.CONTRACT_EXPIRED,
      severity: 'BLOCK',
      message: `Contract expiration ${intent.expirationDate} is in the past (DTE=${dte}).`,
    });
  } else if (dte === 0) {
    checks.push({
      allowed: true,
      code: GUARD_CHECK_CODES.ZERO_DTE_ACKNOWLEDGED,
      severity: 'WARN',
      message: '0DTE contract expires today.',
    });
  }

  const allowed = !checks.some((c) => c.severity === 'BLOCK' || !c.allowed);

  return {
    allowed,
    checks,
    estimatedNotionalCents,
    estimatedCollateralCents,
    spreadBps,
    quoteAgeMs: quote ? quoteAgeMs : -1,
    effectiveMaxOrderNotionalCents: effectiveCaps.maxOrderNotionalCents,
  };
}
