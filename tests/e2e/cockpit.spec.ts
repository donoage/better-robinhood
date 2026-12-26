import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { FakeRobinhoodMcpServer } from '@better-robinhood/fake-mcp';
import {
  InMemoryTokenStore,
  createApp,
  type CockpitAppContext,
  type RequestLane,
} from '@better-robinhood/server';

if (!process.env.CI) {
  test.use({ channel: 'chrome' });
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = resolve(__dirname, '../../packages/web/dist');

let simServer: FakeRobinhoodMcpServer;
let bffCtx: CockpitAppContext;
let baseUrl: string;
let tempDir: string;

interface PageErrorCollector {
  consoleErrors: string[];
  pageErrors: string[];
  badResponses: string[];
  assertClean: () => void;
}

function attachCleanlinessListeners(page: Page): PageErrorCollector {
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
async function assertZeroTopBarOverlap(page: Page, viewportLabel: string): Promise<void> {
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
async function confirmSafeTwoStepClick(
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

function isOrderSubmitUrl(url: string): boolean {
  const pathname = new URL(url).pathname;
  return pathname === '/api/v1/orders' || pathname === '/api/v1/orders/submit';
}

test.describe('Better Robinhood E2E Suite', () => {
  test.beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'rh-e2e-'));
    const dbPath = join(tempDir, 'cockpit-e2e.sqlite');
    const devBypassToken = 'rh-e2e-sim-bypass-token';

    simServer = new FakeRobinhoodMcpServer({
      host: '127.0.0.1',
      port: 0,
      devBypassToken,
    });
    const simAddr = await simServer.start();

    const tokenStore = new InMemoryTokenStore({
      accessToken: devBypassToken,
      refreshToken: null,
      expiresAtMs: Date.now() + 86_400_000,
      clientId: 'e2e-sim-client',
      redirectUri: 'http://127.0.0.1:41973/oauth/callback',
      issuer: simAddr.baseUrl,
    });

    bffCtx = createApp({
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
    baseUrl = bound.url;
    await bffCtx.initializeConnection();
  });

  test.beforeEach(async () => {
    // Keep telemetry fresh across serial tests while background polling remains disabled
    await bffCtx.refreshAll(1 as RequestLane);
  });

  test.afterAll(async () => {
    if (bffCtx) await bffCtx.close();
    if (simServer) await simServer.stop();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test('1. Initial render at 1440×900 shows 5-zone TopBar, 3-column Desk (Left Rail + Hero Chart + Chain + Order Blade), and zero TopBar overlap at 1440×900 & 1280×800', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();
    await expect(header.getByText('NET LIQ')).toBeVisible();
    await expect(header.getByText('OPT BP')).toBeVisible();
    await expect(header.getByRole('button', { name: 'SAFE', exact: true })).toBeVisible();
    await expect(header.getByRole('button', { name: /CANCEL ALL/i })).toBeVisible();
    await expect(header.getByText(/SIM · (RO|READ-ONLY)/)).toBeVisible();

    // Column 1 (Left Rail): seeded long & short holdings + Portfolio Greeks Footer + Watchlist
    const holdings = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    await expect(holdings).toBeVisible();
    await expect(holdings.getByText('LONG 5x')).toBeVisible();
    await expect(holdings.getByText('SHORT -3x')).toBeVisible();
    await expect(holdings.getByText('LONG 4x')).toBeVisible();
    await expect(holdings.getByText('SHORT -2x')).toBeVisible();
    await expect(holdings.getByText('OPEN P&L')).toBeVisible();
    await expect(holdings.getByText('NET DELTA')).toBeVisible();
    await expect(holdings.getByText('THETA / DAY')).toBeVisible();
    // Working tab still contains multi-leg SPREAD working order
    await holdings.getByRole('tab', { name: /Working/i }).click();
    await expect(holdings.getByText('SPREAD', { exact: true })).toBeVisible();
    await holdings.getByRole('tab', { name: /Options/i }).click();

    // Column 2 (Center Stage): Hero Live Chart + Resizable Divider + Spacious Option Chain
    const heroChart = page.locator('section[aria-label="Hero Live Chart"]');
    await expect(heroChart).toBeVisible();
    await expect(heroChart.locator('canvas').first()).toBeVisible();
    await expect(page.getByRole('separator', { name: /Resize chart and holdings panel/i })).toBeVisible();

    const chain = page.locator('section[aria-label="Option Chain Ladder"]');
    await expect(chain).toBeVisible();
    await expect(chain.getByText('STRIKE', { exact: true })).toBeVisible();
    await expect(chain.getByText('BID', { exact: true }).first()).toBeVisible();
    await expect(chain.getByText('ASK', { exact: true }).first()).toBeVisible();
    await expect(chain.getByText('POP', { exact: true }).first()).toBeVisible();
    await expect(chain.getByTestId('call-pop-cell').first()).toContainText(/^\d{1,2}%$/);
    await expect(chain.getByTestId('put-pop-cell').first()).toContainText(/^\d{1,2}%$/);
    await expect(chain.locator('.atm-laser-bar')).toBeVisible();
    await expect(chain.getByText('ATM Spot')).toBeVisible();

    // Column 3 (Dedicated Right Order Blade): Interactive NBBO Rail + SVG Payoff Chart
    const blade = page.locator('section[aria-label="Order Execution Blade"]');
    await expect(blade).toBeVisible();
    await expect(blade.locator('svg[role="img"][aria-label*="Payoff profile"]')).toBeVisible();
    await expect(blade.getByText('NBBO Depth')).toBeVisible();
    await expect(blade.getByRole('button', { name: 'Snap to Bid' })).toBeVisible();
    await expect(blade.getByRole('button', { name: 'Snap to Mid' })).toBeVisible();
    await expect(blade.getByRole('button', { name: 'Snap to Ask' })).toBeVisible();

    // Zero TopBar overlap at 1440×900
    await assertZeroTopBarOverlap(page, '1440x900');

    // Zero TopBar overlap & zero clipping at 1280×800, 1600×900, and 1920×1080 (OPT BP stays visible >=1440px)
    await page.setViewportSize({ width: 1280, height: 800 });
    await assertZeroTopBarOverlap(page, '1280x800');
    await page.setViewportSize({ width: 1600, height: 900 });
    await assertZeroTopBarOverlap(page, '1600x900');
    await expect(header.getByText('OPT BP')).toBeVisible();
    await page.setViewportSize({ width: 1920, height: 1080 });
    await assertZeroTopBarOverlap(page, '1920x1080');
    await expect(header.getByText('OPT BP')).toBeVisible();

    clean.assertClean();
  });

  test('2. Switch SIM · READ-ONLY -> SIM · LIVE, execute SAFE 2-step BTO call order, verify toast & reload restores session with zero lockout', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();

    // Switch SIM · RO -> SIM · LIVE via Top Bar popover
    await header.getByRole('button', { name: /SIM · (RO|READ-ONLY)/i }).click();
    await header.getByRole('button', { name: /Enable LIVE Order Routing/i }).click();
    await header.getByRole('button', { name: /Confirm LIVE/i }).click();
    await expect(header.getByRole('button', { name: /SIM · LIVE/i })).toBeVisible();

    // Select an unheld Call Ask cell in the Straddle Ladder to load a marketable BTO order
    const chain = page.locator('section[aria-label="Option Chain Ladder"]');
    const blade = page.locator('section[aria-label="Order Execution Blade"]');
    const btoAskBtn = chain.locator('button[title="Load BTO (Buy to Open) @ ASK"]').first();
    await expect(btoAskBtn).toBeVisible();
    await btoAskBtn.click();

    // 0DTE orders do NOT require a blocking acknowledgment checkbox
    await expect(blade.getByLabel(/0DTE Contract/i)).toHaveCount(0);

    // Execute SAFE 2-step BTO submit (supports SMART default or LIMIT mode)
    const submitBtn = page.getByTestId('ticket-submit-btn');
    await expect(submitBtn).toContainText(/BUY 1×/i);
    const submitResponsePromise = page.waitForResponse(
      (res) => isOrderSubmitUrl(res.url()) && res.request().method() === 'POST',
    );
    await confirmSafeTwoStepClick(submitBtn, /CONFIRM (?:SMART |MKT )?BTO/);
    const submitResp = await submitResponsePromise;
    expect(submitResp.status()).toBe(201);

    // Toast confirms routed / filled order at top-right below TopBar, and new LONG 1x position settles in Holdings
    const toastStack = page.getByTestId('toast-stack');
    await expect(toastStack).toContainText(/Order Routed|Filled|BTO/i);
    const headerBox = await header.boundingBox();
    const toastBox = await toastStack.boundingBox();
    expect(headerBox).not.toBeNull();
    expect(toastBox).not.toBeNull();
    expect(toastBox?.y).toBeGreaterThanOrEqual(headerBox?.y + headerBox?.height);
    expect(toastBox?.y).toBeLessThan(200);
    expect(toastBox?.x + toastBox?.width).toBeGreaterThanOrEqual(1440 - 32);
    const holdings = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    await expect(holdings.getByText('LONG 1x')).toBeVisible();

    // Reload page and confirm zero session lockout and persisted SIM · LIVE state
    await page.reload();
    await expect(page.getByText('Local Session Required')).toHaveCount(0);
    await expect(header.getByText('MCP LIVE')).toBeVisible();
    await expect(header.getByRole('button', { name: /SIM · LIVE/i })).toBeVisible();
    await expect(holdings.getByText('LONG 1x')).toBeVisible();

    clean.assertClean();
  });

  test('3. Jump to NVDA via Command Palette, click Bid cell to switch Order Blade to STO with hazard indicators + payoff curve update and submit STO', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();
    await expect(header.getByRole('button', { name: /SIM · LIVE/i })).toBeVisible();

    // Open Command Palette and jump to NVDA so short call collateral sits well inside the 25% Net Liq cap
    await header.getByRole('button', { name: 'Open command palette' }).click();
    const palette = page.getByTestId('command-palette');
    await expect(palette).toBeVisible();
    await palette.locator('input').fill('NVDA');
    await palette.locator('input').press('Enter');
    await expect(palette).toHaveCount(0);

    const chain = page.locator('section[aria-label="Option Chain Ladder"]');
    const blade = page.locator('section[aria-label="Order Execution Blade"]');
    await expect(chain.locator('.atm-laser-bar')).toContainText('NVDA');

    // Capture payoff curve SVG path before switching to STO
    const payoffSvg = blade.locator('svg[role="img"][aria-label*="Payoff profile"]');
    await expect(payoffSvg).toBeVisible();
    const initialAria = await payoffSvg.getAttribute('aria-label');
    const initialPathD = await payoffSvg.locator('path[fill="none"]').first().getAttribute('d');

    // Click a Call Bid cell on an unheld NVDA strike -> loads STO @ BID
    const stoBidBtn = chain.locator('button[title="Load STO (Sell to Open SHORT) @ BID"]').first();
    await expect(stoBidBtn).toBeVisible();
    await stoBidBtn.click();

    // Verify orange/short STO hazard indicators & payoff curve update
    await expect(blade.locator('.hazard-banner-sto')).toBeVisible();
    await expect(payoffSvg).toHaveAttribute('aria-label', /Payoff profile for STO /);

    const updatedAria = await payoffSvg.getAttribute('aria-label');
    const updatedPathD = await payoffSvg.locator('path[fill="none"]').first().getAttribute('d');
    expect(updatedAria).not.toBe(initialAria);
    expect(updatedPathD).not.toBe(initialPathD);

    // 0DTE STO does NOT require a blocking acknowledgment checkbox
    await expect(blade.getByLabel(/0DTE Contract/i)).toHaveCount(0);

    // Submit STO order in SAFE 2-step mode
    const submitBtn = page.getByTestId('ticket-submit-btn');
    await expect(submitBtn).toContainText(/SHORT 1× NVDA/i);
    const submitResponsePromise = page.waitForResponse(
      (res) => isOrderSubmitUrl(res.url()) && res.request().method() === 'POST',
    );
    await confirmSafeTwoStepClick(submitBtn, /CONFIRM (?:SMART |MKT )?STO/);
    const submitResp = await submitResponsePromise;
    expect(submitResp.status()).toBe(201);

    // Verify new SHORT -1x NVDA position appears in Left Rail Holdings
    const holdings = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    await expect(holdings.getByText('SHORT -1x')).toBeVisible();

    clean.assertClean();
  });

  test('4. Switch to ARMED (1-Click) via Top Bar popover and instant-exit [Cover 1] reduces short position qty immediately', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();

    // Switch SAFE -> ARMED · 1-Click Direct via Top Bar split-pill caret popover
    await header.getByRole('button', { name: 'Configure execution safety mode' }).click();
    await header.getByRole('button', { name: /ARMED · 1-Click Direct/i }).click();
    await expect(header.getByRole('button', { name: /1-CLICK/i })).toBeVisible();

    const holdings = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    // Set Exit Peg to MKT (instant market cover) so BTC executes immediately on the fake broker!
    await holdings.getByRole('button', { name: 'MKT', exact: true }).click();

    // Locate the SHORT -3x NVDA 140P row specifically
    const nvdaShortRow = holdings
      .locator('div')
      .filter({ hasText: 'SHORT -3x' })
      .filter({ hasText: 'NVDA' })
      .filter({ has: page.getByRole('button', { name: /(?:MKT|Cover) 1/i }) })
      .last();
    await expect(nvdaShortRow).toBeVisible();

    const submitRespPromise = page.waitForResponse(
      (res) => isOrderSubmitUrl(res.url()) && res.request().method() === 'POST',
    );
    // Single-click instant market exit (no 2nd confirm needed in ARMED 1-Click!)
    await nvdaShortRow.getByRole('button', { name: /(?:MKT|Cover) 1/i }).first().click();
    const submitResp = await submitRespPromise;
    expect(submitResp.status(), `Cover 1 failed: ${await submitResp.text()}`).toBe(201);

    // SHORT -3x immediately drops to 0 occurrences as NVDA 140P updates to SHORT -2x
    await expect(holdings.getByText('SHORT -3x')).toHaveCount(0);
    await expect(
      holdings
        .locator('div')
        .filter({ hasText: 'SHORT -2x' })
        .filter({ hasText: 'NVDA' })
        .first(),
    ).toBeVisible();

    clean.assertClean();
  });

  test('5. Hit CANCEL ALL (1-click) drops working order count to 0', async ({ page }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();

    const cancelAllBtn = header.getByRole('button', { name: /CANCEL ALL/i });
    await expect(cancelAllBtn).toContainText('3');

    const cancelAllRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/orders/cancel-all') && res.request().method() === 'POST',
    );
    await cancelAllBtn.click();
    const resp = await cancelAllRespPromise;
    expect(resp.status()).toBe(200);

    // Working order count in Top Bar and Holdings Working tab drops to 0
    await expect(cancelAllBtn).toContainText('0');
    const holdings = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    await expect(holdings.getByRole('tab', { name: /Working\s*0/i })).toBeVisible();

    clean.assertClean();
  });

  test('6. Open Risk Settings popover (ACCOUNT_PCT vs FIXED) and Audit Ledger drawer showing recorded order events', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();

    // Open unified Status & Tools popover -> Risk Settings popover
    await header.getByTestId('status-tools-btn').click();
    await header.getByRole('button', { name: 'Risk settings' }).click();
    await expect(page.getByText('Risk Caps & Execution Policy')).toBeVisible();
    await expect(page.getByText('Effective Order Cap')).toBeVisible();
    await expect(page.getByText('Max % of Net Liq')).toBeVisible();

    // Toggle ACCOUNT_PCT -> FIXED and verify fixed inputs render
    await page.getByRole('button', { name: /Fixed \$ \/ Contracts/i }).click();
    await expect(page.getByText('Max Notional / Order ($)')).toBeVisible();

    // Toggle back to ACCOUNT_PCT and save policy
    await page.getByRole('button', { name: /Account % Auto-Scale/i }).click();
    await expect(page.getByText('Max % of Opt BP')).toBeVisible();
    const policyRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/policy') && res.request().method() === 'PATCH',
    );
    await page.getByRole('button', { name: /Save Policy/i }).click();
    expect((await policyRespPromise).status()).toBe(200);
    await expect(page.getByText('Risk Caps & Execution Policy')).toHaveCount(0);

    // Open unified Status & Tools popover -> Audit Ledger drawer and verify recorded order events appear
    const auditRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/audit') && res.request().method() === 'GET',
    );
    await header.getByTestId('status-tools-btn').click();
    await header.getByRole('button', { name: 'Audit log' }).click();
    expect((await auditRespPromise).status()).toBe(200);

    const drawer = page.locator('aside');
    await expect(drawer.getByText('Execution Audit Ledger')).toBeVisible();
    await expect(drawer.getByText(/ORDER_CANCEL_ALL/).first()).toBeVisible();
    await expect(drawer.getByText(/ORDER_CANCEL_REQUESTED/).first()).toBeVisible();
    await expect(drawer.getByText(/RISK_POLICY_UPDATED/).first()).toBeVisible();

    await drawer.getByRole('button', { name: 'Close audit drawer' }).click();
    await expect(drawer).toHaveCount(0);

    clean.assertClean();
  });

  test('7. Compact <1100px viewport (900×800) switches cleanly between Holdings, Chart & Chain, and Order Blade tabs', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 900, height: 800 });
    await page.goto(baseUrl);

    await expect(page.locator('header').getByText('MCP LIVE')).toBeVisible();

    const holdingsSection = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    const chainSection = page.locator('section[aria-label="Option Chain Ladder"]');
    const bladeSection = page.locator('section[aria-label="Order Execution Blade"]');
    const holdingsTabBtn = page.getByRole('button', { name: /Chart & Holdings \(/i });
    const chainTabBtn = page.getByRole('button', { name: /^Chain \(/i });
    const orderTabBtn = page.getByRole('button', { name: 'Order Blade', exact: true });

    // Compact 3-tab switcher is visible; Holdings tab active by default
    await expect(holdingsTabBtn).toBeVisible();
    await expect(chainTabBtn).toBeVisible();
    await expect(orderTabBtn).toBeVisible();
    await expect(holdingsSection).toBeVisible();
    await expect(chainSection).toBeHidden();
    await expect(bladeSection).toBeHidden();

    // Switch to Chart & Chain tab
    await chainTabBtn.click();
    await expect(chainSection).toBeVisible();
    await expect(holdingsSection).toBeHidden();
    await expect(chainSection.locator('.atm-laser-bar')).toBeVisible();

    // Switch to Order Blade tab
    await orderTabBtn.click();
    await expect(bladeSection).toBeVisible();
    await expect(chainSection).toBeHidden();
    await expect(page.getByTestId('ticket-submit-btn')).toBeVisible();

    // Switch back to Holdings tab
    await holdingsTabBtn.click();
    await expect(holdingsSection).toBeVisible();
    await expect(bladeSection).toBeHidden();

    clean.assertClean();
  });

  test('8. Arm and cancel an Underlying Price OCO Bracket trigger on a held option position', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();

    const holdings = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    const spyTriggerBtn = holdings.getByRole('button', { name: 'Set underlying price trigger for SPY' }).first();
    await expect(spyTriggerBtn).toBeVisible();
    await spyTriggerBtn.click();

    // Trigger popover dialog opens with OCO Bracket preset offsets
    const dialog = page.getByRole('dialog', { name: /Underlying price triggers for SPY/i });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '+1%' }).first().click();
    await dialog.getByRole('button', { name: '-1%' }).first().click();

    const createRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/triggers') && res.request().method() === 'POST',
    );
    await dialog.getByRole('button', { name: /Arm OCO Bracket/i }).click();
    expect((await createRespPromise).status()).toBe(201);

    // Popover auto-closes on arm; confirm armed count badge in TopBar + pinned trigger sub-rows under SPY
    await expect(dialog).toHaveCount(0);
    await expect(header.getByText('TRIG').locator('..')).toContainText('2');
    await expect(holdings.getByText(/OCO/i).first()).toBeVisible();

    // Disarm one trigger via pinned ✕ button
    const cancelTrigResp = page.waitForResponse(
      (res) => res.url().includes('/api/v1/triggers/') && res.request().method() === 'DELETE',
    );
    await holdings.locator('button[title*="Cancel trigger"]').first().click();
    expect((await cancelTrigResp).status()).toBe(200);

    clean.assertClean();
  });

  test('9. Desk Hero Live Chart, batched candles API, 1σ Expected Move, Curve/Heat toggle, and Charts/Chain tabs removed', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    const deskCandlesPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/charts/candles') && res.request().method() === 'GET',
    );
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();
    expect((await deskCandlesPromise).status()).toBe(200);

    // Only Desk and ToS Grid tabs exist (Charts & Chain tabs removed per owner request)
    await expect(page.getByTestId('workspace-btn-desk')).toBeVisible();
    await expect(page.getByTestId('workspace-btn-tos')).toBeVisible();
    await expect(page.getByTestId('workspace-btn-charts')).toHaveCount(0);
    await expect(page.getByTestId('workspace-btn-chain')).toHaveCount(0);

    // Default Desk view renders Hero Live Chart + Option Chain + Order Execution Blade
    const heroChart = page.locator('section[aria-label="Hero Live Chart"]');
    const chain = page.locator('section[aria-label="Option Chain Ladder"]');
    const blade = page.locator('section[aria-label="Order Execution Blade"]');
    await expect(heroChart.locator('canvas').first()).toBeVisible();
    await expect(chain.getByText(/1σ\s*(?:EM|±\$)/i)).toBeVisible();

    // Verify Interactive Bid-Mid-Ask Rail snapping + OptionStrat Curve | Heat toggle in Order Blade
    await blade.getByRole('button', { name: 'Snap to Bid' }).click();
    await blade.getByRole('button', { name: 'Heat', exact: true }).click();
    await expect(blade.getByText('Exp', { exact: true }).first()).toBeVisible();
    await blade.getByRole('button', { name: 'Curve', exact: true }).click();
    await expect(blade.locator('svg[role="img"][aria-label*="Payoff profile"]')).toBeVisible();

    // Verify normalized timeframes (30s, 1m, 5m, 15m, 30m, 1h, 4h, 1d, 1w) are ALL directly available on Desk
    const deskTfGroup = heroChart.getByRole('group', { name: 'Chart timeframe' });
    for (const label of ['30s', '1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w']) {
      await expect(deskTfGroup.getByRole('button', { name: label, exact: true })).toBeVisible();
    }

    // Switch Desk hero chart timeframe to 15m -> fetches 15minute interval cleanly
    const tf15RespPromise = page.waitForResponse(
      (res) =>
        res.url().includes('/api/v1/charts/candles') &&
        res.url().includes('interval=15minute') &&
        res.request().method() === 'GET',
    );
    await deskTfGroup.getByRole('button', { name: '15m', exact: true }).click();
    expect((await tf15RespPromise).status()).toBe(200);

    // Number keys 1..9 switch active chart timeframe (NOT watchlist ticker!)
    const activeSymBeforeKeys = (await chain.locator('.atm-laser-bar').textContent()) ?? '';
    const tf30sRespPromise = page.waitForResponse(
      (res) =>
        res.url().includes('/api/v1/charts/candles') &&
        res.url().includes('interval=30second') &&
        res.request().method() === 'GET',
    );
    await page.keyboard.press('1');
    expect((await tf30sRespPromise).status()).toBe(200);
    await expect(deskTfGroup.getByRole('button', { name: '30s', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const tf1wRespPromise = page.waitForResponse(
      (res) =>
        res.url().includes('/api/v1/charts/candles') &&
        res.url().includes('interval=week') &&
        res.request().method() === 'GET',
    );
    await page.keyboard.press('9');
    expect((await tf1wRespPromise).status()).toBe(200);
    await expect(deskTfGroup.getByRole('button', { name: '1w', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.keyboard.press('3');
    await expect(deskTfGroup.getByRole('button', { name: '5m', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // Active chain symbol stayed unchanged (number keys did NOT switch watchlist tickers!)
    await expect(chain.locator('.atm-laser-bar')).toHaveText(activeSymBeforeKeys);

    // Verify two-finger horizontal wheel pan + vertical zoom + drag-pan + Fit on Hero Live Chart
    const firstCanvas = heroChart.locator('canvas').first();
    const box = await firstCanvas.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box?.x + box?.width * 0.5, box?.y + box?.height * 0.5);
    await page.mouse.wheel(180, 0);
    await page.mouse.wheel(-120, 0);
    await page.mouse.wheel(0, -180);
    await page.mouse.down();
    await page.mouse.move(box?.x + box?.width * 0.72, box?.y + box?.height * 0.5, { steps: 4 });
    await page.mouse.up();
    await heroChart.getByRole('button', { name: 'Fit', exact: true }).click();
    await assertZeroTopBarOverlap(page, 'desk-chart-1440x900');

    clean.assertClean();
  });

  test('10. Left-pane descending Option Chain (Δ + Γ, zero overflow), Watchlist click syncs Chart + Chain, Per-Strike Flatten & Flatten All execute end-to-end', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();
    await expect(header.getByRole('button', { name: /SIM · LIVE/i })).toBeVisible();

    // Ensure Desk view is active
    await page.getByTestId('workspace-btn-desk').click();
    const chain = page.locator('section[aria-label="Option Chain Ladder"]');
    const heroChart = page.locator('section[aria-label="Hero Live Chart"]');
    const holdings = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    await expect(chain).toBeVisible();
    await expect(heroChart).toBeVisible();
    await expect(holdings).toBeVisible();

    // 1. Verify Option Chain sits in the left pane with Δ + Γ headers, strictly descending strikes, and zero horizontal overflow
    const chainBox = await chain.boundingBox();
    const heroBox = await heroChart.boundingBox();
    expect(chainBox).not.toBeNull();
    expect(heroBox).not.toBeNull();
    expect(chainBox?.x).toBeLessThan(heroBox?.x);

    await expect(chain.getByText('Γ', { exact: true }).first()).toBeVisible();
    await expect(chain.getByText('Δ', { exact: true }).first()).toBeVisible();

    const strikeValues = await chain.locator('[data-strike-subcents]').evaluateAll((els) =>
      els
        .map((el) => Number(el.getAttribute('data-strike-subcents')))
        .filter((n) => Number.isFinite(n) && n > 0),
    );
    if (strikeValues.length >= 2) {
      for (let i = 1; i < strikeValues.length; i++) {
        expect(strikeValues[i - 1]!).toBeGreaterThan(strikeValues[i]!);
      }
    } else {
      // Fallback: parse visible $strike center labels and confirm descending order
      const parsedStrikes = await chain
        .locator('span')
        .filter({ hasText: /^\$\d+(?:\.\d+)?$/ })
        .evaluateAll((els) =>
          els.map((el) => Number((el.textContent ?? '').replace('$', ''))).filter((n) => Number.isFinite(n) && n > 0),
        );
      expect(parsedStrikes.length).toBeGreaterThanOrEqual(4);
      for (let i = 1; i < parsedStrikes.length; i++) {
        expect(parsedStrikes[i - 1]!).toBeGreaterThan(parsedStrikes[i]!);
      }
    }

    const overflow = await chain.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(2);

    // 2. Watchlist Remove (× IWM), Add (+ IWM), Company Logo rendering, Sort-by-Name (A-Z), AND clicking QQQ syncs Chart + Chain
    const iwmBtn = holdings.getByTitle('Switch chart & option chain to IWM');
    await expect(iwmBtn).toBeVisible();
    const removeWlPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/watchlist/symbols/IWM') && res.request().method() === 'DELETE',
    );
    await holdings.getByTestId('watchlist-remove-IWM').click();
    expect((await removeWlPromise).status()).toBe(200);
    await expect(iwmBtn).toHaveCount(0);

    await holdings.getByTestId('watchlist-add-toggle-btn').click();
    const wlInput = holdings.getByTestId('watchlist-add-input');
    await expect(wlInput).toBeVisible();
    const addWlPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/watchlist/symbols') && res.request().method() === 'POST',
    );
    await wlInput.fill('IWM');
    await holdings.getByTestId('watchlist-add-submit-btn').click();
    expect((await addWlPromise).status()).toBe(200);
    await expect(iwmBtn).toBeVisible();
    await expect(iwmBtn.locator('[data-ticker-logo="IWM"]')).toBeVisible();

    // Verify stale [1]..[6] watchlist hotkey badges are removed & live 1-Day % change pills render
    await expect(holdings.locator('[data-testid^="watchlist-hotkey-"]')).toHaveCount(0);
    await expect(holdings.getByTestId('watchlist-chg-SPY')).toBeVisible();

    // Sort watchlist A-Z and verify AAPL precedes SPY, then cycle through Z-A and % Chg Gainers/Losers
    await holdings.getByTestId('watchlist-sort-btn').click();
    await expect(holdings.getByTestId('watchlist-sort-btn')).toContainText('A–Z');
    const sortedSyms = await holdings
      .locator('button[title^="Switch chart & option chain to "]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('title')?.replace('Switch chart & option chain to ', '')));
    expect(sortedSyms.indexOf('AAPL')).toBeLessThan(sortedSyms.indexOf('SPY'));

    await holdings.getByTestId('watchlist-sort-btn').click();
    await expect(holdings.getByTestId('watchlist-sort-btn')).toContainText('Z–A');
    await holdings.getByTestId('watchlist-sort-btn').click();
    await expect(holdings.getByTestId('watchlist-sort-btn')).toContainText('% ↓');
    await holdings.getByTestId('watchlist-sort-btn').click();
    await expect(holdings.getByTestId('watchlist-sort-btn')).toContainText('% ↑');
    await holdings.getByTestId('watchlist-sort-btn').click();
    await expect(holdings.getByTestId('watchlist-sort-btn')).toContainText('Sort');

    const qqqChainSelectPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/chain/select') && res.request().method() === 'POST',
    );
    const qqqWatchlistBtn = holdings.getByTitle('Switch chart & option chain to QQQ');
    await expect(qqqWatchlistBtn).toBeVisible();
    await expect(qqqWatchlistBtn.locator('[data-ticker-logo="QQQ"]')).toBeVisible();
    await qqqWatchlistBtn.click();
    expect((await qqqChainSelectPromise).status()).toBe(200);
    await expect(chain.locator('.atm-laser-bar')).toContainText('QQQ');
    await expect(heroChart).toContainText('QQQ');

    // 2a. Clicking into a different chart tile in 4-chart Desk mode switches the Option Chain without swapping tiles,
    //     and changing ticker via Watchlist replaces THAT active chart slot (keeping SPY in slot 0!)
    await heroChart.getByRole('button', { name: '4', exact: true }).click();
    const nvdaTile = heroChart.getByTestId('chart-tile-NVDA');
    await expect(nvdaTile).toBeVisible();
    const nvdaChainSelectPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/chain/select') && res.request().method() === 'POST',
    );
    await nvdaTile.click({ position: { x: 80, y: 80 } });
    expect((await nvdaChainSelectPromise).status()).toBe(200);
    await expect(chain.locator('.atm-laser-bar')).toContainText('NVDA');
    // Now click IWM (not in 4-chart grid) -> replaces active NVDA slot, leaving SPY/QQQ/TSLA untouched!
    const iwmSelectPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/chain/select') && res.request().method() === 'POST',
    );
    await iwmBtn.click();
    expect((await iwmSelectPromise).status()).toBe(200);
    await expect(heroChart.getByTestId('chart-tile-IWM')).toBeVisible();
    await expect(heroChart.getByTestId('chart-tile-QQQ')).toBeVisible();
    await expect(heroChart.getByTestId('chart-tile-NVDA')).toHaveCount(0);
    // Click back into QQQ chart tile to switch Option Chain back to QQQ for per-strike flatten test
    const backToQqqPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/chain/select') && res.request().method() === 'POST',
    );
    await heroChart.getByTestId('chart-tile-QQQ').click({ position: { x: 80, y: 80 } });
    expect((await backToQqqPromise).status()).toBe(200);
    await expect(chain.locator('.atm-laser-bar')).toContainText('QQQ');
    await heroChart.getByRole('button', { name: '1', exact: true }).click();

    // 2b. Click the expiration pill marked with an open QQQ position (verifies date-filter switching too)
    const heldExpBtn = chain.getByRole('button', { name: /Open position in this expiration/i }).first();
    await expect(heldExpBtn).toBeVisible();
    const expSwitchPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/chain/select') && res.request().method() === 'POST',
    );
    await heldExpBtn.click();
    expect((await expSwitchPromise).status()).toBe(200);

    // 3. Arm 1-Click mode (no 10-min countdown!) & test TOS Active Trader Price Ladder + Trailing Stop
    await header.getByRole('button', { name: 'Configure execution safety mode' }).click();
    await header.getByRole('button', { name: /ARMED · 1-Click Direct/i }).click();
    const oneClickBtn = header.getByRole('button', { name: /1-CLICK/i });
    await expect(oneClickBtn).toBeVisible();
    await expect(oneClickBtn).not.toContainText(/09:|10:/);

    // Verify LONG 4x QQQ 520P row renders Sell 1 alongside Sell 2 and Sell 4 under BID peg, and 1-click Sell 1 fills immediately to LONG 3x without duplicate Sell 1
    await holdings
      .getByRole('group', { name: 'Quick order type' })
      .getByRole('button', { name: 'BID', exact: true })
      .click();
    const qqqRow = holdings
      .locator('[data-testid^="holdings-option-row-"]')
      .filter({ hasText: '520P' })
      .filter({ hasText: 'LONG 4x' })
      .first();
    await expect(qqqRow).toBeVisible();
    await expect(qqqRow.getByRole('button', { name: 'Sell 1', exact: true })).toHaveCount(1);
    await expect(qqqRow.getByRole('button', { name: 'Sell 2', exact: true })).toHaveCount(1);
    await expect(qqqRow.getByRole('button', { name: 'Sell 4', exact: true })).toHaveCount(1);
    const sell1RespPromise = page.waitForResponse(
      (res) => isOrderSubmitUrl(res.url()) && res.request().method() === 'POST',
    );
    await qqqRow.getByRole('button', { name: 'Sell 1', exact: true }).click();
    expect([200, 201]).toContain((await sell1RespPromise).status());
    const qqqRow3x = holdings
      .locator('[data-testid^="holdings-option-row-"]')
      .filter({ hasText: '520P' })
      .filter({ hasText: 'LONG 3x' })
      .first();
    await expect(qqqRow3x).toBeVisible({ timeout: 10_000 });
    await expect(qqqRow3x.getByRole('button', { name: 'Sell 1', exact: true })).toHaveCount(1);
    await expect(qqqRow3x.getByRole('button', { name: 'Sell 3', exact: true })).toHaveCount(1);
    await expect(qqqRow3x.getByRole('button', { name: 'Sell 2', exact: true })).toHaveCount(0);

    // Load held QQQ 520P into the Order Blade -> verify qty defaults to 1 (not 3!) -> switch Left Pane to TOS Ladder -> arm Trailing Stop (1-click, no confirm!)
    await holdings.locator('span').filter({ hasText: /^520P$/ }).first().click();
    const bladeQtyInput = page.locator('section[aria-label="Order Execution Blade"] input[aria-label="Order quantity"]');
    if (await bladeQtyInput.isVisible()) {
      await expect(bladeQtyInput).toHaveValue('1');
    }
    await page.getByTestId('left-pane-ladder').click();
    const ladderSection = page.locator('section[aria-label="Active Trader Price Ladder"]');
    await expect(ladderSection).toBeVisible();
    // Single-line compact price/P&L rows across ALL rows (incl. Mark/Bid/Ask/AVG) with zero overflow & aligned header
    const ladderRows = ladderSection.locator('[data-ladder-price]');
    await expect(ladderRows.first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const ladderLayout = await ladderSection.evaluate((sec) => {
      const headerPrice = sec.querySelector<HTMLElement>('[data-ladder-header-price]');
      const headerRect = headerPrice?.getBoundingClientRect() ?? null;
      const rows = Array.from(sec.querySelectorAll<HTMLElement>('[data-ladder-price]'));
      let maxRowHeight = 0;
      let overflowCells = 0;
      let badSingleLine = 0;
      let splitRowsChecked = 0;
      let headerMismatch = 0;

      for (const r of rows) {
        maxRowHeight = Math.max(maxRowHeight, r.getBoundingClientRect().height);
        const cell = r.querySelector<HTMLElement>('[data-ladder-price-cell]');
        const priceEl = r.querySelector<HTMLElement>('[data-ladder-price-val]');
        const pnlEl = r.querySelector<HTMLElement>('[data-ladder-pnl-val]');
        if (!cell || !priceEl) {
          overflowCells += 1;
          continue;
        }
        const cellRect = cell.getBoundingClientRect();
        if (headerRect && (Math.abs(headerRect.left - cellRect.left) > 1.5 || Math.abs(headerRect.right - cellRect.right) > 1.5)) {
          headerMismatch += 1;
        }
        const priceRect = priceEl.getBoundingClientRect();
        if (pnlEl) {
          splitRowsChecked += 1;
          const pnlRect = pnlEl.getBoundingClientRect();
          // Must sit strictly side-by-side on one horizontal line inside cell bounds
          const sameLine = Math.abs(priceRect.top + priceRect.height / 2 - (pnlRect.top + pnlRect.height / 2)) <= 2.5;
          const noOverlap = priceRect.right <= pnlRect.left - 1;
          if (!sameLine || !noOverlap) badSingleLine += 1;
          if (priceRect.left < cellRect.left + 1 || pnlRect.right > cellRect.right - 1) {
            overflowCells += 1;
          }
        } else if (priceRect.left < cellRect.left + 1 || priceRect.right > cellRect.right - 1) {
          overflowCells += 1;
        }
      }
      return {
        headerFound: Boolean(headerRect),
        rowCount: rows.length,
        maxRowHeight,
        overflowCells,
        badSingleLine,
        splitRowsChecked,
        headerMismatch,
      };
    });
    expect(ladderLayout.headerFound).toBe(true);
    expect(ladderLayout.rowCount).toBeGreaterThanOrEqual(100);
    expect(ladderLayout.maxRowHeight).toBeLessThanOrEqual(24);
    expect(ladderLayout.overflowCells).toBe(0);
    expect(ladderLayout.badSingleLine).toBe(0);
    expect(ladderLayout.splitRowsChecked).toBe(ladderLayout.rowCount);
    expect(ladderLayout.headerMismatch).toBe(0);
    // QuickTicket Order Blade remains visible on the right alongside Left-Pane TOS Ladder!
    await expect(page.locator('section[aria-label="Order Execution Blade"]')).toBeVisible();
    await ladderSection.getByRole('button', { name: 'TRAIL', exact: true }).click();
    const armTrailPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/triggers') && res.request().method() === 'POST',
    );
    await ladderSection.getByRole('button', { name: /Arm Trail/i }).click();
    expect((await armTrailPromise).status()).toBe(201);
    await expect(ladderSection.getByText(/TRL/i).first()).toBeVisible();
    // Switch left pane cleanly back to Option Chain view
    await ladderSection.getByTestId('left-pane-chain').click();
    await expect(chain).toBeVisible();

    // 3b. Execute Per-Strike Flatten directly on a held QQQ strike row

    const perStrikeBtn = chain.locator('[data-testid^="strike-flatten-"]').first();
    await expect(perStrikeBtn).toBeVisible();
    const perStrikeTestId = await perStrikeBtn.getAttribute('data-testid');
    expect(perStrikeTestId).toBeTruthy();

    const singleFlattenRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/orders/flatten') && res.request().method() === 'POST',
    );
    // Per-strike Flatten now requires a mandatory 220ms hold even in ARMED_ONE_CLICK mode
    const perStrikeBox = await perStrikeBtn.boundingBox();
    expect(perStrikeBox).not.toBeNull();
    await page.mouse.move(perStrikeBox!.x + perStrikeBox!.width / 2, perStrikeBox!.y + perStrikeBox!.height / 2);
    await page.mouse.down();
    const singleFlattenResp = await singleFlattenRespPromise;
    await page.mouse.up();
    expect(singleFlattenResp.status()).toBe(200);
    const singleFlattenJson = (await singleFlattenResp.json()) as { ok: boolean; qtyClosed: number };
    expect(singleFlattenJson.ok).toBe(true);
    expect(singleFlattenJson.qtyClosed).toBeGreaterThan(0);

    // That specific strike's flatten button disappears as its qty drops to 0
    await expect(chain.getByTestId(perStrikeTestId!)).toHaveCount(0);

    // 4. Execute Flatten All (300ms mandatory hold) from ChainPanel header -> opens warning confirmation modal listing ALL options & stocks
    const chainFlatAllBtn = page.getByTestId('chain-flatten-all-btn');
    await expect(chainFlatAllBtn).toBeVisible();
    const flatAllBox = await chainFlatAllBtn.boundingBox();
    expect(flatAllBox).not.toBeNull();

    const flattenResponses: Array<{ status: number; ok: boolean; kind: 'option' | 'equity' }> = [];
    const onResp = async (res: import('@playwright/test').Response) => {
      if (
        (res.url().includes('/api/v1/orders/flatten') ||
          res.url().includes('/api/v1/equity-orders/flatten')) &&
        res.request().method() === 'POST'
      ) {
        try {
          const j = (await res.json()) as { ok?: boolean };
          flattenResponses.push({
            status: res.status(),
            ok: Boolean(j.ok),
            kind: res.url().includes('/equity-orders/') ? 'equity' : 'option',
          });
        } catch {
          flattenResponses.push({
            status: res.status(),
            ok: false,
            kind: res.url().includes('/equity-orders/') ? 'equity' : 'option',
          });
        }
      }
    };
    page.on('response', onResp);
    try {
      await page.mouse.move(flatAllBox?.x + flatAllBox?.width / 2, flatAllBox?.y + flatAllBox?.height / 2);
      await page.mouse.down();
      const flattenModal = page.getByTestId('flatten-all-modal');
      await expect(flattenModal).toBeVisible({ timeout: 5_000 });
      await page.mouse.up();

      // Modal lists BOTH options and stocks before confirming
      await expect(flattenModal.getByText(/Flatten ALL Options & Stocks/i)).toBeVisible();
      await expect(flattenModal.getByText(/Stocks \/ ETFs/i)).toBeVisible();

      const firstFlattenPromise = page.waitForResponse(
        (res) => res.url().includes('/api/v1/orders/flatten') && res.request().method() === 'POST',
      );
      const firstEquityFlattenPromise = page.waitForResponse(
        (res) => res.url().includes('/api/v1/equity-orders/flatten') && res.request().method() === 'POST',
      );
      await page.getByTestId('confirm-flatten-all-btn').click();
      const [firstResp, firstEqResp] = await Promise.all([
        firstFlattenPromise,
        firstEquityFlattenPromise,
      ]);
      expect(firstResp.status()).toBe(200);
      expect(firstEqResp.status()).toBe(200);

      // Wait until ALL options AND ALL equities are flat (0 remaining)
      await expect(chainFlatAllBtn).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByTestId('holdings-header-flatten-all-btn')).toHaveCount(0);
      const holdingsPane = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
      await expect(holdingsPane.getByRole('tab', { name: /Equities\s*0/i })).toBeVisible({ timeout: 10_000 });
    } finally {
      page.off('response', onResp);
    }

    expect(flattenResponses.filter((r) => r.kind === 'option').length).toBeGreaterThanOrEqual(2);
    expect(flattenResponses.filter((r) => r.kind === 'equity').length).toBeGreaterThanOrEqual(1);
    expect(flattenResponses.every((r) => r.status === 200 && r.ok)).toBe(true);

    clean.assertClean();
  });

  test('11. ToS Grid 2/4/6 paired [Chart | Active Trader] pods (Alt+2), L2 Book tab, Dark/Paper toggle, draggable pod/col/row/rail resizers + reset, and zero overflow across 1440/1280/900px', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();

    const shotDir = process.env.TOS_SCREENSHOT_DIR;
    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/desk-dark-1440x900.png` });
    }

    // Switch to ToS Grid tab via TopBar button
    const tosBtn = page.getByTestId('workspace-btn-tos');
    await expect(tosBtn).toBeVisible();
    const candlesPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/charts/candles') && res.request().method() === 'GET',
    );
    const l2Promise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/market/l2') && res.request().method() === 'GET',
    );

    await tosBtn.click();
    await expect(tosBtn).toHaveAttribute('aria-pressed', 'true');

    const tosWorkspace = page.getByTestId('tos-workspace');
    await expect(tosWorkspace).toBeVisible();

    expect((await candlesPromise).status()).toBe(200);
    expect((await l2Promise).status()).toBe(200);

    // Default 4-pod layout renders 4 paired [Chart | Active Trader] pods (each with live canvas + DOM ladder)
    await expect(page.getByTestId('tos-layout-4')).toHaveAttribute('aria-pressed', 'true');
    for (let i = 0; i < 4; i++) {
      const pod = page.getByTestId(`tos-pod-${i}`);
      await expect(pod).toBeVisible();
      await expect(page.getByTestId(`tos-pod-chart-${i}`).locator('canvas').first()).toBeVisible();
      await expect(page.getByTestId(`tos-at-cell-pod-${i}`)).toBeVisible();
      await expect(page.getByTestId(`tos-pod-split-${i}`)).toBeVisible();
    }
    await expect(page.getByTestId('tos-pod-4')).toHaveCount(0);

    // Verify zero horizontal overflow and zero TopBar overlap at 1440×900
    await assertZeroTopBarOverlap(page, 'tos-1440x900');
    const overflow1440 = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow1440).toBeLessThanOrEqual(2);

    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/tos-dark-1440x900.png` });
    }

    // Verify OpenMarket Dark <-> Warm Paper theme toggle works cleanly without errors
    const themeBtn = page.getByTestId('theme-toggle-btn');
    await expect(themeBtn).toBeVisible();
    await themeBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper');
    await page.evaluate(() => {
      for (const anim of document.getAnimations()) {
        if (anim instanceof CSSTransition) {
          anim.finish();
        }
      }
    });
    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/tos-paper-1440x900.png` });
    }
    await themeBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // Switch pod counts: 1 pod (full-size 1x1) -> 6 pods -> 2 pods -> back to 4 pods
    await page.getByTestId('tos-layout-1').click();
    await expect(page.getByTestId('tos-layout-1')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('tos-pod-0')).toBeVisible();
    await expect(page.getByTestId('tos-pod-1')).toHaveCount(0);
    await expect(page.getByTestId('tos-col-resize-0')).toHaveCount(0);
    await expect(page.getByTestId('tos-pod-split-0')).toBeVisible();
    const gridBox1 = await page.getByTestId('tos-flexible-grid').boundingBox();
    const pod0OneBox = await page.getByTestId('tos-pod-0').boundingBox();
    expect(gridBox1 && pod0OneBox).toBeTruthy();
    expect(Math.abs((pod0OneBox?.width ?? 0) - (gridBox1?.width ?? 0))).toBeLessThanOrEqual(4);
    expect(Math.abs((pod0OneBox?.height ?? 0) - (gridBox1?.height ?? 0))).toBeLessThanOrEqual(4);

    // Verify normalized inline timeframe pills (30s, 1m, 5m, 1h, 4h, 1d, 1w) & number-key timeframe hotkeys on ToS Grid
    const pod0TfGroup = page.getByTestId('tos-pod-chart-0').getByRole('group', { name: 'Chart timeframe' });
    for (const label of ['30s', '1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w']) {
      await expect(pod0TfGroup.getByRole('button', { name: label, exact: true })).toBeVisible();
    }
    const tos30sRespPromise = page.waitForResponse(
      (res) =>
        res.url().includes('/api/v1/charts/candles') &&
        res.url().includes('interval=30second') &&
        res.request().method() === 'GET',
    );
    await page.keyboard.press('1');
    expect((await tos30sRespPromise).status()).toBe(200);
    await expect(pod0TfGroup.getByRole('button', { name: '30s', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.keyboard.press('8');
    await expect(pod0TfGroup.getByRole('button', { name: '1d', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.keyboard.press('3');
    await expect(pod0TfGroup.getByRole('button', { name: '5m', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await page.getByTestId('tos-layout-6').click();
    await expect(page.getByTestId('tos-pod-5')).toBeVisible();
    await page.getByTestId('tos-layout-2').click();
    await expect(page.getByTestId('tos-pod-1')).toBeVisible();
    await expect(page.getByTestId('tos-pod-2')).toHaveCount(0);
    // Verify 2-pod layout is side-by-side (2×1), NOT stacked vertically
    const pod0TwoBox = await page.getByTestId('tos-pod-0').boundingBox();
    const pod1TwoBox = await page.getByTestId('tos-pod-1').boundingBox();
    expect(pod0TwoBox && pod1TwoBox).toBeTruthy();
    expect(pod1TwoBox?.x).toBeGreaterThan(pod0TwoBox?.x + 100);
    expect(Math.abs(pod1TwoBox?.y - pod0TwoBox?.y)).toBeLessThan(10);
    await page.getByTestId('tos-layout-4').click();
    await expect(page.getByTestId('tos-pod-3')).toBeVisible();

    // Open Sidebar (Left Rail) and verify resizable rail + internal splitters
    const toggleRailBtn = page.getByTestId('tos-toggle-rail');
    await toggleRailBtn.click();
    const leftRail = page.getByTestId('tos-left-rail');
    await expect(leftRail).toBeVisible();
    await expect(page.getByTestId('tos-rail-split-0')).toBeVisible();
    await expect(page.getByTestId('tos-rail-split-1')).toBeVisible();

    const railBoxBefore = await leftRail.boundingBox();
    const railHandle = page.getByTestId('tos-rail-resize');
    const railHandleBox = await railHandle.boundingBox();
    expect(railBoxBefore && railHandleBox).toBeTruthy();
    await page.mouse.move(railHandleBox?.x + railHandleBox?.width / 2, railHandleBox?.y + railHandleBox?.height / 2);
    await page.mouse.down();
    await page.mouse.move(railHandleBox?.x + 60, railHandleBox?.y + railHandleBox?.height / 2, { steps: 4 });
    await page.mouse.up();
    const railBoxAfter = await leftRail.boundingBox();
    expect(railBoxAfter?.width).toBeGreaterThan(railBoxBefore?.width + 20);

    // Drag outer column & row splitters + per-pod Chart|AT splitter, then Reset Layout
    const pod0 = page.getByTestId('tos-pod-0');
    const pod0Before = await pod0.boundingBox();
    const colHandle0 = page.getByTestId('tos-col-resize-0');
    const colHandleBox = await colHandle0.boundingBox();
    expect(pod0Before && colHandleBox).toBeTruthy();
    await page.mouse.move(colHandleBox?.x + colHandleBox?.width / 2, colHandleBox?.y + 40);
    await page.mouse.down();
    await page.mouse.move(colHandleBox?.x + 50, colHandleBox?.y + 40, { steps: 4 });
    await page.mouse.up();
    const pod0AfterCol = await pod0.boundingBox();
    expect(pod0AfterCol?.width).toBeGreaterThan(pod0Before?.width + 15);

    const rowHandle0 = page.getByTestId('tos-row-resize-0');
    const rowHandleBox = await rowHandle0.boundingBox();
    expect(rowHandleBox).toBeTruthy();
    await page.mouse.move(rowHandleBox?.x + 40, rowHandleBox?.y + rowHandleBox?.height / 2);
    await page.mouse.down();
    await page.mouse.move(rowHandleBox?.x + 40, rowHandleBox?.y + 40, { steps: 4 });
    await page.mouse.up();
    const pod0AfterRow = await pod0.boundingBox();
    expect(pod0AfterRow?.height).toBeGreaterThan(pod0Before?.height + 15);

    await page.getByTestId('tos-reset-layout-btn').click();
    const railBoxReset = await leftRail.boundingBox();
    expect(Math.abs(railBoxReset?.width - railBoxBefore?.width)).toBeLessThanOrEqual(4);
    await toggleRailBtn.click();

    // Test L2 Book tab + Tape toggle + SAFE 2-step confirmation in pod-0 Active Trader
    const pod0At = page.getByTestId('tos-at-cell-pod-0');
    await pod0At.getByRole('button', { name: 'L2 Book', exact: true }).click();
    await expect(pod0At.getByText(/Equity L2/i)).toBeVisible();
    await pod0At.getByRole('button', { name: 'Ladder', exact: true }).click();
    await pod0At.getByRole('button', { name: 'Tape', exact: true }).click();
    await expect(page.getByTestId('tos-at-split-pod-0')).toBeVisible();
    await pod0At.getByRole('button', { name: /Buy MKT/i }).click();
    const cancelStageBtn = pod0At.getByRole('button', { name: /^Cancel staged order$/i });
    await expect(cancelStageBtn).toBeVisible();
    await cancelStageBtn.click();

    // Maximize and restore pod-0 chart
    const pod0Chart = page.getByTestId('tos-pod-chart-0');
    await pod0Chart.locator('button[title*="Maximize"]').click();
    await expect(page.getByTestId('tos-pod-1')).toHaveCount(0);
    await tosWorkspace.getByRole('button', { name: /Restore/i }).first().click();
    await expect(page.getByTestId('tos-pod-1')).toBeVisible();

    // Test 1280×800 and <1100px narrow layouts (zero overflow)
    await page.setViewportSize({ width: 1280, height: 800 });
    await assertZeroTopBarOverlap(page, 'tos-1280x800');
    const overflow1280 = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow1280).toBeLessThanOrEqual(2);
    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/tos-1280x800.png` });
    }

    await page.setViewportSize({ width: 900, height: 800 });
    const overflow900 = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow900).toBeLessThanOrEqual(2);
    await tosWorkspace.getByRole('button', { name: /Watchlist & Tape/i }).click();
    await expect(page.getByTestId('tos-left-rail')).toBeVisible();

    // Verify Alt+2 keyboard shortcut returns to ToS Grid from Desk
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId('workspace-btn-desk').click();
    await expect(page.getByTestId('tos-workspace')).toHaveCount(0);
    await page.keyboard.press('Alt+2');
    await expect(page.getByTestId('tos-workspace')).toBeVisible();

    clean.assertClean();
  });

  test('12. Side-by-side Contract Chart + toggle, Holdings Buy 1 scale-in, immediate resting-order Cancel, and stable QuickTicket BP guardrail', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();
    await page.getByTestId('workspace-btn-desk').click();

    const heroChart = page.locator('section[aria-label="Hero Live Chart"]');
    const holdings = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    const ticket = page.locator('section[aria-label="Order Execution Blade"]');

    // 1. Contract chart renders side-by-side beside the underlying chart with a live canvas & splitter
    const contractTile = heroChart.getByTestId('contract-chart-tile');
    await expect(contractTile).toBeVisible({ timeout: 10_000 });
    await expect(contractTile.locator('canvas').first()).toBeVisible();
    const contractResize = heroChart.getByTestId('desk-contract-chart-resize');
    await expect(contractResize).toBeVisible();

    const underlyingBox = await heroChart.locator('[data-testid^="chart-tile-"]').first().boundingBox();
    const contractBox = await contractTile.boundingBox();
    expect(underlyingBox && contractBox).toBeTruthy();
    expect(contractBox?.x).toBeGreaterThan(underlyingBox?.x + 50);

    // Toggle Contract chart off and back on
    const toggleContractBtn = heroChart.getByTestId('toggle-contract-chart-btn');
    await expect(toggleContractBtn).toHaveAttribute('aria-pressed', 'true');
    await toggleContractBtn.click();
    await expect(toggleContractBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(contractTile).toHaveCount(0);
    await toggleContractBtn.click();
    await expect(toggleContractBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(contractTile).toBeVisible();

    // Ensure LIVE mode + SAFE 2-step mode so Test 12 is deterministic both standalone and after Test 10/11
    const enableLiveBtn = ticket.getByRole('button', { name: /Enable LIVE/i });
    if ((await enableLiveBtn.count()) > 0 && (await enableLiveBtn.first().isVisible())) {
      await enableLiveBtn.first().click();
      await expect(enableLiveBtn).toHaveCount(0, { timeout: 5_000 });
    }
    await header.getByRole('button', { name: 'Configure execution safety mode' }).click();
    await header.getByRole('button', { name: /SAFE \(Default 2-Step\)/i }).click();

    // Verify SMART BUY 10x submit CTA + MKT override fit cleanly with breathing room and zero clipping/truncation
    await ticket.getByRole('button', { name: 'Buy', exact: true }).click();
    await ticket.getByTestId('order-type-smart_chase').click();
    await ticket.getByRole('button', { name: '10', exact: true }).click();
    const submitBtn = ticket.getByTestId('ticket-submit-btn');
    const mktBtn = ticket.getByTestId('ticket-mkt-btn');
    await expect(submitBtn).toBeVisible();
    await expect(submitBtn).toContainText(/SMART BUY 10×/i);
    await expect(mktBtn).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const ctaFit = await submitBtn.evaluate((btn) => {
      const btnRect = btn.getBoundingClientRect();
      const inner = btn.querySelector<HTMLElement>(':scope > span');
      const textSpan = btn.querySelector<HTMLElement>('span.truncate');
      const innerRect = inner?.getBoundingClientRect() ?? null;
      return {
        hasTextSpan: Boolean(textSpan),
        btnOverflow: btn.scrollWidth - btn.clientWidth,
        textTruncated: textSpan ? textSpan.scrollWidth - textSpan.clientWidth : -1,
        leftInset: innerRect ? innerRect.left - btnRect.left : -1,
        rightInset: innerRect ? btnRect.right - innerRect.right : -1,
      };
    });
    expect(ctaFit.hasTextSpan).toBe(true);
    expect(ctaFit.btnOverflow).toBeLessThanOrEqual(1);
    expect(ctaFit.textTruncated).toBeGreaterThanOrEqual(0);
    expect(ctaFit.textTruncated).toBeLessThanOrEqual(1);
    expect(ctaFit.leftInset).toBeGreaterThanOrEqual(4);
    expect(ctaFit.rightInset).toBeGreaterThanOrEqual(4);
    const mktOverflow = await mktBtn.evaluate((btn) => btn.scrollWidth - btn.clientWidth);
    expect(mktOverflow).toBeLessThanOrEqual(1);

    // 2. Open a 1x LONG position via QuickTicket (ASK limit so it fills immediately in sim), then scale in with Holdings Buy 1
    await ticket.getByRole('button', { name: '1', exact: true }).click();
    await ticket.getByRole('button', { name: 'Limit', exact: true }).click();
    await expect(ticket.getByLabel(/0DTE Contract/i)).toHaveCount(0);
    await ticket.getByRole('button', { name: /ASK/i }).first().click();

    const openRespPromise = page.waitForResponse(
      (res) => isOrderSubmitUrl(res.url()) && res.request().method() === 'POST',
    );
    await confirmSafeTwoStepClick(submitBtn, /CONFIRM/i);
    expect([200, 201]).toContain((await openRespPromise).status());

    // Verify Holdings renders a tradable LONG row with emerald Buy 1 button, then click Buy 1 -> increments LONG Nx by +1
    const buy1Btn = holdings.locator('[data-testid^="holdings-row-buy1-"]').first();
    await expect(buy1Btn).toBeVisible({ timeout: 10_000 });
    const buy1TestId = (await buy1Btn.getAttribute('data-testid')) ?? '';
    const targetOptionId = buy1TestId.replace('holdings-row-buy1-', '');
    const row = holdings.getByTestId(`holdings-option-row-${targetOptionId}`);
    const beforeRowText = (await row.textContent()) ?? '';
    const beforeQtyMatch = beforeRowText.match(/LONG\s+(\d+)x/i);
    expect(beforeQtyMatch, `Expected LONG Nx badge in row: ${beforeRowText}`).not.toBeNull();
    const beforeQty = Number(beforeQtyMatch?.[1]);

    // Switch Order peg to ASK and click Buy 1 -> increments position to LONG (beforeQty + 1)x
    await holdings
      .getByRole('group', { name: 'Quick order type' })
      .getByRole('button', { name: 'ASK', exact: true })
      .click();
    const buy1RespPromise = page.waitForResponse(
      (res) => isOrderSubmitUrl(res.url()) && res.request().method() === 'POST',
    );
    await confirmSafeTwoStepClick(buy1Btn, /BTO 1/i);
    expect([200, 201]).toContain((await buy1RespPromise).status());
    await expect(row).toContainText(`LONG ${beforeQty + 1}x`, { timeout: 10_000 });

    const shotDir = process.env.TOS_SCREENSHOT_DIR;
    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/desk-contract-buy1-1440x900.png` });
    }

    // 3. Submit a passive resting limit buy (BID minus 2 ticks: below bid so it rests working, within price collar) and verify 1-click Cancel settles cleanly
    // Dismiss any top-right toast overlapping QuickTicket's top Buy/Limit controls before clicking
    const dismissToasts = page.locator('button[aria-label="Dismiss notification"]');
    for (
      let attempt = 0;
      attempt < 20 && (await dismissToasts.count()) > 0 && (await dismissToasts.first().isVisible());
      attempt += 1
    ) {
      await dismissToasts.first().click({ timeout: 2_000 }).catch(() => {});
    }
    await ticket.getByRole('button', { name: 'Buy', exact: true }).click();
    await ticket.getByRole('button', { name: 'Limit', exact: true }).click();
    await ticket.getByRole('button', { name: /BID/i }).first().click();
    const decTickBtn = ticket.locator('button[aria-label="Decrease 1 tick"]');
    await decTickBtn.click();
    await decTickBtn.click();
    const workingTab = holdings.getByRole('tab', { name: /^Working/i });
    const beforeWorkingText = (await workingTab.textContent()) ?? 'Working 0';
    const beforeWorkingCount = Number(beforeWorkingText.match(/(\d+)/)?.[1] ?? '0');

    const passiveRespPromise = page.waitForResponse(
      (res) => isOrderSubmitUrl(res.url()) && res.request().method() === 'POST',
    );
    await confirmSafeTwoStepClick(submitBtn, /CONFIRM/i);
    expect([200, 201]).toContain((await passiveRespPromise).status());
    await expect(workingTab).toContainText(new RegExp(`Working\\s*${beforeWorkingCount + 1}`), {
      timeout: 10_000,
    });

    await workingTab.click();
    const cancelRowBtn = holdings.getByRole('button', { name: /^Cancel$/i }).first();
    await expect(cancelRowBtn).toBeVisible({ timeout: 10_000 });
    const cancelRespPromise = page.waitForResponse(
      (res) => res.url().includes('/cancel') && res.request().method() === 'POST',
    );
    await cancelRowBtn.click();
    expect((await cancelRespPromise).status()).toBe(200);
    await expect(workingTab).toContainText(new RegExp(`Working\\s*${beforeWorkingCount}`), {
      timeout: 10_000,
    });

    // 4. Arm & disarm a 15% Option-Mark Trailing Stop directly from Holdings TP/SL popover
    await holdings.getByRole('tab', { name: /^Options/i }).click();
    const rowTpslBtn = row.getByRole('button', { name: /Set underlying price trigger/i });
    await expect(rowTpslBtn).toBeVisible();
    await rowTpslBtn.click();

    const triggerDialog = page.getByRole('dialog', { name: /Underlying price triggers/i });
    await expect(triggerDialog).toBeVisible();
    await triggerDialog.getByTestId('trigger-mode-trail-btn').click();
    await expect(triggerDialog.getByTestId('trail-unit-percent')).toHaveAttribute('aria-pressed', 'true');
    await triggerDialog.getByRole('button', { name: '15%', exact: true }).click();
    await expect(triggerDialog.getByText(/Initial Stop:\s*≤\s*\$/i)).toBeVisible();

    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/trail-popover-1440x900.png` });
    }

    const trailCreatePromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/triggers') && res.request().method() === 'POST',
    );
    await triggerDialog.getByTestId('arm-trigger-btn').click();
    const trailCreateResp = await trailCreatePromise;
    expect(trailCreateResp.status()).toBe(201);
    const createdPayload = (await trailCreateResp.json()) as {
      triggers?: Array<{ priceBasis?: string; trailPercentBps?: number | null }>;
    };
    expect(createdPayload.triggers?.[0]?.priceBasis).toBe('OPTION_MARK');
    expect(createdPayload.triggers?.[0]?.trailPercentBps).toBe(1500);

    // Holdings rail displays crisp TRL 15% + Mark <= $... (NOT underlying spot -99%!)
    await expect(row.getByText('TRL 15%')).toBeVisible({ timeout: 10_000 });
    await expect(row.getByText(/^Mark$/)).toBeVisible();

    if (shotDir) {
      await page.screenshot({ path: `${shotDir}/trail-armed-rail-1440x900.png` });
    }

    // Disarm the trailing stop cleanly via the rail's 1-click × button
    const trailCancelPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/triggers/') && res.request().method() === 'DELETE',
    );
    await row.locator('button[title*="Cancel trigger TRL 15%"]').click();
    expect((await trailCancelPromise).status()).toBe(200);
    await expect(row.getByText('TRL 15%')).toHaveCount(0, { timeout: 10_000 });

    // 4b. Verify Flatten cancels BOTH an existing resting order AND an armed exit trigger on this contract, then sells all
    // Keep telemetry fresh across this long multi-step scenario while background polling is disabled in Sim E2E
    await bffCtx.refreshAll(1 as RequestLane);
    await rowTpslBtn.click();
    await expect(triggerDialog).toBeVisible();
    await triggerDialog.getByTestId('trigger-mode-trail-btn').click();
    await triggerDialog.getByRole('button', { name: '15%', exact: true }).click();
    const rearmTrailPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/triggers') && res.request().method() === 'POST',
    );
    await triggerDialog.getByTestId('arm-trigger-btn').click();
    expect((await rearmTrailPromise).status()).toBe(201);
    await expect(row.getByText('TRL 15%')).toBeVisible({ timeout: 10_000 });

    // Place a passive resting limit buy on the same contract so both a working broker order + armed trigger exist
    for (
      let attempt = 0;
      attempt < 20 && (await dismissToasts.count()) > 0 && (await dismissToasts.first().isVisible());
      attempt += 1
    ) {
      await dismissToasts.first().click({ timeout: 2_000 }).catch(() => {});
    }
    await ticket.getByRole('button', { name: 'Buy', exact: true }).click();
    await ticket.getByRole('button', { name: 'Limit', exact: true }).click();
    await ticket.getByRole('button', { name: /BID/i }).first().click();
    await decTickBtn.click();
    await decTickBtn.click();
    const restingOrderPromise = page.waitForResponse(
      (res) => isOrderSubmitUrl(res.url()) && res.request().method() === 'POST',
    );
    await confirmSafeTwoStepClick(submitBtn, /CONFIRM/i);
    expect([200, 201]).toContain((await restingOrderPromise).status());
    await expect(workingTab).toContainText(new RegExp(`Working\\s*${beforeWorkingCount + 1}`), {
      timeout: 10_000,
    });

    // Click Flatten on the Holdings row -> cancels existing order + armed TRL 15% trigger, then sells full position
    const flattenBtn = row.getByTestId(`holdings-row-flatten-${targetOptionId}`);
    await expect(flattenBtn).toBeVisible();
    const flattenRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/orders/flatten') && res.request().method() === 'POST',
    );
    await confirmSafeTwoStepClick(flattenBtn, new RegExp(`FLATTEN\\s+${beforeQty + 1}`, 'i'));
    const flattenResp = await flattenRespPromise;
    expect(flattenResp.status()).toBe(200);
    const flattenBody = (await flattenResp.json()) as {
      ok?: boolean;
      qtyClosed?: number;
      cancelledOrdersCount?: number;
      cancelledTriggersCount?: number;
    };
    expect(flattenBody.ok).toBe(true);
    expect(flattenBody.cancelledOrdersCount).toBeGreaterThanOrEqual(1);
    expect(flattenBody.cancelledTriggersCount).toBeGreaterThanOrEqual(1);
    expect(flattenBody.qtyClosed).toBe(beforeQty + 1);

    await expect(row).toHaveCount(0, { timeout: 10_000 });
    await expect(workingTab).toContainText(new RegExp(`Working\\s*${beforeWorkingCount}`), {
      timeout: 10_000,
    });

    // Verify TopBar Mode popover remains interactive above top-right toasts while a toast is visible
    await expect(page.getByTestId('toast-stack')).toBeVisible();
    await header.getByRole('button', { name: 'Configure execution safety mode' }).click();
    await expect(header.getByRole('button', { name: /SAFE \(Default 2-Step\)/i })).toBeVisible();
    await header.getByRole('button', { name: /SAFE \(Default 2-Step\)/i }).click();

    // 5. Verify QuickTicket local guardrails immediately block oversized opening qty without flashing
    await bffCtx.refreshAll(1 as RequestLane);
    const qtyInput = ticket.locator('input[aria-label="Contract quantity"]');
    await qtyInput.fill('500');
    await qtyInput.press('Enter');
    await expect(qtyInput).toHaveValue('500');
    await expect(ticket.getByText(/exceeds (?:options buying power|order cap|max contracts)/i)).toBeVisible();
    await expect(submitBtn).toBeDisabled();

    clean.assertClean();
  });

  test('13. Privacy Mode masks balances, P&L, account IDs & position sizes, persists across reload, and toggles via Shift+P', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    const holdings = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    const blade = page.locator('section[aria-label="Order Execution Blade"]');
    const netLiq = page.getByTestId('topbar-net-liq');
    const optBp = page.getByTestId('topbar-opt-bp');
    const bpPct = blade.getByTestId('quickticket-bp-pct');
    const privacyBtn = page.getByTestId('privacy-toggle-btn');

    await expect(header.getByText('MCP LIVE')).toBeVisible();
    await expect(privacyBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(netLiq).toContainText('$');
    await expect(optBp).toContainText('$');
    await expect(header.getByText(/••4821/)).toBeVisible();
    await expect(bpPct).toHaveText(/^\d+\.\d+% BP$/);
    await expect(blade.getByRole('button', { name: /^Max \d+$/ })).toBeVisible();

    // Verify Equities tab shows unmasked values before enabling Privacy Mode
    await holdings.getByRole('tab', { name: /Equities/i }).click();
    await expect(holdings.getByText(/\$[\d,]+\.\d{2}/).first()).toBeVisible();

    // Toggle ON via TopBar button
    await privacyBtn.click();
    await expect(privacyBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(netLiq).toHaveText('•••••');
    await expect(optBp).toHaveText('•••••');
    await expect(header.getByText(/••4821/)).toHaveCount(0);
    await expect(bpPct).toHaveText('••% BP');
    await expect(blade.getByRole('button', { name: 'Max ••', exact: true })).toBeVisible();
    await expect(blade.getByText('•••••').first()).toBeVisible();

    // Persists cleanly across reload
    await page.reload();
    await expect(header.getByText('MCP LIVE')).toBeVisible();
    await expect(privacyBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(netLiq).toHaveText('•••••');
    await expect(optBp).toHaveText('•••••');
    await expect(header.getByText(/••4821/)).toHaveCount(0);
    await expect(bpPct).toHaveText('••% BP');
    await expect(blade.getByRole('button', { name: 'Max ••', exact: true })).toBeVisible();

    // Toggle OFF via Shift+P hotkey
    await page.keyboard.press('Shift+P');
    await expect(privacyBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(netLiq).toContainText('$');
    await expect(optBp).toContainText('$');
    await expect(header.getByText(/••4821/)).toBeVisible();
    await expect(bpPct).toHaveText(/^\d+\.\d+% BP$/);
    await expect(blade.getByRole('button', { name: /^Max \d+$/ })).toBeVisible();

    clean.assertClean();
  });

  test('15. Desk Shares Ticket (Options | Shares switcher) buys fractional shares and updates Equities tab live', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);
    await expect(page.locator('header').getByText('MCP LIVE')).toBeVisible();

    // Switch Desk Right Order Blade to Shares mode
    await page.getByTestId('ticket-mode-shares').click();
    const eqTicket = page.locator('[data-equity-ticket="true"]');
    await expect(eqTicket).toBeVisible();

    // Enable LIVE if currently READ-ONLY
    const enableLiveBtn = eqTicket.getByRole('button', { name: /Enable LIVE/i });
    if (await enableLiveBtn.isVisible().catch(() => false)) {
      await enableLiveBtn.click();
    }

    // Select Regular Hours session explicitly so fractional market orders work deterministically 24/7
    await eqTicket.getByLabel(/SESSION/i).click();
    await page.getByRole('option', { name: /Regular \(9:30/i }).click();

    // Buy 2.5 fractional shares via Market order
    await eqTicket.getByRole('button', { name: 'MKT', exact: true }).click();
    await eqTicket.getByLabel('Share quantity').fill('2.5');

    const submitRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/v1/equity-orders/submit') && res.request().method() === 'POST',
    );
    const submitBtn = page.getByTestId('equity-ticket-submit');
    await confirmSafeTwoStepClick(submitBtn, /Confirm/i);
    const submitResp = await submitRespPromise;
    expect(submitResp.status()).toBe(201);

    // Switch back to Options tab cleanly and verify Equities tab reflects updated shares
    const holdings = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    await holdings.getByRole('tab', { name: /Equities/i }).click();
    await expect(holdings.getByRole('button', { name: 'Trade Shares' }).first()).toBeVisible();

    clean.assertClean();
  });

  test('16. Desktop Auto-Update Banner surfaces updates, supports Dark/Paper themes, dismiss/re-surface, armed-trigger notice, and restart error/success', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);

    await page.addInitScript(() => {
      type UpdateState =
        | { status: 'idle' }
        | {
            status: 'downloaded';
            version: string;
            releaseName: string | null;
            releaseDate: string | null;
            installing: boolean;
            error: string | null;
          };
      type RestartResult = { ok: true } | { ok: false; error: string };

      let currentState: UpdateState = { status: 'idle' };
      let nextRestartResult: RestartResult = { ok: true };
      let restartCalls = 0;
      const listeners = new Set<(state: UpdateState) => void>();

      const bridge = {
        isDesktop: true,
        platform: 'darwin',
        arch: 'arm64',
        getUpdateState: async () => currentState,
        onUpdateState: (listener: (state: UpdateState) => void) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        restartToUpdate: async () => {
          restartCalls += 1;
          return nextRestartResult;
        },
      };

      const helper = {
        emitState: (state: UpdateState) => {
          currentState = state;
          for (const listener of listeners) {
            listener(state);
          }
        },
        setNextRestartResult: (res: RestartResult) => {
          nextRestartResult = res;
        },
        getRestartCalls: () => restartCalls,
      };

      (window as unknown as Record<string, unknown>)['betterRobinhoodDesktop'] = bridge;
      (window as unknown as Record<string, unknown>)['__brhTestUpdate'] = helper;
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);
    await expect(page.locator('header').getByText('MCP LIVE')).toBeVisible();

    const banner = page.getByTestId('desktop-update-banner');
    const restartBtn = page.getByTestId('desktop-update-restart-btn');
    const dismissBtn = page.getByTestId('desktop-update-dismiss-btn');

    // Idle state renders nothing
    await expect(banner).toHaveCount(0);

    // Push downloaded update v0.2.9
    await page.evaluate(() => {
      const h = (window as unknown as Record<string, { emitState: (s: unknown) => void }>)[
        '__brhTestUpdate'
      ];
      h?.emitState({
        status: 'downloaded',
        version: '0.2.9',
        releaseName: 'v0.2.9',
        releaseDate: '2026-12-22T15:00:00Z',
        installing: false,
        error: null,
      });
    });

    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute('role', 'status');
    await expect(banner).toHaveAttribute('aria-live', 'polite');
    await expect(banner).toContainText('Update v0.2.9 is ready to install.');
    await expect(restartBtn).toBeEnabled();
    await expect(restartBtn).toContainText('Restart & Update');
    await assertZeroTopBarOverlap(page, '1440px with desktop update banner');

    // Warm Paper theme parity check, then restore dark theme
    const themeBtn = page.getByTestId('theme-toggle-btn');
    await themeBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper');
    const paperBg = await banner.evaluate((el) => window.getComputedStyle(el).backgroundColor);
    expect(paperBg).toBe('rgb(220, 239, 235)');
    await themeBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // Dismiss hides v0.2.9; re-emitting same version stays hidden; newer version re-surfaces
    await dismissBtn.click();
    await expect(banner).toHaveCount(0);

    await page.evaluate(() => {
      const h = (window as unknown as Record<string, { emitState: (s: unknown) => void }>)[
        '__brhTestUpdate'
      ];
      h?.emitState({
        status: 'downloaded',
        version: '0.2.9',
        releaseName: 'v0.2.9',
        releaseDate: null,
        installing: false,
        error: null,
      });
    });
    await expect(banner).toHaveCount(0);

    await page.evaluate(() => {
      const h = (window as unknown as Record<string, { emitState: (s: unknown) => void }>)[
        '__brhTestUpdate'
      ];
      h?.emitState({
        status: 'downloaded',
        version: '0.2.10',
        releaseName: 'v0.2.10',
        releaseDate: null,
        installing: false,
        error: null,
      });
    });
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Update v0.2.10 is ready to install.');

    // Verify armed local trigger pause notice (arm 1 trigger if none currently armed)
    const holdings = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    let armedLocally = false;
    const hasArmedAlready = await banner
      .getByText(/Restart briefly pauses \d+ armed local trigger/i)
      .isVisible()
      .catch(() => false);
    if (!hasArmedAlready) {
      await holdings.getByRole('tab', { name: /Options/i }).click();
      const triggerBtn = holdings
        .getByRole('button', { name: /Set underlying price trigger/i })
        .first();
      if ((await triggerBtn.count()) === 0) {
        // Prior serial tests (e.g., Test 10 Flatten All) may leave zero open option positions;
        // open a 1x sim call position so we can arm a real local trigger deterministically.
        const header = page.locator('header');
        const enableLiveBtn = header.getByRole('button', { name: /Enable LIVE Order Routing/i });
        if (await enableLiveBtn.isVisible().catch(() => false)) {
          await enableLiveBtn.click();
          await header.getByRole('button', { name: /Confirm LIVE/i }).click();
        }
        const chain = page.locator('section[aria-label="Option Chain Ladder"]');
        const btoAskBtn = chain.locator('button[title="Load BTO (Buy to Open) @ ASK"]').first();
        await expect(btoAskBtn).toBeVisible();
        await btoAskBtn.click();
        const ticket = page.locator('[data-quick-ticket="true"]');
        await ticket.getByRole('button', { name: '1', exact: true }).click();
        await ticket.getByRole('button', { name: 'Limit', exact: true }).click();
        await ticket.getByRole('button', { name: /ASK/i }).first().click();
        const openRespPromise = page.waitForResponse(
          (res) => isOrderSubmitUrl(res.url()) && res.request().method() === 'POST',
        );
        await confirmSafeTwoStepClick(page.getByTestId('ticket-submit-btn'), /CONFIRM/i);
        expect([200, 201]).toContain((await openRespPromise).status());
      }
      await expect(triggerBtn).toBeVisible({ timeout: 10_000 });
      await triggerBtn.click();
      const triggerDialog = page.getByRole('dialog', { name: /Underlying price triggers/i });
      await expect(triggerDialog).toBeVisible();
      await triggerDialog.getByRole('button', { name: '+1%' }).first().click();
      const createResp = page.waitForResponse(
        (res) => res.url().includes('/api/v1/triggers') && res.request().method() === 'POST',
      );
      await triggerDialog.getByTestId('arm-trigger-btn').click();
      expect((await createResp).status()).toBe(201);
      armedLocally = true;
    }

    await expect(banner).toContainText(/Restart briefly pauses \d+ armed local trigger/i);

    if (armedLocally) {
      const cancelResp = page.waitForResponse(
        (res) => res.url().includes('/api/v1/triggers/') && res.request().method() === 'DELETE',
      );
      await holdings.locator('button[title*="Cancel trigger"]').first().click();
      expect((await cancelResp).status()).toBe(200);
    }

    // Restart error switches banner to alert/assertive and keeps retry button enabled
    await page.evaluate(() => {
      const h = (
        window as unknown as Record<string, { setNextRestartResult: (r: unknown) => void }>
      )['__brhTestUpdate'];
      h?.setNextRestartResult({ ok: false, error: 'Installer verification failed' });
    });
    await restartBtn.click();
    await expect(banner).toHaveAttribute('role', 'alert');
    await expect(banner).toHaveAttribute('aria-live', 'assertive');
    await expect(banner).toContainText(
      'Update v0.2.10 could not start: Installer verification failed',
    );
    await expect(restartBtn).toBeEnabled();

    // Successful restart locks button into Restarting… state and hides dismiss button
    await page.evaluate(() => {
      const h = (
        window as unknown as Record<string, { setNextRestartResult: (r: unknown) => void }>
      )['__brhTestUpdate'];
      h?.setNextRestartResult({ ok: true });
    });
    await restartBtn.click();
    await expect(restartBtn).toBeDisabled();
    await expect(restartBtn).toContainText('Restarting…');
    await expect(dismissBtn).toHaveCount(0);

    const restartCalls = await page.evaluate(() => {
      const h = (window as unknown as Record<string, { getRestartCalls: () => number }>)[
        '__brhTestUpdate'
      ];
      return h?.getRestartCalls() ?? 0;
    });
    expect(restartCalls).toBe(2);

    clean.assertClean();
  });

  test('17. Ladder scrolling never auto-centers on mouseleave or mode switch, shows Recenter pill, and Center button restores mark', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    await expect(page.locator('header').getByText('MCP LIVE')).toBeVisible();

    // Switch left pane to DOM Price Ladder
    await page.getByTestId('left-pane-ladder').click();
    const ladderSection = page.locator('section[aria-label="Active Trader Price Ladder"]');
    await expect(ladderSection).toBeVisible();
    await expect(ladderSection.locator('[data-ladder-price]').first()).toBeVisible();

    // Wait for initial auto-center to settle off scrollTop === 0
    const scroller = ladderSection.locator('[data-ladder-price]').first().locator('..');
    await expect
      .poll(async () => scroller.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(200);

    const initialTop = await scroller.evaluate((el) => el.scrollTop);

    // User scrolls manually near the top of the ladder (far from live mark)
    const targetScrolledTop = Math.max(0, initialTop - 900);
    await scroller.dispatchEvent('wheel', { deltaY: -400 });
    await scroller.evaluate((el, top) => {
      el.scrollTop = top;
      el.dispatchEvent(new Event('scroll'));
    }, targetScrolledTop);

    // Free-scroll Recenter pill appears and floating below-viewport live mark pill appears
    await expect(ladderSection.getByTestId('ladder-free-scroll-pill')).toBeVisible();
    await expect(ladderSection.getByTestId('ladder-recenter-below-pill')).toBeVisible();

    // Move mouse completely away from ladder AND toggle clickMode (LMT -> STP -> AUTO)
    await page.mouse.move(10, 10);
    await ladderSection.getByRole('button', { name: 'LMT', exact: true }).click();
    await ladderSection.getByRole('button', { name: 'STP', exact: true }).click();
    await ladderSection.getByRole('button', { name: 'AUTO', exact: true }).click();

    // Scroll position must remain where the user scrolled (NOT snapped back to initialTop)
    const afterModeSwitchTop = await scroller.evaluate((el) => el.scrollTop);
    expect(Math.abs(afterModeSwitchTop - targetScrolledTop)).toBeLessThanOrEqual(40);
    await expect(ladderSection.getByTestId('ladder-free-scroll-pill')).toBeVisible();

    // Clicking the floating Live Mark recenter pill snaps cleanly back to center
    await ladderSection.getByTestId('ladder-recenter-below-pill').click();
    await expect(ladderSection.getByTestId('ladder-free-scroll-pill')).toHaveCount(0);
    await expect
      .poll(async () => Math.abs((await scroller.evaluate((el) => el.scrollTop)) - initialTop))
      .toBeLessThan(80);

    clean.assertClean();
  });

  test('18. Dedicated Charts Workspace (Alt+3), GEX Profile HUD, multi-tab, drawing tools, L2/Heatmap Docks, Trade drawer & Capital Allocation %', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    // 1. Verify per-position Capital Allocation % badge renders on Desk Holdings rows
    const holdings = page.locator('section[aria-label="Live Holdings and Instant Exit Ladder"]');
    await expect(holdings.locator('[data-testid^="holdings-row-alloc-"]').first()).toBeVisible({
      timeout: 10_000,
    });
    await expect(holdings.locator('[data-testid^="holdings-row-alloc-"]').first()).toContainText(
      /\d+\.\d%/,
    );

    // 2. Switch to Dedicated Charts workspace via TopBar button
    await page.getByTestId('workspace-btn-chart').click();
    const chartWs = page.getByTestId('chart-workspace');
    await expect(chartWs).toBeVisible();
    await expect(page.getByTestId('chart-workspace-canvas')).toBeVisible();
    await expect(page.getByTestId('chart-tz-badge')).toContainText(/^(EST|EDT)$/);
    await assertZeroTopBarOverlap(page, 'charts-1440x900');

    // 3. Verify GEX Profile HUD hydrates from /api/v1/charts/gex-profile
    await expect(page.getByTestId('chart-gex-hud')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('chart-gex-hud')).toContainText(/Net GEX/i);

    // 4. Switch timeframe pill inline (4h) & add a second chart tab
    await page.getByTestId('chart-tf-4h').click();
    await expect(page.getByTestId('chart-tf-4h')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('chart-add-tab-btn').click();
    await expect(
      chartWs.getByRole('tablist', { name: 'Chart tabs' }).getByRole('tab'),
    ).toHaveCount(2);
    await expect(page.getByText(/Loading .* candles/)).toHaveCount(0, { timeout: 10_000 });
    await expect(page.getByTestId('chart-gex-hud')).toBeVisible({ timeout: 10_000 });

    // 5. Place a horizontal line drawing on the canvas and verify Arm Trigger button appears
    await page.getByTestId('chart-tool-hline').click();
    const canvas = page.getByTestId('chart-workspace-canvas');
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.45);
    }
    await expect(page.getByTestId('chart-tool-arm-trigger')).toBeVisible();

    // 6. Verify Right Dock (Orderbook + Tape/Heatmap) & Bottom Dock (Positions with Alloc %)
    await expect(page.getByTestId('chart-right-orderbook')).toBeVisible();
    await expect(page.getByTestId('chart-right-tape')).toBeVisible();
    const bottomDock = page.getByTestId('chart-bottom-dock');
    await expect(bottomDock).toBeVisible();
    await bottomDock.getByRole('tab', { name: /^Positions/i }).click();
    await expect(bottomDock.getByText(/Alloc/i).first()).toBeVisible();

    // 6b. Verify ChartBottomDock Flatten requires LIVE mode, SAFE 2-step, and 220ms hold even in ARMED 1-Click
    const header = page.locator('header');
    const dockFlattenBtn = bottomDock.locator('[data-testid^="chart-dock-flatten-"]').first();
    await expect(dockFlattenBtn).toBeVisible();
    const roModeBtn = header.getByRole('button', { name: /SIM · (RO|READ-ONLY)/i });
    if ((await roModeBtn.count()) > 0 && (await roModeBtn.first().isVisible())) {
      await expect(dockFlattenBtn).toBeDisabled();
      await expect(dockFlattenBtn).toHaveAttribute('title', /Switch to LIVE mode/i);
      await roModeBtn.first().click();
      await header.getByRole('button', { name: /Enable LIVE Order Routing/i }).click();
      await header.getByRole('button', { name: /Confirm LIVE/i }).click();
      await expect(header.getByRole('button', { name: /SIM · LIVE/i })).toBeVisible();
    }
    await header.getByRole('button', { name: 'Configure execution safety mode' }).click();
    await header.getByRole('button', { name: /SAFE \(Default 2-Step\)/i }).click();
    await expect(dockFlattenBtn).toBeEnabled();

    let flattenRequests = 0;
    const onReq = (req: import('@playwright/test').Request) => {
      if (req.url().includes('/api/v1/orders/flatten') && req.method() === 'POST') {
        flattenRequests += 1;
      }
    };
    page.on('request', onReq);
    try {
      await dockFlattenBtn.click();
      await expect(dockFlattenBtn).toContainText(/FLATTEN/i);
      expect(flattenRequests).toBe(0);
      await page.keyboard.press('Escape');
      await expect(dockFlattenBtn).toContainText(/^Flatten$/);
      expect(flattenRequests).toBe(0);

      // Even in ARMED 1-Click mode, a quick tap must NOT fire Flatten (220ms mandatory hold)
      await header.getByRole('button', { name: 'Configure execution safety mode' }).click();
      await header.getByRole('button', { name: /ARMED · 1-Click Direct/i }).click();
      await dockFlattenBtn.click();
      await expect(dockFlattenBtn).toContainText(/^Flatten$/);
      expect(flattenRequests).toBe(0);
    } finally {
      page.off('request', onReq);
      await header.getByRole('button', { name: 'Configure execution safety mode' }).click();
      await header.getByRole('button', { name: /SAFE \(Default 2-Step\)/i }).click();
    }

    // 7. Open and close Quick Trade slide-over drawer
    await page.getByTestId('chart-trade-btn').click();
    await expect(page.getByTestId('chart-trade-drawer')).toBeVisible();
    await page.getByRole('button', { name: 'Close trade drawer' }).click();
    await expect(page.getByTestId('chart-trade-drawer')).toHaveCount(0);

    // 8. Verify zero TopBar overlap at 1280×800 in Charts workspace
    await page.setViewportSize({ width: 1280, height: 800 });
    await assertZeroTopBarOverlap(page, 'charts-1280x800');

    clean.assertClean();
  });
});
