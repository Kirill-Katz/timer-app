const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const Vue = require('vue');
const load = require('./helpers/load-ts.cjs')();
const timeline = load('src/services/calendar-timeline.ts');

const source = readFileSync(resolve(__dirname, '../src/components/CalendarPanel.vue'), 'utf8')
  .match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
const { outputText } = ts.transpileModule(`${source}
return { viewportRef, timelineStart, timelineEnd, totalDays, scrollLeftPx,
  viewportWidthPx, columnWidthPx, visibleRange, days, calendarDaysStyle, handleHorizontalScroll };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
});

function calendar(columnWidth = 84, viewportWidth = 390) {
  const app = Vue.reactive({ reportLogs: [], taskById: () => undefined, projectById: () => undefined });
  const vue = { ...Vue, watch() {}, onMounted() {}, onBeforeUnmount() {} };
  const component = new Function('require', 'defineProps', 'exports', outputText)(
    (name) => name === 'vue' ? vue : timeline, () => ({ app }), {}
  );
  component.timelineStart.value = new Date(2010, 0, 1);
  component.timelineEnd.value = new Date(2040, 11, 31);
  component.columnWidthPx.value = columnWidth;
  component.viewportWidthPx.value = viewportWidth;
  let left = 4000 * columnWidth;
  let writes = 0;
  const viewport = {
    scrollTop: 0,
    get scrollLeft() { return left; },
    set scrollLeft(value) { writes++; left = value; }
  };
  component.viewportRef.value = viewport;
  component.handleHorizontalScroll();
  return {
    ...component, app, viewport,
    userScrollTo(value) { left = value; component.handleHorizontalScroll(); },
    writes: () => writes
  };
}

test('bounds cover every existing log and today, with at least ten years on both sides', () => {
  const logs = [
    { start_time: new Date(1999, 5, 1).toISOString(), end_time: new Date(2000, 1, 29).toISOString() },
    { start_time: new Date(2044, 11, 31).toISOString(), end_time: new Date(2045, 0, 1).toISOString() }
  ];
  const { start, end } = timeline.calendarTimelineBounds(logs, new Date(2026, 5, 1));
  assert.equal(start.getFullYear(), 1989);
  assert.equal(start.getMonth(), 0);
  assert.equal(end.getFullYear(), 2055);
  assert.equal(end.getMonth(), 11);
  assert.equal(end.getDate(), 31);
});

test('empty, invalid and running log timestamps still produce valid bounds around today', () => {
  const { start, end } = timeline.calendarTimelineBounds([
    { start_time: 'invalid', end_time: null },
    { start_time: new Date(2026, 2, 1).toISOString(), end_time: null }
  ], new Date(2026, 5, 1));
  assert.equal(start.getFullYear(), 2016);
  assert.equal(end.getFullYear(), 2036);
});

test('calendar indices stay integral across DST and leap days', () => {
  const previousTZ = process.env.TZ;
  try {
    for (const tz of ['America/New_York', 'Europe/Berlin', 'Australia/Sydney']) {
      process.env.TZ = tz;
      for (const [from, to, count] of [
        [new Date(2026, 2, 7), new Date(2026, 2, 10), 3],
        [new Date(2026, 9, 31), new Date(2026, 10, 3), 3],
        [new Date(2024, 1, 28), new Date(2024, 2, 1), 2]
      ]) assert.equal(timeline.calendarDayDistance(to, from), count, tz);
    }
  } finally {
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  }
});

for (const [columnWidth, viewportWidth] of [[84, 390], [96, 1920], [96, 2560]]) {
  test(`only viewport columns plus a small buffer are constructed (${viewportWidth}px)`, () => {
    const c = calendar(columnWidth, viewportWidth);
    assert.ok(c.totalDays.value > 11000);
    assert.ok(c.days.value.length <= Math.ceil(viewportWidth / columnWidth) + 15);
    assert.equal(Number.parseFloat(c.calendarDaysStyle.value.width), c.totalDays.value * columnWidth);
    const start = c.visibleRange.value.start;
    assert.equal(Number.parseFloat(c.calendarDaysStyle.value.paddingLeft), start * columnWidth);
    const padding = Number.parseFloat(c.calendarDaysStyle.value.paddingLeft) + Number.parseFloat(c.calendarDaysStyle.value.paddingRight);
    assert.equal(padding + c.days.value.length * columnWidth, c.totalDays.value * columnWidth);
  });
}

test('crossing many former page edges only changes the rendered slice, never scrollLeft or timeline bounds', () => {
  const c = calendar();
  const start = c.timelineStart.value;
  const end = c.timelineEnd.value;
  const extent = c.calendarDaysStyle.value.width;
  const initialKey = c.days.value[0].key;
  for (const offset of [310000, 290000, 330000, 260000, 400000]) {
    c.userScrollTo(offset);
    assert.equal(c.viewport.scrollLeft, offset);
    assert.ok(c.days.value.length <= 20);
    assert.equal(c.calendarDaysStyle.value.width, extent);
    assert.equal(c.timelineStart.value, start);
    assert.equal(c.timelineEnd.value, end);
    assert.equal(c.writes(), 0);
  }
  assert.notEqual(c.days.value[0].key, initialKey);
});

test('elastic overscroll and real endpoints produce bounded nonempty slices without corrections', () => {
  const c = calendar();
  for (const offset of [-150, 0, c.totalDays.value * 84, c.totalDays.value * 84 + 150]) {
    c.userScrollTo(offset);
    assert.ok(c.visibleRange.value.start >= 0);
    assert.ok(c.visibleRange.value.end <= c.totalDays.value);
    assert.ok(c.days.value.length > 0 && c.days.value.length <= 20);
    assert.equal(c.writes(), 0);
  }
});

test('small pixel changes inside the same slice reuse the constructed columns', () => {
  const c = calendar();
  const days = c.days.value;
  c.userScrollTo(c.viewport.scrollLeft + 1);
  assert.equal(c.days.value, days);
  assert.equal(c.writes(), 0);
});

test('vertical scrolling does not reconstruct horizontal columns or change the position', () => {
  const c = calendar();
  const days = c.days.value;
  c.viewport.scrollTop = 400;
  c.handleHorizontalScroll();
  assert.equal(c.days.value, days);
  assert.equal(c.writes(), 0);
});

test('editing a visible log refreshes its segment without changing coordinates', () => {
  const c = calendar();
  const day = c.days.value[8];
  const start = c.timelineStart.value;
  const left = c.viewport.scrollLeft;
  c.app.reportLogs.push({
    id: 'edited', project_id: 'p1', task_id: null,
    start_time: `${day.key}T10:00:00`, end_time: `${day.key}T11:00:00`, deleted_at: null
  });
  assert.equal(c.days.value.find((entry) => entry.key === day.key).segments[0].log.id, 'edited');
  assert.equal(c.timelineStart.value, start);
  assert.equal(c.viewport.scrollLeft, left);
  assert.equal(c.writes(), 0);
});
