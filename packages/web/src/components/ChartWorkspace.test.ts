import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BrokerOrder,
  EquityBrokerOrder,
  GexProfileResponse,
  PriceTrigger,
} from '@better-robinhood/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  applyStagedLimitToEquityTicketHost,
  formatStagedEquityLimitPrice,
  resolvePrimarySubmitTicketHandle,
  type StagedEquityTicketProgress,
} from '../App';
import { formatActivityOrderLabel } from './ChartBottomDock';
import { resolveChartDockTradeTarget } from './ChartRightDock';
import {
  attachDockResizeListeners,
  filterTriggersForChartSymbol,
  filterWorkingOrdersForChartSymbol,
  mergeGexProfileOnError,
  mergePolledBarsState,
  resolveTradeDrawerProps,
} from './ChartWorkspace';
import type { CandleBar } from '../lib/chartsAndAnalytics';

const componentsDir = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(componentsDir, '..');

function makeTrigger(overrides: Partial<PriceTrigger> = {}): PriceTrigger {
  return {
    id: 'trig-1',
    ocoGroupId: null,
    accountNumber: 'ACCT-1',
    assetClass: 'option',
    optionId: 'opt-spxw-5800p',
    underlyingSymbol: 'SPXW',
    contractLabel: 'SPXW 5800P 12/18',
    positionType: 'long',
    priceBasis: 'UNDERLYING',
    triggerRole: 'EXIT',
    quantity: null,
    condition: 'GTE',
    targetUnderlyingSubCents: 58_200_000,
    trailOffsetSubCents: null,
    trailPercentBps: null,
    trailWatermarkSubCents: null,
    exitPercent: 100,
    exitStyle: 'SMART',
    confirmTicks: 1,
    consecutiveHits: 0,
    lastObservedUnderlyingSubCents: null,
    status: 'ARMED',
    firedOrderId: null,
    statusReason: null,
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    ...overrides,
  };
}

function makeBar(timeSec: number, close: number): CandleBar {
  return {
    timeSec,
    open: close - 0.5,
    high: close + 0.5,
    low: close - 1,
    close,
    volume: 1_000,
  };
}

function makeGex(symbol: string): GexProfileResponse {
  return {
    ok: true,
    symbol,
    spotSubCents: 6_000_000,
    asOfMs: 1_000,
    expirationsIncluded: ['2026-12-18'],
    availableExpirations: ['2026-12-18'],
    netGexDollars: 12_500_000,
    callWallStrikeSubCents: 6_050_000,
    putWallStrikeSubCents: 5_950_000,
    gammaFlipStrikeSubCents: 6_000_000,
    maxPainStrikeSubCents: 6_000_000,
    topOiStrikeSubCents: 6_000_000,
    strikes: [],
  };
}

describe('P1-W1: App.tsx handleSelectAccount disarms execution safety state', () => {
  it('resets safetyMode to SAFE, clears armedExpiresAtMs and directFireEnabled, and flushes disarm on account switch', () => {
    const appSrc = readFileSync(resolve(srcDir, 'App.tsx'), 'utf8');
    const startIdx = appSrc.indexOf('const handleSelectAccount = useCallback(');
    const endIdx = appSrc.indexOf('const handleToggleTradingMode = useCallback(');
    expect(startIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(startIdx);

    const block = appSrc.slice(startIdx, endIdx);
    expect(block).toContain("safetyModeRef.current = 'SAFE'");
    expect(block).toContain("setSafetyMode('SAFE')");
    expect(block).toContain('armedExpiresAtMsRef.current = 0');
    expect(block).toContain('setArmedExpiresAtMs(0)');
    expect(block).toContain('directFireEnabledRef.current = false');
    expect(block).toContain('setDirectFireEnabled(false)');
    expect(block).toContain('flushSafetyDisarm()');
    expect(block).toContain('[applyIncomingSnapshot, flushSafetyDisarm, pushToast]');
  });
});

describe('P1-W7: ChartRightDock cash-index guard & staged limit forwarding to trade drawer', () => {
  it('routes all cash index symbols and index option aliases to option assetClass instead of equity', () => {
    const cashIndexes = [
      'SPX',
      'XSP',
      'NDX',
      'RUT',
      'VIX',
      'DJX',
      'OEX',
      'XEO',
      'MRUT',
      'SPXW',
      'NDXP',
      'RUTW',
      'VIXW',
    ];
    for (const sym of cashIndexes) {
      expect(resolveChartDockTradeTarget(sym, 5800.25, 'buy')).toEqual({
        assetClass: 'option',
      });
    }

    expect(resolveChartDockTradeTarget('SPY', 590.0, 'buy')).toEqual({
      assetClass: 'equity',
      limitPriceDollars: 590,
      side: 'buy',
    });
    expect(resolveChartDockTradeTarget('nvda', 135.5)).toEqual({
      assetClass: 'equity',
      limitPriceDollars: 135.5,
    });
  });

  it('formats staged equity limit prices cleanly to broker tick increments', () => {
    expect(formatStagedEquityLimitPrice(590)).toBe('590.00');
    expect(formatStagedEquityLimitPrice(590.126)).toBe('590.13');
    expect(formatStagedEquityLimitPrice(0.4525)).toBe('0.4525');
    expect(formatStagedEquityLimitPrice(0)).toBeNull();
    expect(formatStagedEquityLimitPrice(-10)).toBeNull();
    expect(formatStagedEquityLimitPrice(Number.NaN)).toBeNull();
  });

  it('switches mounted EquityTicket controls to Limit @ clicked price without re-clicking controls across Suspense/render phases', () => {
    const clicked: string[] = [];
    const dispatchedEvents: string[] = [];
    let limitInputMounted = false;
    let ticketMounted = false;

    const makeBtn = (label: string) =>
      ({
        textContent: label,
        click: () => {
          clicked.push(label);
          if (label === 'Limit') {
            limitInputMounted = true;
          }
        },
      }) as unknown as HTMLButtonElement;

    const mockButtons = [
      makeBtn('Buy SPY'),
      makeBtn('Sell SPY'),
      makeBtn('SMART'),
      makeBtn('Limit'),
      makeBtn('Shares'),
      makeBtn('Dollars ($)'),
    ];

    const mockInput = {
      value: '595.00',
      dispatchEvent: (ev: Event) => {
        dispatchedEvents.push(ev.type);
        return true;
      },
    } as unknown as HTMLInputElement;

    const mockTicketRoot = {
      querySelectorAll: (sel: string) => (sel === 'button' ? mockButtons : []),
      querySelector: (sel: string) =>
        sel === 'input[aria-label="Equity limit price"]' && limitInputMounted ? mockInput : null,
    } as unknown as HTMLElement;

    const mockHost = {
      querySelector: (sel: string) =>
        sel === '[data-equity-ticket="true"]' && ticketMounted ? mockTicketRoot : null,
    } as unknown as ParentNode;

    const progress: StagedEquityTicketProgress = {
      sideAndSizingTriggered: false,
      limitClicked: false,
    };

    // Phase 1: Suspense fallback (ticket not mounted yet) -> returns false, no clicks
    expect(
      applyStagedLimitToEquityTicketHost(mockHost, {
        symbol: 'SPY',
        limitPriceDollars: 590,
        side: 'buy',
        progress,
      }),
    ).toBe(false);
    expect(clicked).toEqual([]);

    // Phase 2: Ticket mounts; first pass clicks Buy SPY -> Shares -> Limit and sets limit input to 590.00
    ticketMounted = true;
    expect(
      applyStagedLimitToEquityTicketHost(mockHost, {
        symbol: 'SPY',
        limitPriceDollars: 590,
        side: 'buy',
        progress,
      }),
    ).toBe(true);
    expect(clicked).toEqual(['Buy SPY', 'Shares', 'Limit']);
    expect(mockInput.value).toBe('590.00');
    expect(dispatchedEvents).toEqual(['input']);

    // Phase 3: Ticket was in Dollars ($) mode where Limit button is initially disabled until React commits Shares
    clicked.length = 0;
    dispatchedEvents.length = 0;
    limitInputMounted = false;
    mockInput.value = '595.00';
    let limitDisabled = true;
    const dollarsModeButtons = [
      makeBtn('Buy SPY'),
      makeBtn('Sell SPY'),
      {
        textContent: 'Shares',
        disabled: false,
        click: () => {
          clicked.push('Shares');
        },
      } as unknown as HTMLButtonElement,
      {
        textContent: 'Limit',
        get disabled() {
          return limitDisabled;
        },
        click: () => {
          if (limitDisabled) return;
          clicked.push('Limit');
        },
      } as unknown as HTMLButtonElement,
    ];
    (mockTicketRoot as unknown as { querySelectorAll: (s: string) => unknown[] }).querySelectorAll =
      (s: string) => (s === 'button' ? dollarsModeButtons : []);
    const progressDollars: StagedEquityTicketProgress = {
      sideAndSizingTriggered: false,
      limitClicked: false,
    };

    // Pass A: clicks Sell SPY & Shares, sees Limit is disabled -> returns false without marking limitClicked
    expect(
      applyStagedLimitToEquityTicketHost(mockHost, {
        symbol: 'SPY',
        limitPriceDollars: 588.5,
        side: 'sell',
        progress: progressDollars,
      }),
    ).toBe(false);
    expect(clicked).toEqual(['Sell SPY', 'Shares']);
    expect(progressDollars).toEqual({ sideAndSizingTriggered: true, limitClicked: false });

    // Pass B: React commits sizingMode='shares' and removes disabled attr -> clicks Limit, waits for input
    limitDisabled = false;
    expect(
      applyStagedLimitToEquityTicketHost(mockHost, {
        symbol: 'SPY',
        limitPriceDollars: 588.5,
        side: 'sell',
        progress: progressDollars,
      }),
    ).toBe(false);
    expect(clicked).toEqual(['Sell SPY', 'Shares', 'Limit']);
    expect(progressDollars).toEqual({ sideAndSizingTriggered: true, limitClicked: true });

    // Pass C: MutationObserver fires after React mounts the limit input -> sets value without re-clicking buttons
    limitInputMounted = true;
    expect(
      applyStagedLimitToEquityTicketHost(mockHost, {
        symbol: 'SPY',
        limitPriceDollars: 588.5,
        side: 'sell',
        progress: progressDollars,
      }),
    ).toBe(true);
    expect(clicked).toEqual(['Sell SPY', 'Shares', 'Limit']);
    expect(mockInput.value).toBe('588.50');
    expect(dispatchedEvents).toEqual(['input']);
  });

  it('scopes trade drawer staged limitPriceDollars/side to opening symbol and coerces cash indexes to option', () => {
    const spyDrawer = {
      symbol: 'SPY',
      assetClass: 'equity' as const,
      limitPriceDollars: 589.5,
      side: 'buy' as const,
      seq: 3,
    };

    // Same equity symbol forwards staged price, side, and requestSeq
    expect(resolveTradeDrawerProps(spyDrawer, 'SPY')).toEqual({
      symbol: 'SPY',
      assetClass: 'equity',
      limitPriceDollars: 589.5,
      side: 'buy',
      requestSeq: 3,
    });

    // Switching chart tab to NVDA strips SPY's stale staged limitPriceDollars/side
    expect(resolveTradeDrawerProps(spyDrawer, 'NVDA')).toEqual({
      symbol: 'NVDA',
      assetClass: 'equity',
    });

    // Switching chart tab to cash index SPX coerces assetClass to 'option' and strips equity limit
    expect(resolveTradeDrawerProps(spyDrawer, 'SPX')).toEqual({
      symbol: 'SPX',
      assetClass: 'option',
    });
  });

  it('wires ChartRightDock Heatmap/Trades through resolveChartDockTradeTarget and forwards limitPriceDollars/side/requestSeq to App', () => {
    const rightDockSrc = readFileSync(resolve(componentsDir, 'ChartRightDock.tsx'), 'utf8');
    const workspaceSrc = readFileSync(resolve(componentsDir, 'ChartWorkspace.tsx'), 'utf8');
    const appSrc = readFileSync(resolve(srcDir, 'App.tsx'), 'utf8');

    expect(rightDockSrc).toContain("onOpenTradeDrawer?.('equity', lvl.priceDollars, 'buy')");
    expect(rightDockSrc).toContain("onOpenTradeDrawer?.('equity', lvl.priceDollars, 'sell')");
    expect(rightDockSrc).toContain('resolveChartDockTradeTarget(\n                            normalizedSymbol,\n                            bucket.priceDollars,');
    expect(rightDockSrc).toContain('resolveChartDockTradeTarget(\n                            normalizedSymbol,\n                            print.priceDollars,');

    expect(workspaceSrc).toContain('...resolveTradeDrawerProps(tradeDrawer, currentSymbol)');

    expect(appSrc).toContain('<ChartDrawerEquityTicket');
    expect(appSrc).toContain('limitPriceDollars={limitPriceDollars}');
    expect(appSrc).toContain('side={drawerSide}');
    expect(appSrc).toContain('requestSeq={requestSeq}');
    expect(appSrc).toContain("attributeFilter: ['disabled']");
    expect(appSrc).toContain('window.requestAnimationFrame');
  });
});

describe('P1-W8: Cmd/Ctrl+Enter dispatches to whichever ticket ref is mounted in ChartWorkspace drawer', () => {
  it('falls back to the mounted ticket ref when deskTicketMode differs from the open ChartWorkspace drawer asset class', () => {
    const optSubmit = vi.fn();
    const eqSubmit = vi.fn();
    const optHandle = { triggerPrimarySubmit: optSubmit };
    const eqHandle = { triggerPrimarySubmit: eqSubmit };

    // ChartWorkspace Shares drawer open while Desk View deskTicketMode is still 'option'
    resolvePrimarySubmitTicketHandle({
      deskTicketMode: 'option',
      optionTicket: null,
      equityTicket: eqHandle,
    })?.triggerPrimarySubmit();
    expect(eqSubmit).toHaveBeenCalledTimes(1);
    expect(optSubmit).not.toHaveBeenCalled();

    // ChartWorkspace Options drawer open while Desk View deskTicketMode is 'equity'
    resolvePrimarySubmitTicketHandle({
      deskTicketMode: 'equity',
      optionTicket: optHandle,
      equityTicket: null,
    })?.triggerPrimarySubmit();
    expect(optSubmit).toHaveBeenCalledTimes(1);

    // Desk View with both theoretically provided still respects deskTicketMode
    expect(
      resolvePrimarySubmitTicketHandle({
        deskTicketMode: 'equity',
        optionTicket: optHandle,
        equityTicket: eqHandle,
      }),
    ).toBe(eqHandle);
    expect(
      resolvePrimarySubmitTicketHandle({
        deskTicketMode: 'option',
        optionTicket: optHandle,
        equityTicket: eqHandle,
      }),
    ).toBe(optHandle);

    // Closed drawer / neither mounted -> null
    expect(
      resolvePrimarySubmitTicketHandle({
        deskTicketMode: 'option',
        optionTicket: null,
        equityTicket: null,
      }),
    ).toBeNull();
  });
});

describe('P1-W9: ChartBottomDock Activity tab redacts contractLabel in Privacy Mode', () => {
  it('masks equity share quantities and dollar notionals in contractLabel while keeping symbols readable', () => {
    expect(formatActivityOrderLabel('NVDA 500sh', true)).toBe('NVDA ••sh');
    expect(formatActivityOrderLabel('AAPL $25000.00', true)).toBe('AAPL •••••');
    expect(formatActivityOrderLabel('SPY 600C 12/18', true)).toBe('SPY 600C 12/18');

    expect(formatActivityOrderLabel('NVDA 500sh', false)).toBe('NVDA 500sh');
    expect(formatActivityOrderLabel('AAPL $25000.00', false)).toBe('AAPL $25000.00');

    const bottomDockSrc = readFileSync(resolve(componentsDir, 'ChartBottomDock.tsx'), 'utf8');
    expect(bottomDockSrc).toContain('formatActivityOrderLabel(order.contractLabel, privacyMode)');
  });
});

describe('P1-W10 (ChartWorkspace): index aliases, background poll preservation, and dock-resize cleanup', () => {
  it('matches index option aliases (SPXW->SPX, NDXP->NDX, RUTW->RUT, VIXW->VIX) for armed triggers and working orders', () => {
    const triggers: PriceTrigger[] = [
      makeTrigger({ id: 't-spxw', underlyingSymbol: 'SPXW', accountNumber: 'ACCT-1' }),
      makeTrigger({ id: 't-ndxp', underlyingSymbol: 'NDXP', accountNumber: 'ACCT-1' }),
      makeTrigger({ id: 't-rutw', underlyingSymbol: 'RUTW', accountNumber: 'ACCT-1' }),
      makeTrigger({ id: 't-vixw', underlyingSymbol: 'VIXW', accountNumber: 'ACCT-1' }),
      makeTrigger({
        id: 't-cancelled',
        underlyingSymbol: 'SPXW',
        status: 'CANCELLED',
        accountNumber: 'ACCT-1',
      }),
      makeTrigger({
        id: 't-other-acct',
        underlyingSymbol: 'SPXW',
        accountNumber: 'ACCT-2',
      }),
    ];

    expect(filterTriggersForChartSymbol(triggers, 'SPX', 'ACCT-1').map((t) => t.id)).toEqual([
      't-spxw',
    ]);
    expect(filterTriggersForChartSymbol(triggers, 'NDX', 'ACCT-1').map((t) => t.id)).toEqual([
      't-ndxp',
    ]);
    expect(filterTriggersForChartSymbol(triggers, 'RUT', 'ACCT-1').map((t) => t.id)).toEqual([
      't-rutw',
    ]);
    expect(filterTriggersForChartSymbol(triggers, 'VIX', 'ACCT-1').map((t) => t.id)).toEqual([
      't-vixw',
    ]);

    const optOrders: BrokerOrder[] = [
      {
        brokerOrderId: 'ord-spxw',
        refId: 'ref-1',
        accountNumber: 'ACCT-1',
        chainSymbol: 'SPXW',
        isMultiLeg: false,
        orderType: 'limit',
        timeInForce: 'gfd',
        direction: 'debit',
        state: 'confirmed',
        quantity: 1,
        processedQuantity: 0,
        remainingQuantity: 1,
        limitPriceSubCents: 25_000,
        createdAtMs: 1_000,
        updatedAtMs: 1_000,
        isReplaceable: true,
        legs: [],
      },
    ];
    const eqOrders: EquityBrokerOrder[] = [];
    expect(
      filterWorkingOrdersForChartSymbol(eqOrders, optOrders, 'SPX', 'ACCT-1').map(
        (o) => o.brokerOrderId,
      ),
    ).toEqual(['ord-spxw']);
  });

  it('preserves hydrated candles on empty background polls and hydrated GEX on transient poll errors', () => {
    const hydratedBars = [makeBar(1_700_000_000, 580), makeBar(1_700_000_900, 581)];
    const prevState = { scopeKey: 'SPY:15m:24_5', bars: hydratedBars };

    // Silent background poll returns empty -> preserve hydrated bars by reference
    expect(mergePolledBarsState(prevState, 'SPY:15m:24_5', [], true)).toBe(prevState);
    // Manual refresh transiently returns empty on same scope -> still preserve hydrated bars
    expect(mergePolledBarsState(prevState, 'SPY:15m:24_5', [], false)).toBe(prevState);
    // Non-empty refresh replaces bars cleanly
    const newerBars = [...hydratedBars, makeBar(1_700_001_800, 582)];
    expect(mergePolledBarsState(prevState, 'SPY:15m:24_5', newerBars, true)).toEqual({
      scopeKey: 'SPY:15m:24_5',
      bars: newerBars,
    });
    // Symbol / scope switch with empty payload replaces state cleanly (no cross-symbol bleed)
    expect(mergePolledBarsState(prevState, 'QQQ:15m:24_5', [], false)).toEqual({
      scopeKey: 'QQQ:15m:24_5',
      bars: [],
    });

    // GEX profile preservation on transient errors
    const spyGex = makeGex('SPY');
    expect(mergeGexProfileOnError(spyGex, 'SPY', true)).toBe(spyGex);
    expect(mergeGexProfileOnError(spyGex, 'SPY', false)).toBe(spyGex);
    // Stale other-symbol GEX is cleared on non-silent error
    expect(mergeGexProfileOnError(spyGex, 'QQQ', false)).toBeNull();
  });

  it('cleans up dock-resize window listeners on pointerup, pointercancel, blur, and unmount, and rejects non-primary clicks', () => {
    const createMockWindow = () => {
      const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
      return {
        listeners,
        addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(fn);
        },
        removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
          listeners.get(type)?.delete(fn);
        },
        emit(type: string, ev: unknown = {}) {
          for (const fn of Array.from(listeners.get(type) ?? [])) {
            if (typeof fn === 'function') fn(ev as Event);
          }
        },
        totalCount() {
          let n = 0;
          for (const set of listeners.values()) n += set.size;
          return n;
        },
      };
    };

    // 1. pointercancel tears down all listeners
    const win1 = createMockWindow();
    const move1 = vi.fn();
    const cleanup1 = vi.fn();
    attachDockResizeListeners({ targetWindow: win1, onMove: move1, onCleanup: cleanup1 });
    expect(win1.totalCount()).toBe(4);
    win1.emit('pointermove', { clientX: 100 });
    expect(move1).toHaveBeenCalledTimes(1);
    win1.emit('pointercancel');
    expect(win1.totalCount()).toBe(0);
    expect(cleanup1).toHaveBeenCalledTimes(1);
    win1.emit('pointermove', { clientX: 200 });
    expect(move1).toHaveBeenCalledTimes(1);

    // 2. window blur tears down all listeners
    const win2 = createMockWindow();
    const move2 = vi.fn();
    attachDockResizeListeners({ targetWindow: win2, onMove: move2 });
    win2.emit('blur');
    expect(win2.totalCount()).toBe(0);
    win2.emit('pointermove', { clientX: 150 });
    expect(move2).not.toHaveBeenCalled();

    // 3. explicit unmount teardown removes all listeners idempotently
    const win3 = createMockWindow();
    const move3 = vi.fn();
    const onCleanup3 = vi.fn();
    const dispose = attachDockResizeListeners({
      targetWindow: win3,
      onMove: move3,
      onCleanup: onCleanup3,
    });
    dispose();
    dispose(); // idempotent
    expect(win3.totalCount()).toBe(0);
    expect(onCleanup3).toHaveBeenCalledTimes(1);
    win3.emit('pointermove', { clientX: 50 });
    expect(move3).not.toHaveBeenCalled();

    // 4. Verify right-click guard and unmount cleanup exist in ChartWorkspace.tsx
    const wsSrc = readFileSync(resolve(componentsDir, 'ChartWorkspace.tsx'), 'utf8');
    expect(wsSrc).toContain("barDurationSec: 43_200");
    expect(wsSrc).toContain('barDurationSec={activeTfSpec.barDurationSec}');
    expect(wsSrc).toContain('const handleStartRightDrag = (e: React.PointerEvent) => {\n    if (e.button !== 0) return;');
    expect(wsSrc).toContain('const handleStartBottomDrag = (e: React.PointerEvent) => {\n    if (e.button !== 0) return;');
    expect(wsSrc).toContain('activeDockDragCleanupRef.current?.();');
  });
});
