import { expect, test } from '@playwright/test';
import {
  type E2eCockpitHarness,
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

test.describe("Better Robinhood E2E Suite — Chain, Execution & Triggers", () => {
  test.beforeAll(async () => {
    harness = await startCockpitHarness("rh-e2e-exec-");
    baseUrl = harness.baseUrl;
  });

  test.beforeEach(async () => {
    // Keep telemetry fresh across serial tests while background polling remains disabled
    await harness.refresh();
  });

  test.afterAll(async () => {
    if (harness) await harness.close();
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

  test('10. Left-pane descending Option Chain (Δ + Γ, zero overflow), Watchlist click syncs Chart + Chain, Per-Strike Flatten & Flatten All execute end-to-end', async ({
    page,
  }) => {
    const clean = attachCleanlinessListeners(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl);

    const header = page.locator('header');
    await expect(header.getByText('MCP LIVE')).toBeVisible();
    await ensureLiveMode(page);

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
    await harness.refresh();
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
    await harness.refresh();
    const qtyInput = ticket.locator('input[aria-label="Contract quantity"]');
    await qtyInput.fill('500');
    await qtyInput.press('Enter');
    await expect(qtyInput).toHaveValue('500');
    await expect(ticket.getByText(/exceeds (?:options buying power|order cap|max contracts)/i)).toBeVisible();
    await expect(submitBtn).toBeDisabled();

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
});
