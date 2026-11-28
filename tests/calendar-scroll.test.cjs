const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');

// Exercise the component's actual handlers without mounting the rest of the app.
const source = readFileSync(resolve(__dirname, '../src/components/CalendarPanel.vue'), 'utf8')
  .match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
const { outputText } = ts.transpileModule(`${source}
return { viewportRef, daysRef, days, rangeStart, rangeEnd, initializeRange,
  rebuildDays, scrollToAnchorDay, handleHorizontalScroll, adjustRange };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
});

function calendar(width = 96, clientWidth = 600) {
  const ticks = [];
  const vue = {
    ref: (value) => ({ value }),
    computed: (get) => ({ get value() { return get(); } }),
    nextTick: () => new Promise((resolve) => ticks.push(resolve)),
    watch() {}, onMounted() {}, onBeforeUnmount() {}
  };
  const component = new Function('require', 'defineProps', 'exports', outputText)(
    () => vue, () => ({ app: { reportLogs: [] } }), {}
  );
  let left = 0;
  const viewport = {
    clientWidth,
    scrollTop: 0,
    get scrollWidth() { return component.days.value.length * width + 50; },
    get scrollLeft() { return left; },
    set scrollLeft(value) { left = Math.max(0, Math.min(value, this.scrollWidth - clientWidth)); }
  };
  component.viewportRef.value = viewport;
  component.daysRef.value = { querySelector: () => ({ getBoundingClientRect: () => ({ width }) }) };
  component.initializeRange();
  component.rebuildDays();
  component.scrollToAnchorDay();
  return {
    ...component, viewport,
    async flush() { ticks.splice(0).forEach((resolve) => resolve()); await Promise.resolve(); },
    visiblePosition() {
      const date = component.rangeStart.value;
      return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000 + left / width;
    }
  };
}

for (const width of [96, 84]) {
  test(`vertical scrolling and synthetic scroll events do not shift the range (${width}px days)`, async () => {
    const c = calendar(width, 1800);
    const initial = c.rangeStart.value;
    for (let i = 0; i < 5; i++) {
      c.viewport.scrollTop += 100;
      c.handleHorizontalScroll();
      await c.flush();
      assert.equal(c.rangeStart.value, initial);
    }
  });

  test(`repeated edge loads preserve the visible date and fractional offset (${width}px days)`, async () => {
    const c = calendar(width);
    for (const direction of ['past', 'past', 'future', 'future', 'past', 'future']) {
      c.viewport.scrollLeft = direction === 'past'
        ? width - 0.25
        : c.viewport.scrollWidth - c.viewport.clientWidth - width + 0.25;
      const position = c.visiblePosition();
      const top = c.viewport.scrollTop = 321;
      c.handleHorizontalScroll();
      await c.flush();
      assert.ok(Math.abs(c.visiblePosition() - position) < 1e-8);
      assert.equal(c.viewport.scrollTop, top);
      assert.ok(c.days.value.length <= 28);
      const start = c.rangeStart.value;
      c.handleHorizontalScroll();
      await c.flush();
      assert.equal(c.rangeStart.value, start, 'restoration event must not load another range');
    }
  });
}

test('scrolling toward the middle near an edge does not load the opposite direction', async () => {
  const c = calendar(96, 1400);
  const start = c.rangeStart.value;
  const end = c.rangeEnd.value;
  c.viewport.scrollLeft -= 10;
  c.handleHorizontalScroll();
  await c.flush();
  assert.equal(c.rangeStart.value, start);
  assert.equal(c.rangeEnd.value, end);
});

test('range adjustment retains horizontal movement during the DOM update', async () => {
  const c = calendar();
  c.viewport.scrollLeft = 150;
  c.handleHorizontalScroll();
  c.viewport.scrollLeft -= 17.5;
  const expectedOffset = c.viewport.scrollLeft + (7 * 96);
  await c.flush();
  assert.equal(c.viewport.scrollLeft, expectedOffset);
});
