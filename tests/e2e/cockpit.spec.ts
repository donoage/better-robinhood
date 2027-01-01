import { expect, test } from '@playwright/test';
import {
  type E2eCockpitHarness,
  assertZeroTopBarOverlap,
  attachCleanlinessListeners,
  confirmSafeTwoStepClick,
  isOrderSubmitUrl,
  startCockpitHarness,
} from './helpers';

if (!process.env.CI) {
  test.use({ channel: 'chrome' });
}

let harness: E2eCockpitHarness;
let baseUrl: string;

test.describe("Better Robinhood E2E Suite — Core Desk & Safety", () => {
  test.beforeAll(async () => {
    harness = await startCockpitHarness("rh-e2e-core-");
    baseUrl = harness.baseUrl;
  });

  test.beforeEach(async () => {
    // Keep telemetry fresh across serial tests while background polling remains disabled
    await harness.refresh();
  });

  test.afterAll(async () => {
    if (harness) await harness.close();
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
});
