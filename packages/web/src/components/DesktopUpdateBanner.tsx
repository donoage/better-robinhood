import React from 'react';
import { AlertTriangle, Download, ExternalLink, RefreshCw, X } from 'lucide-react';
import {
  formatUpdateVersionLabel,
  type UnifiedUpdateState,
  type WebUpdateState,
} from '../lib/desktopUpdate';

export interface DesktopUpdateBannerProps {
  state: UnifiedUpdateState;
  webUpdate?: WebUpdateState;
  visible: boolean;
  armedTriggerCount: number;
  onRestartToUpdate: () => void;
  onReloadPage?: () => void;
  onDismiss: () => void;
}

export const DesktopUpdateBanner: React.FC<DesktopUpdateBannerProps> = React.memo(({
  state,
  webUpdate,
  visible,
  armedTriggerCount,
  onRestartToUpdate,
  onReloadPage,
  onDismiss,
}) => {
  const activeState: UnifiedUpdateState =
    state.status !== 'idle' ? state : (webUpdate ?? state);

  if (!visible || activeState.status === 'idle') {
    return null;
  }

  const versionLabel = formatUpdateVersionLabel(activeState.version);

  if (activeState.status === 'downloading') {
    const pctText =
      activeState.percent !== null ? ` (${Math.round(activeState.percent)}%)` : '';
    return (
      <div
        data-testid="desktop-update-banner"
        role="status"
        aria-live="polite"
        className="relative z-20 shrink-0 px-2.5 py-1 bg-[#162221] border-b border-[#26A69A]/35 flex items-center justify-between gap-2 text-data text-[#A7E6DF]"
      >
        <span className="flex items-center gap-1.5 font-medium min-w-0">
          <Download className="w-3.5 h-3.5 text-[#26A69A] shrink-0" aria-hidden="true" />
          <span className="truncate">
            Downloading Better Robinhood{' '}
            <span className="font-mono-num font-semibold">{versionLabel}</span>
            {pctText}…
          </span>
          {activeState.percent !== null && (
            <span
              className="hidden sm:inline-block w-24 h-1.5 rounded-full bg-white/[0.12] overflow-hidden shrink-0"
              aria-hidden="true"
            >
              <span
                className="block h-full bg-[#26A69A] transition-[width] duration-200"
                style={{ width: `${Math.max(0, Math.min(100, activeState.percent))}%` }}
              />
            </span>
          )}
        </span>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="desktop-update-dismiss-btn"
            onClick={onDismiss}
            className="p-0.5 rounded hover:bg-white/[0.08] text-[#8F95A0] hover:text-[#E8EAEE] transition-colors"
            aria-label="Dismiss update notification"
            title="Hide download progress"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  if (activeState.status === 'web-available') {
    return (
      <div
        data-testid="desktop-update-banner"
        role="status"
        aria-live="polite"
        className="relative z-20 shrink-0 px-2.5 py-1 bg-[#162221] border-b border-[#26A69A]/35 flex items-center justify-between gap-2 text-data text-[#A7E6DF]"
      >
        <span className="flex items-center gap-1.5 font-medium min-w-0">
          <Download className="w-3.5 h-3.5 text-[#26A69A] shrink-0" aria-hidden="true" />
          <span className="truncate">
            Update <span className="font-mono-num font-semibold">{versionLabel}</span> is available
            {activeState.releaseNotesSummary ? (
              <span className="text-[#8F95A0] ml-1.5 hidden lg:inline">
                — {activeState.releaseNotesSummary}
              </span>
            ) : null}
          </span>
        </span>

        <div className="flex items-center gap-1.5 shrink-0">
          {activeState.releaseUrl && (
            <a
              href={activeState.releaseUrl}
              target="_blank"
              rel="noreferrer"
              data-testid="desktop-update-release-link"
              className="px-2 py-0.5 rounded bg-[#26A69A]/18 border border-[#26A69A]/45 text-[#F4F5F7] hover:bg-[#26A69A]/28 font-mono-num text-data transition-colors inline-flex items-center gap-1"
            >
              <span>View Release</span>
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
            </a>
          )}
          <button
            type="button"
            data-testid="desktop-update-dismiss-btn"
            onClick={onDismiss}
            className="p-0.5 rounded hover:bg-white/[0.08] text-[#8F95A0] hover:text-[#E8EAEE] transition-colors"
            aria-label="Dismiss update notification"
            title="Dismiss"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  if (activeState.status === 'bundle-stale') {
    const handleReload = () => {
      if (onReloadPage) {
        onReloadPage();
      } else if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
        window.location.reload();
      }
    };
    return (
      <div
        data-testid="desktop-update-banner"
        role="status"
        aria-live="polite"
        className="relative z-20 shrink-0 px-2.5 py-1 bg-[#162221] border-b border-[#26A69A]/35 flex items-center justify-between gap-2 text-data text-[#A7E6DF]"
      >
        <span className="flex items-center gap-1.5 font-medium min-w-0">
          <RefreshCw className="w-3.5 h-3.5 text-[#26A69A] shrink-0" aria-hidden="true" />
          <span className="truncate">
            New version <span className="font-mono-num font-semibold">{versionLabel}</span> loaded
            on server
          </span>
        </span>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="desktop-update-reload-btn"
            onClick={handleReload}
            className="px-2 py-0.5 rounded bg-[#26A69A]/18 border border-[#26A69A]/45 text-[#F4F5F7] hover:bg-[#26A69A]/28 font-mono-num text-data transition-colors inline-flex items-center gap-1"
          >
            <RefreshCw className="w-3 h-3" aria-hidden="true" />
            <span>Reload</span>
          </button>
          <button
            type="button"
            data-testid="desktop-update-dismiss-btn"
            onClick={onDismiss}
            className="p-0.5 rounded hover:bg-white/[0.08] text-[#8F95A0] hover:text-[#E8EAEE] transition-colors"
            aria-label="Dismiss update notification"
            title="Dismiss"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  // activeState.status === 'downloaded'
  const hasError = activeState.error !== null;

  return (
    <div
      data-testid="desktop-update-banner"
      role={hasError ? 'alert' : 'status'}
      aria-live={hasError ? 'assertive' : 'polite'}
      className={
        hasError
          ? 'relative z-20 shrink-0 px-2.5 py-1 bg-[#1D1516] border-b border-[#D1594D]/35 flex items-center justify-between gap-2 text-data text-[#EBC5C1]'
          : 'relative z-20 shrink-0 px-2.5 py-1 bg-[#162221] border-b border-[#26A69A]/35 flex items-center justify-between gap-2 text-data text-[#A7E6DF]'
      }
    >
      <span className="flex items-center gap-1.5 font-medium min-w-0">
        {hasError ? (
          <AlertTriangle className="w-3.5 h-3.5 text-[#D1594D] shrink-0" aria-hidden="true" />
        ) : (
          <Download className="w-3.5 h-3.5 text-[#26A69A] shrink-0" aria-hidden="true" />
        )}
        <span
          className={hasError ? 'break-words' : 'truncate'}
          title={hasError && activeState.error ? activeState.error : undefined}
        >
          {activeState.installing ? (
            <>Restarting to install Better Robinhood {versionLabel}…</>
          ) : hasError ? (
            <>
              Update {versionLabel} could not start: {activeState.error}
            </>
          ) : (
            <>
              Update <span className="font-mono-num font-semibold">{versionLabel}</span> is ready
              to install.
              {armedTriggerCount > 0 ? (
                <span className="text-[#E9D7B2] ml-1.5">
                  Restart briefly pauses {armedTriggerCount} armed local{' '}
                  {armedTriggerCount === 1 ? 'trigger' : 'triggers'}.
                </span>
              ) : (
                <span className="text-[#8F95A0] ml-1.5 hidden md:inline">
                  Restart now to apply, or it will install next time you quit.
                </span>
              )}
            </>
          )}
        </span>
      </span>

      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          data-testid="desktop-update-restart-btn"
          disabled={activeState.installing}
          onClick={onRestartToUpdate}
          className={
            hasError
              ? 'px-2 py-0.5 rounded bg-[#D1594D]/18 border border-[#D1594D]/40 text-[#F4F5F7] hover:bg-[#D1594D]/28 disabled:opacity-60 disabled:cursor-not-allowed font-mono-num text-data transition-colors inline-flex items-center gap-1'
              : 'px-2 py-0.5 rounded bg-[#26A69A]/18 border border-[#26A69A]/45 text-[#F4F5F7] hover:bg-[#26A69A]/28 disabled:opacity-60 disabled:cursor-not-allowed font-mono-num text-data transition-colors inline-flex items-center gap-1'
          }
        >
          <RefreshCw
            className={`w-3 h-3 ${activeState.installing ? 'motion-safe:animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>{activeState.installing ? 'Restarting…' : 'Restart & Update'}</span>
        </button>

        {!activeState.installing && (
          <button
            type="button"
            data-testid="desktop-update-dismiss-btn"
            onClick={onDismiss}
            className="p-0.5 rounded hover:bg-white/[0.08] text-[#8F95A0] hover:text-[#E8EAEE] transition-colors"
            aria-label="Dismiss update notification"
            title="Later (installs on next quit)"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
});
DesktopUpdateBanner.displayName = 'DesktopUpdateBanner';
