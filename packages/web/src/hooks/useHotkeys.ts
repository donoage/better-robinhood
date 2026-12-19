import { useEffect, useRef } from 'react';
import type { OrderExecutionType } from '@better-robinhood/shared';

export interface CockpitHotkeyActions {
  modalOpen?: boolean;
  onFocusTickerSearch: () => void;
  onSelectWatchlistIndex: (idx: number) => void; // 1..6 -> idx 0..5 (SPY, QQQ, NVDA, TSLA, AAPL, IWM)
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
  onWorkspaceViewSwitch?: (view: 'desk' | 'tos') => void;
  onOpenCommandPalette?: () => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

/**
 * Global cockpit keyboard shortcut manager.
 * - `Escape` always fires (closes modals/popovers or cancels inline confirmation).
 * - `Cmd/Ctrl + K` opens/toggles Command Palette (works inside inputs unless a different modal is open).
 * - When `modalOpen` is true or any `[aria-modal="true"]` / `[role="dialog"]` is mounted, all other hotkeys are suppressed.
 * - Disabled inside text inputs / selects, EXCEPT `Escape`, `Cmd/Ctrl + K`, and `Cmd/Ctrl + Enter` (strictly inside `[data-quick-ticket="true"]`).
 * - `Cmd/Ctrl + Enter` is strictly bound to Quick Order Ticket with 250ms anti-bounce + distinct keyup.
 */
export function useHotkeys(actions: CockpitHotkeyActions): void {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  // Anti-bounce + distinct keyup guard for Cmd/Ctrl+Enter
  const cmdEnterArmedRef = useRef(true);
  const lastCmdEnterMsRef = useRef(0);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const a = actionsRef.current;

      if (e.key === 'Escape') {
        a.onEscape();
        return;
      }

      if (e.defaultPrevented) return;

      // Cmd/Ctrl + K -> Command Palette (works even inside inputs unless another modal is open)
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === 'k' || e.key === 'K')
      ) {
        const openDialogs = document.querySelectorAll('[aria-modal="true"], [role="dialog"]');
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

      // Suppress every other hotkey while a modal, drawer, or dialog popover is open
      if (
        a.modalOpen ||
        document.querySelector('[aria-modal="true"], [role="dialog"]') !== null
      ) {
        return;
      }

      // Cmd/Ctrl + Enter strictly bound to Quick Order Ticket (when focused in an editable control,
      // ONLY allow if inside [data-quick-ticket="true"]; gated by 250ms anti-bounce + distinct keyup!)
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        if (
          isEditableTarget(e.target) &&
          (e.target as HTMLElement).closest('[data-quick-ticket="true"]') === null
        ) {
          return;
        }
        e.preventDefault();
        if (e.repeat || !cmdEnterArmedRef.current) return;
        const now = Date.now();
        if (now - lastCmdEnterMsRef.current < 250) return;
        cmdEnterArmedRef.current = false;
        lastCmdEnterMsRef.current = now;
        a.onTicketPrimarySubmit();
        return;
      }

      // Disable all other shortcuts inside editable controls
      if (isEditableTarget(e.target)) return;

      // Alt+1 / Alt+2 workspace layout switch (check e.code too for macOS Option-digit characters!)
      if (e.altKey && (e.key === '1' || e.code === 'Digit1')) {
        e.preventDefault();
        if (a.onWorkspaceViewSwitch) a.onWorkspaceViewSwitch('desk');
        else a.onMobileTabSwitch('holdings');
        return;
      }
      if (e.altKey && (e.key === '2' || e.code === 'Digit2')) {
        e.preventDefault();
        if (a.onWorkspaceViewSwitch) a.onWorkspaceViewSwitch('tos');
        else a.onMobileTabSwitch('chain');
        return;
      }

      // Alt+ArrowLeft / Alt+ArrowRight expiration switcher
      if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        a.onSwitchExpiration(-1);
        return;
      }
      if (e.altKey && e.key === 'ArrowRight') {
        e.preventDefault();
        a.onSwitchExpiration(1);
        return;
      }

      // Shift+X -> Cancel All (immediate 1-click safety exit)
      if (e.shiftKey && (e.key === 'X' || e.key === 'x')) {
        e.preventDefault();
        a.onCancelAll();
        return;
      }

      // Shift+P -> Toggle Privacy Mode (hide balances, P&L, account IDs & position sizes)
      if (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'P' || e.key === 'p')) {
        e.preventDefault();
        a.onTogglePrivacyMode?.();
        return;
      }

      // Ignore any other meta/ctrl/alt chords
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '/') {
        e.preventDefault();
        a.onFocusTickerSearch();
        return;
      }

      if (e.key === '?') {
        e.preventDefault();
        a.onToggleHelpModal();
        return;
      }

      if (e.key >= '1' && e.key <= '6') {
        e.preventDefault();
        a.onSelectWatchlistIndex(Number(e.key) - 1);
        return;
      }

      if (e.key === '0') {
        e.preventDefault();
        a.onSelect0Dte();
        return;
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        a.onMoveStrike(-1);
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        a.onMoveStrike(1);
        return;
      }

      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        a.onStepTick(-1);
        return;
      }
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        a.onStepTick(1);
        return;
      }
      if (e.key === '[') {
        e.preventDefault();
        a.onAdjustQty(-1);
        return;
      }
      if (e.key === ']') {
        e.preventDefault();
        a.onAdjustQty(1);
        return;
      }

      // Ignore Shift+<letter> chords beyond Shift+X above
      if (e.shiftKey) return;

      const lower = e.key.toLowerCase();
      if (lower === 'b') {
        e.preventDefault();
        a.onPegBid();
        return;
      }
      if (lower === 'm') {
        e.preventDefault();
        a.onPegMid();
        return;
      }
      if (lower === 'a') {
        e.preventDefault();
        a.onPegAsk();
        return;
      }
      if (lower === 'c') {
        e.preventDefault();
        a.onFlipCallPut?.('call');
        return;
      }
      if (lower === 'p') {
        e.preventDefault();
        a.onFlipCallPut?.('put');
        return;
      }
      if (lower === 's') {
        e.preventDefault();
        a.onSetOrderType?.('smart_chase');
        return;
      }
      if (lower === 'l') {
        e.preventDefault();
        a.onSetOrderType?.('limit');
        return;
      }
      if (lower === 'k') {
        e.preventDefault();
        a.onSetOrderType?.('market');
        return;
      }
      if (lower === 'r') {
        e.preventDefault();
        a.onRefresh();
        return;
      }
      if (lower === 'v') {
        e.preventDefault();
        a.onToggleLeftPaneView?.();
        return;
      }
      if (lower === 'e') {
        e.preventDefault();
        a.onToggleTicketAssetClass?.();
        return;
      }
      if (lower === 'o') {
        e.preventDefault();
        a.onSelectHoldingsTab?.('options');
        return;
      }
      if (lower === 'w') {
        e.preventDefault();
        a.onSelectHoldingsTab?.('working');
        return;
      }
      if (lower === 'q') {
        e.preventDefault();
        a.onSelectHoldingsTab?.('equities');
        return;
      }
      if (lower === 'h') {
        e.preventDefault();
        a.onSelectHoldingsTab?.('activity');
        return;
      }
      if (lower === 'd') {
        e.preventDefault();
        a.onToggleAuditDrawer?.();
        return;
      }
      if (lower === 't') {
        e.preventDefault();
        a.onToggleTheme?.();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === 'Meta' || e.key === 'Control') {
        cmdEnterArmedRef.current = true;
      }
    };

    const onBlur = () => {
      cmdEnterArmedRef.current = true;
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
