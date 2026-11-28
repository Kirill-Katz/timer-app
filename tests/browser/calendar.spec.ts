import { expect, test, type Page } from '@playwright/test';

// Native wheel handling differs slightly between OS/browser compositors. Keep
// drift below 1% of this test's 1,000px gesture, not an unrealistic exact 2px.
const SCROLL_DISTANCE_TOLERANCE_PX = 8;

async function position(page: Page) {
  return page.locator('.calendar-board').evaluate((viewport) => {
    const day = viewport.querySelector<HTMLElement>('.calendar-day')!;
    const width = day.getBoundingClientRect().width;
    return {
      // Include the range start: scrollLeft alone hides jumps caused by recycling.
      pixels: (Date.parse(`${day.dataset.dayKey}T12:00:00Z`) / 86_400_000 * width) + viewport.scrollLeft,
      top: viewport.scrollTop,
      renderedDays: viewport.querySelectorAll('.calendar-day').length
    };
  });
}

async function scrollHorizontally(page: Page, direction: number) {
  const viewport = page.locator('.calendar-board');
  await viewport.hover({ position: { x: 150, y: 200 } });
  for (let i = 0; i < 40; i += 1) {
    // Wheel injection resolves before the compositor necessarily scrolls. Wait
    // for movement and two rendered frames instead of racing a fixed 20ms timer.
    const before = await position(page);
    await page.mouse.wheel(direction * 25, 0);
    await expect.poll(async () => Math.abs((await position(page)).pixels - before.pixels), {
      intervals: [16, 32, 50]
    }).toBeGreaterThan(0);
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
  }
  await page.waitForTimeout(100);
}

for (const width of [390, 1440, 1920, 2560]) {
  for (const direction of [-1, 1]) {
    test(`${width}px: horizontal ${direction < 0 ? 'past' : 'future'} scrolling follows input without accelerating`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('/tests/browser/calendar.html');
      await page.locator('.calendar-day').first().waitFor();
      await page.waitForTimeout(100);
      const before = await position(page);
      await scrollHorizontally(page, direction);
      const after = await position(page);
      expect(Math.abs((after.pixels - before.pixels) - (direction * 1000))).toBeLessThanOrEqual(SCROLL_DISTANCE_TOLERANCE_PX);
      expect(after.top).toBe(before.top);
      // The window stays bounded rather than accumulating every visited day.
      expect(after.renderedDays).toBe(before.renderedDays);
      await page.waitForTimeout(400);
      expect(Math.abs((await position(page)).pixels - after.pixels)).toBeLessThanOrEqual(1);
    });
  }
}

test('resizing from phone to a wide window keeps both scroll directions usable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/tests/browser/calendar.html');
  await page.locator('.calendar-day').first().waitFor();
  await page.setViewportSize({ width: 2560, height: 900 });
  await page.waitForTimeout(150);
  for (const direction of [-1, 1]) {
    const before = await position(page);
    await scrollHorizontally(page, direction);
    const after = await position(page);
    expect(Math.abs((after.pixels - before.pixels) - (direction * 1000))).toBeLessThanOrEqual(SCROLL_DISTANCE_TOLERANCE_PX);
  }
});
