import { useEffect, useMemo, useRef, useState } from 'react';
import type { OrderExecutionType } from '@better-robinhood/shared';
import type { NormalizedTimeframeId } from '../lib/chartTimeframes';
import {
  HOTKEYS_STORAGE_KEY,
  HOTKEYS_UPDATED_EVENT,
  loadHotkeyOverrides,
  matchesCombo,
  parseCombo,
  resolveHotkeyBindings,
  type HotkeyActionId,
  type HotkeyBindingsMap,
  type HotkeyOverrides,
} from '../lib/hotkeyConfig';

export interface CockpitHotkeyActions {
  modalOpen?: boolean;
  /** Optional controlled hotkey overrides. When omitted, reads from localStorage (`brh:hotkeys:v1`) and updates live. */
  customBindings?: HotkeyOverrides | null;
  onFocusTickerSearch: () => void;
  onSelectTimeframe?: (timeframeId: NormalizedTimeframeId) => void; // 1..9 -> 30s, 1m, 5m, 15m, 30m, 1h, 4h, 1d, 1w
  onSelect0Dte: () => void;
  onMoveStrike: (delta: -1 | 1) => void;
  onSwitchExpiration: (delta: -1 | 1) => void;
  onFlipCallPut?: (target: 'call' | 'put') => void;
  onSetOrderType?: (type: OrderExecutionType) => void;
  onPegBid: () => void;
  onPegMid: () => void;
  onPegAsk: () => void;
  onStepTick: (delta: -1 | 1) => void;
  onAdjustQty: (delta: -1 | 1) => void;
  onTicketPrimarySubmit: () => void;
  onCancelAll: () => void;
  onRefresh: () => void;
  onToggleHelpModal: () => void;
  onTogglePrivacyMode?: () => void;
  onToggleLeftPaneView?: () => void;
  onToggleTicketAssetClass?: () => void;
  onSelectHoldingsTab?: (tab: 'options' | 'working' | 'equities' | 'activity') => void;
  onToggleAuditDrawer?: () => void;
  onToggleTheme?: () => void;
  onEscape: () => void;
  onMobileTabSwitch: (tab: 'holdings' | 'chain') => void;
  onWorkspaceViewSwitch?: (view: 'desk' | 'tos' | 'chart') => void;
  onOpenCommandPalette?: () => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (
    target.closest(
      '[role="combobox"], [role="listbox"], [data-cockpit-select="true"], [data-cockpit-select-menu="true"]',
    ) !== null
  ) {
    return true;
  }
  return false;
}

const DISPATCH_ORDER: readonly HotkeyActionId[] = [
  'workspace_desk',
  'workspace_tos',
  'workspace_chart',
  'expiration_prev',
  'expiration_next',
  'cancel_all',
  'toggle_privacy',
  'focus_ticker_search',
  'toggle_help_modal',
  'timeframe_1',
  'timeframe_2',
  'timeframe_3',
  'timeframe_4',
  'timeframe_5',
  'timeframe_6',
  'timeframe_7',
  'timeframe_8',
  'timeframe_9',
  'select_0dte',
  'strike_up',
  'strike_down',
  'step_tick_down',
  'step_tick_up',
  'adjust_qty_down',
  'adjust_qty_up',
  'peg_bid',
  'peg_mid',
  'peg_ask',
  'flip_call',
  'flip_put',
  'order_type_smart',
  'order_type_limit',
  'order_type_market',
  'refresh_snapshot',
  'toggle_left_pane',
  'toggle_ticket_asset_class',
  'holdings_tab_options',
  'holdings_tab_working',
  'holdings_tab_equities',
  'holdings_tab_activity',
  'toggle_audit_drawer',
  'toggle_theme',
];

function invokeHotkeyAction(a: CockpitHotkeyActions, id: HotkeyActionId): void {
  switch (id) {
    case 'workspace_desk':
      if (a.onWorkspaceViewSwitch) a.onWorkspaceViewSwitch('desk');
      else a.onMobileTabSwitch('holdings');
      return;
    case 'workspace_tos':
      if (a.onWorkspaceViewSwitch) a.onWorkspaceViewSwitch('tos');
      else a.onMobileTabSwitch('chain');
      return;
    case 'workspace_chart':
      a.onWorkspaceViewSwitch?.('chart');
      return;
    case 'expiration_prev':
      a.onSwitchExpiration(-1);
      return;
    case 'expiration_next':
      a.onSwitchExpiration(1);
      return;
    case 'cancel_all':
      a.onCancelAll();
      return;
    case 'toggle_privacy':
      a.onTogglePrivacyMode?.();
      return;
    case 'focus_ticker_search':
      a.onFocusTickerSearch();
      return;
    case 'toggle_help_modal':
      a.onToggleHelpModal();
      return;
    case 'timeframe_1':
      a.onSelectTimeframe?.('30s');
      return;
    case 'timeframe_2':
      a.onSelectTimeframe?.('1m');
      return;
    case 'timeframe_3':
      a.onSelectTimeframe?.('5m');
      return;
    case 'timeframe_4':
      a.onSelectTimeframe?.('15m');
      return;
    case 'timeframe_5':
      a.onSelectTimeframe?.('30m');
      return;
    case 'timeframe_6':
      a.onSelectTimeframe?.('1h');
      return;
    case 'timeframe_7':
      a.onSelectTimeframe?.('4h');
      return;
    case 'timeframe_8':
      a.onSelectTimeframe?.('1d');
      return;
    case 'timeframe_9':
      a.onSelectTimeframe?.('1w');
      return;
    case 'select_0dte':
      a.onSelect0Dte();
      return;
    case 'strike_up':
      a.onMoveStrike(-1);
      return;
    case 'strike_down':
      a.onMoveStrike(1);
      return;
    case 'step_tick_down':
      a.onStepTick(-1);
      return;
    case 'step_tick_up':
      a.onStepTick(1);
      return;
    case 'adjust_qty_down':
      a.onAdjustQty(-1);
      return;
    case 'adjust_qty_up':
      a.onAdjustQty(1);
      return;
    case 'peg_bid':
      a.onPegBid();
      return;
    case 'peg_mid':
      a.onPegMid();
      return;
    case 'peg_ask':
      a.onPegAsk();
      return;
    case 'flip_call':
      a.onFlipCallPut?.('call');
      return;
    case 'flip_put':
      a.onFlipCallPut?.('put');
      return;
    case 'order_type_smart':
      a.onSetOrderType?.('smart_chase');
      return;
    case 'order_type_limit':
      a.onSetOrderType?.('limit');
      return;
    case 'order_type_market':
      a.onSetOrderType?.('market');
      return;
    case 'refresh_snapshot':
      a.onRefresh();
      return;
    case 'toggle_left_pane':
      a.onToggleLeftPaneView?.();
      return;
    case 'toggle_ticket_asset_class':
      a.onToggleTicketAssetClass?.();
      return;
    case 'holdings_tab_options':
      a.onSelectHoldingsTab?.('options');
      return;
    case 'holdings_tab_working':
      a.onSelectHoldingsTab?.('working');
      return;
    case 'holdings_tab_equities':
      a.onSelectHoldingsTab?.('equities');
      return;
    case 'holdings_tab_activity':
      a.onSelectHoldingsTab?.('activity');
      return;
    case 'toggle_audit_drawer':
      a.onToggleAuditDrawer?.();
      return;
    case 'toggle_theme':
      a.onToggleTheme?.();
      return;
    case 'command_palette':
      a.onOpenCommandPalette?.();
      return;
    case 'submit_ticket':
      a.onTicketPrimarySubmit();
      return;
  }
}

/**
 * Global cockpit keyboard shortcut manager.
 * - Consumes customizable bindings from `hotkeyConfig.ts` (`brh:hotkeys:v1`) with 100% backward-compatible defaults.
 * - `Escape` always fires (closes modals/popovers or cancels inline confirmation).
 * - `command_palette` (default `Cmd/Ctrl + K`) opens/toggles Command Palette (works inside inputs unless a different modal is open).
 * - When `modalOpen` is true or any `[aria-modal="true"]` / `[role="dialog"]` is mounted, all other hotkeys are suppressed.
 * - Disabled inside text inputs / selects, EXCEPT `Escape`, `command_palette`, and `submit_ticket` (strictly inside `[data-quick-ticket="true"]` or `[data-equity-ticket="true"]`).
 * - `submit_ticket` (default `Cmd/Ctrl + Enter`) is strictly bound to Quick Order Ticket / Equity Ticket with 250ms anti-bounce + distinct keyup.
 */
export function useHotkeys(actions: CockpitHotkeyActions): void {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  const [storedOverrides, setStoredOverrides] = useState<HotkeyOverrides>(() =>
    loadHotkeyOverrides(),
  );

  useEffect(() => {
    const syncFromStorage = () => {
      setStoredOverrides(loadHotkeyOverrides());
    };
    const onCustomUpdate = () => {
      syncFromStorage();
    };
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === null || ev.key === HOTKEYS_STORAGE_KEY) {
        syncFromStorage();
      }
    };
    window.addEventListener(HOTKEYS_UPDATED_EVENT, onCustomUpdate);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(HOTKEYS_UPDATED_EVENT, onCustomUpdate);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const activeOverrides =
    actions.customBindings !== undefined ? actions.customBindings : storedOverrides;
  const effectiveBindings: HotkeyBindingsMap = useMemo(
    () => resolveHotkeyBindings(activeOverrides),
    [activeOverrides],
  );
  const bindingsRef = useRef<HotkeyBindingsMap>(effectiveBindings);
  bindingsRef.current = effectiveBindings;

  // Anti-bounce + distinct keyup guard for submit_ticket (default Cmd/Ctrl+Enter)
  const submitArmedRef = useRef(true);
  const lastSubmitMsRef = useRef(0);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const a = actionsRef.current;
      const bindings = bindingsRef.current;

      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        if (document.querySelector('[data-cockpit-select-menu="true"]') !== null) return;
        a.onEscape();
        return;
      }

      if (e.defaultPrevented) return;

      // Command Palette (default Cmd/Ctrl + K) works even inside inputs unless another modal is open,
      // but requires a Mod/Alt modifier while focused in an editable control so bare keys never hijack typing.
      if (matchesCombo(e, bindings.command_palette)) {
        const parsedCmd = parseCombo(bindings.command_palette);
        if (isEditableTarget(e.target) && !parsedCmd?.mod && !parsedCmd?.alt) {
          return;
        }
        const openDialogs = document.querySelectorAll(
          '[aria-modal="true"], [role="dialog"], [data-cockpit-select-menu="true"]',
        );
        const paletteDialog = document.querySelector('[data-testid="command-palette"]');
        const hasOtherModal =
          openDialogs.length > (paletteDialog ? 1 : 0) ||
          (Boolean(a.modalOpen) && paletteDialog === null);
        if (!hasOtherModal) {
          e.preventDefault();
          a.onOpenCommandPalette?.();
          return;
        }
      }

      // Suppress every other hotkey while a modal, drawer, dialog popover, or custom select menu is open
      if (
        a.modalOpen ||
        document.querySelector('[aria-modal="true"], [role="dialog"], [data-cockpit-select-menu="true"]') !==
          null
      ) {
        return;
      }

      // Submit Ticket (default Cmd/Ctrl + Enter) strictly bound to Quick Order Ticket or Equity Ticket
      // (when focused in an editable control, ONLY allow if inside [data-quick-ticket="true"] or [data-equity-ticket="true"]
      // AND the binding includes Mod/Alt; gated by 250ms anti-bounce + distinct keyup!)
      if (matchesCombo(e, bindings.submit_ticket)) {
        if (isEditableTarget(e.target)) {
          const parsedSubmit = parseCombo(bindings.submit_ticket);
          if (
            (!parsedSubmit?.mod && !parsedSubmit?.alt) ||
            (e.target as HTMLElement).closest(
              '[data-quick-ticket="true"], [data-equity-ticket="true"]',
            ) === null
          ) {
            return;
          }
        }
        e.preventDefault();
        if (e.repeat || !submitArmedRef.current) return;
        const now = Date.now();
        if (now - lastSubmitMsRef.current < 250) return;
        submitArmedRef.current = false;
        lastSubmitMsRef.current = now;
        a.onTicketPrimarySubmit();
        return;
      }

      // Disable all other shortcuts inside editable controls
      if (isEditableTarget(e.target)) return;

      for (const actionId of DISPATCH_ORDER) {
        if (matchesCombo(e, bindings[actionId])) {
          e.preventDefault();
          invokeHotkeyAction(a, actionId);
          return;
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const submitParsed = parseCombo(bindingsRef.current.submit_ticket);
      const submitKey = submitParsed?.key ?? 'Enter';
      if (
        e.key === 'Enter' ||
        e.key === 'Meta' ||
        e.key === 'Control' ||
        e.key === 'Alt' ||
        e.key === 'Shift' ||
        e.key.toLowerCase() === submitKey.toLowerCase()
      ) {
        submitArmedRef.current = true;
      }
    };

    const onBlur = () => {
      submitArmedRef.current = true;
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);
}
