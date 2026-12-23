import React from 'react';
import {
  ArrowUpRight,
  Bell,
  Eye,
  EyeOff,
  Lock,
  Magnet,
  Minus,
  MousePointer2,
  Ruler,
  Square,
  Trash2,
  TrendingUp,
  Type,
  Undo2,
  Unlock,
} from 'lucide-react';
import { useIsPaperTheme } from '../hooks/useIsPaperTheme';
import type { DrawingToolId } from '../lib/chartPrimitives/drawingsStorage';

export interface ChartDrawingRailProps {
  activeTool: DrawingToolId;
  onSelectTool: (tool: DrawingToolId) => void;
  magnetEnabled: boolean;
  onToggleMagnet: () => void;
  locked: boolean;
  onToggleLock: () => void;
  drawingsVisible: boolean;
  onToggleVisible: () => void;
  canUndo: boolean;
  onUndo: () => void;
  drawingCount: number;
  onClearAll: () => void;
  selectedHLinePrice?: number | null;
  onArmTriggerAtPrice?: (price: number) => void;
  isPaper?: boolean;
  className?: string;
}

interface ToolButtonDef {
  id: DrawingToolId;
  label: string;
  shortcut?: string;
  renderIcon: () => React.ReactNode;
}

function ParallelChannelIcon(): React.ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <line x1="2.5" y1="10.5" x2="11.5" y2="3" />
      <line x1="4.5" y1="13" x2="13.5" y2="5.5" />
      <line x1="3.5" y1="11.75" x2="12.5" y2="4.25" strokeDasharray="1.5 2" strokeWidth="1" />
    </svg>
  );
}

function FibRetracementIcon(): React.ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <line x1="2.5" y1="3.5" x2="13.5" y2="3.5" />
      <line x1="2.5" y1="6.5" x2="13.5" y2="6.5" strokeOpacity="0.65" />
      <line x1="2.5" y1="9.5" x2="13.5" y2="9.5" strokeOpacity="0.65" />
      <line x1="2.5" y1="12.5" x2="13.5" y2="12.5" />
    </svg>
  );
}

const DRAWING_TOOLS: readonly ToolButtonDef[] = [
  {
    id: 'cursor',
    label: 'Cursor',
    shortcut: 'V',
    renderIcon: () => <MousePointer2 className="h-[14px] w-[14px]" strokeWidth={1.75} />,
  },
  {
    id: 'trendline',
    label: 'Trendline',
    shortcut: 'Alt+T',
    renderIcon: () => <TrendingUp className="h-[14px] w-[14px]" strokeWidth={1.75} />,
  },
  {
    id: 'ray',
    label: 'Ray',
    renderIcon: () => <ArrowUpRight className="h-[14px] w-[14px]" strokeWidth={1.75} />,
  },
  {
    id: 'hline',
    label: 'Horizontal Line',
    shortcut: 'Alt+H',
    renderIcon: () => <Minus className="h-[14px] w-[14px]" strokeWidth={1.85} />,
  },
  {
    id: 'channel',
    label: 'Parallel Channel',
    shortcut: 'Alt+C',
    renderIcon: () => <ParallelChannelIcon />,
  },
  {
    id: 'fib',
    label: 'Fib Retracement',
    shortcut: 'Alt+F',
    renderIcon: () => <FibRetracementIcon />,
  },
  {
    id: 'measure',
    label: 'Measure',
    shortcut: 'Shift+Drag',
    renderIcon: () => <Ruler className="h-[14px] w-[14px]" strokeWidth={1.75} />,
  },
  {
    id: 'rect',
    label: 'Rectangle Zone',
    shortcut: 'Alt+R',
    renderIcon: () => <Square className="h-[14px] w-[14px]" strokeWidth={1.75} />,
  },
  {
    id: 'text',
    label: 'Text',
    shortcut: 'Alt+N',
    renderIcon: () => <Type className="h-[14px] w-[14px]" strokeWidth={1.75} />,
  },
];

function formatTitle(label: string, shortcut?: string): string {
  return shortcut ? `${label} (${shortcut})` : label;
}

function formatTriggerPrice(price: number): string {
  return `$${price.toFixed(2)}`;
}

export function ChartDrawingRail({
  activeTool,
  onSelectTool,
  magnetEnabled,
  onToggleMagnet,
  locked,
  onToggleLock,
  drawingsVisible,
  onToggleVisible,
  canUndo,
  onUndo,
  drawingCount,
  onClearAll,
  selectedHLinePrice,
  onArmTriggerAtPrice,
  isPaper: isPaperProp,
  className = '',
}: ChartDrawingRailProps): React.ReactElement {
  const detectedPaper = useIsPaperTheme();
  const isPaper = isPaperProp ?? detectedPaper;

  const hasArmedHLineAction =
    typeof selectedHLinePrice === 'number' &&
    Number.isFinite(selectedHLinePrice) &&
    typeof onArmTriggerAtPrice === 'function';

  const baseBtnClass = [
    'relative flex h-[28px] w-[28px] items-center justify-center rounded-[5px]',
    'transition-colors duration-100 select-none cursor-pointer',
    'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--om-bull)]',
  ].join(' ');

  const inactiveBtnClass = isPaper
    ? 'text-[#5C626E] hover:bg-[#E5E1D7] hover:text-[#1B1D22]'
    : 'text-[#8F95A0] hover:bg-[#202328] hover:text-[#E8EAEE]';

  const activeToolBtnClass = isPaper
    ? 'bg-[#1E8A7E]/14 text-[#146B61] ring-1 ring-inset ring-[#1E8A7E]/30'
    : 'bg-[#26A69A]/16 text-[#33B8AB] ring-1 ring-inset ring-[#26A69A]/32';

  const activeToggleBtnClass = isPaper
    ? 'bg-[#A97A26]/14 text-[#8A6016] ring-1 ring-inset ring-[#A97A26]/32'
    : 'bg-[#D4A14B]/16 text-[#E8BC6B] ring-1 ring-inset ring-[#D4A14B]/32';

  const disabledBtnClass = isPaper
    ? 'text-[#9BA1AC]/60 cursor-not-allowed'
    : 'text-[#646A75]/55 cursor-not-allowed';

  return (
    <aside
      aria-label="Chart drawing tools"
      data-testid="chart-drawing-rail"
      className={[
        'cockpit-panel flex w-[38px] shrink-0 flex-col items-center gap-[3px] py-1.5',
        'border-y-0 border-l-0 border-r border-[var(--border-hairline)]',
        isPaper ? 'bg-[#F6F3EB]' : 'bg-[#141517]',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {/* Primary drawing tools */}
      <div className="flex flex-col items-center gap-[3px]" role="toolbar" aria-label="Drawing tools" aria-orientation="vertical">
        {DRAWING_TOOLS.map((tool) => {
          const isActive = activeTool === tool.id;
          const title = formatTitle(tool.label, tool.shortcut);
          return (
            <button
              key={tool.id}
              type="button"
              aria-label={title}
              aria-pressed={isActive}
              title={title}
              data-testid={`chart-tool-${tool.id}`}
              onClick={() => onSelectTool(tool.id)}
              className={`${baseBtnClass} ${isActive ? activeToolBtnClass : inactiveBtnClass}`}
            >
              {isActive && (
                <span
                  aria-hidden="true"
                  className={`absolute -left-[5px] top-1.5 bottom-1.5 w-[2px] rounded-r-full ${
                    isPaper ? 'bg-[#1E8A7E]' : 'bg-[#26A69A]'
                  }`}
                />
              )}
              {tool.renderIcon()}
            </button>
          );
        })}
      </div>

      {/* Hairline divider */}
      <div
        role="separator"
        aria-orientation="horizontal"
        className="my-1 h-px w-5 shrink-0 bg-[var(--border-hairline)]"
      />

      {/* Utility toggles & actions */}
      <div className="flex flex-col items-center gap-[3px]">
        <button
          type="button"
          aria-label="Magnet snap (M)"
          aria-pressed={magnetEnabled}
          title="Magnet snap to OHLC (M)"
          data-testid="chart-tool-magnet"
          onClick={onToggleMagnet}
          className={`${baseBtnClass} ${magnetEnabled ? activeToolBtnClass : inactiveBtnClass}`}
        >
          <Magnet className="h-[14px] w-[14px]" strokeWidth={1.75} />
        </button>

        <button
          type="button"
          aria-label={locked ? 'Unlock drawings' : 'Lock drawings'}
          aria-pressed={locked}
          title={locked ? 'Unlock drawings' : 'Lock drawings'}
          data-testid="chart-tool-lock"
          onClick={onToggleLock}
          className={`${baseBtnClass} ${locked ? activeToggleBtnClass : inactiveBtnClass}`}
        >
          {locked ? (
            <Lock className="h-[14px] w-[14px]" strokeWidth={1.75} />
          ) : (
            <Unlock className="h-[14px] w-[14px]" strokeWidth={1.75} />
          )}
        </button>

        <button
          type="button"
          aria-label={drawingsVisible ? 'Hide drawings' : 'Show drawings'}
          aria-pressed={!drawingsVisible}
          title={drawingsVisible ? 'Hide drawings' : 'Show drawings'}
          data-testid="chart-tool-visibility"
          onClick={onToggleVisible}
          className={`${baseBtnClass} ${!drawingsVisible ? activeToggleBtnClass : inactiveBtnClass}`}
        >
          {drawingsVisible ? (
            <Eye className="h-[14px] w-[14px]" strokeWidth={1.75} />
          ) : (
            <EyeOff className="h-[14px] w-[14px]" strokeWidth={1.75} />
          )}
        </button>

        <button
          type="button"
          aria-label="Undo drawing (⌘Z)"
          aria-pressed={false}
          title="Undo drawing (⌘Z)"
          data-testid="chart-tool-undo"
          disabled={!canUndo}
          onClick={onUndo}
          className={`${baseBtnClass} ${canUndo ? inactiveBtnClass : disabledBtnClass}`}
        >
          <Undo2 className="h-[14px] w-[14px]" strokeWidth={1.75} />
        </button>

        <button
          type="button"
          aria-label={
            drawingCount > 0
              ? `Clear all ${drawingCount} drawings for symbol`
              : 'Clear all drawings for symbol'
          }
          aria-pressed={false}
          title={
            drawingCount > 0
              ? `Clear all drawings (${drawingCount})`
              : 'No drawings to clear'
          }
          data-testid="chart-tool-clear"
          disabled={drawingCount === 0}
          onClick={onClearAll}
          className={`${baseBtnClass} ${
            drawingCount > 0
              ? isPaper
                ? 'text-[#5C626E] hover:bg-[#C44E43]/12 hover:text-[#A63A30]'
                : 'text-[#8F95A0] hover:bg-[#D1594D]/16 hover:text-[#F08378]'
              : disabledBtnClass
          }`}
        >
          <Trash2 className="h-[14px] w-[14px]" strokeWidth={1.75} />
        </button>
      </div>

      {/* Contextual price trigger button when a horizontal line is selected */}
      {hasArmedHLineAction && (
        <>
          <div
            role="separator"
            aria-orientation="horizontal"
            className="my-1 h-px w-5 shrink-0 bg-[var(--border-hairline)]"
          />
          <button
            type="button"
            aria-label={`Arm price trigger at ${formatTriggerPrice(selectedHLinePrice)}`}
            aria-pressed={false}
            title={`Arm price trigger at ${formatTriggerPrice(selectedHLinePrice)}`}
            data-testid="chart-tool-arm-trigger"
            onClick={() => onArmTriggerAtPrice(selectedHLinePrice)}
            className={[
              baseBtnClass,
              isPaper
                ? 'bg-[#A97A26]/18 text-[#8A6016] ring-1 ring-inset ring-[#A97A26]/45 hover:bg-[#A97A26]/28'
                : 'bg-[#D4A14B]/20 text-[#E8BC6B] ring-1 ring-inset ring-[#D4A14B]/48 hover:bg-[#D4A14B]/30',
            ].join(' ')}
          >
            <Bell className="h-[14px] w-[14px]" strokeWidth={1.85} />
          </button>
        </>
      )}
    </aside>
  );
}
