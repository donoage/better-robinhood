import { DEFAULT_RISK_POLICY, type CockpitSnapshot, type PriceTrigger } from '@better-robinhood/shared';
import { describe, expect, it } from 'vitest';
import { WS_HEARTBEAT_STALE_MS } from '../api/client.js';
import {
  ARMED_TRIGGER_WATCHDOG_GAP_MS,
  recordBoundedFillSoundKey,
  shouldAutoClearWatchdogAlert,
} from './useCockpitWebSocket.js';

describe('recordBoundedFillSoundKey', () => {
  it('prunes expired entries on every insert and caps map size at 64', () => {
    const map = new Map<string, number>();

    // Insert stale entry at t=1000; inserting at t=7000 (>= 5000ms TTL) prunes it immediately
    recordBoundedFillSoundKey(map, 'OLD_CONTRACT', 1_000);
    expect(map.has('OLD_CONTRACT')).toBe(true);

    recordBoundedFillSoundKey(map, 'FRESH_CONTRACT', 7_000);
    expect(map.has('OLD_CONTRACT')).toBe(false);
    expect(map.has('FRESH_CONTRACT')).toBe(true);

    // Burst 80 distinct contracts within the TTL window -> capped at 64, oldest evicted
    for (let i = 0; i < 80; i++) {
      recordBoundedFillSoundKey(map, `SYM_${i}`, 7_100 + i);
    }
    expect(map.size).toBe(64);
    expect(map.has('FRESH_CONTRACT')).toBe(false);
    expect(map.has('SYM_0')).toBe(false);
    expect(map.has('SYM_15')).toBe(false);
    expect(map.has('SYM_16')).toBe(true);
    expect(map.has('SYM_79')).toBe(true);
  });
});

describe('shouldAutoClearWatchdogAlert', () => {
  const armedTrigger = { id: 'trig-1', status: 'ARMED' } as PriceTrigger;
  const makeSnap = (overrides: Partial<CockpitSnapshot> = {}): CockpitSnapshot =>
    ({
      transportState: 'READY',
      serverNowMs: 100_000,
      lastPollSuccessMs: 98_000,
      serverWatchdogGap: null,
      priceTriggers: [armedTrigger],
      ...overrides,
    }) as CockpitSnapshot;

  it('auto-clears client-only WebSocket/tab gap alerts once server reports READY with a fresh poll', () => {
    const clientAlert = {
      count: 3,
      reason: 'WebSocket reconnected',
      gapSec: 40,
      source: 'client' as const,
      createdAtMs: 95_000,
    };
    expect(shouldAutoClearWatchdogAlert(clientAlert, makeSnap())).toBe(true);

    // Does NOT auto-clear if transport is degraded, poll is stale, or a concurrent server sleep gap exists
    expect(
      shouldAutoClearWatchdogAlert(clientAlert, makeSnap({ transportState: 'DEGRADED' })),
    ).toBe(false);
    expect(
      shouldAutoClearWatchdogAlert(clientAlert, makeSnap({ lastPollSuccessMs: 70_000 })),
    ).toBe(false);
    expect(
      shouldAutoClearWatchdogAlert(
        clientAlert,
        makeSnap({ serverWatchdogGap: { detectedAtMs: 94_000, gapSec: 45, armedCount: 3 } }),
      ),
    ).toBe(false);
  });

  it('auto-clears watchdog alerts once server reports READY with fresh poll and no unresolved server gap, or when 0 triggers remain armed', () => {
    const serverAlert = {
      count: 3,
      reason: 'Server sleep / stall detected',
      gapSec: 60,
      source: 'server' as const,
      createdAtMs: 95_000,
    };
    expect(shouldAutoClearWatchdogAlert(serverAlert, makeSnap())).toBe(true);
    expect(
      shouldAutoClearWatchdogAlert(
        serverAlert,
        makeSnap({ serverWatchdogGap: { detectedAtMs: 95_000, gapSec: 60, armedCount: 3 } }),
      ),
    ).toBe(false);
    expect(shouldAutoClearWatchdogAlert(serverAlert, makeSnap({ priceTriggers: [] }))).toBe(true);
  });

  it('respects custom policy.frozenQuoteBlockMs and falls back to DEFAULT_RISK_POLICY.frozenQuoteBlockMs', () => {
    const alert = {
      count: 1,
      reason: 'WebSocket reconnected',
      gapSec: 40,
      source: 'client' as const,
      createdAtMs: 95_000,
    };

    // Poll age = 20_000ms: blocked under default 15_000ms, allowed under custom 30_000ms
    expect(
      shouldAutoClearWatchdogAlert(
        alert,
        makeSnap({ serverNowMs: 100_000, lastPollSuccessMs: 80_000 }),
      ),
    ).toBe(false);
    expect(
      shouldAutoClearWatchdogAlert(
        alert,
        makeSnap({
          serverNowMs: 100_000,
          lastPollSuccessMs: 80_000,
          policy: { ...DEFAULT_RISK_POLICY, frozenQuoteBlockMs: 30_000 },
        }),
      ),
    ).toBe(true);

    // Poll age = 8_000ms: allowed under default 15_000ms, blocked under custom 5_000ms
    expect(
      shouldAutoClearWatchdogAlert(
        alert,
        makeSnap({
          serverNowMs: 100_000,
          lastPollSuccessMs: 92_000,
          policy: { ...DEFAULT_RISK_POLICY, frozenQuoteBlockMs: 5_000 },
        }),
      ),
    ).toBe(false);

    // Watchdog gap constant is unified with WebSocket heartbeat stale threshold
    expect(ARMED_TRIGGER_WATCHDOG_GAP_MS).toBe(WS_HEARTBEAT_STALE_MS);
  });
});
