import { redactSensitiveMessage } from '../state/privacyMode';

const DESKTOP_ALERTS_STORAGE_KEY = 'rh_cockpit_desktop_alerts_v1';

export function isDesktopAlertsSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.Notification === 'function';
}

export function isDesktopAlertsDenied(): boolean {
  if (!isDesktopAlertsSupported()) return false;
  try {
    return window.Notification.permission === 'denied';
  } catch {
    return false;
  }
}

export function isDesktopAlertsEnabled(): boolean {
  if (!isDesktopAlertsSupported()) return false;
  try {
    if (window.Notification.permission !== 'granted') return false;
    return window.localStorage.getItem(DESKTOP_ALERTS_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export async function toggleDesktopAlerts(): Promise<{
  enabled: boolean;
  permission: NotificationPermission | 'unsupported';
}> {
  if (!isDesktopAlertsSupported()) {
    return { enabled: false, permission: 'unsupported' };
  }
  const currentlyEnabled = isDesktopAlertsEnabled();
  if (currentlyEnabled) {
    try {
      window.localStorage.setItem(DESKTOP_ALERTS_STORAGE_KEY, '0');
    } catch {
      // ignore storage errors
    }
    return { enabled: false, permission: window.Notification.permission };
  }

  let permission: NotificationPermission = window.Notification.permission;
  if (permission === 'default') {
    try {
      permission = await window.Notification.requestPermission();
    } catch {
      permission = 'denied';
    }
  }
  const enabled = permission === 'granted';
  try {
    window.localStorage.setItem(DESKTOP_ALERTS_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage errors
  }
  return { enabled, permission };
}

/**
 * Fires a native OS desktop notification when Desktop Alerts are enabled and the
 * workstation window is hidden or unfocused. Never leaks balances/account IDs in Privacy Mode.
 */
export function sendDesktopAlert(
  title: string,
  body?: string,
  opts?: { privacyMode?: boolean; tag?: string },
): void {
  if (!isDesktopAlertsEnabled()) return;
  if (typeof document === 'undefined') return;
  // Avoid noisy OS banners when the user is actively looking at the app
  if (!document.hidden && document.hasFocus()) return;

  const safeTitle = opts?.privacyMode ? redactSensitiveMessage(title) : title;
  const safeBody = body
    ? opts?.privacyMode
      ? redactSensitiveMessage(body)
      : body
    : undefined;

  try {
    const n = new window.Notification(safeTitle, {
      body: safeBody,
      tag: opts?.tag,
      silent: true, // Web Audio soundEngine already owns audio cues
    });
    n.onclick = () => {
      try {
        window.focus();
      } catch {
        // ignore focus errors
      }
      n.close();
    };
  } catch {
    // Ignore OS notification failures on restricted environments
  }
}
