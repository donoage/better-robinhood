import { z } from 'zod';
import {
  normalizeChartInterval,
  normalizeTimeframeId,
  type NormalizedChartInterval,
  type NormalizedTimeframeId,
} from './chartTimeframes';
import {
  HOTKEY_ACTION_BY_ID,
  isValidHotkeyActionId,
  normalizeCombo,
  sanitizeHotkeyOverrides,
  saveHotkeyOverrides,
  type HotkeyOverrides,
  type StorageLike,
} from './hotkeyConfig';

export const WORKSPACE_PRESETS_STORAGE_KEY = 'brh:workspace-presets:v1';
export const WORKSPACE_PRESETS_UPDATED_EVENT = 'brh:workspace-presets-updated';

export type PresetWorkspaceMode = 'desk' | 'tos' | 'chart';
export type PresetLeftPaneView = 'chain' | 'ladder';
export type PresetPodCount = 1 | 2 | 4 | 6;
export type PresetChartBounds = 'regular' | 'extended' | '24_5';
export type PresetStrikeRadius = 6 | 12 | 20 | 50;
export type PresetOrderType = 'smart_chase' | 'limit' | 'market';
export type PresetThemeMode = 'dark' | 'paper';
export type PresetDeskChartLayout = 1 | 2 | 4;
export type PresetTosTimeframeId = NormalizedTimeframeId;
export type PresetChartInterval = NormalizedChartInterval;

export interface TosLayoutPresetConfig {
  leftRailOpen: boolean;
  leftRailWidthPx: number;
  podCount: PresetPodCount;
  col2Pcts: [number, number];
  row2Pcts: [number, number];
  row3Pcts: [number, number, number];
  podSplits: number[];
  podTimeframes: PresetTosTimeframeId[];
  showStudies: boolean;
  showMovingAverages: boolean;
  bounds: PresetChartBounds;
}

export interface DeskLayoutPresetConfig {
  leftPaneView: PresetLeftPaneView;
  deskChartPct: number;
  deskChainWidthPx: number | null;
  deskTicketWidthPx: number | null;
  deskLayout: PresetDeskChartLayout;
  deskShowContractChart: boolean;
  deskContractSplitPct: number;
}

export interface WorkspacePreferencesPresetConfig {
  strikeRadius: PresetStrikeRadius;
  orderType: PresetOrderType;
  smartFastPace: boolean;
  smartFallbackToMarket: boolean;
  themeMode?: PresetThemeMode;
  chartInterval?: PresetChartInterval;
  chartBounds?: PresetChartBounds;
  chartSyncEnabled?: boolean;
}

export interface WorkspaceLayoutSnapshot {
  workspaceView: PresetWorkspaceMode;
  desk: DeskLayoutPresetConfig;
  tos: TosLayoutPresetConfig;
  preferences: WorkspacePreferencesPresetConfig;
}

export interface WorkspacePreset {
  id: string;
  name: string;
  description?: string;
  builtIn: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  layout: WorkspaceLayoutSnapshot;
  hotkeyOverrides?: HotkeyOverrides;
}

const DEFAULT_TOS_LAYOUT: TosLayoutPresetConfig = {
  leftRailOpen: false,
  leftRailWidthPx: 220,
  podCount: 4,
  col2Pcts: [50, 50],
  row2Pcts: [50, 50],
  row3Pcts: [33.33, 33.33, 33.34],
  podSplits: [54, 54, 54, 54, 54, 54],
  podTimeframes: ['5m', '15m', '1h', '1d', '4h', '1w'],
  showStudies: true,
  showMovingAverages: true,
  bounds: '24_5',
};

const DEFAULT_DESK_LAYOUT: DeskLayoutPresetConfig = {
  leftPaneView: 'chain',
  deskChartPct: 60,
  deskChainWidthPx: null,
  deskTicketWidthPx: null,
  deskLayout: 1,
  deskShowContractChart: false,
  deskContractSplitPct: 54,
};

const DEFAULT_PREFERENCES: WorkspacePreferencesPresetConfig = {
  strikeRadius: 12,
  orderType: 'smart_chase',
  smartFastPace: false,
  smartFallbackToMarket: false,
};

export function createDefaultWorkspaceLayout(): WorkspaceLayoutSnapshot {
  return {
    workspaceView: 'desk',
    desk: { ...DEFAULT_DESK_LAYOUT },
    tos: {
      ...DEFAULT_TOS_LAYOUT,
      col2Pcts: [...DEFAULT_TOS_LAYOUT.col2Pcts] as [number, number],
      row2Pcts: [...DEFAULT_TOS_LAYOUT.row2Pcts] as [number, number],
      row3Pcts: [...DEFAULT_TOS_LAYOUT.row3Pcts] as [number, number, number],
      podSplits: [...DEFAULT_TOS_LAYOUT.podSplits],
      podTimeframes: [...DEFAULT_TOS_LAYOUT.podTimeframes],
    },
    preferences: { ...DEFAULT_PREFERENCES },
  };
}

export const BUILTIN_WORKSPACE_PRESETS: readonly WorkspacePreset[] = [
  {
    id: 'builtin-default-desk',
    name: 'Default Desk',
    description: 'Balanced 3-column Active Desk with Option Chain, Charts, and Quick Ticket',
    builtIn: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    layout: createDefaultWorkspaceLayout(),
  },
  {
    id: 'builtin-scalper-tos-2x2',
    name: 'Scalper ToS 2x2',
    description: '4-pod ToS Flexible Grid (5m / 15m / 1h / 1d) with fast Smart Chase pacing',
    builtIn: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    layout: {
      workspaceView: 'tos',
      desk: {
        ...DEFAULT_DESK_LAYOUT,
        leftPaneView: 'ladder',
        deskChartPct: 64,
      },
      tos: {
        ...DEFAULT_TOS_LAYOUT,
        leftRailOpen: false,
        podCount: 4,
        col2Pcts: [50, 50],
        row2Pcts: [50, 50],
        row3Pcts: [33.33, 33.33, 33.34],
        podSplits: [54, 54, 54, 54, 54, 54],
        podTimeframes: ['5m', '15m', '1h', '1d', '4h', '1w'],
        showStudies: true,
        showMovingAverages: true,
        bounds: 'extended',
      },
      preferences: {
        strikeRadius: 6,
        orderType: 'smart_chase',
        smartFastPace: true,
        smartFallbackToMarket: false,
        chartBounds: 'extended',
      },
    },
  },
  {
    id: 'builtin-options-flow-chain',
    name: 'Options Flow & Chain',
    description: 'Wide ±20 strike chain with contract chart split enabled and Limit default',
    builtIn: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    layout: {
      workspaceView: 'desk',
      desk: {
        leftPaneView: 'chain',
        deskChartPct: 52,
        deskChainWidthPx: 620,
        deskTicketWidthPx: 360,
        deskLayout: 2,
        deskShowContractChart: true,
        deskContractSplitPct: 54,
      },
      tos: {
        ...DEFAULT_TOS_LAYOUT,
        leftRailOpen: true,
        podCount: 2,
        col2Pcts: [50, 50],
        row2Pcts: [50, 50],
        row3Pcts: [33.33, 33.33, 33.34],
        podSplits: [54, 54, 54, 54, 54, 54],
        podTimeframes: ['5m', '15m', '1h', '1d', '4h', '1w'],
        showStudies: true,
        showMovingAverages: true,
        bounds: '24_5',
      },
      preferences: {
        strikeRadius: 20,
        orderType: 'limit',
        smartFastPace: false,
        smartFallbackToMarket: false,
        chartBounds: '24_5',
        chartSyncEnabled: true,
      },
    },
  },
  {
    id: 'builtin-dom-ladder-scalp',
    name: 'DOM Ladder Scalp',
    description: 'Active Desk with Price Ladder (DOM) left pane and compact ±6 strike window',
    builtIn: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    layout: {
      workspaceView: 'desk',
      desk: {
        leftPaneView: 'ladder',
        deskChartPct: 64,
        deskChainWidthPx: 500,
        deskTicketWidthPx: 340,
        deskLayout: 1,
        deskShowContractChart: true,
        deskContractSplitPct: 50,
      },
      tos: {
        ...DEFAULT_TOS_LAYOUT,
        podCount: 4,
        col2Pcts: [50, 50],
        row2Pcts: [50, 50],
        row3Pcts: [33.33, 33.33, 33.34],
        podSplits: [54, 54, 54, 54, 54, 54],
        podTimeframes: ['5m', '15m', '1h', '1d', '4h', '1w'],
      },
      preferences: {
        strikeRadius: 6,
        orderType: 'smart_chase',
        smartFastPace: true,
        smartFallbackToMarket: false,
      },
    },
  },
];

const BUILTIN_IDS = new Set(BUILTIN_WORKSPACE_PRESETS.map((p) => p.id));

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

function normalizePairPcts(
  raw: unknown,
  minPct: number,
  fallback: [number, number],
): [number, number] {
  if (!Array.isArray(raw) || raw.length !== 2) return [...fallback];
  const a = typeof raw[0] === 'number' && Number.isFinite(raw[0]) ? raw[0] : NaN;
  const b = typeof raw[1] === 'number' && Number.isFinite(raw[1]) ? raw[1] : NaN;
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return [...fallback];
  const sum = a + b;
  const scaledA = Math.round((a / sum) * 10000) / 100;
  const scaledB = Math.round((100 - scaledA) * 100) / 100;
  if (scaledA < minPct || scaledB < minPct) return [...fallback];
  return [scaledA, scaledB];
}

function normalizeTriplePcts(
  raw: unknown,
  minPct: number,
  fallback: [number, number, number],
): [number, number, number] {
  if (!Array.isArray(raw) || raw.length !== 3) return [...fallback];
  const nums = raw.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN));
  if (nums.some((n) => !Number.isFinite(n) || n <= 0)) return [...fallback];
  const sum = nums[0]! + nums[1]! + nums[2]!;
  if (sum <= 0) return [...fallback];
  const s0 = Math.round((nums[0]! / sum) * 10000) / 100;
  const s1 = Math.round((nums[1]! / sum) * 10000) / 100;
  const s2 = Math.round((100 - (s0 + s1)) * 100) / 100;
  if (s0 < minPct || s1 < minPct || s2 < minPct) return [...fallback];
  return [s0, s1, s2];
}

function normalizePodSplits(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) return [...DEFAULT_TOS_LAYOUT.podSplits];
  const out: number[] = [];
  for (let i = 0; i < 6; i++) {
    const v = raw[i];
    if (typeof v === 'number' && Number.isFinite(v)) {
      out.push(Math.round(clamp(v, 30, 72) * 10) / 10);
    } else {
      out.push(DEFAULT_TOS_LAYOUT.podSplits[i]!);
    }
  }
  return out;
}

function normalizePodTimeframes(raw: unknown): PresetTosTimeframeId[] {
  if (!Array.isArray(raw) || raw.length === 0) return [...DEFAULT_TOS_LAYOUT.podTimeframes];
  const out: PresetTosTimeframeId[] = [];
  for (let i = 0; i < 6; i++) {
    const normalized = normalizeTimeframeId(raw[i]);
    if (normalized) {
      out.push(normalized);
    } else {
      out.push(DEFAULT_TOS_LAYOUT.podTimeframes[i]!);
    }
  }
  return out;
}

/**
 * Strip control characters and clamp length for untrusted user/imported names & descriptions.
 */
export function sanitizePresetText(raw: string, maxLen: number): string {
  // Remove ASCII control characters (0x00-0x1F, 0x7F)
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  return cleaned.slice(0, maxLen);
}

function sanitizePresetId(raw: unknown): string {
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
    if (cleaned && !BUILTIN_IDS.has(cleaned) && !FORBIDDEN_KEYS.has(cleaned)) {
      return cleaned;
    }
  }
  return `preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

const WorkspaceModeSchema = z.enum(['desk', 'tos', 'chart']);
const LeftPaneViewSchema = z.enum(['chain', 'ladder']);
const ChartBoundsSchema = z.enum(['regular', 'extended', '24_5']);
const OrderTypeSchema = z.enum(['smart_chase', 'limit', 'market']);
const ThemeModeSchema = z.enum(['dark', 'paper']);
const ChartIntervalSchema = z.enum([
  '15second',
  '30second',
  'minute',
  '5minute',
  '10minute',
  '15minute',
  '30minute',
  'hour',
  '4hour',
  'day',
  'week',
  'month',
]);

const RawDeskLayoutSchema = z
  .object({
    leftPaneView: LeftPaneViewSchema.optional(),
    deskChartPct: z.number().finite().optional(),
    deskChainWidthPx: z.number().finite().nullable().optional(),
    deskTicketWidthPx: z.number().finite().nullable().optional(),
    deskLayout: z.union([z.literal(1), z.literal(2), z.literal(4)]).optional(),
    deskShowContractChart: z.boolean().optional(),
    deskContractSplitPct: z.number().finite().optional(),
  })
  .strict();

const RawTosLayoutSchema = z
  .object({
    leftRailOpen: z.boolean().optional(),
    leftRailWidthPx: z.number().finite().optional(),
    podCount: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(6)]).optional(),
    col2Pcts: z.array(z.number().finite()).length(2).optional(),
    row2Pcts: z.array(z.number().finite()).length(2).optional(),
    row3Pcts: z.array(z.number().finite()).length(3).optional(),
    podSplits: z.array(z.number().finite()).max(6).optional(),
    podTimeframes: z.array(z.string()).max(6).optional(),
    showStudies: z.boolean().optional(),
    showMovingAverages: z.boolean().optional(),
    bounds: ChartBoundsSchema.optional(),
  })
  .strict();

const RawPreferencesSchema = z
  .object({
    strikeRadius: z.union([z.literal(6), z.literal(12), z.literal(20), z.literal(50)]).optional(),
    orderType: OrderTypeSchema.optional(),
    smartFastPace: z.boolean().optional(),
    smartFallbackToMarket: z.boolean().optional(),
    themeMode: ThemeModeSchema.optional(),
    chartInterval: ChartIntervalSchema.optional(),
    chartBounds: ChartBoundsSchema.optional(),
    chartSyncEnabled: z.boolean().optional(),
  })
  .strict();

const RawLayoutSnapshotSchema = z
  .object({
    workspaceView: WorkspaceModeSchema,
    desk: RawDeskLayoutSchema.optional(),
    tos: RawTosLayoutSchema.optional(),
    preferences: RawPreferencesSchema.optional(),
  })
  .strict();

const RawPresetSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  builtIn: z.boolean().optional(),
  createdAtMs: z.number().finite().optional(),
  updatedAtMs: z.number().finite().optional(),
  layout: RawLayoutSnapshotSchema,
  hotkeyOverrides: z.record(z.string(), z.string()).optional(),
});

function hasForbiddenKeysDeep(value: unknown, depth = 0): boolean {
  if (depth > 8 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenKeysDeep(item, depth + 1));
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeysDeep((value as Record<string, unknown>)[key], depth + 1)) {
      return true;
    }
  }
  return false;
}

export function sanitizeWorkspaceLayout(
  raw: Partial<WorkspaceLayoutSnapshot> | null | undefined,
): WorkspaceLayoutSnapshot {
  const base = createDefaultWorkspaceLayout();
  if (!raw || typeof raw !== 'object') return base;

  const workspaceView: PresetWorkspaceMode =
    raw.workspaceView === 'tos' ? 'tos' : raw.workspaceView === 'chart' ? 'chart' : 'desk';

  const d = raw.desk;
  const desk: DeskLayoutPresetConfig = {
    leftPaneView: d?.leftPaneView === 'ladder' ? 'ladder' : 'chain',
    deskChartPct: Math.round(clamp(d?.deskChartPct ?? base.desk.deskChartPct, 24, 76)),
    deskChainWidthPx:
      d?.deskChainWidthPx === null || d?.deskChainWidthPx === undefined
        ? null
        : Math.round(clamp(d.deskChainWidthPx, 452, 760)),
    deskTicketWidthPx:
      d?.deskTicketWidthPx === null || d?.deskTicketWidthPx === undefined
        ? null
        : Math.round(clamp(d.deskTicketWidthPx, 280, 520)),
    deskLayout:
      d?.deskLayout === 1 || d?.deskLayout === 2 || d?.deskLayout === 4
        ? d.deskLayout
        : base.desk.deskLayout,
    deskShowContractChart: Boolean(d?.deskShowContractChart ?? base.desk.deskShowContractChart),
    deskContractSplitPct: Math.round(
      clamp(d?.deskContractSplitPct ?? base.desk.deskContractSplitPct, 30, 70),
    ),
  };

  const t = raw.tos;
  const tos: TosLayoutPresetConfig = {
    leftRailOpen: Boolean(t?.leftRailOpen ?? base.tos.leftRailOpen),
    leftRailWidthPx: Math.round(clamp(t?.leftRailWidthPx ?? base.tos.leftRailWidthPx, 196, 380)),
    podCount:
      t?.podCount === 1 || t?.podCount === 2 || t?.podCount === 4 || t?.podCount === 6
        ? t.podCount
        : base.tos.podCount,
    col2Pcts: normalizePairPcts(t?.col2Pcts, 24, base.tos.col2Pcts),
    row2Pcts: normalizePairPcts(t?.row2Pcts, 22, base.tos.row2Pcts),
    row3Pcts: normalizeTriplePcts(t?.row3Pcts, 16, base.tos.row3Pcts),
    podSplits: normalizePodSplits(t?.podSplits),
    podTimeframes: normalizePodTimeframes(t?.podTimeframes),
    showStudies: Boolean(t?.showStudies ?? base.tos.showStudies),
    showMovingAverages: Boolean(t?.showMovingAverages ?? base.tos.showMovingAverages),
    bounds:
      t?.bounds === 'regular' || t?.bounds === 'extended' || t?.bounds === '24_5'
        ? t.bounds
        : base.tos.bounds,
  };

  const p = raw.preferences;
  const normalizedInterval = normalizeChartInterval(p?.chartInterval);
  const preferences: WorkspacePreferencesPresetConfig = {
    strikeRadius:
      p?.strikeRadius === 6 ||
      p?.strikeRadius === 12 ||
      p?.strikeRadius === 20 ||
      p?.strikeRadius === 50
        ? p.strikeRadius
        : base.preferences.strikeRadius,
    orderType:
      p?.orderType === 'smart_chase' || p?.orderType === 'limit' || p?.orderType === 'market'
        ? p.orderType
        : base.preferences.orderType,
    smartFastPace: Boolean(p?.smartFastPace ?? base.preferences.smartFastPace),
    smartFallbackToMarket: Boolean(
      p?.smartFallbackToMarket ?? base.preferences.smartFallbackToMarket,
    ),
    ...(p?.themeMode === 'dark' || p?.themeMode === 'paper' ? { themeMode: p.themeMode } : {}),
    ...(normalizedInterval ? { chartInterval: normalizedInterval } : {}),
    ...(p?.chartBounds === 'regular' ||
    p?.chartBounds === 'extended' ||
    p?.chartBounds === '24_5'
      ? { chartBounds: p.chartBounds }
      : {}),
    ...(typeof p?.chartSyncEnabled === 'boolean'
      ? { chartSyncEnabled: p.chartSyncEnabled }
      : {}),
  };

  return { workspaceView, desk, tos, preferences };
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // ignore storage access errors
  }
  return null;
}

function emitPresetsUpdated(): void {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(WORKSPACE_PRESETS_UPDATED_EVENT));
    }
  } catch {
    // ignore in non-browser environments
  }
}

export function loadCustomWorkspacePresets(storage?: StorageLike | null): WorkspacePreset[] {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return [];
  try {
    const raw = store.getItem(WORKSPACE_PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    const items =
      parsed && typeof parsed === 'object' && 'presets' in parsed && Array.isArray((parsed as { presets: unknown }).presets)
        ? (parsed as { presets: unknown[] }).presets
        : Array.isArray(parsed)
          ? parsed
          : [];

    const valid: WorkspacePreset[] = [];
    const seenIds = new Set<string>(BUILTIN_IDS);
    for (const item of items) {
      const check = RawPresetSchema.safeParse(item);
      if (!check.success) continue;
      const name = sanitizePresetText(check.data.name, 64);
      if (!name) continue;
      const id = sanitizePresetId(check.data.id);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const description = check.data.description
        ? sanitizePresetText(check.data.description, 200)
        : undefined;
      const cleanHotkeys = check.data.hotkeyOverrides
        ? sanitizeHotkeyOverrides(check.data.hotkeyOverrides)
        : undefined;
      valid.push({
        id,
        name,
        ...(description ? { description } : {}),
        builtIn: false,
        createdAtMs: check.data.createdAtMs ?? Date.now(),
        updatedAtMs: check.data.updatedAtMs ?? Date.now(),
        layout: sanitizeWorkspaceLayout(check.data.layout as Partial<WorkspaceLayoutSnapshot>),
        ...(cleanHotkeys && Object.keys(cleanHotkeys).length > 0
          ? { hotkeyOverrides: cleanHotkeys }
          : {}),
      });
    }
    return valid;
  } catch {
    return [];
  }
}

export function saveCustomWorkspacePresets(
  presets: readonly WorkspacePreset[],
  storage?: StorageLike | null,
): WorkspacePreset[] {
  const customOnly = presets
    .filter((p) => !p.builtIn && !BUILTIN_IDS.has(p.id))
    .slice(0, 50);
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (store) {
    try {
      store.setItem(
        WORKSPACE_PRESETS_STORAGE_KEY,
        JSON.stringify({ version: 1, presets: customOnly }),
      );
    } catch {
      // ignore storage quota errors
    }
  }
  if (storage === undefined) {
    emitPresetsUpdated();
  }
  return customOnly;
}

export function loadWorkspacePresets(storage?: StorageLike | null): WorkspacePreset[] {
  return [...BUILTIN_WORKSPACE_PRESETS, ...loadCustomWorkspacePresets(storage)];
}

export function createWorkspacePreset(
  name: string,
  layout: WorkspaceLayoutSnapshot,
  options?: {
    description?: string;
    hotkeyOverrides?: HotkeyOverrides;
  },
): WorkspacePreset {
  const cleanName = sanitizePresetText(name, 64) || 'Untitled Preset';
  const cleanDesc = options?.description
    ? sanitizePresetText(options.description, 200)
    : undefined;
  const cleanHotkeys = options?.hotkeyOverrides
    ? sanitizeHotkeyOverrides(options.hotkeyOverrides)
    : undefined;
  const now = Date.now();
  return {
    id: sanitizePresetId(undefined),
    name: cleanName,
    ...(cleanDesc ? { description: cleanDesc } : {}),
    builtIn: false,
    createdAtMs: now,
    updatedAtMs: now,
    layout: sanitizeWorkspaceLayout(layout),
    ...(cleanHotkeys && Object.keys(cleanHotkeys).length > 0
      ? { hotkeyOverrides: cleanHotkeys }
      : {}),
  };
}

export function saveCurrentWorkspacePreset(
  name: string,
  layout: WorkspaceLayoutSnapshot,
  options?: {
    description?: string;
    hotkeyOverrides?: HotkeyOverrides;
    storage?: StorageLike | null;
  },
): WorkspacePreset {
  const preset = createWorkspacePreset(name, layout, {
    description: options?.description,
    hotkeyOverrides: options?.hotkeyOverrides,
  });
  const existing = loadCustomWorkspacePresets(options?.storage);
  saveCustomWorkspacePresets([preset, ...existing], options?.storage);
  return preset;
}

export function renameWorkspacePreset(
  id: string,
  newName: string,
  storage?: StorageLike | null,
): WorkspacePreset | null {
  if (BUILTIN_IDS.has(id)) return null;
  const cleanName = sanitizePresetText(newName, 64);
  if (!cleanName) return null;
  const existing = loadCustomWorkspacePresets(storage);
  let updated: WorkspacePreset | null = null;
  const next = existing.map((p) => {
    if (p.id !== id) return p;
    updated = { ...p, name: cleanName, updatedAtMs: Date.now() };
    return updated;
  });
  if (!updated) return null;
  saveCustomWorkspacePresets(next, storage);
  return updated;
}

export function deleteWorkspacePreset(id: string, storage?: StorageLike | null): boolean {
  if (BUILTIN_IDS.has(id)) return false;
  const existing = loadCustomWorkspacePresets(storage);
  const next = existing.filter((p) => p.id !== id);
  if (next.length === existing.length) return false;
  saveCustomWorkspacePresets(next, storage);
  return true;
}

/* ==================== Storage Bridge Helpers ==================== */

function readNum(store: StorageLike | null, key: string): number | null {
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function readBool(store: StorageLike | null, key: string): boolean | null {
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

function readJson<T>(store: StorageLike | null, key: string): T | null {
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Capture the current workspace layout by reading live `rh_cockpit_*` localStorage keys
 * and merging any explicit React state overrides from `App.tsx`.
 */
export function captureCurrentWorkspaceLayout(
  overrides?: Partial<{
    workspaceView: PresetWorkspaceMode;
    leftPaneView: PresetLeftPaneView;
    deskChartPct: number;
    deskChainWidthPx: number | null;
    deskTicketWidthPx: number | null;
    strikeRadius: PresetStrikeRadius;
    orderType: PresetOrderType;
    smartFastPace: boolean;
    smartFallbackToMarket: boolean;
    themeMode: PresetThemeMode;
  }>,
  storage?: StorageLike | null,
): WorkspaceLayoutSnapshot {
  const store = storage === undefined ? getDefaultStorage() : storage;
  const base = createDefaultWorkspaceLayout();

  const storedLeftPane = store?.getItem('rh_cockpit_left_pane_view_v1');
  const storedTheme = store?.getItem('rh_cockpit_theme_v1');
  const storedTosBounds = store?.getItem('rh_cockpit_tos_bounds_v1');

  return sanitizeWorkspaceLayout({
    workspaceView: overrides?.workspaceView ?? base.workspaceView,
    desk: {
      leftPaneView:
        overrides?.leftPaneView ??
        (storedLeftPane === 'ladder' ? 'ladder' : 'chain'),
      deskChartPct:
        overrides?.deskChartPct ??
        readNum(store, 'rh_cockpit_desk_chart_pct_v2') ??
        base.desk.deskChartPct,
      deskChainWidthPx:
        overrides?.deskChainWidthPx !== undefined
          ? overrides.deskChainWidthPx
          : readNum(store, 'rh_cockpit_desk_chain_width_px_v1'),
      deskTicketWidthPx:
        overrides?.deskTicketWidthPx !== undefined
          ? overrides.deskTicketWidthPx
          : readNum(store, 'rh_cockpit_desk_ticket_width_px_v1'),
      deskLayout: (readNum(store, 'rh_cockpit_desk_chart_layout_v1') as PresetDeskChartLayout | null) ?? base.desk.deskLayout,
      deskShowContractChart:
        readBool(store, 'rh_cockpit_desk_show_contract_chart_v1') ??
        base.desk.deskShowContractChart,
      deskContractSplitPct:
        readNum(store, 'rh_cockpit_desk_contract_split_pct_v1') ??
        base.desk.deskContractSplitPct,
    },
    tos: {
      leftRailOpen:
        readBool(store, 'rh_cockpit_tos_left_rail_v1') ?? base.tos.leftRailOpen,
      leftRailWidthPx:
        readNum(store, 'rh_cockpit_tos_rail_width_v1') ?? base.tos.leftRailWidthPx,
      podCount:
        (readNum(store, 'rh_cockpit_tos_pod_count_v1') as PresetPodCount | null) ??
        base.tos.podCount,
      col2Pcts:
        readJson<[number, number]>(store, 'rh_cockpit_tos_col2_pcts_v1') ??
        base.tos.col2Pcts,
      row2Pcts:
        readJson<[number, number]>(store, 'rh_cockpit_tos_row2_pcts_v1') ??
        base.tos.row2Pcts,
      row3Pcts:
        readJson<[number, number, number]>(store, 'rh_cockpit_tos_row3_pcts_v1') ??
        base.tos.row3Pcts,
      podSplits:
        readJson<number[]>(store, 'rh_cockpit_tos_pod_splits_v1') ??
        base.tos.podSplits,
      podTimeframes:
        readJson<PresetTosTimeframeId[]>(store, 'rh_cockpit_tos_pod_timeframes_v1') ??
        base.tos.podTimeframes,
      showStudies:
        readBool(store, 'rh_cockpit_tos_show_studies_v1') ?? base.tos.showStudies,
      showMovingAverages:
        readBool(store, 'rh_cockpit_tos_show_mas_v1') ?? base.tos.showMovingAverages,
      bounds:
        storedTosBounds === 'regular' ||
        storedTosBounds === 'extended' ||
        storedTosBounds === '24_5'
          ? storedTosBounds
          : base.tos.bounds,
    },
    preferences: {
      strikeRadius: overrides?.strikeRadius ?? base.preferences.strikeRadius,
      orderType: overrides?.orderType ?? base.preferences.orderType,
      smartFastPace:
        overrides?.smartFastPace ??
        readBool(store, 'rh_cockpit_smart_fast_pace_v1') ??
        base.preferences.smartFastPace,
      smartFallbackToMarket:
        overrides?.smartFallbackToMarket ??
        readBool(store, 'rh_cockpit_smart_fallback_mkt_v1') ??
        base.preferences.smartFallbackToMarket,
      themeMode:
        overrides?.themeMode ??
        (storedTheme === 'paper' || storedTheme === 'dark' ? storedTheme : undefined),
    },
  });
}

/**
 * Persist a preset's layout fields to `rh_cockpit_*` localStorage keys, optionally apply bundled
 * hotkey overrides, and return a `serverPreferences` patch ready for `persistPreferences(patch)`.
 */
export function applyWorkspacePresetToStorage(
  preset: WorkspacePreset,
  options?: { applyHotkeys?: boolean; storage?: StorageLike | null },
): Record<string, unknown> {
  const store = options?.storage === undefined ? getDefaultStorage() : options.storage;
  const { workspaceView, desk, tos, preferences } = sanitizeWorkspaceLayout(preset.layout);

  if (store) {
    try {
      store.setItem('rh_cockpit_left_pane_view_v1', desk.leftPaneView);
      store.setItem('rh_cockpit_desk_chart_pct_v2', String(desk.deskChartPct));
      if (desk.deskChainWidthPx === null) {
        store.removeItem('rh_cockpit_desk_chain_width_px_v1');
      } else {
        store.setItem('rh_cockpit_desk_chain_width_px_v1', String(desk.deskChainWidthPx));
      }
      if (desk.deskTicketWidthPx === null) {
        store.removeItem('rh_cockpit_desk_ticket_width_px_v1');
      } else {
        store.setItem('rh_cockpit_desk_ticket_width_px_v1', String(desk.deskTicketWidthPx));
      }
      store.setItem('rh_cockpit_desk_chart_layout_v1', String(desk.deskLayout));
      store.setItem(
        'rh_cockpit_desk_show_contract_chart_v1',
        desk.deskShowContractChart ? 'true' : 'false',
      );
      store.setItem('rh_cockpit_desk_contract_split_pct_v1', String(desk.deskContractSplitPct));

      store.setItem('rh_cockpit_tos_left_rail_v1', tos.leftRailOpen ? 'true' : 'false');
      store.setItem('rh_cockpit_tos_rail_width_v1', String(tos.leftRailWidthPx));
      store.setItem('rh_cockpit_tos_pod_count_v1', String(tos.podCount));
      store.setItem('rh_cockpit_tos_col2_pcts_v1', JSON.stringify(tos.col2Pcts));
      store.setItem('rh_cockpit_tos_row2_pcts_v1', JSON.stringify(tos.row2Pcts));
      store.setItem('rh_cockpit_tos_row3_pcts_v1', JSON.stringify(tos.row3Pcts));
      store.setItem('rh_cockpit_tos_pod_splits_v1', JSON.stringify(tos.podSplits));
      store.setItem('rh_cockpit_tos_pod_timeframes_v1', JSON.stringify(tos.podTimeframes));
      store.setItem('rh_cockpit_tos_show_studies_v1', tos.showStudies ? 'true' : 'false');
      store.setItem('rh_cockpit_tos_show_mas_v1', tos.showMovingAverages ? 'true' : 'false');
      store.setItem('rh_cockpit_tos_bounds_v1', tos.bounds);

      store.setItem('rh_cockpit_smart_fast_pace_v1', preferences.smartFastPace ? 'true' : 'false');
      store.setItem(
        'rh_cockpit_smart_fallback_mkt_v1',
        preferences.smartFallbackToMarket ? 'true' : 'false',
      );
      if (preferences.themeMode) {
        store.setItem('rh_cockpit_theme_v1', preferences.themeMode);
      }
    } catch {
      // ignore storage errors
    }
  }

  if (options?.applyHotkeys && preset.hotkeyOverrides) {
    saveHotkeyOverrides(preset.hotkeyOverrides, options.storage);
  }

  const patch: Record<string, unknown> = {
    workspaceView,
    leftPaneView: desk.leftPaneView,
    deskChartPct: desk.deskChartPct,
    deskChainWidthPx: desk.deskChainWidthPx,
    deskTicketWidthPx: desk.deskTicketWidthPx,
    deskLayout: desk.deskLayout,
    deskShowContractChart: desk.deskShowContractChart,
    deskContractSplitPct: desk.deskContractSplitPct,
    tosLeftRailOpen: tos.leftRailOpen,
    tosLeftRailWidthPx: tos.leftRailWidthPx,
    tosPodCount: tos.podCount,
    tosColPcts: tos.col2Pcts,
    tosRowPcts: tos.podCount === 6 ? tos.row3Pcts : tos.row2Pcts,
    tosShowStudies: tos.showStudies,
    tosShowMovingAverages: tos.showMovingAverages,
    tosBounds: tos.bounds,
    strikeRadius: preferences.strikeRadius,
    orderType: preferences.orderType,
    smartFastPace: preferences.smartFastPace,
    smartFallbackToMarket: preferences.smartFallbackToMarket,
  };

  if (preferences.chartInterval) patch.chartInterval = preferences.chartInterval;
  if (preferences.chartBounds) patch.chartBounds = preferences.chartBounds;
  if (typeof preferences.chartSyncEnabled === 'boolean') {
    patch.chartSyncEnabled = preferences.chartSyncEnabled;
  }

  return patch;
}

/* ==================== JSON Export & Strict Import ==================== */

export function exportWorkspacePresetJson(preset: WorkspacePreset): string {
  const { builtIn: _builtIn, ...rest } = preset;
  return JSON.stringify(
    {
      version: 1,
      kind: 'brh-workspace-preset',
      exportedAt: new Date().toISOString(),
      preset: rest,
    },
    null,
    2,
  );
}

export function exportWorkspacePresetsBundleJson(presets: readonly WorkspacePreset[]): string {
  return JSON.stringify(
    {
      version: 1,
      kind: 'brh-workspace-preset-bundle',
      exportedAt: new Date().toISOString(),
      presets: presets.map(({ builtIn: _builtIn, ...rest }) => rest),
    },
    null,
    2,
  );
}

const SinglePresetEnvelopeSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal('brh-workspace-preset').optional(),
    exportedAt: z.string().optional(),
    preset: RawPresetSchema,
  })
  .strict();

const BundlePresetEnvelopeSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal('brh-workspace-preset-bundle').optional(),
    exportedAt: z.string().optional(),
    presets: z.array(RawPresetSchema).min(1).max(25),
  })
  .strict();

export type ImportWorkspacePresetsResult =
  | { ok: true; presets: WorkspacePreset[]; warnings: string[] }
  | { ok: false; error: string };

function sanitizeImportedPreset(
  raw: z.infer<typeof RawPresetSchema>,
  warnings: string[],
): WorkspacePreset | null {
  const cleanName = sanitizePresetText(raw.name, 64);
  if (!cleanName) {
    warnings.push('Skipped preset with empty name after sanitization.');
    return null;
  }
  const cleanDesc = raw.description ? sanitizePresetText(raw.description, 200) : undefined;

  let cleanHotkeys: HotkeyOverrides | undefined;
  if (raw.hotkeyOverrides) {
    const map: HotkeyOverrides = {};
    for (const [k, v] of Object.entries(raw.hotkeyOverrides)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      if (!isValidHotkeyActionId(k)) {
        warnings.push(`Preset "${cleanName}": ignored unknown hotkey action "${k}".`);
        continue;
      }
      const norm = normalizeCombo(v);
      if (!norm) {
        warnings.push(`Preset "${cleanName}": ignored invalid hotkey combo "${v}" for "${k}".`);
        continue;
      }
      if (norm !== HOTKEY_ACTION_BY_ID[k].defaultCombo) {
        map[k] = norm;
      }
    }
    if (Object.keys(map).length > 0) {
      cleanHotkeys = map;
    }
  }

  const now = Date.now();
  return {
    id: sanitizePresetId(raw.id),
    name: cleanName,
    ...(cleanDesc ? { description: cleanDesc } : {}),
    builtIn: false,
    createdAtMs: now,
    updatedAtMs: now,
    layout: sanitizeWorkspaceLayout(raw.layout as Partial<WorkspaceLayoutSnapshot>),
    ...(cleanHotkeys ? { hotkeyOverrides: cleanHotkeys } : {}),
  };
}

/**
 * Strictly validate and sanitize untrusted workspace preset JSON (single preset, envelope, or bundle).
 * Never throws on malformed JSON or hostile payloads.
 */
export function importWorkspacePresetJson(rawJson: string): ImportWorkspacePresetsResult {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return { ok: false, error: 'Preset JSON is empty.' };
  }
  if (rawJson.length > 262_144) {
    return { ok: false, error: 'Preset JSON exceeds maximum allowed size (256 KB).' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'Invalid JSON syntax.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Preset JSON must be a JSON object.' };
  }

  if (hasForbiddenKeysDeep(parsed)) {
    return { ok: false, error: 'Preset JSON contains disallowed property keys.' };
  }

  const warnings: string[] = [];
  const rawList: z.infer<typeof RawPresetSchema>[] = [];

  if ('preset' in parsed) {
    const check = SinglePresetEnvelopeSchema.safeParse(parsed);
    if (!check.success) {
      return {
        ok: false,
        error: `Invalid preset schema: ${check.error.issues[0]?.message ?? 'check fields'}`,
      };
    }
    rawList.push(check.data.preset);
  } else if ('presets' in parsed) {
    const check = BundlePresetEnvelopeSchema.safeParse(parsed);
    if (!check.success) {
      return {
        ok: false,
        error: `Invalid preset bundle schema: ${check.error.issues[0]?.message ?? 'check fields'}`,
      };
    }
    rawList.push(...check.data.presets);
  } else {
    const check = RawPresetSchema.safeParse(parsed);
    if (!check.success) {
      return {
        ok: false,
        error: `Invalid preset object: ${check.error.issues[0]?.message ?? 'check fields'}`,
      };
    }
    rawList.push(check.data);
  }

  const sanitized: WorkspacePreset[] = [];
  for (const item of rawList) {
    const s = sanitizeImportedPreset(item, warnings);
    if (s) sanitized.push(s);
  }

  if (sanitized.length === 0) {
    return { ok: false, error: 'No valid presets found in JSON.' };
  }

  return { ok: true, presets: sanitized, warnings };
}
