import { type GexProfileResponse, subCentsToDollars } from '@better-robinhood/shared';
import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from 'lightweight-charts';

type CanvasRenderingTarget2D = Parameters<IPrimitivePaneRenderer['draw']>[0];

export interface GexOverlayOptions {
  enabled: boolean;
  showBars: boolean;
  showCallWall: boolean;
  showPutWall: boolean;
  showGammaFlip: boolean;
  showMaxPain: boolean;
  showTopOi: boolean;
  isPaper: boolean;
}

export const DEFAULT_GEX_OVERLAY_OPTIONS: GexOverlayOptions = {
  enabled: true,
  showBars: true,
  showCallWall: true,
  showPutWall: true,
  showGammaFlip: true,
  showMaxPain: true,
  showTopOi: true,
  isPaper: false,
};

interface ResolvedBar {
  y: number;
  ratio: number; // in (0, 1]
  isPositive: boolean;
}

type LevelKind = 'callWall' | 'putWall' | 'gammaFlip' | 'maxPain' | 'topOi';

interface ResolvedLevel {
  kind: LevelKind;
  label: string;
  rawY: number;
  lineColor: string;
  pillBg: string;
  pillBorder: string;
  pillText: string;
  dash: readonly number[];
}

interface PositionedLevel extends ResolvedLevel {
  labelY: number;
}

interface GexPalette {
  callBarFill: string;
  callBarCap: string;
  putBarFill: string;
  putBarCap: string;
  callWallLine: string;
  callWallPillBg: string;
  callWallPillBorder: string;
  callWallPillText: string;
  putWallLine: string;
  putWallPillBg: string;
  putWallPillBorder: string;
  putWallPillText: string;
  gammaFlipLine: string;
  gammaFlipPillBg: string;
  gammaFlipPillBorder: string;
  gammaFlipPillText: string;
  maxPainLine: string;
  maxPainPillBg: string;
  maxPainPillBorder: string;
  maxPainPillText: string;
  topOiLine: string;
  topOiPillBg: string;
  topOiPillBorder: string;
  topOiPillText: string;
}

const GEX_DARK_PALETTE: GexPalette = {
  callBarFill: 'rgba(38, 166, 154, 0.35)',
  callBarCap: 'rgba(132, 204, 22, 0.78)',
  putBarFill: 'rgba(209, 89, 77, 0.35)',
  putBarCap: 'rgba(222, 110, 98, 0.80)',
  callWallLine: 'rgba(132, 204, 22, 0.50)',
  callWallPillBg: 'rgba(20, 32, 28, 0.92)',
  callWallPillBorder: 'rgba(132, 204, 22, 0.65)',
  callWallPillText: '#A3E635',
  putWallLine: 'rgba(209, 89, 77, 0.55)',
  putWallPillBg: 'rgba(36, 21, 22, 0.92)',
  putWallPillBorder: 'rgba(209, 89, 77, 0.70)',
  putWallPillText: '#F08378',
  gammaFlipLine: 'rgba(212, 161, 75, 0.58)',
  gammaFlipPillBg: 'rgba(35, 29, 19, 0.92)',
  gammaFlipPillBorder: 'rgba(212, 161, 75, 0.70)',
  gammaFlipPillText: '#E8BC6B',
  maxPainLine: 'rgba(149, 127, 184, 0.50)',
  maxPainPillBg: 'rgba(28, 25, 36, 0.92)',
  maxPainPillBorder: 'rgba(149, 127, 184, 0.65)',
  maxPainPillText: '#C4B3E0',
  topOiLine: 'rgba(106, 150, 191, 0.50)',
  topOiPillBg: 'rgba(21, 28, 36, 0.92)',
  topOiPillBorder: 'rgba(106, 150, 191, 0.65)',
  topOiPillText: '#93BCE0',
};

const GEX_PAPER_PALETTE: GexPalette = {
  callBarFill: 'rgba(30, 138, 126, 0.32)',
  callBarCap: 'rgba(77, 153, 28, 0.82)',
  putBarFill: 'rgba(196, 78, 67, 0.32)',
  putBarCap: 'rgba(196, 78, 67, 0.85)',
  callWallLine: 'rgba(30, 138, 126, 0.55)',
  callWallPillBg: 'rgba(241, 248, 245, 0.95)',
  callWallPillBorder: 'rgba(30, 138, 126, 0.65)',
  callWallPillText: '#146B61',
  putWallLine: 'rgba(196, 78, 67, 0.55)',
  putWallPillBg: 'rgba(252, 242, 240, 0.95)',
  putWallPillBorder: 'rgba(196, 78, 67, 0.65)',
  putWallPillText: '#A63A30',
  gammaFlipLine: 'rgba(169, 122, 38, 0.62)',
  gammaFlipPillBg: 'rgba(252, 247, 236, 0.95)',
  gammaFlipPillBorder: 'rgba(169, 122, 38, 0.68)',
  gammaFlipPillText: '#8A6016',
  maxPainLine: 'rgba(122, 99, 158, 0.55)',
  maxPainPillBg: 'rgba(246, 243, 250, 0.95)',
  maxPainPillBorder: 'rgba(122, 99, 158, 0.62)',
  maxPainPillText: '#5D4880',
  topOiLine: 'rgba(75, 120, 163, 0.55)',
  topOiPillBg: 'rgba(240, 246, 251, 0.95)',
  topOiPillBorder: 'rgba(75, 120, 163, 0.65)',
  topOiPillText: '#325A82',
};

const MIN_LABEL_GAP_PX = 15;
const PILL_HEIGHT_PX = 14;
const PILL_HALF_HEIGHT_PX = PILL_HEIGHT_PX / 2;
const PILL_RIGHT_MARGIN_PX = 6;
const PILL_PAD_X_PX = 5;
const PILL_RADIUS_PX = 3;

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/**
 * Resolves vertical anti-overlap label positions so no two edge pills sit
 * within 14px of each other while staying clamped inside the viewport.
 */
function layoutNonOverlappingLevels(
  levels: readonly ResolvedLevel[],
  viewportHeight: number,
): PositionedLevel[] {
  if (levels.length === 0 || viewportHeight <= 0) return [];

  const visible = levels
    .filter((lvl) => lvl.rawY >= -PILL_HEIGHT_PX && lvl.rawY <= viewportHeight + PILL_HEIGHT_PX)
    .map<PositionedLevel>((lvl) => ({ ...lvl, labelY: lvl.rawY }))
    .sort((a, b) => a.rawY - b.rawY);

  if (visible.length === 0) return [];

  const minY = PILL_HALF_HEIGHT_PX + 3;
  const maxY = Math.max(minY, viewportHeight - PILL_HALF_HEIGHT_PX - 3);

  // Clamp top and push downward whenever consecutive labels are closer than 15px (>14px).
  visible[0]!.labelY = Math.max(minY, Math.min(maxY, visible[0]!.labelY));
  for (let i = 1; i < visible.length; i += 1) {
    const prev = visible[i - 1]!;
    const curr = visible[i]!;
    const floorY = prev.labelY + MIN_LABEL_GAP_PX;
    curr.labelY = Math.max(curr.labelY, floorY);
  }

  // If the stack overflowed the bottom edge, clamp bottom and push upward.
  const last = visible[visible.length - 1]!;
  if (last.labelY > maxY) {
    last.labelY = maxY;
    for (let i = visible.length - 2; i >= 0; i -= 1) {
      const next = visible[i + 1]!;
      const curr = visible[i]!;
      const ceilY = next.labelY - MIN_LABEL_GAP_PX;
      curr.labelY = Math.min(curr.labelY, ceilY);
    }
    if (visible[0]!.labelY < minY) {
      visible[0]!.labelY = minY;
    }
  }

  return visible;
}

class GexBarsRenderer implements IPrimitivePaneRenderer {
  private readonly _bars: readonly ResolvedBar[];
  private readonly _barHeight: number;
  private readonly _levels: readonly ResolvedLevel[];
  private readonly _palette: GexPalette;
  private readonly _showBars: boolean;

  constructor(
    bars: readonly ResolvedBar[],
    barHeight: number,
    levels: readonly ResolvedLevel[],
    palette: GexPalette,
    showBars: boolean,
  ) {
    this._bars = bars;
    this._barHeight = barHeight;
    this._levels = levels;
    this._palette = palette;
    this._showBars = showBars;
  }

  draw(target: CanvasRenderingTarget2D): void {
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const width = mediaSize.width;
      const height = mediaSize.height;
      if (width <= 0 || height <= 0) return;

      ctx.save();

      // 1. Right-edge horizontal GEX profile bars.
      if (this._showBars && this._bars.length > 0) {
        const maxBarWidth = Math.min(110, width * 0.14);
        const halfH = this._barHeight / 2;

        for (const bar of this._bars) {
          if (bar.y + halfH < 0 || bar.y - halfH > height) continue;
          const barW = Math.max(2, bar.ratio * maxBarWidth);
          const x = width - barW;
          const y = bar.y - halfH;

          ctx.fillStyle = bar.isPositive ? this._palette.callBarFill : this._palette.putBarFill;
          ctx.fillRect(x, y, barW, this._barHeight);

          // Crisp leading edge cap on the left tip of the bar.
          ctx.fillStyle = bar.isPositive ? this._palette.callBarCap : this._palette.putBarCap;
          ctx.fillRect(x, y, Math.min(1.5, barW), this._barHeight);
        }
      }

      // 2. Subtle horizontal level lines across the pane.
      if (this._levels.length > 0) {
        ctx.lineWidth = 1;
        for (const level of this._levels) {
          if (level.rawY < -2 || level.rawY > height + 2) continue;
          const crispY = Math.round(level.rawY) + 0.5;
          ctx.save();
          ctx.strokeStyle = level.lineColor;
          ctx.setLineDash([...level.dash]);
          ctx.beginPath();
          ctx.moveTo(0, crispY);
          ctx.lineTo(width, crispY);
          ctx.stroke();
          ctx.restore();
        }
      }

      ctx.restore();
    });
  }
}

class GexLabelsRenderer implements IPrimitivePaneRenderer {
  private readonly _levels: readonly ResolvedLevel[];

  constructor(levels: readonly ResolvedLevel[]) {
    this._levels = levels;
  }

  draw(target: CanvasRenderingTarget2D): void {
    if (this._levels.length === 0) return;

    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const width = mediaSize.width;
      const height = mediaSize.height;
      if (width <= 0 || height <= 0) return;

      const positioned = layoutNonOverlappingLevels(this._levels, height);
      if (positioned.length === 0) return;

      ctx.save();
      ctx.font = '600 9.5px "Azeret Mono", "Geist Mono", ui-monospace, SFMono-Regular, monospace';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';

      for (const item of positioned) {
        const textWidth = ctx.measureText(item.label).width;
        const pillW = Math.ceil(textWidth + PILL_PAD_X_PX * 2);
        const pillX = Math.max(4, width - pillW - PILL_RIGHT_MARGIN_PX);
        const pillY = Math.round(item.labelY - PILL_HALF_HEIGHT_PX);

        // If nudged to prevent overlap, draw a tiny leader segment connecting the true line Y.
        if (Math.abs(item.labelY - item.rawY) > 1.5 && pillX > 10) {
          ctx.save();
          ctx.strokeStyle = item.pillBorder;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(pillX - 6, Math.round(item.rawY) + 0.5);
          ctx.lineTo(pillX, Math.round(item.labelY) + 0.5);
          ctx.stroke();
          ctx.restore();
        }

        drawRoundedRectPath(ctx, pillX, pillY, pillW, PILL_HEIGHT_PX, PILL_RADIUS_PX);
        ctx.fillStyle = item.pillBg;
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = item.pillBorder;
        ctx.stroke();

        ctx.fillStyle = item.pillText;
        ctx.fillText(item.label, pillX + PILL_PAD_X_PX, pillY + PILL_HALF_HEIGHT_PX + 0.5);
      }

      ctx.restore();
    });
  }
}

class GexBarsPaneView implements IPrimitivePaneView {
  private _renderer: IPrimitivePaneRenderer | null = null;

  update(renderer: IPrimitivePaneRenderer | null): void {
    this._renderer = renderer;
  }

  zOrder(): PrimitivePaneViewZOrder {
    return 'bottom';
  }

  renderer(): IPrimitivePaneRenderer | null {
    return this._renderer;
  }
}

class GexLabelsPaneView implements IPrimitivePaneView {
  private _renderer: IPrimitivePaneRenderer | null = null;

  update(renderer: IPrimitivePaneRenderer | null): void {
    this._renderer = renderer;
  }

  zOrder(): PrimitivePaneViewZOrder {
    return 'normal';
  }

  renderer(): IPrimitivePaneRenderer | null {
    return this._renderer;
  }
}

export class GexProfilePrimitive implements ISeriesPrimitive<Time> {
  private _attachedParam: SeriesAttachedParameter<Time, SeriesType> | null = null;
  private _profile: GexProfileResponse | null = null;
  private _options: GexOverlayOptions;
  private readonly _barsView = new GexBarsPaneView();
  private readonly _labelsView = new GexLabelsPaneView();
  private readonly _paneViews: readonly IPrimitivePaneView[];

  constructor(initialOptions: Partial<GexOverlayOptions> = {}) {
    this._options = { ...DEFAULT_GEX_OVERLAY_OPTIONS, ...initialOptions };
    this._paneViews = [this._barsView, this._labelsView];
  }

  setData(profile: GexProfileResponse | null, options: GexOverlayOptions): void {
    this._profile = profile;
    this._options = { ...options };
    this.updateAllViews();
    this._attachedParam?.requestUpdate();
  }

  attached(param: SeriesAttachedParameter<Time, SeriesType>): void {
    this._attachedParam = param;
    this.updateAllViews();
    param.requestUpdate();
  }

  detached(): void {
    this._attachedParam = null;
    this._barsView.update(null);
    this._labelsView.update(null);
  }

  updateAllViews(): void {
    const param = this._attachedParam;
    const profile = this._profile;
    const opts = this._options;

    if (!param || !profile || !opts.enabled) {
      this._barsView.update(null);
      this._labelsView.update(null);
      return;
    }

    const series = param.series;
    const palette = opts.isPaper ? GEX_PAPER_PALETTE : GEX_DARK_PALETTE;

    // 1. Resolve horizontal GEX bars.
    const resolvedBars: ResolvedBar[] = [];
    let barHeight = 4;

    if (opts.showBars && profile.strikes.length > 0) {
      let maxAbsGex = 0;
      for (const strike of profile.strikes) {
        const gex = strike.netGexDollars;
        if (Number.isFinite(gex)) {
          const absVal = Math.abs(gex);
          if (absVal > maxAbsGex) maxAbsGex = absVal;
        }
      }

      if (maxAbsGex > 0) {
        const yCoords: number[] = [];
        for (const strike of profile.strikes) {
          const gex = strike.netGexDollars;
          if (!Number.isFinite(gex) || gex === 0) continue;
          const strikeDollars = subCentsToDollars(strike.strikeSubCents);
          const coord = series.priceToCoordinate(strikeDollars);
          if (coord === null || !Number.isFinite(coord)) continue;
          const y = Number(coord);
          yCoords.push(y);
          resolvedBars.push({
            y,
            ratio: Math.min(1, Math.abs(gex) / maxAbsGex),
            isPositive: gex > 0,
          });
        }

        if (yCoords.length >= 2) {
          yCoords.sort((a, b) => a - b);
          const deltas: number[] = [];
          for (let i = 1; i < yCoords.length; i += 1) {
            const delta = yCoords[i]! - yCoords[i - 1]!;
            if (delta > 0.5) deltas.push(delta);
          }
          if (deltas.length > 0) {
            deltas.sort((a, b) => a - b);
            const medianDelta = deltas[Math.floor(deltas.length / 2)]!;
            barHeight = Math.max(2, Math.min(12, Math.floor(medianDelta * 0.72)));
          }
        }
      }
    }

    // 2. Resolve key GEX levels.
    const resolvedLevels: ResolvedLevel[] = [];
    const pushLevel = (
      enabled: boolean,
      strikeSubCents: number | null,
      kind: LevelKind,
      label: string,
      lineColor: string,
      pillBg: string,
      pillBorder: string,
      pillText: string,
      dash: readonly number[],
    ): void => {
      if (!enabled || strikeSubCents === null || !Number.isFinite(strikeSubCents)) return;
      const coord = series.priceToCoordinate(subCentsToDollars(strikeSubCents));
      if (coord === null || !Number.isFinite(coord)) return;
      resolvedLevels.push({
        kind,
        label,
        rawY: Number(coord),
        lineColor,
        pillBg,
        pillBorder,
        pillText,
        dash,
      });
    };

    pushLevel(
      opts.showCallWall,
      profile.callWallStrikeSubCents,
      'callWall',
      'Call wall',
      palette.callWallLine,
      palette.callWallPillBg,
      palette.callWallPillBorder,
      palette.callWallPillText,
      [],
    );
    pushLevel(
      opts.showPutWall,
      profile.putWallStrikeSubCents,
      'putWall',
      'Put wall',
      palette.putWallLine,
      palette.putWallPillBg,
      palette.putWallPillBorder,
      palette.putWallPillText,
      [],
    );
    pushLevel(
      opts.showGammaFlip,
      profile.gammaFlipStrikeSubCents,
      'gammaFlip',
      'Gamma flip',
      palette.gammaFlipLine,
      palette.gammaFlipPillBg,
      palette.gammaFlipPillBorder,
      palette.gammaFlipPillText,
      [5, 4],
    );
    pushLevel(
      opts.showMaxPain,
      profile.maxPainStrikeSubCents,
      'maxPain',
      'Max pain',
      palette.maxPainLine,
      palette.maxPainPillBg,
      palette.maxPainPillBorder,
      palette.maxPainPillText,
      [3, 3],
    );
    pushLevel(
      opts.showTopOi,
      profile.topOiStrikeSubCents,
      'topOi',
      'Top ★',
      palette.topOiLine,
      palette.topOiPillBg,
      palette.topOiPillBorder,
      palette.topOiPillText,
      [6, 3, 2, 3],
    );

    if (resolvedBars.length === 0 && resolvedLevels.length === 0) {
      this._barsView.update(null);
      this._labelsView.update(null);
      return;
    }

    this._barsView.update(
      new GexBarsRenderer(resolvedBars, barHeight, resolvedLevels, palette, opts.showBars),
    );
    this._labelsView.update(resolvedLevels.length > 0 ? new GexLabelsRenderer(resolvedLevels) : null);
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this._paneViews;
  }
}
