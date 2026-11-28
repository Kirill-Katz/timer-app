import { createApp, h, reactive } from 'vue';
import CalendarPanel from '../../src/components/CalendarPanel.vue';
import type { TimeTrackerAppContext } from '../../src/composables/useTimeTrackerApp';
import '../../src/styles.css';

// Render the production component and styles without credentials or live data.
const app = reactive({
  calendarOpen: true,
  reportLogs: [],
  taskById: () => undefined,
  projectById: () => undefined,
  openLogEditor: () => {}
}) as unknown as TimeTrackerAppContext;

createApp({ render: () => h(CalendarPanel, { app }) }).mount('#calendar-test');
