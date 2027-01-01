import { expect, test } from '@playwright/test';
import {
  type E2eCockpitHarness,
  assertZeroTopBarOverlap,
  attachCleanlinessListeners,
  confirmSafeTwoStepClick,
  ensureLiveMode,
  isOrderSubmitUrl,
  startCockpitHarness,
} from './helpers';

if (!process.env.CI) {
  test.use({ channel: 'chrome' });
}

let harness: E2eCockpitHarness;
let baseUrl: string;

test.describe("Better Robinhood E2E Suite — Workspaces, ToS Grid & Charts", () => {
  test.beforeAll(async () => {
    harness = await startCockpitHarness("rh-e2e-ws-");
    baseUrl = harness.baseUrl;
  });

  test.beforeEach(async () => {
    // Keep telemetry fresh across serial tests while background polling remains disabled
    await harness.refresh();
  });

  test.afterAll(async () => {
    if (harness) await harness.close();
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

  test('11. ToS Grid 2/4/6 paired [Chart | Active Trader] pods (Alt+2), L2 Book tab, Dark/Paper toggle, draggable pod/col/row/rail resizers + reset, and zero overflow across 1440/1280/900px', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();
    await ensureLiveMode(page);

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
    const buyMktBtn = pod0At.getByRole('button', { name: /Buy MKT/i });
    await expect(buyMktBtn).toBeEnabled();
    await buyMktBtn.click();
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
    await page.getByTestId('workspace-btn-desk').click();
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
