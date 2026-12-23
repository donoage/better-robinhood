import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  Logical,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  SeriesType,
  Time,
  UTCTimestamp,
} from 'lightweight-charts';
import type { ChartDrawing, DrawingPoint } from './drawingsStorage';

type CanvasRenderingTarget2D = Parameters<IPrimitivePaneRenderer['draw']>[0];

export interface MeasureDraft {
  p1: DrawingPoint;
  p2: DrawingPoint;
  barsCount: number;
}

export interface DrawingsRenderState {
  drawings: readonly ChartDrawing[];
  draftDrawing?: ChartDrawing | null;
  measureDraft?: MeasureDraft | null;
  selectedDrawingId?: string | null;
  visible?: boolean;
  isPaper?: boolean;
}

export interface DrawingCoordResolver {
  timeToX(timeSec: number): number | null;
  priceToY(price: number): number | null;
  canvasWidth?: number;
  canvasHeight?: number;
}

export type DrawingHitHandle = 'p1' | 'p2' | 'p3' | 'body';

export interface DrawingHitResult {
  drawingId: string;
  handle: DrawingHitHandle;
}

export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1] as const;

const HANDLE_RADIUS_PX = 3; // 6px crisp circles
const DEFAULT_HIT_TOLERANCE_PX = 7;

interface ResolvedPoint {
  x: number;
  y: number;
}

function formatPriceTag(price: number): string {
  if (!Number.isFinite(price)) return '—';
  const abs = Math.abs(price);
  if (abs >= 1000) return `$${price.toFixed(2)}`;
  if (abs >= 1) return `$${price.toFixed(2)}`;
  return `$${price.toFixed(4)}`;
}

function formatMeasureBadge(measure: MeasureDraft): string {
  const delta = measure.p2.price - measure.p1.price;
  const sign = delta >= 0 ? '+' : '-';
  const absDelta = Math.abs(delta);
  const deltaStr = `${sign}${formatPriceTag(absDelta)}`;
  const pct =
    measure.p1.price !== 0 && Number.isFinite(measure.p1.price)
      ? (delta / Math.abs(measure.p1.price)) * 100
      : 0;
  const pctStr = `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
  const bars = Math.max(0, Math.round(measure.barsCount));
  const barsLabel = bars === 1 ? '1 bar' : `${bars} bars`;
  return `${deltaStr} (${pctStr}) · ${barsLabel}`;
}

function hexOrCssWithAlpha(color: string, alpha: number): string {
  const trimmed = color.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    const r = Number.parseInt(trimmed.slice(1, 3), 16);
    const g = Number.parseInt(trimmed.slice(3, 5), 16);
    const b = Number.parseInt(trimmed.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = Number.parseInt(trimmed[1]! + trimmed[1]!, 16);
    const g = Number.parseInt(trimmed[2]! + trimmed[2]!, 16);
    const b = Number.parseInt(trimmed[3]! + trimmed[3]!, 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(trimmed);
  if (rgbMatch) {
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${alpha})`;
  }
  return trimmed;
}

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

function computeChannelParallelSegment(
  p1: ResolvedPoint,
  p2: ResolvedPoint,
  p3: ResolvedPoint,
): { q1: ResolvedPoint; q2: ResolvedPoint } {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  if (Math.abs(dx) < 1e-3) {
    const xOffset = p3.x - p1.x;
    return {
      q1: { x: p1.x + xOffset, y: p1.y },
      q2: { x: p2.x + xOffset, y: p2.y },
    };
  }
  const lineYAtP3 = p1.y + ((p3.x - p1.x) / dx) * dy;
  const yOffset = p3.y - lineYAtP3;
  return {
    q1: { x: p1.x, y: p1.y + yOffset },
    q2: { x: p2.x, y: p2.y + yOffset },
  };
}

function extendRayToCanvasEdge(
  p1: ResolvedPoint,
  p2: ResolvedPoint,
  canvasWidth: number,
  canvasHeight: number,
): ResolvedPoint {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return p2;

  const candidates: number[] = [];
  if (dx > 1e-6) {
    candidates.push((canvasWidth - p1.x) / dx);
  } else if (dx < -1e-6) {
    candidates.push((0 - p1.x) / dx);
  }
  if (dy > 1e-6) {
    candidates.push((canvasHeight - p1.y) / dy);
  } else if (dy < -1e-6) {
    candidates.push((0 - p1.y) / dy);
  }

  let bestT = 1;
  let found = false;
  for (const t of candidates) {
    if (t >= 1 && (!found || t < bestT)) {
      bestT = t;
      found = true;
    }
  }
  if (!found) return p2;
  return {
    x: p1.x + dx * bestT,
    y: p1.y + dy * bestT,
  };
}

function pointDistance(ax: number, ay: number, bx: number, by: number): number {
  return Math.hypot(ax - bx, ay - by);
}

function distanceToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function distanceToRay(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, ((px - ax) * dx + (py - ay) * dy) / lenSq);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function isPointInParallelogram(
  px: number,
  py: number,
  a: ResolvedPoint,
  b: ResolvedPoint,
  d: ResolvedPoint,
): boolean {
  const ux = b.x - a.x;
  const uy = b.y - a.y;
  const vx = d.x - a.x;
  const vy = d.y - a.y;
  const det = ux * vy - uy * vx;
  if (Math.abs(det) < 1e-6) return false;
  const rx = px - a.x;
  const ry = py - a.y;
  const s = (rx * vy - ry * vx) / det;
  const t = (ux * ry - uy * rx) / det;
  return s >= 0 && s <= 1 && t >= 0 && t <= 1;
}

function resolvePoint(
  point: DrawingPoint,
  resolver: DrawingCoordResolver,
): ResolvedPoint | null {
  const x = resolver.timeToX(point.timeSec);
  const y = resolver.priceToY(point.price);
  if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) {
    return null;
  }
  return { x, y };
}

/**
 * Pure hit-testing helper for ChartCanvas pointer interactions (click-select,
 * endpoint dragging, hline dragging, and Delete/Backspace).
 *
 * Inspects drawings in reverse order (topmost first), prioritizing endpoint
 * handles over body hits.
 */
export function hitTestDrawing(
  drawings: readonly ChartDrawing[],
  x: number,
  y: number,
  coordResolver: DrawingCoordResolver,
  tolerancePx = DEFAULT_HIT_TOLERANCE_PX,
): DrawingHitResult | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || drawings.length === 0) {
    return null;
  }

  const tol = Math.max(3, tolerancePx);
  const handleTol = Math.max(tol, 8);

  for (let i = drawings.length - 1; i >= 0; i -= 1) {
    const drawing = drawings[i]!;

    switch (drawing.type) {
      case 'hline': {
        const lineY = coordResolver.priceToY(drawing.price);
        if (lineY !== null && Number.isFinite(lineY) && Math.abs(y - lineY) <= tol) {
          return { drawingId: drawing.id, handle: 'body' };
        }
        break;
      }

      case 'trendline': {
        const p1 = resolvePoint(drawing.p1, coordResolver);
        const p2 = resolvePoint(drawing.p2, coordResolver);
        if (!p1 || !p2) break;

        if (pointDistance(x, y, p1.x, p1.y) <= handleTol) {
          return { drawingId: drawing.id, handle: 'p1' };
        }
        if (pointDistance(x, y, p2.x, p2.y) <= handleTol) {
          return { drawingId: drawing.id, handle: 'p2' };
        }
        const dist = drawing.extendRight
          ? distanceToRay(x, y, p1.x, p1.y, p2.x, p2.y)
          : distanceToSegment(x, y, p1.x, p1.y, p2.x, p2.y);
        if (dist <= tol) {
          return { drawingId: drawing.id, handle: 'body' };
        }
        break;
      }

      case 'channel': {
        const p1 = resolvePoint(drawing.p1, coordResolver);
        const p2 = resolvePoint(drawing.p2, coordResolver);
        const p3 = resolvePoint(drawing.p3, coordResolver);
        if (!p1 || !p2 || !p3) break;

        if (pointDistance(x, y, p1.x, p1.y) <= handleTol) {
          return { drawingId: drawing.id, handle: 'p1' };
        }
        if (pointDistance(x, y, p2.x, p2.y) <= handleTol) {
          return { drawingId: drawing.id, handle: 'p2' };
        }
        if (pointDistance(x, y, p3.x, p3.y) <= handleTol) {
          return { drawingId: drawing.id, handle: 'p3' };
        }

        const { q1, q2 } = computeChannelParallelSegment(p1, p2, p3);
        const mid1: ResolvedPoint = { x: (p1.x + q1.x) / 2, y: (p1.y + q1.y) / 2 };
        const mid2: ResolvedPoint = { x: (p2.x + q2.x) / 2, y: (p2.y + q2.y) / 2 };

        if (
          distanceToSegment(x, y, p1.x, p1.y, p2.x, p2.y) <= tol ||
          distanceToSegment(x, y, q1.x, q1.y, q2.x, q2.y) <= tol ||
          distanceToSegment(x, y, mid1.x, mid1.y, mid2.x, mid2.y) <= tol ||
          isPointInParallelogram(x, y, p1, p2, q1)
        ) {
          return { drawingId: drawing.id, handle: 'body' };
        }
        break;
      }

      case 'fib': {
        const p1 = resolvePoint(drawing.p1, coordResolver);
        const p2 = resolvePoint(drawing.p2, coordResolver);
        if (!p1 || !p2) break;

        if (pointDistance(x, y, p1.x, p1.y) <= handleTol) {
          return { drawingId: drawing.id, handle: 'p1' };
        }
        if (pointDistance(x, y, p2.x, p2.y) <= handleTol) {
          return { drawingId: drawing.id, handle: 'p2' };
        }

        const leftX = Math.min(p1.x, p2.x);
        const rightX = Math.max(p1.x, p2.x);
        if (x >= leftX - tol && x <= rightX + tol) {
          const priceSpan = drawing.p1.price - drawing.p2.price;
          for (const ratio of FIB_LEVELS) {
            const levelPrice = drawing.p2.price + priceSpan * ratio;
            const levelY = coordResolver.priceToY(levelPrice);
            if (levelY !== null && Number.isFinite(levelY) && Math.abs(y - levelY) <= tol) {
              return { drawingId: drawing.id, handle: 'body' };
            }
          }
        }
        break;
      }

      case 'rect': {
        const p1 = resolvePoint(drawing.p1, coordResolver);
        const p2 = resolvePoint(drawing.p2, coordResolver);
        if (!p1 || !p2) break;

        if (pointDistance(x, y, p1.x, p1.y) <= handleTol) {
          return { drawingId: drawing.id, handle: 'p1' };
        }
        if (pointDistance(x, y, p2.x, p2.y) <= handleTol) {
          return { drawingId: drawing.id, handle: 'p2' };
        }

        const minX = Math.min(p1.x, p2.x);
        const maxX = Math.max(p1.x, p2.x);
        const minY = Math.min(p1.y, p2.y);
        const maxY = Math.max(p1.y, p2.y);
        if (x >= minX - tol && x <= maxX + tol && y >= minY - tol && y <= maxY + tol) {
          return { drawingId: drawing.id, handle: 'body' };
        }
        break;
      }

      case 'text': {
        const p1 = resolvePoint(drawing.p1, coordResolver);
        if (!p1) break;

        if (pointDistance(x, y, p1.x, p1.y) <= handleTol) {
          return { drawingId: drawing.id, handle: 'p1' };
        }

        const approxWidth = Math.max(36, drawing.text.length * 6.5 + 16);
        const approxHeight = 20;
        if (
          x >= p1.x - tol &&
          x <= p1.x + approxWidth + tol &&
          y >= p1.y - approxHeight / 2 - tol &&
          y <= p1.y + approxHeight / 2 + tol
        ) {
          return { drawingId: drawing.id, handle: 'body' };
        }
        break;
      }
    }
  }

  return null;
}

function extractNumericTimestamp(time: Time): number | null {
  return typeof time === 'number' && Number.isFinite(time) ? time : null;
}

function buildSeriesCoordResolver(
  param: SeriesAttachedParameter<Time, SeriesType>,
): DrawingCoordResolver {
  const timeScale = param.chart.timeScale();
  const series = param.series;
  let cachedTimes: number[] | null = null;

  const ensureSeriesTimes = (): number[] => {
    if (cachedTimes !== null) return cachedTimes;
    const rawData = series.data();
    const times: number[] = [];
    for (const datum of rawData) {
      const ts = extractNumericTimestamp(datum.time);
      if (ts !== null) times.push(ts);
    }
    cachedTimes = times;
    return times;
  };

  return {
    timeToX(timeSec: number): number | null {
      if (!Number.isFinite(timeSec)) return null;
      const direct = timeScale.timeToCoordinate(timeSec as UTCTimestamp);
      if (direct !== null && Number.isFinite(direct)) {
        return Number(direct);
      }

      // Fallback interpolation when timestamp sits between bars or beyond the last bar.
      const times = ensureSeriesTimes();
      if (times.length < 2) return null;

      let lo = 0;
      let hi = times.length - 1;
      if (timeSec <= times[0]!) {
        const step = Math.max(1, times[1]! - times[0]!);
        const logical = (timeSec - times[0]!) / step;
        const coord = timeScale.logicalToCoordinate(logical as Logical);
        return coord !== null && Number.isFinite(coord) ? Number(coord) : null;
      }
      if (timeSec >= times[hi]!) {
        const step = Math.max(1, times[hi]! - times[hi - 1]!);
        const logical = hi + (timeSec - times[hi]!) / step;
        const coord = timeScale.logicalToCoordinate(logical as Logical);
        return coord !== null && Number.isFinite(coord) ? Number(coord) : null;
      }

      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid]! <= timeSec) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      const span = Math.max(1, times[hi]! - times[lo]!);
      const frac = (timeSec - times[lo]!) / span;
      const coord = timeScale.logicalToCoordinate((lo + frac) as Logical);
      return coord !== null && Number.isFinite(coord) ? Number(coord) : null;
    },

    priceToY(price: number): number | null {
      if (!Number.isFinite(price)) return null;
      const coord = series.priceToCoordinate(price);
      return coord !== null && Number.isFinite(coord) ? Number(coord) : null;
    },
  };
}

class DrawingsPaneRenderer implements IPrimitivePaneRenderer {
  private readonly _drawings: readonly ChartDrawing[];
  private readonly _draftDrawing: ChartDrawing | null;
  private readonly _measureDraft: MeasureDraft | null;
  private readonly _selectedDrawingId: string | null;
  private readonly _isPaper: boolean;
  private readonly _resolver: DrawingCoordResolver;

  constructor(
    drawings: readonly ChartDrawing[],
    draftDrawing: ChartDrawing | null,
    measureDraft: MeasureDraft | null,
    selectedDrawingId: string | null,
    isPaper: boolean,
    resolver: DrawingCoordResolver,
  ) {
    this._drawings = drawings;
    this._draftDrawing = draftDrawing;
    this._measureDraft = measureDraft;
    this._selectedDrawingId = selectedDrawingId;
    this._isPaper = isPaper;
    this._resolver = resolver;
  }

  draw(target: CanvasRenderingTarget2D): void {
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const width = mediaSize.width;
      const height = mediaSize.height;
      if (width <= 0 || height <= 0) return;

      ctx.save();
      for (const drawing of this._drawings) {
        this._drawItem(ctx, drawing, drawing.id === this._selectedDrawingId, false, width, height);
      }
      if (this._draftDrawing) {
        this._drawItem(ctx, this._draftDrawing, false, true, width, height);
      }
      if (this._measureDraft) {
        this._drawMeasure(ctx, this._measureDraft, width, height);
      }
      ctx.restore();
    });
  }

  private _drawHandle(ctx: CanvasRenderingContext2D, pt: ResolvedPoint, color: string): void {
    ctx.save();
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, HANDLE_RADIUS_PX, 0, Math.PI * 2);
    ctx.fillStyle = this._isPaper ? '#F6F3EB' : '#141517';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = color;
    ctx.stroke();
    ctx.restore();
  }

  private _drawPill(
    ctx: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number,
    bg: string,
    border: string,
    textColor: string,
  ): void {
    ctx.save();
    ctx.font = '600 10px "Azeret Mono", "Geist Mono", ui-monospace, SFMono-Regular, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const padX = 5;
    const pillH = 16;
    const pillW = Math.ceil(ctx.measureText(text).width + padX * 2);
    drawRoundedRectPath(ctx, x, y - pillH / 2, pillW, pillH, 3);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = border;
    ctx.stroke();
    ctx.fillStyle = textColor;
    ctx.fillText(text, x + padX, y + 0.5);
    ctx.restore();
  }

  private _drawItem(
    ctx: CanvasRenderingContext2D,
    drawing: ChartDrawing,
    isSelected: boolean,
    isDraft: boolean,
    width: number,
    height: number,
  ): void {
    const surfaceBg = this._isPaper ? 'rgba(246, 243, 235, 0.94)' : 'rgba(20, 21, 23, 0.92)';
    const primaryText = this._isPaper ? '#1B1D22' : '#E8EAEE';
    const lineWidth = isSelected ? 2 : 1.5;

    ctx.save();
    if (isDraft) {
      ctx.globalAlpha = 0.85;
    }

    switch (drawing.type) {
      case 'trendline': {
        const p1 = resolvePoint(drawing.p1, this._resolver);
        const p2 = resolvePoint(drawing.p2, this._resolver);
        if (!p1 || !p2) break;

        const end = drawing.extendRight
          ? extendRayToCanvasEdge(p1, p2, width, height)
          : p2;

        ctx.strokeStyle = drawing.color;
        ctx.lineWidth = lineWidth;
        if (isDraft) ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(end.x, end.y);
        ctx.stroke();
        ctx.setLineDash([]);

        if (drawing.label && drawing.label.trim().length > 0) {
          const midX = (p1.x + p2.x) / 2;
          const midY = (p1.y + p2.y) / 2 - 12;
          this._drawPill(
            ctx,
            drawing.label.trim(),
            midX,
            midY,
            surfaceBg,
            hexOrCssWithAlpha(drawing.color, 0.7),
            primaryText,
          );
        }

        if (isSelected || isDraft) {
          this._drawHandle(ctx, p1, drawing.color);
          this._drawHandle(ctx, p2, drawing.color);
        }
        break;
      }

      case 'hline': {
        const y = this._resolver.priceToY(drawing.price);
        if (y === null || !Number.isFinite(y)) break;
        const crispY = Math.round(y) + 0.5;

        ctx.strokeStyle = drawing.color;
        ctx.lineWidth = lineWidth;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(0, crispY);
        ctx.lineTo(width, crispY);
        ctx.stroke();
        ctx.setLineDash([]);

        // Right-aligned price pill.
        const priceLabel = formatPriceTag(drawing.price);
        ctx.font = '600 10px "Azeret Mono", "Geist Mono", ui-monospace, SFMono-Regular, monospace';
        const pricePillW = Math.ceil(ctx.measureText(priceLabel).width + 10);
        const pricePillX = Math.max(4, width - pricePillW - 6);
        this._drawPill(
          ctx,
          priceLabel,
          pricePillX,
          crispY,
          drawing.color,
          drawing.color,
          '#FFFFFF',
        );

        // Optional user label / armed-trigger pill to the left of price pill.
        const tagParts: string[] = [];
        if (drawing.label && drawing.label.trim().length > 0) {
          tagParts.push(drawing.label.trim());
        }
        if (drawing.triggerId) {
          tagParts.push('BELL');
        }
        if (tagParts.length > 0) {
          const tagText = tagParts.join(' · ');
          const tagW = Math.ceil(ctx.measureText(tagText).width + 10);
          const tagX = Math.max(4, pricePillX - tagW - 6);
          this._drawPill(
            ctx,
            tagText,
            tagX,
            crispY,
            surfaceBg,
            hexOrCssWithAlpha(drawing.color, 0.75),
            primaryText,
          );
        }

        if (isSelected) {
          this._drawHandle(ctx, { x: Math.min(28, width * 0.1), y: crispY }, drawing.color);
          this._drawHandle(ctx, { x: Math.max(36, pricePillX - 18), y: crispY }, drawing.color);
        }
        break;
      }

      case 'channel': {
        const p1 = resolvePoint(drawing.p1, this._resolver);
        const p2 = resolvePoint(drawing.p2, this._resolver);
        const p3 = resolvePoint(drawing.p3, this._resolver);
        if (!p1 || !p2 || !p3) break;

        const { q1, q2 } = computeChannelParallelSegment(p1, p2, p3);

        // Translucent fill band.
        ctx.fillStyle = hexOrCssWithAlpha(drawing.color, this._isPaper ? 0.11 : 0.13);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.lineTo(q2.x, q2.y);
        ctx.lineTo(q1.x, q1.y);
        ctx.closePath();
        ctx.fill();

        // Outer parallel rails.
        ctx.strokeStyle = drawing.color;
        ctx.lineWidth = lineWidth;
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.moveTo(q1.x, q1.y);
        ctx.lineTo(q2.x, q2.y);
        ctx.stroke();

        // Dashed 50% midline.
        ctx.save();
        ctx.strokeStyle = hexOrCssWithAlpha(drawing.color, 0.65);
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo((p1.x + q1.x) / 2, (p1.y + q1.y) / 2);
        ctx.lineTo((p2.x + q2.x) / 2, (p2.y + q2.y) / 2);
        ctx.stroke();
        ctx.restore();

        if (isSelected || isDraft) {
          this._drawHandle(ctx, p1, drawing.color);
          this._drawHandle(ctx, p2, drawing.color);
          this._drawHandle(ctx, p3, drawing.color);
        }
        break;
      }

      case 'fib': {
        const p1 = resolvePoint(drawing.p1, this._resolver);
        const p2 = resolvePoint(drawing.p2, this._resolver);
        if (!p1 || !p2) break;

        const leftX = Math.min(p1.x, p2.x);
        const rightX = Math.max(p1.x, p2.x);
        const spanW = Math.max(1, rightX - leftX);
        const priceSpan = drawing.p1.price - drawing.p2.price;

        const levelRows: Array<{ ratio: number; price: number; y: number }> = [];
        for (const ratio of FIB_LEVELS) {
          const price = drawing.p2.price + priceSpan * ratio;
          const y = this._resolver.priceToY(price);
          if (y !== null && Number.isFinite(y)) {
            levelRows.push({ ratio, price, y });
          }
        }

        // Faint shaded bands between adjacent Fib levels.
        for (let i = 0; i < levelRows.length - 1; i += 1) {
          const a = levelRows[i]!;
          const b = levelRows[i + 1]!;
          const isGoldenZone = a.ratio === 0.5 && b.ratio === 0.618;
          const topY = Math.min(a.y, b.y);
          const bandH = Math.abs(b.y - a.y);
          const alpha = isGoldenZone
            ? this._isPaper
              ? 0.13
              : 0.15
            : i % 2 === 0
              ? 0.055
              : 0.03;
          ctx.fillStyle = isGoldenZone
            ? hexOrCssWithAlpha('#D4A14B', alpha)
            : hexOrCssWithAlpha(drawing.color, alpha);
          ctx.fillRect(leftX, topY, spanW, bandH);
        }

        // Subtle diagonal swing guide.
        ctx.save();
        ctx.strokeStyle = hexOrCssWithAlpha(drawing.color, 0.35);
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
        ctx.restore();

        // Crisp level lines + left/right price labels.
        ctx.font = '500 9.5px "Azeret Mono", "Geist Mono", ui-monospace, SFMono-Regular, monospace';
        ctx.textBaseline = 'bottom';

        for (const row of levelRows) {
          const crispY = Math.round(row.y) + 0.5;
          const isKeyLevel = row.ratio === 0 || row.ratio === 0.5 || row.ratio === 0.618 || row.ratio === 1;
          ctx.strokeStyle = isKeyLevel
            ? drawing.color
            : hexOrCssWithAlpha(drawing.color, 0.65);
          ctx.lineWidth = isSelected && isKeyLevel ? 1.5 : 1;
          ctx.beginPath();
          ctx.moveTo(leftX, crispY);
          ctx.lineTo(rightX, crispY);
          ctx.stroke();

          const ratioLabel = row.ratio === 0 || row.ratio === 1 ? row.ratio.toFixed(1) : String(row.ratio);
          const priceStr = formatPriceTag(row.price);
          ctx.fillStyle = this._isPaper ? '#1B1D22' : '#D9DCE2';

          // Left label: ratio
          ctx.textAlign = 'left';
          ctx.fillText(ratioLabel, leftX + 4, crispY - 2);

          // Right label: price (only when wide enough to avoid collision)
          if (spanW >= 82) {
            ctx.textAlign = 'right';
            ctx.fillText(priceStr, rightX - 4, crispY - 2);
          }
        }

        if (isSelected || isDraft) {
          this._drawHandle(ctx, p1, drawing.color);
          this._drawHandle(ctx, p2, drawing.color);
        }
        break;
      }

      case 'rect': {
        const p1 = resolvePoint(drawing.p1, this._resolver);
        const p2 = resolvePoint(drawing.p2, this._resolver);
        if (!p1 || !p2) break;

        const minX = Math.min(p1.x, p2.x);
        const minY = Math.min(p1.y, p2.y);
        const rectW = Math.abs(p2.x - p1.x);
        const rectH = Math.abs(p2.y - p1.y);

        ctx.fillStyle = hexOrCssWithAlpha(drawing.color, this._isPaper ? 0.13 : 0.15);
        ctx.fillRect(minX, minY, rectW, rectH);

        ctx.strokeStyle = drawing.color;
        ctx.lineWidth = isSelected ? 2 : 1.25;
        ctx.strokeRect(
          Math.round(minX) + 0.5,
          Math.round(minY) + 0.5,
          Math.max(1, Math.round(rectW)),
          Math.max(1, Math.round(rectH)),
        );

        if (drawing.label && drawing.label.trim().length > 0) {
          this._drawPill(
            ctx,
            drawing.label.trim(),
            minX + 6,
            minY + 11,
            surfaceBg,
            hexOrCssWithAlpha(drawing.color, 0.7),
            primaryText,
          );
        }

        if (isSelected || isDraft) {
          this._drawHandle(ctx, p1, drawing.color);
          this._drawHandle(ctx, p2, drawing.color);
        }
        break;
      }

      case 'text': {
        const p1 = resolvePoint(drawing.p1, this._resolver);
        if (!p1) break;

        const content = drawing.text.trim().length > 0 ? drawing.text : 'Note';
        ctx.font = '600 11px "Geist", system-ui, -apple-system, sans-serif';
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';

        const padX = 7;
        const pillH = 20;
        const pillW = Math.ceil(ctx.measureText(content).width + padX * 2);

        drawRoundedRectPath(ctx, p1.x, p1.y - pillH / 2, pillW, pillH, 4);
        ctx.fillStyle = surfaceBg;
        ctx.fill();
        ctx.lineWidth = isSelected ? 1.5 : 1;
        ctx.strokeStyle = isSelected ? drawing.color : hexOrCssWithAlpha(drawing.color, 0.7);
        ctx.stroke();

        ctx.fillStyle = primaryText;
        ctx.fillText(content, p1.x + padX, p1.y + 0.5);

        if (isSelected || isDraft) {
          this._drawHandle(ctx, p1, drawing.color);
        }
        break;
      }
    }

    ctx.restore();
  }

  private _drawMeasure(
    ctx: CanvasRenderingContext2D,
    measure: MeasureDraft,
    width: number,
    height: number,
  ): void {
    const p1 = resolvePoint(measure.p1, this._resolver);
    const p2 = resolvePoint(measure.p2, this._resolver);
    if (!p1 || !p2) return;

    const isPositive = measure.p2.price >= measure.p1.price;
    const accent = isPositive
      ? this._isPaper
        ? '#1E8A7E'
        : '#26A69A'
      : this._isPaper
        ? '#C44E43'
        : '#D1594D';

    const minX = Math.min(p1.x, p2.x);
    const maxX = Math.max(p1.x, p2.x);
    const minY = Math.min(p1.y, p2.y);
    const maxY = Math.max(p1.y, p2.y);
    const boxW = Math.max(1, maxX - minX);
    const boxH = Math.max(1, maxY - minY);

    ctx.save();
    ctx.fillStyle = hexOrCssWithAlpha(accent, this._isPaper ? 0.14 : 0.18);
    ctx.fillRect(minX, minY, boxW, boxH);

    ctx.strokeStyle = hexOrCssWithAlpha(accent, 0.75);
    ctx.lineWidth = 1;
    ctx.strokeRect(
      Math.round(minX) + 0.5,
      Math.round(minY) + 0.5,
      Math.round(boxW),
      Math.round(boxH),
    );

    // Internal dashed crosshair guides.
    const midX = Math.round((minX + maxX) / 2) + 0.5;
    const midY = Math.round((minY + maxY) / 2) + 0.5;
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = hexOrCssWithAlpha(accent, 0.65);
    ctx.beginPath();
    ctx.moveTo(minX, midY);
    ctx.lineTo(maxX, midY);
    ctx.moveTo(midX, minY);
    ctx.lineTo(midX, maxY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Measure ruler readout badge.
    const badgeText = formatMeasureBadge(measure);
    ctx.font = '600 10.5px "Azeret Mono", "Geist Mono", ui-monospace, SFMono-Regular, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';

    const padX = 8;
    const badgeH = 20;
    const badgeW = Math.ceil(ctx.measureText(badgeText).width + padX * 2);
    const badgeX = Math.max(6, Math.min(width - badgeW - 6, midX - badgeW / 2));
    const preferBelow = maxY + badgeH + 8 <= height;
    const badgeY = preferBelow
      ? maxY + 6
      : Math.max(6, minY - badgeH - 6);

    drawRoundedRectPath(ctx, badgeX, badgeY, badgeW, badgeH, 4);
    ctx.fillStyle = accent;
    ctx.fill();

    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(badgeText, badgeX + badgeW / 2, badgeY + badgeH / 2 + 0.5);
    ctx.restore();
  }
}

class DrawingsPaneView implements IPrimitivePaneView {
  private _renderer: IPrimitivePaneRenderer | null = null;

  update(renderer: IPrimitivePaneRenderer | null): void {
    this._renderer = renderer;
  }

  zOrder(): PrimitivePaneViewZOrder {
    return 'top';
  }

  renderer(): IPrimitivePaneRenderer | null {
    return this._renderer;
  }
}

export class DrawingsPrimitive implements ISeriesPrimitive<Time> {
  private _attachedParam: SeriesAttachedParameter<Time, SeriesType> | null = null;
  private _drawings: readonly ChartDrawing[] = [];
  private _draftDrawing: ChartDrawing | null = null;
  private _measureDraft: MeasureDraft | null = null;
  private _selectedDrawingId: string | null = null;
  private _visible = true;
  private _isPaper = false;

  private readonly _paneView = new DrawingsPaneView();
  private readonly _paneViews: readonly IPrimitivePaneView[];

  constructor() {
    this._paneViews = [this._paneView];
  }

  setState(state: DrawingsRenderState): void {
    this._drawings = state.drawings;
    this._draftDrawing = state.draftDrawing ?? null;
    this._measureDraft = state.measureDraft ?? null;
    this._selectedDrawingId = state.selectedDrawingId ?? null;
    if (state.visible !== undefined) this._visible = state.visible;
    if (state.isPaper !== undefined) this._isPaper = state.isPaper;
    this.updateAllViews();
    this._attachedParam?.requestUpdate();
  }

  setDrawings(drawings: readonly ChartDrawing[]): void {
    this._drawings = drawings;
    this.updateAllViews();
    this._attachedParam?.requestUpdate();
  }

  setDraftDrawing(draft: ChartDrawing | null): void {
    this._draftDrawing = draft;
    this.updateAllViews();
    this._attachedParam?.requestUpdate();
  }

  setMeasureDraft(measure: MeasureDraft | null): void {
    this._measureDraft = measure;
    this.updateAllViews();
    this._attachedParam?.requestUpdate();
  }

  setSelectedDrawingId(selectedDrawingId: string | null): void {
    this._selectedDrawingId = selectedDrawingId;
    this.updateAllViews();
    this._attachedParam?.requestUpdate();
  }

  setVisible(visible: boolean): void {
    this._visible = visible;
    this.updateAllViews();
    this._attachedParam?.requestUpdate();
  }

  setIsPaper(isPaper: boolean): void {
    this._isPaper = isPaper;
    this.updateAllViews();
    this._attachedParam?.requestUpdate();
  }

  getCoordResolver(): DrawingCoordResolver | null {
    if (!this._attachedParam) return null;
    return buildSeriesCoordResolver(this._attachedParam);
  }

  attached(param: SeriesAttachedParameter<Time, SeriesType>): void {
    this._attachedParam = param;
    this.updateAllViews();
    param.requestUpdate();
  }

  detached(): void {
    this._attachedParam = null;
    this._paneView.update(null);
  }

  updateAllViews(): void {
    const param = this._attachedParam;
    if (!param) {
      this._paneView.update(null);
      return;
    }

    const activeDrawings = this._visible ? this._drawings : [];
    const activeDraft = this._visible ? this._draftDrawing : null;

    if (activeDrawings.length === 0 && !activeDraft && !this._measureDraft) {
      this._paneView.update(null);
      return;
    }

    const resolver = buildSeriesCoordResolver(param);
    this._paneView.update(
      new DrawingsPaneRenderer(
        activeDrawings,
        activeDraft,
        this._measureDraft,
        this._selectedDrawingId,
        this._isPaper,
        resolver,
      ),
    );
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this._paneViews;
  }
}
