import type { CockpitSnapshot, OptionPosition } from '@better-robinhood/shared';

export interface OptionFlattenGuardParams {
  isLiveMode: boolean;
  tradable: boolean;
  isFrozenQuotes: boolean;
  isStaleOvernightRth: boolean;
  isFlattening: boolean;
  isStaleTransition?: boolean;
  lockedState?: string | null;
  hasPosition?: boolean;
  unsupportedReason?: string | null;
}

export interface OptionFlattenGuardResult {
  disabled: boolean;
  disabledTitle?: string;
}

/**
 * Single Source of Truth for UI-level option flatten button gating across
 * HoldingsPanel, ChartBottomDock, StrikeLadder, and TosActiveTraderCell.
 */
export function getOptionFlattenGuard(
  params: OptionFlattenGuardParams,
): OptionFlattenGuardResult {
  if (params.isFlattening) {
    return { disabled: true, disabledTitle: 'Flatten already in progress…' };
  }
  if (params.hasPosition === false) {
    return { disabled: true, disabledTitle: 'No open position' };
  }
  if (params.isStaleTransition) {
    return { disabled: true, disabledTitle: 'Chain switching — wait for fresh quotes' };
  }
  if (!params.tradable) {
    return { disabled: true, disabledTitle: 'Position held in read-only Primary account' };
  }
  if (!params.isLiveMode) {
    return { disabled: true, disabledTitle: 'Switch to LIVE mode to place exits' };
  }
  if (params.isFrozenQuotes) {
    return { disabled: true, disabledTitle: 'Quotes FROZEN — refresh before exiting' };
  }
  if (params.unsupportedReason) {
    return {
      disabled: true,
      disabledTitle: params.unsupportedReason,
    };
  }
  if (params.isStaleOvernightRth) {
    return {
      disabled: true,
      disabledTitle: 'Overnight GTH quote stale (awaiting live 24/5 mark)',
    };
  }
  if (params.lockedState) {
    return {
      disabled: true,
      disabledTitle: `Position locked (${params.lockedState.replace(/_/g, ' ')})`,
    };
  }
  return { disabled: false };
}

export interface ExecutionBoundaryBlockParams {
  snapshot: CockpitSnapshot | null;
  isFrozenQuotes: boolean;
  actionLabel?: string;
  targetAccountNumber?: string | null;
  tradable?: boolean;
  overnightStaleRth?: boolean;
}

export type ExecutionBoundaryBlockCode =
  | 'READ_ONLY_MODE'
  | 'READ_ONLY_ACCOUNT'
  | 'FROZEN_QUOTES'
  | 'STALE_OVERNIGHT_RTH';

export interface ExecutionBoundaryBlock {
  code: ExecutionBoundaryBlockCode;
  title: string;
  detail: string;
}

/**
 * Resolves whether an option contract in the current snapshot is marked as a
 * stale RTH overnight quote (awaiting live 24/5 mark).
 */
export function isOptionOvernightStaleRth(
  snapshot: CockpitSnapshot | null,
  optionId: string,
): boolean {
  if (!snapshot || !optionId) return false;
  const activeAcct = snapshot.activeAccountNumber;
  for (const pos of snapshot.optionPositions) {
    if (pos.optionId === optionId && (!activeAcct || pos.accountNumber === activeAcct)) {
      if (pos.overnightStaleRth) return true;
    }
  }
  for (const row of snapshot.activeChain?.strikes ?? []) {
    if (row.call?.optionId === optionId && row.call.overnightStaleRth) return true;
    if (row.put?.optionId === optionId && row.put.overnightStaleRth) return true;
  }
  return false;
}

/**
 * Single Source of Truth fail-closed execution boundary guard for the mutation layer
 * (`useOrderActions`). Blocks LIVE order routing and flattening when:
 * 1. Snapshot is missing, active account is unset, or policy mode !== 'LIVE'
 * 2. Active account is not Agentic-allowed, target account mismatches, or position is not tradable
 * 3. Quotes are FROZEN
 * 4. Overnight GTH quote is stale RTH (awaiting live 24/5 mark)
 */
export function getExecutionBoundaryBlock(
  params: ExecutionBoundaryBlockParams,
): ExecutionBoundaryBlock | null {
  const {
    snapshot,
    isFrozenQuotes,
    actionLabel = 'Order',
    targetAccountNumber,
    tradable,
    overnightStaleRth,
  } = params;

  const activeAccountNumber = snapshot?.activeAccountNumber;
  if (!snapshot || !activeAccountNumber || snapshot.policy.mode !== 'LIVE') {
    return {
      code: 'READ_ONLY_MODE',
      title: `${actionLabel} Blocked`,
      detail: 'Enable LIVE mode with an active account first.',
    };
  }

  const activeAcct = snapshot.accounts.find((a) => a.accountNumber === activeAccountNumber);
  if (
    !activeAcct ||
    !activeAcct.agenticAllowed ||
    (targetAccountNumber && targetAccountNumber !== activeAccountNumber) ||
    tradable === false
  ) {
    return {
      code: 'READ_ONLY_ACCOUNT',
      title: tradable === false ? 'Read-Only Position' : 'Read-Only Account',
      detail: 'Switch to Agentic account to route orders.',
    };
  }

  if (isFrozenQuotes) {
    return {
      code: 'FROZEN_QUOTES',
      title: 'Quotes Frozen',
      detail: 'Refresh telemetry before routing orders.',
    };
  }

  if (overnightStaleRth) {
    return {
      code: 'STALE_OVERNIGHT_RTH',
      title: 'Stale Overnight Quote',
      detail: 'Overnight GTH quote is stale (awaiting live 24/5 mark) — execution blocked.',
    };
  }

  return null;
}

export type EquityTicketFooterGateState =
  | 'PRIMARY_ACCOUNT'
  | 'READ_ONLY'
  | 'FROZEN'
  | 'UNSUPPORTED'
  | 'READY';

export interface EquityTicketFooterGate {
  state: EquityTicketFooterGateState;
  bannerMessage: string | null;
  disabledTitle?: string;
  showEnableLiveAction: boolean;
}

/**
 * Single Source of Truth for EquityTicket footer banner and submit button gate state.
 */
export function getEquityTicketFooterGate(params: {
  isAccountTradable: boolean;
  isLiveMode: boolean;
  isFrozenQuotes: boolean;
  hasPlaceEquityCap: boolean;
}): EquityTicketFooterGate {
  if (!params.isAccountTradable) {
    return {
      state: 'PRIMARY_ACCOUNT',
      bannerMessage: 'Primary account is read-only — switch to Agentic account',
      disabledTitle: 'Switch to an Agentic account to route equity orders',
      showEnableLiveAction: false,
    };
  }
  if (!params.isLiveMode) {
    return {
      state: 'READ_ONLY',
      bannerMessage: 'READ-ONLY mode active',
      disabledTitle: 'Enable LIVE mode to route orders',
      showEnableLiveAction: true,
    };
  }
  if (params.isFrozenQuotes) {
    return {
      state: 'FROZEN',
      bannerMessage: 'Quotes FROZEN — refresh telemetry before submitting',
      disabledTitle: 'Quotes FROZEN — refresh telemetry before submitting',
      showEnableLiveAction: false,
    };
  }
  if (!params.hasPlaceEquityCap) {
    return {
      state: 'UNSUPPORTED',
      bannerMessage: 'Equity orders not supported on this MCP server',
      disabledTitle: 'Equity orders not supported on this MCP server',
      showEnableLiveAction: false,
    };
  }
  return {
    state: 'READY',
    bannerMessage: null,
    showEnableLiveAction: false,
  };
}

export interface FlattenAllStalePartition {
  tradableOptions: OptionPosition[];
  skippedStaleOptions: OptionPosition[];
  skippedShortCallSymbols: Set<string>;
  skippedStaleLabels: string[];
}

/**
 * Partitions tradable option positions for Flatten All into immediately actionable
 * contracts vs. stale overnight RTH contracts that must be skipped. Any skipped short
 * calls are recorded in `skippedShortCallSymbols` so covered-call equity shares are
 * never raced against collateral-locked calls.
 */
export function partitionFlattenAllOptions(
  allTradableOptions: readonly OptionPosition[],
  formatStrike: (strikeSubCents: number) => string,
): FlattenAllStalePartition {
  const tradableOptions: OptionPosition[] = [];
  const skippedStaleOptions: OptionPosition[] = [];
  const skippedShortCallSymbols = new Set<string>();
  const skippedStaleLabels: string[] = [];

  for (const pos of allTradableOptions) {
    if (pos.overnightStaleRth) {
      skippedStaleOptions.push(pos);
      if (pos.positionType === 'short' && pos.optionType === 'call') {
        skippedShortCallSymbols.add(pos.symbol.trim().toUpperCase());
      }
      const cp = pos.optionType === 'call' ? 'C' : 'P';
      skippedStaleLabels.push(
        `${pos.symbol} ${formatStrike(pos.strikeSubCents)}${cp} (stale overnight quote)`,
      );
    } else {
      tradableOptions.push(pos);
    }
  }

  return {
    tradableOptions,
    skippedStaleOptions,
    skippedShortCallSymbols,
    skippedStaleLabels,
  };
}
