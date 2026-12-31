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
const SHOT_DIR = process.env.CAPTURE_UI_SHOTS_DIR ?? '';

let simServer: FakeRobinhoodMcpServer;
let bffCtx: CockpitAppContext;
let baseUrl: string;
let tempDir: string;

function attachCleanlinessListeners(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const badResponses: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('response', (res) => {
    if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`);
  });

  return {
    assertClean: () => {
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join('; ')}`).toEqual([]);
      expect(pageErrors, `Unexpected page errors: ${pageErrors.join('; ')}`).toEqual([]);
      expect(badResponses, `Unexpected >=400 HTTP responses: ${badResponses.join('; ')}`).toEqual([]);
    },
  };
}

async function confirmSafeTwoStepClick(
  button: Locator,
  expectedConfirmPattern: RegExp,
): Promise<void> {
  await expect(button).toBeEnabled();
  await button.click();
  await expect(button).toContainText(expectedConfirmPattern);
  await expect(button.locator('span.opacity-100')).toBeVisible();
  let clickedConfirm = false;
  await expect(async () => {
    if (clickedConfirm && (await button.count()) === 0) return;
    const text = (await button.textContent({ timeout: 1_000 }).catch(() => '')) ?? '';
    if (expectedConfirmPattern.test(text)) {
      await button.click({ timeout: 1_000 });
      clickedConfirm = true;
    } else if (!clickedConfirm) {
      throw new Error(`Expected ${expectedConfirmPattern}, got "${text}"`);
    }
    if ((await button.count()) === 0) return;
    const afterText = (await button.textContent({ timeout: 1_000 }).catch(() => '')) ?? '';
    expect(afterText).not.toMatch(expectedConfirmPattern);
  }).toPass({ timeout: 5_000 });
}

test.describe('On-Chart Stops & Limits (Desk View + ToS Grid)', () => {
  test.beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'rh-e2e-chart-orders-'));
    const dbPath = join(tempDir, 'cockpit-chart-orders.sqlite');
    const devBypassToken = 'rh-e2e-chart-orders-token';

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
      clientId: 'e2e-chart-orders-client',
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
    await bffCtx.refreshAll(1 as RequestLane);
  });

  test.afterAll(async () => {
    if (bffCtx) await bffCtx.close();
    if (simServer) await simServer.stop();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test('Desk View underlying chart: place Buy Limit via right-click, verify pill, and 1-click cancel (Dark + Warm Paper)', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const spyTile = page.getByTestId('chart-tile-SPY');
    await expect(spyTile).toBeVisible();
    const overlay = page.getByTestId('chart-order-overlay-SPY');
    await expect(overlay).toBeVisible();

    // Wait for candles to hydrate (loading/empty shimmer clears)
    await expect(spyTile.getByText(/Loading SPY candles|No bars for/i)).toHaveCount(0);

    // Right-click on the SPY chart canvas to open frosted on-chart popover
    const box = await overlay.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width * 0.45, box!.y + box!.height * 0.65, {
      button: 'right',
    });

    const popover = page.getByTestId('chart-order-popover');
    await expect(popover).toBeVisible();

    // Enable LIVE mode directly from the popover's Go LIVE CTA (since initial mode is READ-ONLY)
    const goLiveBtn = page.getByTestId('chart-popover-enable-live');
    if (await goLiveBtn.isVisible()) {
      await goLiveBtn.click();
      await expect(goLiveBtn).toHaveCount(0);
    }

    // Select Buy Limit and set a resting price cleanly inside the visible chart range (~$2 below spot)
    await page.getByTestId('chart-action-BUY_LIMIT').click();
    const priceInput = page.getByTestId('chart-order-price-input');
    const currentPrice = Number(await priceInput.inputValue());
    const restingPrice = Math.max(1, currentPrice - 1.5).toFixed(2);
    await priceInput.fill(restingPrice);
    await page.getByTestId('chart-order-qty-input').fill('5');

    // Submit via SAFE 2-step confirmation
    const submitBtn = page.getByTestId('chart-order-submit-btn');
    await confirmSafeTwoStepClick(submitBtn, /Confirm/i);
    await expect(popover).toHaveCount(0);

    // Refresh BFF snapshot and verify interactive on-chart pill renders for the resting Buy Limit
    await bffCtx.refreshAll(1 as RequestLane);
    const limitPill = spyTile.locator('[data-testid^="chart-order-pill-ord-eq-"]').first();
    await expect(limitPill).toBeVisible();
    await expect(limitPill).toContainText('BUY LMT');

    // Open popover again in OCO mode to capture visual verification screenshot (Dark) if requested
    if (SHOT_DIR) {
      await page.mouse.click(box!.x + box!.width * 0.45, box!.y + box!.height * 0.52, {
        button: 'right',
      });
      await expect(popover).toBeVisible();
      const ocoBtn = page.getByTestId('chart-action-OCO_BRACKET');
      if (await ocoBtn.isVisible()) {
        await ocoBtn.click();
      }
      await page.screenshot({ path: join(SHOT_DIR, 'desk-dark-chart-orders.png') });
      await page.keyboard.press('Escape');
      await expect(popover).toHaveCount(0);
    }

    // Toggle Warm Paper theme and confirm pill & popover render cleanly with zero overflow
    const themeBtn = page.locator('header button[title*="Paper" i], header button[aria-label*="Light theme" i], header button[aria-label*="theme" i]').first();
    if (await themeBtn.isVisible()) {
      await themeBtn.click();
    }
    if (SHOT_DIR) {
      await page.screenshot({ path: join(SHOT_DIR, 'desk-paper-chart-orders.png') });
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);

    // Inline 1-click cancel right on the chart pill
    const cancelBtn = limitPill.locator('[data-testid^="chart-pill-cancel-"]');
    await cancelBtn.click();
    await bffCtx.refreshAll(1 as RequestLane);
    await expect(limitPill).toHaveCount(0);

    // Also verify side-by-side Option Contract chart: hover `+ $price` button does NOT flicker and opens popover,
    // plus Limit Sell & Stop Loss work on both regular equity chart and option contract chart.
    const spyQuickAdd = spyTile.getByTestId('chart-quick-add-btn');
    await page.mouse.move(box!.x + box!.width * 0.4, box!.y + box!.height * 0.45);
    await expect(spyQuickAdd).toHaveAttribute('data-visible', 'true');
    const qaBox = await spyQuickAdd.boundingBox();
    expect(qaBox).not.toBeNull();
    // Move directly onto the floating `+ $price` button — must remain visible (zero flicker) and clickable!
    await page.mouse.move(qaBox!.x + qaBox!.width / 2, qaBox!.y + qaBox!.height / 2);
    await expect(spyQuickAdd).toHaveAttribute('data-visible', 'true');
    await spyQuickAdd.click();
    await expect(popover).toBeVisible();
    await expect(page.getByTestId('chart-action-SELL_LIMIT')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);

    const contractTile = page.getByTestId('contract-chart-tile');
    if (await contractTile.isVisible()) {
      const contractOverlay = contractTile.getByTestId('chart-order-overlay-contract');
      const cOverlayBox = await contractOverlay.boundingBox();
      if (cOverlayBox) {
        const contractQuickAdd = contractTile.getByTestId('chart-quick-add-btn');
        await page.mouse.move(
          cOverlayBox.x + cOverlayBox.width * 0.45,
          cOverlayBox.y + cOverlayBox.height * 0.45,
        );
        await expect(contractQuickAdd).toHaveAttribute('data-visible', 'true');
        const cQaBox = await contractQuickAdd.boundingBox();
        expect(cQaBox).not.toBeNull();
        await page.mouse.move(cQaBox!.x + cQaBox!.width / 2, cQaBox!.y + cQaBox!.height / 2);
        await expect(contractQuickAdd).toHaveAttribute('data-visible', 'true');
        await contractQuickAdd.click();
        await expect(popover).toBeVisible();
        await expect(page.getByTestId('chart-action-SELL_LIMIT')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(popover).toHaveCount(0);
      }

      const contractPickBtn = page.getByTestId('contract-chart-order-pick-btn');
      await expect(contractPickBtn).toBeVisible();
      await contractPickBtn.click();
      const capture = contractTile.getByTestId('chart-pick-capture');
      await expect(capture).toBeVisible();
      const cBox = await capture.boundingBox();
      expect(cBox).not.toBeNull();
      await page.mouse.click(cBox!.x + cBox!.width * 0.45, cBox!.y + cBox!.height * 0.55);
      await expect(popover).toBeVisible();
      await expect(page.getByTestId('chart-action-BUY_LIMIT')).toBeVisible();
      await expect(page.getByTestId('chart-action-SELL_LIMIT')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(popover).toHaveCount(0);
    }

    clean.assertClean();
  });

  test('ToS Grid chart: open on-chart order popover inside Pane 0 with Studies enabled, arm trigger, and inline cancel', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    // Switch to ToS Grid workspace
    await page.locator('header').getByRole('button', { name: /ToS Grid/i }).click();
    const pod0Chart = page.getByTestId('tos-pod-chart-0');
    await expect(pod0Chart).toBeVisible();
    await expect(pod0Chart.getByText(/Loading .*|No bars for/i)).toHaveCount(0);

    // Verify Pane 0 scoped overlay exists and stays strictly above the bottom of the multi-pane ToS chart
    const overlay = pod0Chart.locator('[data-testid^="chart-order-overlay-"]').first();
    await expect(overlay).toBeVisible();
    const overlayBox = await overlay.boundingBox();
    const podChartBox = await pod0Chart.boundingBox();
    expect(overlayBox).not.toBeNull();
    expect(podChartBox).not.toBeNull();
    expect(overlayBox!.y + overlayBox!.height).toBeLessThan(
      podChartBox!.y + podChartBox!.height - 20,
    );

    // Activate header + Order pick mode and click inside Pane 0 capture surface
    const pickBtn = page.getByTestId('tos-pod-chart-0-order-pick-btn');
    await expect(pickBtn).toBeVisible();
    await pickBtn.click();

    const capture = pod0Chart.getByTestId('chart-pick-capture');
    await expect(capture).toBeVisible();
    const box = await capture.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width * 0.45, box!.y + box!.height * 0.55);

    const popover = page.getByTestId('chart-order-popover');
    await expect(popover).toBeVisible();

    // Popover must stay fully inside viewport bounds
    const popBox = await popover.boundingBox();
    expect(popBox).not.toBeNull();
    expect(popBox!.x).toBeGreaterThanOrEqual(0);
    expect(popBox!.y).toBeGreaterThanOrEqual(0);
    expect(popBox!.x + popBox!.width).toBeLessThanOrEqual(1440);
    expect(popBox!.y + popBox!.height).toBeLessThanOrEqual(900);

    // Enable LIVE mode if currently in READ-ONLY
    const goLiveBtn = page.getByTestId('chart-popover-enable-live');
    if (await goLiveBtn.isVisible()) {
      await goLiveBtn.click();
      await expect(goLiveBtn).toHaveCount(0);
    }

    if (SHOT_DIR) {
      await page.screenshot({ path: join(SHOT_DIR, 'tos-dark-chart-orders.png') });
    }

    // Arm a real on-chart Option Stop Loss trigger on ToS Pod 0, verify pill renders inside Pane 0, then 1-click cancel
    await page.getByTestId('chart-action-STOP_LOSS').click();
    const priceInput = page.getByTestId('chart-order-price-input');
    const currentPrice = Number(await priceInput.inputValue());
    const stopPrice = Math.max(1, currentPrice - 2.0).toFixed(2);
    await priceInput.fill(stopPrice);

    const submitBtn = page.getByTestId('chart-order-submit-btn');
    await confirmSafeTwoStepClick(submitBtn, /Confirm/i);
    await expect(popover).toHaveCount(0);

    await bffCtx.refreshAll(1 as RequestLane);
    const pill = overlay.locator('[data-testid^="chart-order-pill-trg-"]').first();
    await expect(pill).toBeVisible();
    await expect(pill).toContainText('SL');

    const pillBox = await pill.boundingBox();
    const latestOverlayBox = await overlay.boundingBox();
    expect(pillBox).not.toBeNull();
    expect(latestOverlayBox).not.toBeNull();
    expect(pillBox!.y).toBeGreaterThanOrEqual(latestOverlayBox!.y - 2);
    expect(pillBox!.y + pillBox!.height).toBeLessThanOrEqual(
      latestOverlayBox!.y + latestOverlayBox!.height + 2,
    );

    const cancelBtn = pill.locator('[data-testid^="chart-pill-cancel-"]');
    await cancelBtn.click();
    await bffCtx.refreshAll(1 as RequestLane);
    await expect(pill).toHaveCount(0);

    if (SHOT_DIR) {
      const themeBtn = page.locator('header button[aria-label*="Light theme" i], header button[aria-label*="theme" i]').first();
      if (await themeBtn.isVisible()) {
        await themeBtn.click();
        await page.screenshot({ path: join(SHOT_DIR, 'tos-paper-chart-orders.png') });
      }
    }

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    clean.assertClean();
  });
});
