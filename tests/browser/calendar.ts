import { createApp, h, reactive } from 'vue';
import CalendarPanel from '../../src/components/CalendarPanel.vue';
import type { TimeTrackerAppContext } from '../../src/composables/useTimeTrackerApp';
import type { TimeLog } from '../../src/types';
import '../../src/styles.css';

// Render the production component and styles without credentials or live data.
let editedLogId: string | null = null;
const app = reactive({
  calendarOpen: true,
  reportLogs: [],
  taskById: () => undefined,
  projectById: () => undefined,
  openLogEditor: (log: TimeLog) => { editedLogId = log.id; }
}) as unknown as TimeTrackerAppContext;

Object.assign(window, {
  calendarFixture: {
    setLogs(logs: TimeLog[]) { app.reportLogs = logs; },
    editedLogId: () => editedLogId
  }
});

createApp({ render: () => h(CalendarPanel, { app }) }).mount('#calendar-test');
