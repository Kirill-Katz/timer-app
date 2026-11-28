import { expect, test, type Page } from '@playwright/test';

// Native wheel handling differs slightly between OS/browser compositors.
const SCROLL_DISTANCE_TOLERANCE_PX = 8;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const writes: number[] = [];
    const touches: string[] = [];
    Object.assign(window, { calendarScrollWrites: writes, calendarTouchEvents: touches });
    for (const type of ['touchstart', 'touchmove', 'touchend']) {
      document.addEventListener(type, () => touches.push(type), { passive: true });
    }
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollLeft')!;
    Object.defineProperty(Element.prototype, 'scrollLeft', {
      ...descriptor,
      set(this: Element, value: number) {
        if (this.classList.contains('calendar-board')) writes.push(value);
        descriptor.set!.call(this, value);
      }
    });
  });
});

async function position(page: Page) {
  return page.locator('.calendar-board').evaluate((viewport) => {
    const day = viewport.querySelector<HTMLElement>('.calendar-day')!;
    const width = day.getBoundingClientRect().width;
    return {
      // Derive the date under the viewport from real column geometry, including
      // virtual padding. scrollLeft alone would miss misplaced/recycled columns.
      pixels: (Date.parse(`${day.dataset.dayKey}T12:00:00Z`) / 86_400_000 * width)
        - (day.getBoundingClientRect().left - viewport.getBoundingClientRect().left),
      left: viewport.scrollLeft,
      top: viewport.scrollTop,
      totalWidth: viewport.scrollWidth,
      maxRenderedDays: Math.ceil(viewport.clientWidth / width) + 16,
      renderedDays: viewport.querySelectorAll('.calendar-day').length,
      writes: (window as unknown as { calendarScrollWrites: number[] }).calendarScrollWrites.length,
      touchStarts: (window as unknown as { calendarTouchEvents: string[] }).calendarTouchEvents.filter((type) => type === 'touchstart').length
    };
  });
}

async function openCalendar(page: Page, width = 390) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto('/tests/browser/calendar.html');
  await page.locator('.calendar-day').first().waitFor();
  await expect.poll(async () => (await position(page)).left).toBeGreaterThan(100_000);
}

async function scrollHorizontally(page: Page, direction: number) {
  await page.locator('.calendar-board').hover({ position: { x: 150, y: 200 } });
  for (let i = 0; i < 40; i += 1) {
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
    test(`${width}px: horizontal ${direction < 0 ? 'past' : 'future'} scrolling preserves coordinates without scroll resets`, async ({ page }) => {
      await openCalendar(page, width);
      const before = await position(page);
      await scrollHorizontally(page, direction);
      const after = await position(page);
      expect(Math.abs((after.pixels - before.pixels) - (direction * 1000))).toBeLessThanOrEqual(SCROLL_DISTANCE_TOLERANCE_PX);
      expect(after.top).toBe(before.top);
      expect(after.totalWidth).toBe(before.totalWidth);
      expect(after.writes).toBe(before.writes);
      expect(after.renderedDays).toBeLessThanOrEqual(after.maxRenderedDays);
      await page.waitForTimeout(400);
      expect(Math.abs((await position(page)).pixels - after.pixels)).toBeLessThanOrEqual(1);
    });
  }
}

test('resizing from phone to desktop preserves the date, then scrolls without resets', async ({ page }) => {
  await openCalendar(page);
  const initialDay = await page.locator('.calendar-day').first().getAttribute('data-day-key');
  await page.setViewportSize({ width: 2560, height: 900 });
  await page.waitForTimeout(150);
  expect(await page.locator('.calendar-day').first().getAttribute('data-day-key')).toBe(initialDay);
  for (const direction of [-1, 1]) {
    const before = await position(page);
    await scrollHorizontally(page, direction);
    const after = await position(page);
    expect(Math.abs((after.pixels - before.pixels) - (direction * 1000))).toBeLessThanOrEqual(SCROLL_DISTANCE_TOLERANCE_PX);
    expect(after.totalWidth).toBe(before.totalWidth);
    expect(after.writes).toBe(before.writes);
  }
});

for (const edge of ['start', 'end']) {
  test(`the real timeline ${edge} stops without loading or resetting itself`, async ({ page }) => {
    await openCalendar(page);
    await page.locator('.calendar-board').evaluate((viewport, edge) => {
      viewport.scrollLeft = edge === 'start' ? 0 : viewport.scrollWidth;
    }, edge);
    await page.waitForTimeout(100);
    const before = await position(page);
    await page.locator('.calendar-board').hover({ position: { x: 150, y: 200 } });
    await page.mouse.wheel(edge === 'start' ? -1000 : 1000, 0);
    await page.waitForTimeout(700);
    const after = await position(page);
    expect(Math.abs(after.left - before.left)).toBeLessThanOrEqual(1);
    expect(after.totalWidth).toBe(before.totalWidth);
    expect(after.writes).toBe(before.writes);
    expect(after.renderedDays).toBeGreaterThan(0);
    expect(after.renderedDays).toBeLessThanOrEqual(after.maxRenderedDays);
  });
}

test('visible log edits update without moving the timeline, and entries still open', async ({ page }) => {
  await openCalendar(page);
  const before = await position(page);
  await page.evaluate(() => {
    const start = new Date();
    start.setHours(1, 0, 0, 0);
    const end = new Date(start);
    end.setHours(2);
    const fixture = (window as unknown as { calendarFixture: { setLogs(logs: object[]): void } }).calendarFixture;
    fixture.setLogs([{
      id: 'browser-log', user_id: 'fixture', project_id: 'p1', task_id: null,
      start_time: start.toISOString(), end_time: end.toISOString(), deleted_at: null,
      created_at: start.toISOString(), updated_at: start.toISOString()
    }]);
  });
  const entry = page.locator('.calendar-entry');
  await expect(entry).toHaveCount(1);
  await entry.click();
  expect(await page.evaluate(() => (
    window as unknown as { calendarFixture: { editedLogId(): string } }
  ).calendarFixture.editedLogId())).toBe('browser-log');
  const after = await position(page);
  expect(after.left).toBe(before.left);
  expect(after.totalWidth).toBe(before.totalWidth);
  expect(after.writes).toBe(before.writes);
});

test('vertical zoom retains sticky headings and hours without horizontal resets', async ({ page }) => {
  await openCalendar(page);
  const before = await position(page);
  await page.locator('.calendar-board').hover({ position: { x: 150, y: 200 } });
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -250);
  await page.keyboard.up('Control');
  await expect(page.getByText('175%')).toBeVisible();
  await page.locator('.calendar-board').evaluate((viewport) => { viewport.scrollTop = 200; });
  await page.waitForTimeout(100);
  const geometry = await page.locator('.calendar-board').evaluate((viewport) => {
    const rect = viewport.getBoundingClientRect();
    return {
      hoursLeft: viewport.querySelector('.calendar-hours')!.getBoundingClientRect().left - rect.left,
      headingTop: viewport.querySelector('.calendar-day__heading')!.getBoundingClientRect().top - rect.top
    };
  });
  expect(Math.abs(geometry.hoursLeft)).toBeLessThanOrEqual(2);
  expect(Math.abs(geometry.headingTop)).toBeLessThanOrEqual(2);
  const after = await position(page);
  expect(after.left).toBe(before.left);
  expect(after.writes).toBe(before.writes);
});

for (const direction of [-1, 1]) {
  test(`native touch flick ${direction < 0 ? 'past' : 'future'} crosses old page boundaries without JS scroll writes`, async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'CDP generates native touch gestures in Chromium; this is not physical-iPhone verification.');
    await openCalendar(page);
    const client = await page.context().newCDPSession(page);
    await client.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    const before = await position(page);
    // Cross several of the old seven-day boundaries using native touch input.
    for (let i = 0; i < 5; i += 1) {
      const startX = direction > 0 ? 340 : 40;
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchStart', touchPoints: [{ x: startX, y: 250 }]
      });
      // Explicit native touch moves work on both macOS and Linux. Chromium's
      // synthesizeScrollGesture can emit only start/end events on Linux.
      for (let step = 1; step <= 15; step += 1) {
        await client.send('Input.dispatchTouchEvent', {
          type: 'touchMove', touchPoints: [{ x: startX - (direction * step * 20), y: 250 }]
        });
        await page.waitForTimeout(16);
      }
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
    await page.waitForTimeout(1000);
    const after = await position(page);
    expect(direction * (after.left - before.left)).toBeGreaterThan(700);
    expect(after.touchStarts).toBeGreaterThan(before.touchStarts);
    expect(after.totalWidth).toBe(before.totalWidth);
    expect(after.writes).toBe(before.writes);
    expect(after.renderedDays).toBeLessThanOrEqual(after.maxRenderedDays);
    await page.waitForTimeout(700);
    expect(Math.abs((await position(page)).left - after.left)).toBeLessThanOrEqual(1);
  });
}
