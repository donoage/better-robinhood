import { describe, expect, it } from 'vitest';
import { recordBoundedFillSoundKey } from './useCockpitWebSocket.js';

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
