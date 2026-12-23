import { z } from 'zod';

export const HOTKEYS_STORAGE_KEY = 'brh:hotkeys:v1';
export const HOTKEYS_UPDATED_EVENT = 'brh:hotkeys-updated';

export type HotkeyCategory = 'workspace' | 'chain' | 'order' | 'safety';

export const HOTKEY_CATEGORY_LABELS: Record<HotkeyCategory, string> = {
  workspace: 'Panes & Workspaces',
  chain: 'Charts & Chain',
  order: 'Order Execution',
  safety: 'Safety & Tools',
};

export const HOTKEY_CATEGORY_ORDER: readonly HotkeyCategory[] = [
  'workspace',
  'chain',
  'order',
  'safety',
] as const;

export type HotkeyActionId =
  | 'command_palette'
  | 'focus_ticker_search'
  | 'workspace_desk'
  | 'workspace_tos'
  | 'workspace_chart'
  | 'toggle_left_pane'
  | 'toggle_ticket_asset_class'
  | 'holdings_tab_options'
  | 'holdings_tab_working'
  | 'holdings_tab_equities'
  | 'holdings_tab_activity'
  | 'toggle_audit_drawer'
  | 'toggle_theme'
  | 'timeframe_1'
  | 'timeframe_2'
  | 'timeframe_3'
  | 'timeframe_4'
  | 'timeframe_5'
  | 'timeframe_6'
  | 'timeframe_7'
  | 'timeframe_8'
  | 'timeframe_9'
  | 'select_0dte'
  | 'strike_up'
  | 'strike_down'
  | 'expiration_prev'
  | 'expiration_next'
  | 'flip_call'
  | 'flip_put'
  | 'order_type_smart'
  | 'order_type_limit'
  | 'order_type_market'
  | 'peg_bid'
  | 'peg_mid'
  | 'peg_ask'
  | 'step_tick_down'
  | 'step_tick_up'
  | 'adjust_qty_down'
  | 'adjust_qty_up'
  | 'submit_ticket'
  | 'cancel_all'
  | 'toggle_privacy'
  | 'refresh_snapshot'
  | 'toggle_help_modal';

export interface HotkeyActionSpec {
  id: HotkeyActionId;
  label: string;
  category: HotkeyCategory;
  defaultCombo: string;
  description: string;
  /** True when action may fire inside editable inputs (e.g. Command Palette, Ticket Submit). */
  allowInEditable?: boolean;
}

export const HOTKEY_ACTIONS: readonly HotkeyActionSpec[] = [
  // Panes & Workspaces
  {
    id: 'command_palette',
    label: 'Command Palette',
    category: 'workspace',
    defaultCombo: 'Mod+K',
    description: 'Open Command Palette & jump to any ticker or action',
    allowInEditable: true,
  },
  {
    id: 'focus_ticker_search',
    label: 'Focus Ticker Search',
    category: 'workspace',
    defaultCombo: '/',
    description: 'Focus ticker search / open quick symbol jump',
  },
  {
    id: 'workspace_desk',
    label: 'Active Desk Workspace',
    category: 'workspace',
    defaultCombo: 'Alt+1',
    description: 'Switch workspace to 3-column Active Desk',
  },
  {
    id: 'workspace_tos',
    label: 'ToS Flexible Grid',
    category: 'workspace',
    defaultCombo: 'Alt+2',
    description: 'Switch workspace to ToS Flexible Grid',
  },
  {
    id: 'workspace_chart',
    label: 'Dedicated Charts Workspace',
    category: 'workspace',
    defaultCombo: 'Alt+3',
    description: 'Switch workspace to Dedicated Full-Screen Charts (GEX, Drawings, L2 & Flow)',
  },
  {
    id: 'toggle_left_pane',
    label: 'Toggle Chain / Ladder',
    category: 'workspace',
    defaultCombo: 'V',
    description: 'Toggle Left Pane between Option Chain and Price Ladder',
  },
  {
    id: 'toggle_ticket_asset_class',
    label: 'Toggle Options / Shares Ticket',
    category: 'workspace',
    defaultCombo: 'E',
    description: 'Toggle Order Blade between Options and Shares ticket',
  },
  {
    id: 'holdings_tab_options',
    label: 'Holdings: Options Tab',
    category: 'workspace',
    defaultCombo: 'O',
    description: 'Switch Holdings panel to Options positions tab',
  },
  {
    id: 'holdings_tab_working',
    label: 'Holdings: Working Tab',
    category: 'workspace',
    defaultCombo: 'W',
    description: 'Switch Holdings panel to Working orders tab',
  },
  {
    id: 'holdings_tab_equities',
    label: 'Holdings: Equities Tab',
    category: 'workspace',
    defaultCombo: 'Q',
    description: 'Switch Holdings panel to Equities positions tab',
  },
  {
    id: 'holdings_tab_activity',
    label: 'Holdings: Activity Tab',
    category: 'workspace',
    defaultCombo: 'H',
    description: 'Switch Holdings panel to Activity / fills history tab',
  },
  {
    id: 'toggle_audit_drawer',
    label: 'Execution Audit Ledger',
    category: 'workspace',
    defaultCombo: 'D',
    description: 'Open or close Execution Audit Ledger drawer',
  },
  {
    id: 'toggle_theme',
    label: 'Toggle Dark / Paper Theme',
    category: 'workspace',
    defaultCombo: 'T',
    description: 'Toggle between Dark charcoal and Paper Light theme',
  },

  // Charts & Chain
  {
    id: 'timeframe_1',
    label: 'Chart Timeframe: 30s',
    category: 'chain',
    defaultCombo: '1',
    description: 'Switch active chart timeframe to 30s',
  },
  {
    id: 'timeframe_2',
    label: 'Chart Timeframe: 1m',
    category: 'chain',
    defaultCombo: '2',
    description: 'Switch active chart timeframe to 1m',
  },
  {
    id: 'timeframe_3',
    label: 'Chart Timeframe: 5m',
    category: 'chain',
    defaultCombo: '3',
    description: 'Switch active chart timeframe to 5m',
  },
  {
    id: 'timeframe_4',
    label: 'Chart Timeframe: 15m',
    category: 'chain',
    defaultCombo: '4',
    description: 'Switch active chart timeframe to 15m',
  },
  {
    id: 'timeframe_5',
    label: 'Chart Timeframe: 30m',
    category: 'chain',
    defaultCombo: '5',
    description: 'Switch active chart timeframe to 30m',
  },
  {
    id: 'timeframe_6',
    label: 'Chart Timeframe: 1h',
    category: 'chain',
    defaultCombo: '6',
    description: 'Switch active chart timeframe to 1h',
  },
  {
    id: 'timeframe_7',
    label: 'Chart Timeframe: 4h',
    category: 'chain',
    defaultCombo: '7',
    description: 'Switch active chart timeframe to 4h',
  },
  {
    id: 'timeframe_8',
    label: 'Chart Timeframe: 1d',
    category: 'chain',
    defaultCombo: '8',
    description: 'Switch active chart timeframe to 1d',
  },
  {
    id: 'timeframe_9',
    label: 'Chart Timeframe: 1w',
    category: 'chain',
    defaultCombo: '9',
    description: 'Switch active chart timeframe to 1w',
  },
  {
    id: 'select_0dte',
    label: 'Jump to 0DTE Expiration',
    category: 'chain',
    defaultCombo: '0',
    description: 'Jump to nearest 0DTE / shortest expiration',
  },
  {
    id: 'strike_up',
    label: 'Strike Row Up',
    category: 'chain',
    defaultCombo: 'ArrowUp',
    description: 'Move highlighted strike row up by one',
  },
  {
    id: 'strike_down',
    label: 'Strike Row Down',
    category: 'chain',
    defaultCombo: 'ArrowDown',
    description: 'Move highlighted strike row down by one',
  },
  {
    id: 'expiration_prev',
    label: 'Previous Expiration',
    category: 'chain',
    defaultCombo: 'Alt+ArrowLeft',
    description: 'Switch to previous expiration pill',
  },
  {
    id: 'expiration_next',
    label: 'Next Expiration',
    category: 'chain',
    defaultCombo: 'Alt+ArrowRight',
    description: 'Switch to next expiration pill',
  },

  // Order Execution
  {
    id: 'flip_call',
    label: 'Flip Contract to Call',
    category: 'order',
    defaultCombo: 'C',
    description: 'Flip active Quick Ticket contract to Call',
  },
  {
    id: 'flip_put',
    label: 'Flip Contract to Put',
    category: 'order',
    defaultCombo: 'P',
    description: 'Flip active Quick Ticket contract to Put',
  },
  {
    id: 'order_type_smart',
    label: 'Order Mode: Smart Chase',
    category: 'order',
    defaultCombo: 'S',
    description: 'Set order execution mode to Smart Chase',
  },
  {
    id: 'order_type_limit',
    label: 'Order Mode: Limit',
    category: 'order',
    defaultCombo: 'L',
    description: 'Set order execution mode to Limit',
  },
  {
    id: 'order_type_market',
    label: 'Order Mode: Market',
    category: 'order',
    defaultCombo: 'K',
    description: 'Set order execution mode to Market',
  },
  {
    id: 'peg_bid',
    label: 'Peg Price to BID',
    category: 'order',
    defaultCombo: 'B',
    description: 'Snapshot live BID into Quick Ticket limit price',
  },
  {
    id: 'peg_mid',
    label: 'Peg Price to MID',
    category: 'order',
    defaultCombo: 'M',
    description: 'Snapshot live MID into Quick Ticket limit price',
  },
  {
    id: 'peg_ask',
    label: 'Peg Price to ASK',
    category: 'order',
    defaultCombo: 'A',
    description: 'Snapshot live ASK into Quick Ticket limit price',
  },
  {
    id: 'step_tick_down',
    label: 'Step Limit Price Down',
    category: 'order',
    defaultCombo: '-',
    description: 'Step limit price down by 1 valid min_tick',
  },
  {
    id: 'step_tick_up',
    label: 'Step Limit Price Up',
    category: 'order',
    defaultCombo: '=',
    description: 'Step limit price up by 1 valid min_tick',
  },
  {
    id: 'adjust_qty_down',
    label: 'Decrease Quantity',
    category: 'order',
    defaultCombo: '[',
    description: 'Decrease contract / share quantity by 1',
  },
  {
    id: 'adjust_qty_up',
    label: 'Increase Quantity',
    category: 'order',
    defaultCombo: ']',
    description: 'Increase contract / share quantity by 1',
  },
  {
    id: 'submit_ticket',
    label: 'Submit Quick Ticket',
    category: 'order',
    defaultCombo: 'Mod+Enter',
    description: 'Submit Quick Order Ticket (250ms anti-bounce)',
    allowInEditable: true,
  },

  // Safety & Tools
  {
    id: 'cancel_all',
    label: 'Cancel All Working Orders',
    category: 'safety',
    defaultCombo: 'Shift+X',
    description: 'CANCEL ALL working option & share orders immediately',
  },
  {
    id: 'toggle_privacy',
    label: 'Toggle Privacy Mode',
    category: 'safety',
    defaultCombo: 'Shift+P',
    description: 'Mask balances, P&L, account IDs & position sizes',
  },
  {
    id: 'refresh_snapshot',
    label: 'Refresh Telemetry',
    category: 'safety',
    defaultCombo: 'R',
    description: 'Force telemetry snapshot refresh',
  },
  {
    id: 'toggle_help_modal',
    label: 'Keyboard Shortcuts',
    category: 'safety',
    defaultCombo: '?',
    description: 'Open Keyboard Shortcuts guide / Hotkey Manager',
  },
] as const;

export const HOTKEY_ACTION_BY_ID: Readonly<Record<HotkeyActionId, HotkeyActionSpec>> =
  Object.fromEntries(HOTKEY_ACTIONS.map((a) => [a.id, a])) as Record<
    HotkeyActionId,
    HotkeyActionSpec
  >;

export const HOTKEY_ACTION_IDS: readonly HotkeyActionId[] = HOTKEY_ACTIONS.map((a) => a.id);

export type HotkeyBindingsMap = Record<HotkeyActionId, string>;
export type HotkeyOverrides = Partial<Record<HotkeyActionId, string>>;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface KeyboardEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export interface ParsedCombo {
  mod: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
  canonical: string;
}

export interface HotkeyConflict {
  combo: string;
  actionIds: HotkeyActionId[];
}

const SPECIAL_KEY_ALIASES: Record<string, string> = {
  enter: 'Enter',
  return: 'Enter',
  arrowup: 'ArrowUp',
  up: 'ArrowUp',
  arrowdown: 'ArrowDown',
  down: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  left: 'ArrowLeft',
  arrowright: 'ArrowRight',
  right: 'ArrowRight',
  space: 'Space',
  spacebar: 'Space',
  ' ': 'Space',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  f1: 'F1',
  f2: 'F2',
  f3: 'F3',
  f4: 'F4',
  f5: 'F5',
  f6: 'F6',
  f7: 'F7',
  f8: 'F8',
  f9: 'F9',
  f10: 'F10',
  f11: 'F11',
  f12: 'F12',
  plus: '+',
  minus: '-',
  slash: '/',
  question: '?',
};

const MODIFIER_ONLY_KEYS = new Set([
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'OS',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock',
]);

/** Punctuation characters that naturally involve Shift on standard keyboards. */
const SHIFTED_SYMBOL_KEYS = new Set([
  '?',
  '!',
  '@',
  '#',
  '$',
  '%',
  '^',
  '&',
  '*',
  '(',
  ')',
  '_',
  '+',
  '{',
  '}',
  '|',
  ':',
  '"',
  '<',
  '>',
  '~',
]);

const VALID_SINGLE_PUNCTUATION = new Set([
  '/',
  '?',
  '-',
  '_',
  '=',
  '+',
  '[',
  ']',
  '{',
  '}',
  '\\',
  '|',
  ';',
  ':',
  "'",
  '"',
  ',',
  '<',
  '.',
  '>',
  '`',
  '~',
  '!',
  '@',
  '#',
  '$',
  '%',
  '^',
  '&',
  '*',
  '(',
  ')',
]);

function normalizePrimaryKey(rawKey: string): string | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  if (trimmed === 'Escape' || trimmed.toLowerCase() === 'esc') return null;

  const lower = trimmed.toLowerCase();
  if (lower in SPECIAL_KEY_ALIASES) {
    return SPECIAL_KEY_ALIASES[lower]!;
  }

  if (trimmed.length === 1) {
    if (/^[a-zA-Z]$/.test(trimmed)) {
      return trimmed.toUpperCase();
    }
    if (/^[0-9]$/.test(trimmed)) {
      return trimmed;
    }
    if (VALID_SINGLE_PUNCTUATION.has(trimmed)) {
      return trimmed;
    }
  }

  return null;
}

/**
 * Parse and normalize a hotkey string (e.g. "cmd+k", "Ctrl+Enter", "alt+1", "shift+p", "/")
 * into canonical form (`Mod+K`, `Mod+Enter`, `Alt+1`, `Shift+P`, `/`).
 * Returns `null` if invalid or if it attempts to bind Escape / bare modifiers.
 */
export function parseCombo(raw: string): ParsedCombo | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 48) return null;

  // Handle standalone "+" key or trailing "+" (e.g. "Mod++")
  let tokens: string[];
  if (trimmed === '+') {
    tokens = ['+'];
  } else if (trimmed.endsWith('++')) {
    const prefix = trimmed.slice(0, -2);
    tokens = [...prefix.split('+').filter(Boolean), '+'];
  } else {
    tokens = trimmed.split('+').map((t) => t.trim()).filter(Boolean);
  }

  if (tokens.length === 0) return null;

  let mod = false;
  let alt = false;
  let shift = false;
  let key: string | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const lower = tok.toLowerCase();
    const isLast = i === tokens.length - 1;

    if (!isLast || tokens.length > 1) {
      if (
        lower === 'mod' ||
        lower === 'cmd' ||
        lower === 'command' ||
        lower === 'meta' ||
        lower === 'ctrl' ||
        lower === 'control' ||
        lower === '⌘' ||
        lower === '⌃'
      ) {
        mod = true;
        continue;
      }
      if (lower === 'alt' || lower === 'option' || lower === 'opt' || lower === '⌥') {
        alt = true;
        continue;
      }
      if (lower === 'shift' || lower === '⇧') {
        shift = true;
        continue;
      }
    }

    if (key !== null) {
      // Multiple non-modifier keys in one combo is invalid
      return null;
    }
    const normalized = normalizePrimaryKey(tok);
    if (!normalized) return null;
    key = normalized;
  }

  if (!key) return null;

  // Shifted punctuation like "?" shouldn't duplicate "Shift+?"
  if (SHIFTED_SYMBOL_KEYS.has(key) && shift && !mod && !alt) {
    shift = false;
  }

  const parts: string[] = [];
  if (mod) parts.push('Mod');
  if (alt) parts.push('Alt');
  if (shift) parts.push('Shift');
  parts.push(key);

  return {
    mod,
    alt,
    shift,
    key,
    canonical: parts.join('+'),
  };
}

export function normalizeCombo(raw: string): string | null {
  return parseCombo(raw)?.canonical ?? null;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = navigator.platform || navigator.userAgent || '';
  return /Mac|iPhone|iPad|iPod/i.test(platform);
}

const DISPLAY_KEY_LABELS: Record<string, string> = {
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Enter: '↵',
  Backspace: '⌫',
  Delete: 'Del',
  Space: 'Space',
  Tab: 'Tab',
};

/**
 * Split a canonical combo into individual keycap tokens for `<kbd>` rendering.
 */
export function formatComboTokens(combo: string, options?: { mac?: boolean }): string[] {
  const parsed = parseCombo(combo);
  if (!parsed) return combo ? [combo] : [];
  const mac = options?.mac ?? isMacPlatform();
  const tokens: string[] = [];
  if (parsed.mod) tokens.push(mac ? '⌘' : 'Ctrl');
  if (parsed.alt) tokens.push(mac ? '⌥' : 'Alt');
  if (parsed.shift) tokens.push(mac ? '⇧' : 'Shift');
  tokens.push(DISPLAY_KEY_LABELS[parsed.key] ?? parsed.key);
  return tokens;
}

/**
 * Format a combo for compact inline display (e.g. "⌘K" / "Ctrl+K", "Alt+1", "Shift+P").
 */
export function formatCombo(combo: string, options?: { mac?: boolean }): string {
  const parsed = parseCombo(combo);
  if (!parsed) return combo;
  const mac = options?.mac ?? isMacPlatform();
  const parts: string[] = [];
  if (parsed.mod) parts.push(mac ? '⌘' : 'Ctrl');
  if (parsed.alt) parts.push(mac ? '⌥' : 'Alt');
  if (parsed.shift) parts.push(mac ? '⇧' : 'Shift');
  parts.push(DISPLAY_KEY_LABELS[parsed.key] ?? parsed.key);
  return parts.join('+');
}

/**
 * Derive a canonical combo string from a live `KeyboardEvent` during key recording.
 * Returns `null` for bare modifier presses or `Escape` (which cancels recording).
 */
export function comboFromKeyboardEvent(e: KeyboardEventLike): string | null {
  if (!e.key || MODIFIER_ONLY_KEYS.has(e.key) || e.key === 'Escape' || e.key === 'Dead') {
    return null;
  }

  let primaryKey: string | null = null;

  // On macOS, Option+Digit or Option+Letter produces special unicode characters in `e.key`;
  // recover the physical ASCII digit/letter from `e.code`.
  if (e.altKey && e.code) {
    if (/^Digit[0-9]$/.test(e.code)) {
      primaryKey = e.code.slice(5);
    } else if (/^Key[A-Z]$/.test(e.code)) {
      primaryKey = e.code.slice(3);
    }
  }

  if (!primaryKey) {
    primaryKey = normalizePrimaryKey(e.key);
  }
  if (!primaryKey) return null;

  const mod = Boolean(e.metaKey || e.ctrlKey);
  const alt = Boolean(e.altKey);
  // Don't attach explicit Shift to shifted symbols like "?" unless combined with Mod/Alt
  const shift =
    Boolean(e.shiftKey) && !(SHIFTED_SYMBOL_KEYS.has(primaryKey) && !mod && !alt);

  const parts: string[] = [];
  if (mod) parts.push('Mod');
  if (alt) parts.push('Alt');
  if (shift) parts.push('Shift');
  parts.push(primaryKey);

  return normalizeCombo(parts.join('+'));
}

/**
 * Match a `KeyboardEvent` against a canonical or raw combo string.
 * Preserves macOS Option-digit/letter handling (`e.code`) and shifted punctuation ergonomics.
 */
export function matchesCombo(e: KeyboardEventLike, combo: string): boolean {
  const parsed = parseCombo(combo);
  if (!parsed) return false;

  const hasMod = Boolean(e.metaKey || e.ctrlKey);
  if (parsed.mod !== hasMod) return false;
  if (parsed.alt !== Boolean(e.altKey)) return false;

  const key = parsed.key;

  // Shifted punctuation (e.g. `?`): allow e.shiftKey when no explicit Shift modifier is required
  if (SHIFTED_SYMBOL_KEYS.has(key) && !parsed.shift) {
    return e.key === key;
  }

  // Ergonomic legacy aliases for tick stepping: `-` matches `-` or `_`, `=` matches `=` or `+`
  if (!parsed.mod && !parsed.alt && !parsed.shift) {
    if (key === '-') {
      return e.key === '-' || e.key === '_';
    }
    if (key === '=') {
      return e.key === '=' || e.key === '+';
    }
  }

  if (parsed.shift !== Boolean(e.shiftKey)) return false;

  // Single letter A-Z
  if (/^[A-Z]$/.test(key)) {
    if (e.key.toLowerCase() === key.toLowerCase()) return true;
    if (parsed.alt && e.code === `Key${key}`) return true;
    return false;
  }

  // Single digit 0-9
  if (/^[0-9]$/.test(key)) {
    if (e.key === key) return true;
    if (parsed.alt && e.code === `Digit${key}`) return true;
    return false;
  }

  // Space
  if (key === 'Space') {
    return e.key === ' ' || e.key === 'Spacebar' || e.code === 'Space';
  }

  return e.key === key;
}

export function getDefaultHotkeyBindings(): HotkeyBindingsMap {
  const map = {} as HotkeyBindingsMap;
  for (const action of HOTKEY_ACTIONS) {
    map[action.id] = action.defaultCombo;
  }
  return map;
}

export function isValidHotkeyActionId(id: string): id is HotkeyActionId {
  return  Object.hasOwn(HOTKEY_ACTION_BY_ID, id);
}

/**
 * Sanitize an untrusted overrides record, dropping unknown action IDs, invalid combos,
 * and entries that already equal the default combo.
 */
export function sanitizeHotkeyOverrides(raw: unknown): HotkeyOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: HotkeyOverrides = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidHotkeyActionId(k)) continue;
    if (typeof v !== 'string') continue;
    const normalized = normalizeCombo(v);
    if (!normalized) continue;
    if (normalized !== HOTKEY_ACTION_BY_ID[k].defaultCombo) {
      result[k] = normalized;
    }
  }
  return result;
}

export function resolveHotkeyBindings(overrides?: HotkeyOverrides | null): HotkeyBindingsMap {
  const resolved = getDefaultHotkeyBindings();
  if (!overrides) return resolved;
  for (const [k, v] of Object.entries(overrides)) {
    if (!isValidHotkeyActionId(k) || typeof v !== 'string') continue;
    const normalized = normalizeCombo(v);
    if (normalized) {
      resolved[k] = normalized;
    }
  }
  return resolved;
}

export function getHotkeyOverrides(bindings: HotkeyBindingsMap): HotkeyOverrides {
  const overrides: HotkeyOverrides = {};
  for (const action of HOTKEY_ACTIONS) {
    const bound = normalizeCombo(bindings[action.id] ?? '');
    if (bound && bound !== action.defaultCombo) {
      overrides[action.id] = bound;
    }
  }
  return overrides;
}

/**
 * Detect any combo assigned to more than one action.
 */
export function detectHotkeyConflicts(bindings: HotkeyBindingsMap): HotkeyConflict[] {
  const byCombo = new Map<string, HotkeyActionId[]>();
  for (const action of HOTKEY_ACTIONS) {
    const combo = normalizeCombo(bindings[action.id] ?? '');
    if (!combo) continue;
    const list = byCombo.get(combo);
    if (list) {
      list.push(action.id);
    } else {
      byCombo.set(combo, [action.id]);
    }
  }
  const conflicts: HotkeyConflict[] = [];
  for (const [combo, actionIds] of byCombo.entries()) {
    if (actionIds.length > 1) {
      conflicts.push({ combo, actionIds });
    }
  }
  return conflicts;
}

/**
 * Return all OTHER action IDs currently bound to `combo`.
 */
export function findConflictsForCombo(
  bindings: HotkeyBindingsMap,
  targetActionId: HotkeyActionId,
  combo: string,
): HotkeyActionId[] {
  const normalized = normalizeCombo(combo);
  if (!normalized) return [];
  const conflicts: HotkeyActionId[] = [];
  for (const action of HOTKEY_ACTIONS) {
    if (action.id === targetActionId) continue;
    const existing = normalizeCombo(bindings[action.id] ?? '');
    if (existing === normalized) {
      conflicts.push(action.id);
    }
  }
  return conflicts;
}

/**
 * Rebind a single action.
 * - `mode: 'swap'` swaps combos with the first conflicting action (if any).
 * - `mode: 'override'` sets `targetActionId` to `combo` directly (leaving any conflict intact or resolved by caller).
 */
export function rebindHotkey(
  overrides: HotkeyOverrides,
  targetActionId: HotkeyActionId,
  newCombo: string,
  mode: 'override' | 'swap' = 'override',
): HotkeyOverrides {
  const normalized = normalizeCombo(newCombo);
  if (!normalized) return overrides;
  const bindings = resolveHotkeyBindings(overrides);
  const prevCombo = bindings[targetActionId];
  if (mode === 'swap') {
    const conflicting = findConflictsForCombo(bindings, targetActionId, normalized);
    if (conflicting.length > 0 && prevCombo) {
      bindings[conflicting[0]!] = prevCombo;
    }
  }
  bindings[targetActionId] = normalized;
  return getHotkeyOverrides(bindings);
}

export function resetSingleHotkey(
  overrides: HotkeyOverrides,
  actionId: HotkeyActionId,
): HotkeyOverrides {
  if (!(actionId in overrides)) return overrides;
  const next = { ...overrides };
  delete next[actionId];
  return next;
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

function emitHotkeysUpdated(overrides: HotkeyOverrides): void {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(HOTKEYS_UPDATED_EVENT, { detail: overrides }));
    }
  } catch {
    // ignore in non-browser environments
  }
}

export function loadHotkeyOverrides(storage?: StorageLike | null): HotkeyOverrides {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return {};
  try {
    const raw = store.getItem(HOTKEYS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    const rawMap =
      parsed && typeof parsed === 'object' && 'overrides' in parsed
        ? (parsed as { overrides: unknown }).overrides
        : parsed;
    const clean = sanitizeHotkeyOverrides(rawMap);
    // Migrate legacy persisted keys (e.g. removed watchlist_1..6 overrides) cleanly in-place
    if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
      const rawKeys = Object.keys(rawMap as Record<string, unknown>);
      const hadUnknownKey = rawKeys.some((k) => !isValidHotkeyActionId(k));
      if (hadUnknownKey) {
        try {
          if (Object.keys(clean).length === 0) {
            store.removeItem(HOTKEYS_STORAGE_KEY);
          } else {
            store.setItem(
              HOTKEYS_STORAGE_KEY,
              JSON.stringify({ version: 1, overrides: clean }),
            );
          }
        } catch {
          // ignore storage quota errors
        }
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function saveHotkeyOverrides(
  overrides: HotkeyOverrides,
  storage?: StorageLike | null,
): HotkeyOverrides {
  const clean = sanitizeHotkeyOverrides(overrides);
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (store) {
    try {
      if (Object.keys(clean).length === 0) {
        store.removeItem(HOTKEYS_STORAGE_KEY);
      } else {
        store.setItem(
          HOTKEYS_STORAGE_KEY,
          JSON.stringify({ version: 1, overrides: clean }),
        );
      }
    } catch {
      // ignore storage quota errors
    }
  }
  if (storage === undefined) {
    emitHotkeysUpdated(clean);
  }
  return clean;
}

export function resetAllHotkeys(storage?: StorageLike | null): HotkeyOverrides {
  return saveHotkeyOverrides({}, storage);
}

const HotkeyExportEnvelopeSchema = z.object({
  version: z.literal(1),
  kind: z.literal('brh-hotkeys').optional(),
  exportedAt: z.string().optional(),
  overrides: z.record(z.string(), z.string()),
});

export function exportHotkeyConfigJson(overrides: HotkeyOverrides): string {
  const clean = sanitizeHotkeyOverrides(overrides);
  return JSON.stringify(
    {
      version: 1,
      kind: 'brh-hotkeys',
      exportedAt: new Date().toISOString(),
      overrides: clean,
    },
    null,
    2,
  );
}

export type ImportHotkeyResult =
  | { ok: true; overrides: HotkeyOverrides; warnings: string[] }
  | { ok: false; error: string };

export function importHotkeyConfigJson(rawJson: string): ImportHotkeyResult {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return { ok: false, error: 'Keymap JSON is empty.' };
  }
  if (rawJson.length > 65_536) {
    return { ok: false, error: 'Keymap JSON exceeds maximum allowed size (64 KB).' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'Invalid JSON syntax.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Keymap JSON must be an object.' };
  }

  let rawMap: Record<string, unknown>;
  if ('overrides' in parsed || 'version' in parsed) {
    const validated = HotkeyExportEnvelopeSchema.safeParse(parsed);
    if (!validated.success) {
      return {
        ok: false,
        error: 'Invalid keymap format: expected { version: 1, overrides: { [actionId]: combo } }.',
      };
    }
    rawMap = validated.data.overrides;
  } else {
    rawMap = parsed as Record<string, unknown>;
  }

  const overrides: HotkeyOverrides = {};
  const warnings: string[] = [];

  for (const [k, v] of Object.entries(rawMap)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (!isValidHotkeyActionId(k)) {
      warnings.push(`Ignored unknown action "${k}".`);
      continue;
    }
    if (typeof v !== 'string') {
      warnings.push(`Ignored non-string binding for "${k}".`);
      continue;
    }
    const normalized = normalizeCombo(v);
    if (!normalized) {
      warnings.push(`Ignored invalid key combo "${v}" for "${k}".`);
      continue;
    }
    if (normalized !== HOTKEY_ACTION_BY_ID[k].defaultCombo) {
      overrides[k] = normalized;
    }
  }

  return { ok: true, overrides, warnings };
}
