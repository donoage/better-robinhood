import type React from 'react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface CockpitSelectOption<T extends string = string> {
  value: T;
  label: string;
  /** Optional compact label shown inside the closed trigger button (defaults to `label`). */
  triggerLabel?: string;
  /** Optional subtle secondary text on the right side of the menu option row. */
  hint?: string;
  /** Optional accent color dot or text class for semantic options (e.g. BTO/STC). */
  tone?: 'bull' | 'bear' | 'warn';
  disabled?: boolean;
}

export interface CockpitSelectProps<T extends string = string> {
  value: T;
  options: readonly CockpitSelectOption<T>[];
  onChange: (value: T) => void;
  id?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  title?: string;
  placeholder?: string;
  disabled?: boolean;
  leadingIcon?: React.ReactNode;
  /** Visual size preset; triggerClassName can fine-tune width/colors without conflicting utility classes. */
  size?: '2xs' | 'xs' | 'sm' | 'md';
  /** Align menu horizontally to trigger edge. */
  align?: 'left' | 'right';
  /** Minimum menu width in px (menu always at least matches trigger width). */
  minMenuWidth?: number;
  /** Use tabular monospace font on trigger & options. */
  mono?: boolean;
  /** Extra classes on the trigger button. */
  triggerClassName?: string;
  /** Extra classes on the portal menu surface. */
  menuClassName?: string;
  /** Data testid forwarded to the trigger button. */
  'data-testid'?: string;
}

interface MenuPosition {
  top: number;
  left: number;
  minWidth: number;
  maxHeight: number;
  placement: 'bottom' | 'top';
}

const SIZE_TRIGGER_CLASSES: Record<'2xs' | 'xs' | 'sm' | 'md', string> = {
  '2xs': 'h-[18px] px-1.5 text-2xs gap-1 rounded-[4px]',
  xs: 'h-[20px] px-1.5 text-compact gap-1 rounded-[4px]',
  sm: 'h-7 px-2 text-compact gap-1.5 rounded-[4px]',
  md: 'h-8 px-2.5 text-data gap-1.5 rounded-[5px]',
};

const SIZE_CHEVRON_CLASSES: Record<'2xs' | 'xs' | 'sm' | 'md', string> = {
  '2xs': 'w-2.5 h-2.5',
  xs: 'w-2.5 h-2.5',
  sm: 'w-3 h-3',
  md: 'w-3.5 h-3.5',
};

const TONE_OPTION_CLASSES: Record<'bull' | 'bear' | 'warn', string> = {
  bull: 'cockpit-select-tone-bull',
  bear: 'cockpit-select-tone-bear',
  warn: 'cockpit-select-tone-warn',
};

export function CockpitSelect<T extends string = string>({
  value,
  options,
  onChange,
  id,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  title,
  placeholder = 'Select…',
  disabled = false,
  leadingIcon,
  size = 'sm',
  align = 'left',
  minMenuWidth = 0,
  mono = false,
  triggerClassName = '',
  menuClassName = '',
  'data-testid': dataTestId,
}: CockpitSelectProps<T>): React.ReactElement {
  const generatedId = useId();
  const listboxId = `${generatedId}-listbox`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const typeaheadRef = useRef<{ buffer: string; timer: number | null }>({
    buffer: '',
    timer: null,
  });

  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);
  const [position, setPosition] = useState<MenuPosition | null>(null);

  const selectedIndex = useMemo(
    () => options.findIndex((opt) => opt.value === value),
    [options, value],
  );
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;

  const findNextEnabledIndex = useCallback(
    (start: number, delta: 1 | -1): number => {
      if (options.length === 0) return -1;
      for (let i = 0; i < options.length; i++) {
        const idx = (start + delta * (i + 1) + options.length) % options.length;
        if (!options[idx]?.disabled) return idx;
      }
      return -1;
    },
    [options],
  );

  const findEdgeEnabledIndex = useCallback(
    (fromEnd: boolean): number => {
      if (options.length === 0) return -1;
      if (!fromEnd) {
        return options.findIndex((o) => !o.disabled);
      }
      for (let i = options.length - 1; i >= 0; i--) {
        if (!options[i]?.disabled) return i;
      }
      return -1;
    },
    [options],
  );

  const computePosition = useCallback((): MenuPosition | null => {
    const trigger = triggerRef.current;
    if (!trigger) return null;
    const rect = trigger.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    if (rect.width === 0 && rect.height === 0) return null;
    if (rect.bottom < 0 || rect.top > viewportH || rect.right < 0 || rect.left > viewportW) {
      return null;
    }
    const margin = 8;
    const gap = 4;
    const desiredMaxH = 260;

    const spaceBelow = viewportH - rect.bottom - margin - gap;
    const spaceAbove = rect.top - margin - gap;
    const openAbove = spaceBelow < 160 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(
      96,
      Math.min(desiredMaxH, Math.floor(openAbove ? spaceAbove : spaceBelow)),
    );

    const minWidth = Math.max(Math.ceil(rect.width), minMenuWidth);
    const measuredMenuW = menuRef.current?.offsetWidth ?? minWidth;
    const effectiveW = Math.max(minWidth, measuredMenuW);

    let left = align === 'right' ? rect.right - effectiveW : rect.left;
    if (left + effectiveW > viewportW - margin) {
      left = Math.max(margin, viewportW - margin - effectiveW);
    }
    if (left < margin) {
      left = margin;
    }

    const top = openAbove ? rect.top - gap : rect.bottom + gap;
    return {
      top,
      left,
      minWidth,
      maxHeight,
      placement: openAbove ? 'top' : 'bottom',
    };
  }, [align, minMenuWidth]);

  const closeMenu = useCallback((returnFocus: boolean) => {
    setOpen(false);
    setPosition(null);
    if (typeaheadRef.current.timer !== null) {
      window.clearTimeout(typeaheadRef.current.timer);
      typeaheadRef.current.timer = null;
    }
    typeaheadRef.current.buffer = '';
    if (returnFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const openMenu = useCallback(
    (initialIdx?: number) => {
      if (disabled || options.length === 0) return;
      const fallbackIdx =
        selectedIndex >= 0 && !options[selectedIndex]?.disabled
          ? selectedIndex
          : findEdgeEnabledIndex(false);
      setHighlightedIndex(initialIdx !== undefined ? initialIdx : fallbackIdx);
      setOpen(true);
    },
    [disabled, findEdgeEnabledIndex, options, selectedIndex],
  );

  const commitOption = useCallback(
    (idx: number) => {
      const opt = options[idx];
      if (!opt || opt.disabled) return;
      if (opt.value !== value) {
        onChange(opt.value);
      }
      closeMenu(true);
    },
    [closeMenu, onChange, options, value],
  );

  // Close cleanly if the control becomes disabled while open
  useEffect(() => {
    if (disabled && open) {
      closeMenu(false);
    }
  }, [disabled, open, closeMenu]);

  // Re-clamp highlighted index if live options shrink or reorder while menu is open
  useEffect(() => {
    if (!open) return;
    if (options.length === 0) {
      closeMenu(false);
      return;
    }
    setHighlightedIndex((prev) => {
      if (prev >= 0 && prev < options.length && !options[prev]?.disabled) {
        return prev;
      }
      if (selectedIndex >= 0 && selectedIndex < options.length && !options[selectedIndex]?.disabled) {
        return selectedIndex;
      }
      return findEdgeEnabledIndex(false);
    });
  }, [open, options, selectedIndex, findEdgeEnabledIndex, closeMenu]);

  const syncPosition = useCallback(() => {
    const pos = computePosition();
    if (!pos) {
      closeMenu(false);
      return;
    }
    setPosition((prev) =>
      prev &&
      prev.top === pos.top &&
      prev.left === pos.left &&
      prev.minWidth === pos.minWidth &&
      prev.maxHeight === pos.maxHeight &&
      prev.placement === pos.placement
        ? prev
        : pos,
    );
  }, [computePosition, closeMenu]);

  // Two-pass measurement: first pass mounts the portal, second pass re-measures actual offsetWidth
  // so right-aligned & viewport-clamped menus never clip past the right edge.
  const menuMounted = position !== null;
  useLayoutEffect(() => {
    if (!open) return;
    syncPosition();
  }, [open, menuMounted, syncPosition]);

  // Keep highlighted option scrolled into view when navigating via keyboard
  useEffect(() => {
    if (!open || highlightedIndex < 0) return;
    const el = optionRefs.current[highlightedIndex];
    el?.scrollIntoView({ block: 'nearest' });
  }, [open, highlightedIndex]);

  // Reposition on resize, close on outside click or Escape (capture phase so parent popovers/modals stay open)
  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      closeMenu(false);
    };

    const handleKeyDownCapture = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeMenu(true);
        return;
      }
      if (e.key === 'Tab') {
        closeMenu(false);
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setHighlightedIndex((prev) => findNextEnabledIndex(prev < 0 ? -1 : prev, 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setHighlightedIndex((prev) =>
          findNextEnabledIndex(prev < 0 ? options.length : prev, -1),
        );
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setHighlightedIndex(findEdgeEnabledIndex(false));
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setHighlightedIndex(findEdgeEnabledIndex(true));
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (highlightedIndex >= 0) {
          commitOption(highlightedIndex);
        } else {
          closeMenu(true);
        }
        return;
      }
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const ta = typeaheadRef.current;
        if (ta.timer !== null) window.clearTimeout(ta.timer);
        ta.buffer = (ta.buffer + e.key.toLowerCase()).slice(0, 16);
        ta.timer = window.setTimeout(() => {
          ta.buffer = '';
          ta.timer = null;
        }, 600);
        const matchIdx = options.findIndex(
          (opt) => !opt.disabled && opt.label.toLowerCase().startsWith(ta.buffer),
        );
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (matchIdx >= 0) {
          setHighlightedIndex(matchIdx);
        }
      }
    };

    const handleScrollOrResize = (e: Event) => {
      if (e.type === 'scroll') {
        const target = e.target;
        if (target instanceof Node) {
          if (menuRef.current?.contains(target)) return;
          const isAncestorScroll =
            target === document ||
            (triggerRef.current !== null && target.contains(triggerRef.current));
          if (!isAncestorScroll) return;
        }
      }
      syncPosition();
    };

    const handleFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      closeMenu(false);
    };

    document.addEventListener('mousedown', handlePointerDown, true);
    document.addEventListener('focusin', handleFocusIn, true);
    window.addEventListener('keydown', handleKeyDownCapture, true);
    window.addEventListener('resize', handleScrollOrResize, true);
    window.addEventListener('scroll', handleScrollOrResize, true);

    return () => {
      document.removeEventListener('mousedown', handlePointerDown, true);
      document.removeEventListener('focusin', handleFocusIn, true);
      window.removeEventListener('keydown', handleKeyDownCapture, true);
      window.removeEventListener('resize', handleScrollOrResize, true);
      window.removeEventListener('scroll', handleScrollOrResize, true);
    };
  }, [
    open,
    closeMenu,
    commitOption,
    syncPosition,
    findEdgeEnabledIndex,
    findNextEnabledIndex,
    highlightedIndex,
    options,
  ]);

  useEffect(() => {
    return () => {
      if (typeaheadRef.current.timer !== null) {
        window.clearTimeout(typeaheadRef.current.timer);
      }
    };
  }, []);

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || open) return;
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      openMenu();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      openMenu(findEdgeEnabledIndex(true));
    }
  };

  const displayLabel = selectedOption
    ? (selectedOption.triggerLabel ?? selectedOption.label)
    : placeholder;

  const activeDescendantId =
    open && highlightedIndex >= 0 ? `${listboxId}-opt-${highlightedIndex}` : undefined;
  const derivedListboxLabel =
    ariaLabel ??
    (!ariaLabelledBy ? triggerRef.current?.labels?.[0]?.textContent?.trim() || undefined : undefined);

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeDescendantId}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        title={title}
        disabled={disabled}
        data-testid={dataTestId}
        data-cockpit-select="true"
        data-open={open ? 'true' : 'false'}
        onClick={() => {
          if (open) {
            closeMenu(false);
          } else {
            openMenu();
          }
        }}
        onKeyDown={handleTriggerKeyDown}
        className={`cockpit-select-trigger inline-flex items-center justify-between text-left select-none transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${SIZE_TRIGGER_CLASSES[size]} ${mono ? 'font-mono-num' : ''} ${triggerClassName}`}
      >
        <span className="inline-flex items-center gap-1 min-w-0 flex-1 overflow-hidden">
          {leadingIcon && <span className="shrink-0 inline-flex items-center">{leadingIcon}</span>}
          <span className="truncate">{displayLabel}</span>
        </span>
        <ChevronDown
          className={`cockpit-select-chevron ${SIZE_CHEVRON_CLASSES[size]} shrink-0 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </button>

      {open &&
        position &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={derivedListboxLabel}
            aria-labelledby={ariaLabelledBy}
            data-cockpit-select-menu="true"
            data-placement={position.placement}
            style={{
              position: 'fixed',
              top: position.placement === 'bottom' ? `${position.top}px` : undefined,
              bottom:
                position.placement === 'top'
                  ? `${Math.max(8, window.innerHeight - position.top)}px`
                  : undefined,
              left: `${position.left}px`,
              minWidth: `${position.minWidth}px`,
              maxHeight: `${position.maxHeight}px`,
            }}
            className={`cockpit-select-menu cockpit-scroll z-[9999] overflow-y-auto p-1 rounded-[6px] ${mono ? 'font-mono-num' : ''} ${menuClassName}`}
          >
            {options.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isHighlighted = idx === highlightedIndex;
              return (
                <button
                  key={opt.value}
                  ref={(el) => {
                    optionRefs.current[idx] = el;
                  }}
                  id={`${listboxId}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={opt.disabled}
                  data-selected={isSelected ? 'true' : 'false'}
                  data-highlighted={isHighlighted ? 'true' : 'false'}
                  onMouseEnter={() => {
                    if (!opt.disabled) setHighlightedIndex(idx);
                  }}
                  onMouseDown={(e) => {
                    // Prevent trigger blur / focus race before click commits
                    e.preventDefault();
                  }}
                  onClick={() => commitOption(idx)}
                  className={`cockpit-select-option w-full flex items-center justify-between gap-2.5 px-2 py-1 rounded-[4px] text-left text-compact leading-snug whitespace-nowrap transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${opt.tone ? TONE_OPTION_CLASSES[opt.tone] : ''}`}
                >
                  <span className="truncate flex items-center gap-1.5">
                    {opt.tone && (
                      <span
                        aria-hidden="true"
                        className="cockpit-select-tone-dot w-1.5 h-1.5 rounded-full shrink-0"
                      />
                    )}
                    <span className="truncate">{opt.label}</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5 shrink-0">
                    {opt.hint && (
                      <span className="cockpit-select-hint text-2xs font-mono-num">{opt.hint}</span>
                    )}
                    <Check
                      className={`cockpit-select-check w-3 h-3 shrink-0 transition-opacity ${isSelected ? 'opacity-100' : 'opacity-0'}`}
                      strokeWidth={2.2}
                      aria-hidden="true"
                    />
                  </span>
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}
