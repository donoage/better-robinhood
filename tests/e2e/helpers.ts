import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Locator, type Page } from '@playwright/test';
import { FakeRobinhoodMcpServer } from '@better-robinhood/fake-mcp';
import {
  InMemoryTokenStore,
  createApp,
  type CockpitAppContext,
  type RequestLane,
} from '@better-robinhood/server';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const WEB_DIST_DIR = resolve(__dirname, '../../packages/web/dist');

export interface PageErrorCollector {
  consoleErrors: string[];
  pageErrors: string[];
  badResponses: string[];
  assertClean: () => void;
}

export interface E2eCockpitHarness {
  simServer: FakeRobinhoodMcpServer;
  bffCtx: CockpitAppContext;
  baseUrl: string;
  tempDir: string;
  refresh: () => Promise<void>;
  close: () => Promise<void>;
}

export async function startCockpitHarness(prefix = 'rh-e2e-'): Promise<E2eCockpitHarness> {
  const tempDir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(tempDir, 'cockpit-e2e.sqlite');
  const devBypassToken = `${prefix}sim-bypass-token`;

  const simServer = new FakeRobinhoodMcpServer({
    host: '127.0.0.1',
    port: 0,
    devBypassToken,
  });
  const simAddr = await simServer.start();

  const tokenStore = new InMemoryTokenStore({
    accessToken: devBypassToken,
    refreshToken: null,
    expiresAtMs: Date.now() + 86_400_000,
    clientId: `${prefix}sim-client`,
    redirectUri: 'http://127.0.0.1:41973/oauth/callback',
    issuer: simAddr.baseUrl,
  });

  const bffCtx = createApp({
    host: '127.0.0.1',
    port: 0,
    mcpUrl: simAddr.mcpUrl,
    isSimServer: true,
    dbPath,
    tokenStore,
    staticDir: WEB_DIST_DIR,
    allowLoopbackAutoSession: true,
    ignoreMarketClosed: true,
    disableBackgroundPolling: true,
    logLevel: 'silent',
  });

  const bound = await bffCtx.listen(0);
  await bffCtx.initializeConnection();

  return {
    simServer,
    bffCtx,
    baseUrl: bound.url,
    tempDir,
    refresh: async () => {
      await bffCtx.refreshAll(1 as RequestLane);
    },
    close: async () => {
      await bffCtx.close();
      await simServer.stop();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

export function attachCleanlinessListeners(page: Page): PageErrorCollector {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const badResponses: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });
  page.on('response', (res) => {
    if (res.status() >= 400) {
      badResponses.push(`${res.status()} ${res.url()}`);
    }
  });

  return {
    consoleErrors,
    pageErrors,
    badResponses,
    assertClean: () => {
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('; ')}`).toEqual([]);
      expect(pageErrors, `Unexpected uncaught page errors: ${pageErrors.join('; ')}`).toEqual([]);
      expect(badResponses, `Unexpected >=400 HTTP responses: ${badResponses.join('; ')}`).toEqual([]);
    },
  };
}

/**
 * Verifies zero horizontal overlap between top-bar groups and their visible items,
 * and zero horizontal clipping/overflow inside the <header> element.
 */
export async function assertZeroTopBarOverlap(page: Page, viewportLabel: string): Promise<void> {
  const header = page.locator('header');
  await expect(header).toBeVisible();

  const snapshot = await header.evaluate((el) => {
    const headerRect = el.getBoundingClientRect();
    const groups = Array.from(el.children).filter(
      (child): child is HTMLDivElement => child.tagName === 'DIV',
    );
    return {
      headerBox: {
        x: headerRect.x,
        y: headerRect.y,
        width: headerRect.width,
        height: headerRect.height,
      },
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      groups: groups.map((group, idx) => {
        const gRect = group.getBoundingClientRect();
        const visibleChildren: Array<{
          label: string;
          x: number;
          y: number;
          width: number;
          height: number;
        }> = [];
        const itemsParent =
          group.children.length === 1 &&
          group.children[0] instanceof HTMLElement &&
          window.getComputedStyle(group.children[0]).display.includes('flex')
            ? group.children[0]
            : group;
        Array.from(itemsParent.children).forEach((child, c) => {
          const style = window.getComputedStyle(child);
          if (style.display === 'none' || style.visibility === 'hidden') return;
          const r = child.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return;
          const rawText = child instanceof HTMLElement ? child.innerText : (child.textContent ?? '');
          const label = (rawText || `child-${c}`).replace(/\s+/g, ' ').trim();
          visibleChildren.push({ label, x: r.x, y: r.y, width: r.width, height: r.height });
        });
        return {
          idx,
          x: gRect.x,
          y: gRect.y,
          width: gRect.width,
          height: gRect.height,
          scrollWidth: group.scrollWidth,
          clientWidth: group.clientWidth,
          visibleChildren,
        };
      }),
    };
  });

  const { headerBox } = snapshot;
  expect(headerBox.width, `${viewportLabel}: header width missing`).toBeGreaterThan(0);

  expect(
    snapshot.scrollWidth,
    `${viewportLabel}: header horizontal overflow (${snapshot.scrollWidth} > ${snapshot.clientWidth})`,
  ).toBeLessThanOrEqual(snapshot.clientWidth + 1);

  // Check the 3 direct flex groups (Left / Center / Right) never overlap each other
  expect(snapshot.groups.length).toBe(3);

  for (let i = 0; i < snapshot.groups.length; i++) {
    const cur = snapshot.groups[i]!;
    expect(cur.width, `${viewportLabel}: header group ${i} missing`).toBeGreaterThan(0);
    expect(cur.height, `${viewportLabel}: header group ${i} missing height`).toBeGreaterThan(0);
    expect(cur.x, `${viewportLabel}: group ${i} clips left edge`).toBeGreaterThanOrEqual(headerBox.x - 1);
    expect(cur.x + cur.width, `${viewportLabel}: group ${i} clips right edge`).toBeLessThanOrEqual(
      headerBox.x + headerBox.width + 1,
    );
    expect(
      cur.scrollWidth,
      `${viewportLabel}: header group ${i} clips internal content (${cur.scrollWidth} > ${cur.clientWidth})`,
    ).toBeLessThanOrEqual(cur.clientWidth + 1);
    if (i > 0) {
      const prev = snapshot.groups[i - 1]!;
      expect(
        prev.x + prev.width,
        `${viewportLabel}: header group ${i - 1} overlaps group ${i} (${prev.x + prev.width} > ${cur.x})`,
      ).toBeLessThanOrEqual(cur.x + 1);
    }

    // Check all visible child controls inside each group never overlap siblings or clip group bounds
    const visibleBoxes = cur.visibleChildren;
    for (let j = 0; j < visibleBoxes.length; j++) {
      const item = visibleBoxes[j]!;
      expect(
        item.x,
        `${viewportLabel}: TopBar item "${item.label}" clips left of group ${i} (${item.x} < ${cur.x})`,
      ).toBeGreaterThanOrEqual(cur.x - 1);
      expect(
        item.x + item.width,
        `${viewportLabel}: TopBar item "${item.label}" clips right of group ${i} (${item.x + item.width} > ${cur.x + cur.width})`,
      ).toBeLessThanOrEqual(cur.x + cur.width + 1);
      if (j > 0) {
        const prev = visibleBoxes[j - 1]!;
        expect(
          prev.x + prev.width,
          `${viewportLabel}: TopBar item "${prev.label}" overlaps "${item.label}"`,
        ).toBeLessThanOrEqual(item.x + 1);
      }
    }
  }
}

/**
 * Completes a SAFE 2-step click on HoldConfirmButton cleanly with ZERO arbitrary sleeps:
 * waits for the anti-bounce lock class to transition from `opacity-60` to `opacity-100`,
 * then fires the confirmation click and asserts the confirmation banner clears.
 */
export async function confirmSafeTwoStepClick(
  button: Locator,
  expectedConfirmPattern: RegExp,
): Promise<void> {
  await expect(button).toBeEnabled();
  await button.click();
  await expect(button).toContainText(expectedConfirmPattern);
  // Wait for useHoldAction's anti-bounce timer to unlock (`opacity-100` on countdown badge)
  await expect(button.locator('span.opacity-100')).toBeVisible();
  // Guard against sub-ms Date.now() vs setTimeout boundary AND fast row unmount (e.g. Flatten) without any sleep
  let clickedConfirm = false;
  await expect(async () => {
    if (clickedConfirm && (await button.count()) === 0) return;
    let text: string;
    try {
      text = (await button.textContent({ timeout: 1_000 })) ?? '';
    } catch (err) {
      if (clickedConfirm && (await button.count()) === 0) return;
      throw err;
    }
    if (expectedConfirmPattern.test(text)) {
      await button.click({ timeout: 1_000 });
      clickedConfirm = true;
    } else if (!clickedConfirm) {
      throw new Error(
        `Expected confirmation text ${expectedConfirmPattern} before confirm click, got "${text}"`,
      );
    }
    if ((await button.count()) === 0) return;
    let afterText: string;
    try {
      afterText = (await button.textContent({ timeout: 1_000 })) ?? '';
    } catch (err) {
      if ((await button.count()) === 0) return;
      throw err;
    }
    expect(afterText).not.toMatch(expectedConfirmPattern);
  }).toPass({ timeout: 5_000 });
}

export function isOrderSubmitUrl(url: string): boolean {
  const pathname = new URL(url).pathname;
  return pathname === '/api/v1/orders' || pathname === '/api/v1/orders/submit';
}

/**
 * Ensures the cockpit is switched from SIM · READ-ONLY to SIM · LIVE via the TopBar popover.
 */
export async function ensureLiveMode(page: Page): Promise<void> {
  const header = page.locator('header');
  const roBtn = header.getByRole('button', { name: /SIM · (RO|READ-ONLY)/i });
  if ((await roBtn.count()) > 0 && (await roBtn.first().isVisible())) {
    await roBtn.first().click();
    await header.getByRole('button', { name: /Enable LIVE Order Routing/i }).click();
    await header.getByRole('button', { name: /Confirm LIVE/i }).click();
  }
  await expect(header.getByRole('button', { name: /SIM · LIVE/i })).toBeVisible();
}
