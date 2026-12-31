import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  computeMaxSellEquityNotionalCents,
  computeSeededEquityStopPriceSubCents,
  computeSellPresetEquityShares,
  floorEquityShares,
} from './EquityTicket.js';

const dir = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(dir, 'EquityTicket.tsx'), 'utf8');

describe('[P1-W6] EquityTicket stop re-seeding and fractional sell floor safety', () => {
  describe('auto-seeded stopPriceSubCents side direction', () => {
    it('computes +1% above spot for buy stops and -1% below spot for sell stops', () => {
      // $200.00 spot -> buy stop $202.00, sell stop $198.00
      expect(computeSeededEquityStopPriceSubCents(2_000_000, 'buy')).toBe(2_020_000);
      expect(computeSeededEquityStopPriceSubCents(2_000_000, 'sell')).toBe(1_980_000);
      // Sub-$1 stock ($0.5000) preserves sub-cent tick alignment
      expect(computeSeededEquityStopPriceSubCents(5_000, 'buy')).toBe(5_050);
      expect(computeSeededEquityStopPriceSubCents(5_000, 'sell')).toBe(4_950);
      // Invalid spot returns 0
      expect(computeSeededEquityStopPriceSubCents(0, 'sell')).toBe(0);
      expect(computeSeededEquityStopPriceSubCents(Number.NaN, 'buy')).toBe(0);
    });

    it('re-seeds untouched stopPriceSubCents on side flip while preserving manual stop edits', () => {
      expect(source).toContain('const userEditedStopRef = useRef<boolean>(false);');
      expect(source).toContain('const seededStopSideRef = useRef<OptionSide | null>(null);');
      expect(source).toContain('!userEditedStopRef.current &&');
      expect(source).toContain('seededStopSideRef.current !== side');
      expect(source).toContain('updateStopPrice(computeSeededEquityStopPriceSubCents(spotSubCents, side));');
    });
  });

  describe('floor fractional shares & sell notional cents (never rounds up)', () => {
    it('floors 5-6 decimal holdings at 6 decimals for Sell All/Max without exceeding availableShares', () => {
      // 0.444662 would round up to 0.4447 under toFixed(4) and trip EXCEEDS_AVAILABLE_SHARES
      expect(floorEquityShares(0.444662, 6, 0.444662)).toBe(0.444662);
      expect(computeSellPresetEquityShares(0.444662, 1)).toBe(0.444662);
      expect(computeSellPresetEquityShares(0.444662, 1)).toBeLessThanOrEqual(0.444662);

      // 7-decimal trailing 9s must floor down, never round up
      expect(floorEquityShares(0.4446629, 6, 0.4446629)).toBe(0.444662);
      expect(computeSellPresetEquityShares(0.4446629, 1)).toBeLessThanOrEqual(0.4446629);

      // Partial presets floor cleanly and never exceed availableShares * pct
      expect(computeSellPresetEquityShares(0.444662, 0.5)).toBe(0.2223);
      expect(computeSellPresetEquityShares(0.444662, 0.75)).toBe(0.3334);
      expect(computeSellPresetEquityShares(10, 0.25)).toBe(2.5);
      expect(computeSellPresetEquityShares(0, 1)).toBe(0);
    });

    it('floors Dollars-mode Sell All/Max notional cents so implied shares never exceed availableShares', () => {
      // 0.444660 shares @ $224.89 = 9999.95874 cents -> must floor to 9999 cents ($99.99), NOT 10000 ($100.00)
      const refPrice = 2_248_900;
      const avail = 0.44466;
      const maxCents = computeMaxSellEquityNotionalCents(refPrice, avail, 1);
      expect(maxCents).toBe(9_999);
      const impliedShares = (maxCents * 100) / refPrice;
      expect(impliedShares).toBeLessThanOrEqual(avail + 1e-9);

      // Exact whole-dollar holdings stay exact without losing a cent to float noise
      expect(computeMaxSellEquityNotionalCents(199_900, 10, 1)).toBe(19_990);
      expect(computeMaxSellEquityNotionalCents(2_000_000, 5, 0.5)).toBe(50_000);
      expect(computeMaxSellEquityNotionalCents(0, 5, 1)).toBe(0);
    });

    it('wires floor helpers into handleMax and SELL_PCT_PRESETS instead of toFixed(4)/Math.round', () => {
      const handleMaxStart = source.indexOf('const handleMax = () => {');
      const handleMaxEnd = source.indexOf('const sellRealizedPnl = useMemo(', handleMaxStart);
      const handleMaxBlock = source.slice(handleMaxStart, handleMaxEnd);
      expect(handleMaxBlock).toContain('computeMaxSellEquityNotionalCents(');
      expect(handleMaxBlock).toContain('floorEquityShares(availableShares, 6, availableShares)');
      expect(handleMaxBlock).not.toContain('availableShares.toFixed(4)');

      const presetsStart = source.indexOf('data-testid="equity-sell-pct-presets"');
      const presetsEnd = source.indexOf('SHARE_PRESETS.map', presetsStart);
      const presetsBlock = source.slice(presetsStart, presetsEnd);
      expect(presetsBlock).toContain('computeMaxSellEquityNotionalCents(');
      expect(presetsBlock).toContain('computeSellPresetEquityShares(availableShares, pct)');
      expect(presetsBlock).not.toContain('(availableShares * pct).toFixed(4)');
    });
  });
});
