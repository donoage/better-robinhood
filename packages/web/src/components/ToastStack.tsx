import React from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';

export interface ToastItem {
  id: string;
  level: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail?: string;
  tsMs: number;
}

/* ==================== Toast Notification Stack ==================== */

export const ToastStack: React.FC<{
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}> = ({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;

  const visibleToasts = toasts.slice(0, 3);

  return (
    <div
      data-testid="toast-stack"
      data-toast-stack="true"
      className="absolute top-2 right-4 z-[60] flex flex-col gap-2 w-[340px] max-w-[calc(100vw-2rem)] pointer-events-none"
      aria-live="polite"
    >
      {visibleToasts.map((t) => {
        const tone =
          t.level === 'success'
            ? 'border-[#26A69A]/40 bg-[#181A1E] text-[#E8EAEE]'
            : t.level === 'error'
              ? 'border-[#D1594D]/45 bg-[#181A1E] text-[#E8EAEE]'
              : t.level === 'warning'
                ? 'border-[#D4A14B]/40 bg-[#181A1E] text-[#E8EAEE]'
                : 'border-white/[0.11] bg-[#181A1E] text-[#E8EAEE]';
        const iconTone =
          t.level === 'success'
            ? 'text-[#26A69A]'
            : t.level === 'error'
              ? 'text-[#D1594D]'
              : t.level === 'warning'
                ? 'text-[#D4A14B]'
                : 'text-[#8F95A0]';
        const drainBarTone =
          t.level === 'success'
            ? 'bg-[#26A69A]'
            : t.level === 'error'
              ? 'bg-[#D1594D]'
              : t.level === 'warning'
                ? 'bg-[#D4A14B]'
                : 'bg-white/40';
        const Icon =
          t.level === 'success'
            ? CheckCircle2
            : t.level === 'error' || t.level === 'warning'
              ? AlertCircle
              : Info;
        return (
          <div
            key={t.id}
            className={`animate-toast-in relative overflow-hidden pointer-events-auto rounded-[6px] border px-3.5 py-2.5 flex items-start gap-2.5 text-xs ${tone}`}
          >
            <Icon className={`w-4 h-4 shrink-0 mt-0.5 ${iconTone}`} />
            <div className="flex-1 min-w-0">
              <div className="font-display font-semibold leading-snug text-[#E8EAEE]">{t.title}</div>
              {t.detail && (
                <div className="text-data text-[#8F95A0] mt-0.5 break-words">{t.detail}</div>
              )}
            </div>
            <button
              type="button"
              onClick={() => onDismiss(t.id)}
              className="p-0.5 rounded-[4px] hover:bg-white/[0.08] text-[#8F95A0] hover:text-[#E8EAEE] transition-colors"
              aria-label="Dismiss notification"
            >
              <X className="w-3.5 h-3.5" />
            </button>
            <span
              aria-hidden="true"
              className={`toast-drain-bar pointer-events-none absolute bottom-0 left-0 right-0 h-[2px] ${drainBarTone}`}
            />
          </div>
        );
      })}
    </div>
  );
};
