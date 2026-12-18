import { useEffect, useState } from 'react';

function readIsPaperTheme(): boolean {
  if (typeof document === 'undefined') return false;
  return document.documentElement.dataset.theme === 'paper';
}

const themeListeners = new Set<() => void>();
let sharedThemeObserver: MutationObserver | null = null;

function subscribeThemeChange(listener: () => void): () => void {
  themeListeners.add(listener);
  if (
    typeof document !== 'undefined' &&
    typeof MutationObserver !== 'undefined' &&
    !sharedThemeObserver
  ) {
    sharedThemeObserver = new MutationObserver(() => {
      for (const fn of themeListeners) fn();
    });
    sharedThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
  }
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size === 0 && sharedThemeObserver) {
      sharedThemeObserver.disconnect();
      sharedThemeObserver = null;
    }
  };
}

export function useIsPaperTheme(): boolean {
  const [isPaper, setIsPaper] = useState<boolean>(readIsPaperTheme);
  useEffect(() => {
    setIsPaper(readIsPaperTheme());
    return subscribeThemeChange(() => {
      setIsPaper(readIsPaperTheme());
    });
  }, []);
  return isPaper;
}
