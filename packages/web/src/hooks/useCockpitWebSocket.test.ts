import type { CockpitSnapshot, PriceTrigger } from '@better-robinhood/shared';
import { describe, expect, it } from 'vitest';
import {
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
});
