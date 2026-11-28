<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type CSSProperties } from 'vue';
import type { TimeTrackerAppContext } from '../composables/useTimeTrackerApp';
import type { TimeLog } from '../types';
import { calendarDayDistance, calendarTimelineBounds, visibleCalendarRange } from '../services/calendar-timeline';

const DEFAULT_DAY_WIDTH_PX = 96;
const HOURS_PER_DAY = 24;
const DEFAULT_HOUR_HEIGHT_PX = 46;
const MIN_HOUR_HEIGHT_PX = 24;
const MAX_VERTICAL_ZOOM = 5;
const MIN_VERTICAL_ZOOM = 1;
const DAY_HEADER_HEIGHT_PX = 48;
const DESKTOP_CALENDAR_BOTTOM_GAP_PX = 8;
const MOBILE_BOTTOM_BAR_HEIGHT_PX = 64;
const MIN_SEGMENT_HEIGHT_PX = 1;
const COMPACT_SEGMENT_HEIGHT_PX = 18;
const weekdayFormatter = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const dayCaptionFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const hourLabelFormatter = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

type CalendarSegment = {
  id: string;
  log: TimeLog;
  title: string;
  color: string;
  startMs: number;
  endMs: number;
  startHour: number;
  durationHours: number;
  lane: number;
  laneCount: number;
  isRunning: boolean;
};

type CalendarDay = {
  key: string;
  label: string;
  caption: string;
  isToday: boolean;
  segments: CalendarSegment[];
};

const props = defineProps<{
  app: TimeTrackerAppContext;
}>();

const panelRef = ref<HTMLElement | null>(null);
const viewportRef = ref<HTMLElement | null>(null);
const timelineStart = ref<Date>(new Date());
const timelineEnd = ref<Date>(new Date());
const scrollLeftPx = ref(0);
const viewportWidthPx = ref(0);
const columnWidthPx = ref(DEFAULT_DAY_WIDTH_PX);
const fittedHourHeightPx = ref(DEFAULT_HOUR_HEIGHT_PX);
const verticalZoom = ref(1);
const boardHeightPx = ref((DEFAULT_HOUR_HEIGHT_PX * HOURS_PER_DAY) + DAY_HEADER_HEIGHT_PX);
const currentTimeMs = ref(Date.now());
let initialized = false;
let pinchStartDistance = 0;
let pinchStartZoom = MIN_VERTICAL_ZOOM;
let zoomRestoreToken = 0;

const hourHeightPx = computed(() => fittedHourHeightPx.value * verticalZoom.value);
const zoomPercentLabel = computed(() => `${Math.round(verticalZoom.value * 100)}%`);
const currentDayKey = computed(() => formatDayKey(startOfDay(new Date(currentTimeMs.value))));
const currentTimeTopPx = computed(() => {
  const now = new Date(currentTimeMs.value);
  const start = startOfDay(now).getTime();
  return ((now.getTime() - start) / 3_600_000) * hourHeightPx.value;
});

function startOfDay(value: Date) {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate());
}

function addDays(value: Date, count: number) {
  const next = new Date(value);
  next.setDate(next.getDate() + count);
  return next;
}

function formatDayKey(value: Date) {
  const year = value.getFullYear();
  const month = `${value.getMonth() + 1}`.padStart(2, '0');
  const day = `${value.getDate()}`.padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function eventTitle(log: TimeLog) {
  const taskName = props.app.taskById(log.task_id)?.name;
  if (taskName) return taskName;
  return props.app.projectById(log.project_id)?.name ?? 'Unknown project';
}

function eventColor(log: TimeLog) {
  return props.app.projectById(log.project_id)?.color ?? '#7ef2bc';
}

function initialAnchorDate() {
  const latestLog = props.app.reportLogs.find((log) => !log.deleted_at);
  const anchor = latestLog ? new Date(latestLog.start_time) : new Date();
  anchor.setDate(anchor.getDate() - 3);
  return startOfDay(anchor);
}

function segmentOverlaps(a: CalendarSegment, b: CalendarSegment) {
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

function layoutSegments(segments: CalendarSegment[]) {
  const laidOut = segments
    .sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs)
    .map((segment) => ({ ...segment }));

  const active: CalendarSegment[] = [];

  laidOut.forEach((segment) => {
    for (let index = active.length - 1; index >= 0; index -= 1) {
      if (active[index].endMs <= segment.startMs) {
        active.splice(index, 1);
      }
    }

    let lane = 0;
    while (active.some((entry) => entry.lane === lane && segmentOverlaps(entry, segment))) {
      lane += 1;
    }

    segment.lane = lane;
    active.push(segment);

    const cluster = laidOut.filter((entry) => segmentOverlaps(entry, segment) || entry.id === segment.id);
    const laneCount = Math.max(...cluster.map((entry) => entry.lane), lane) + 1;
    cluster.forEach((entry) => {
      entry.laneCount = Math.max(entry.laneCount, laneCount);
    });
  });

  return laidOut;
}

function buildSegmentsForDay(dayStart: Date, logs: TimeLog[]) {
  const dayStartMs = dayStart.getTime();
  const dayEndMs = addDays(dayStart, 1).getTime();

  const segments = logs.flatMap((log) => {
    const startMs = new Date(log.start_time).getTime();
    const endMs = new Date(log.end_time ?? new Date().toISOString()).getTime();
    if (endMs <= dayStartMs || startMs >= dayEndMs) return [];

    const clippedStart = Math.max(startMs, dayStartMs);
    const clippedEnd = Math.min(endMs, dayEndMs);
    const startHour = (clippedStart - dayStartMs) / 3_600_000;
    const durationHours = (clippedEnd - clippedStart) / 3_600_000;

    return [{
      id: `${log.id}:${formatDayKey(dayStart)}`,
      log,
      title: eventTitle(log),
      color: eventColor(log),
      startMs: clippedStart,
      endMs: clippedEnd,
      startHour,
      durationHours,
      lane: 0,
      laneCount: 1,
      isRunning: !log.end_time
    } satisfies CalendarSegment];
  });

  return layoutSegments(segments);
}

const activeLogs = computed(() => props.app.reportLogs.filter((log) => !log.deleted_at));

const totalDays = computed(() => Math.max(1, calendarDayDistance(timelineEnd.value, timelineStart.value) + 1));
const visibleRange = computed<{ start: number; end: number }>((previous) => {
  const next = visibleCalendarRange(scrollLeftPx.value, viewportWidthPx.value, columnWidthPx.value, totalDays.value);
  // Pixel movement within the same slice must not rebuild all its columns.
  return previous?.start === next.start && previous.end === next.end ? previous : next;
});
const days = computed(() => {
  const start = addDays(timelineStart.value, visibleRange.value.start);
  const end = addDays(timelineStart.value, visibleRange.value.end - 1);
  const startMs = start.getTime();
  const endMs = addDays(end, 1).getTime();
  // Only scan nearby logs while constructing the visible columns. Empty years
  // are represented by space, not CalendarDay objects or DOM elements.
  const nowMs = Date.now();
  const logs = activeLogs.value.filter((log) => (
    Date.parse(log.start_time) < endMs && (log.end_time ? Date.parse(log.end_time) : nowMs) > startMs
  ));
  return buildDayRange(start, end, logs);
});
const calendarDaysStyle = computed<CSSProperties>(() => ({
  width: `${totalDays.value * columnWidthPx.value}px`,
  paddingLeft: `${visibleRange.value.start * columnWidthPx.value}px`,
  paddingRight: `${(totalDays.value - visibleRange.value.end) * columnWidthPx.value}px`
}));

function createCalendarDay(dayStart: Date, logs: TimeLog[] = activeLogs.value) {
  const todayKey = formatDayKey(startOfDay(new Date()));
  return {
    key: formatDayKey(dayStart),
    label: weekdayFormatter.format(dayStart),
    caption: dayCaptionFormatter.format(dayStart),
    isToday: formatDayKey(dayStart) === todayKey,
    segments: buildSegmentsForDay(dayStart, logs)
  } satisfies CalendarDay;
}

function buildDayRange(start: Date, end: Date, logs: TimeLog[] = activeLogs.value) {
  const items: CalendarDay[] = [];
  for (let cursor = new Date(start); cursor <= end; cursor = addDays(cursor, 1)) {
    items.push(createCalendarDay(cursor, logs));
  }
  return items;
}

function clamp(value: number, minimum: number, maximum: number) {
  return Math.min(Math.max(value, minimum), maximum);
}

function updateCalendarMetrics() {
  const panel = panelRef.value;
  const viewport = viewportRef.value;
  if (!panel || !viewport || typeof window === 'undefined') return;

  const previousWidth = columnWidthPx.value;
  const dateOffset = viewport.scrollLeft / previousWidth;
  columnWidthPx.value = Number.parseFloat(getComputedStyle(viewport).getPropertyValue('--calendar-day-width')) || DEFAULT_DAY_WIDTH_PX;
  viewportWidthPx.value = viewport.clientWidth;

  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
  const isMobile = window.matchMedia('(max-width: 639px)').matches;
  const reservedBottomSpace = isMobile ? MOBILE_BOTTOM_BAR_HEIGHT_PX : 0;
  const bottomGap = isMobile ? 0 : DESKTOP_CALENDAR_BOTTOM_GAP_PX;
  const availableHeight = Math.max(
    DAY_HEADER_HEIGHT_PX + (MIN_HOUR_HEIGHT_PX * HOURS_PER_DAY),
    Math.floor(viewportHeight - panel.getBoundingClientRect().top - reservedBottomSpace - bottomGap)
  );
  const nextHourHeight = clamp(
    Math.floor((availableHeight - DAY_HEADER_HEIGHT_PX) / HOURS_PER_DAY),
    MIN_HOUR_HEIGHT_PX,
    DEFAULT_HOUR_HEIGHT_PX
  );
  const nextBoardHeight = availableHeight;

  fittedHourHeightPx.value = nextHourHeight;
  boardHeightPx.value = nextBoardHeight;

  // Preserve the date only when the responsive column width changes (rotation
  // or desktop resize), never as a side effect of normal horizontal scrolling.
  if (initialized && previousWidth !== columnWidthPx.value) {
    void nextTick(() => {
      if (viewportRef.value !== viewport) return;
      viewport.scrollLeft = dateOffset * columnWidthPx.value;
      handleHorizontalScroll();
    });
  }
}

const calendarBoardStyle = computed<CSSProperties>(() => ({
  '--calendar-header-height': `${DAY_HEADER_HEIGHT_PX}px`,
  '--calendar-hour-height': `${hourHeightPx.value}px`,
  '--calendar-day-body-height': `${hourHeightPx.value * HOURS_PER_DAY}px`,
  height: `${boardHeightPx.value}px`
}));

const hourLabels = Array.from({ length: HOURS_PER_DAY }, (_, hour) => {
  const date = new Date();
  date.setHours(hour, 0, 0, 0);
  return hourLabelFormatter.format(date);
});

function openLog(log: TimeLog) {
  props.app.openLogEditor(log);
}

function segmentHeightPx(segment: CalendarSegment) {
  return Math.max(MIN_SEGMENT_HEIGHT_PX, segment.durationHours * hourHeightPx.value);
}

function segmentTopPx(segment: CalendarSegment) {
  return segment.startHour * hourHeightPx.value;
}

function isCompactSegment(segment: CalendarSegment) {
  return segmentHeightPx(segment) < COMPACT_SEGMENT_HEIGHT_PX;
}

async function setVerticalZoom(nextZoom: number, anchorClientY?: number) {
  const viewport = viewportRef.value;
  const normalizedZoom = clamp(nextZoom, MIN_VERTICAL_ZOOM, MAX_VERTICAL_ZOOM);
  if (Math.abs(normalizedZoom - verticalZoom.value) < 0.001) return;
  const restoreToken = ++zoomRestoreToken;

  let anchorOffset = DAY_HEADER_HEIGHT_PX;
  let hourRatio = 0;

  if (viewport) {
    const viewportTop = viewport.getBoundingClientRect().top;
    anchorOffset = clamp(anchorClientY ?? (viewportTop + (viewport.clientHeight / 2)) - viewportTop, DAY_HEADER_HEIGHT_PX, viewport.clientHeight);
    const contentAnchor = Math.max(0, viewport.scrollTop + anchorOffset - DAY_HEADER_HEIGHT_PX);
    hourRatio = contentAnchor / hourHeightPx.value;
  }

  verticalZoom.value = normalizedZoom;
  await nextTick();
  if (restoreToken !== zoomRestoreToken) return;

  if (viewport) {
    const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    const nextScrollTop = (hourRatio * hourHeightPx.value) - anchorOffset + DAY_HEADER_HEIGHT_PX;
    viewport.scrollTop = Math.min(Math.max(0, nextScrollTop), maxScrollTop);
  }
}

function pinchDistance(event: TouchEvent) {
  const firstTouch = event.touches.item(0);
  const secondTouch = event.touches.item(1);
  if (!firstTouch || !secondTouch) return 0;
  return Math.hypot(secondTouch.clientX - firstTouch.clientX, secondTouch.clientY - firstTouch.clientY);
}

function pinchAnchorClientY(event: TouchEvent) {
  const firstTouch = event.touches.item(0);
  const secondTouch = event.touches.item(1);
  if (!firstTouch || !secondTouch) return undefined;
  return (firstTouch.clientY + secondTouch.clientY) / 2;
}

function beginPinchZoom(event: TouchEvent) {
  if (event.touches.length !== 2) return;
  pinchStartDistance = pinchDistance(event);
  pinchStartZoom = verticalZoom.value;
}

function handleViewportTouchStart(event: TouchEvent) {
  if (event.touches.length === 2) {
    beginPinchZoom(event);
  }
}

function handleViewportTouchMove(event: TouchEvent) {
  if (event.touches.length !== 2 || pinchStartDistance <= 0) return;
  event.preventDefault();
  const nextDistance = pinchDistance(event);
  if (!nextDistance) return;
  const scale = nextDistance / pinchStartDistance;
  void setVerticalZoom(pinchStartZoom * scale, pinchAnchorClientY(event));
}

function endPinchZoom() {
  pinchStartDistance = 0;
}

function handleViewportTouchEnd(event: TouchEvent) {
  if (event.touches.length === 2) {
    beginPinchZoom(event);
    return;
  }
  endPinchZoom();
}

function handleViewportWheel(event: WheelEvent) {
  if (!event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  void setVerticalZoom(verticalZoom.value - (event.deltaY * 0.003), event.clientY);
}

function handleHorizontalScroll() {
  const viewport = viewportRef.value;
  if (!viewport) return;
  // Read-only: let iOS own the gesture/momentum. Rendering a different slice
  // never changes the timeline's extent, date coordinates or scroll position.
  scrollLeftPx.value = viewport.scrollLeft;
}

function captureCurrentTime() {
  currentTimeMs.value = Date.now();
}

async function initializeCalendar() {
  initialized = false;
  captureCurrentTime();
  // Keep these bounds fixed until the calendar is reopened. Editing logs must
  // not move the origin of a gesture already in progress.
  const bounds = calendarTimelineBounds(props.app.reportLogs);
  timelineStart.value = bounds.start;
  timelineEnd.value = bounds.end;
  updateCalendarMetrics();
  await nextTick();
  const viewport = viewportRef.value;
  if (!viewport) return;
  viewport.scrollLeft = calendarDayDistance(initialAnchorDate(), timelineStart.value) * columnWidthPx.value;
  handleHorizontalScroll();
  initialized = true;
}

onMounted(() => {
  void initializeCalendar();
  window.addEventListener('resize', updateCalendarMetrics, { passive: true });
});

watch(() => props.app.calendarOpen, (open) => {
  if (open) void initializeCalendar();
});

onBeforeUnmount(() => {
  endPinchZoom();
  window.removeEventListener('resize', updateCalendarMetrics);
});
</script>

<template>
  <section ref="panelRef" class="calendar-panel relative grid min-h-0">
    <div v-if="verticalZoom > 1.01" class="pointer-events-none absolute right-3 top-3 z-10 rounded-full border border-white/10 bg-black/45 px-2 py-1.5 text-xs font-medium text-stone-200 backdrop-blur">
      <span class="min-w-10 text-right text-xs font-medium text-stone-200">{{ zoomPercentLabel }}</span>
    </div>
    <div
      ref="viewportRef"
      class="calendar-board rounded-none border border-line bg-panel/70 shadow-soft sm:rounded-lg"
      :style="calendarBoardStyle"
      @scroll.passive="handleHorizontalScroll"
      @touchstart="handleViewportTouchStart"
      @touchmove="handleViewportTouchMove"
      @touchend="handleViewportTouchEnd"
      @touchcancel="endPinchZoom"
      @wheel="handleViewportWheel"
    >
      <div class="calendar-board__layout">
        <div class="calendar-hours">
          <div class="calendar-hours__spacer"></div>
          <div v-for="label in hourLabels" :key="label" class="calendar-hours__label">{{ label }}</div>
        </div>

        <div class="calendar-board__viewport">
          <div class="calendar-board__days" :style="calendarDaysStyle">
            <div
              v-for="day in days"
              :key="day.key"
              class="calendar-day"
              :class="{ 'calendar-day--today': day.isToday }"
              :data-day-key="day.key"
            >
              <div class="calendar-day__heading">
                <p class="calendar-day__label">{{ day.label }}</p>
                <p class="calendar-day__caption">{{ day.caption }}</p>
              </div>
              <div class="calendar-day__body">
                <div v-for="hour in HOURS_PER_DAY" :key="`${day.key}:${hour}`" class="calendar-day__slot"></div>
                <div
                  v-if="day.key === currentDayKey"
                  class="calendar-current-time"
                  :style="{ top: `${currentTimeTopPx}px` }"
                  aria-hidden="true"
                ></div>
                <button
                  v-for="segment in day.segments"
                  :key="segment.id"
                  class="calendar-entry"
                  :class="{ 'calendar-entry--compact': isCompactSegment(segment) }"
                  type="button"
                  :title="segment.title"
                  :style="{
                    top: `${segmentTopPx(segment)}px`,
                    height: `${segmentHeightPx(segment)}px`,
                    left: `calc(${(segment.lane / segment.laneCount) * 100}% + 0.2rem)`,
                    width: `calc(${100 / segment.laneCount}% - 0.4rem)`,
                    backgroundColor: segment.color,
                    color: '#09110d'
                  }"
                  @click="openLog(segment.log)"
                >
                  <span v-if="segmentHeightPx(segment) >= 24" class="calendar-entry__title">{{ segment.title }}</span>
                  <span v-if="segment.isRunning && segmentHeightPx(segment) >= 40" class="calendar-entry__meta">Running</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
