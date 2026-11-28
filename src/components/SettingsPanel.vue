<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { Circle, Download, LogOut, Share2, Wifi, WifiOff } from 'lucide-vue-next';
import type { TimeTrackerAppContext } from '../composables/useTimeTrackerApp';
import { appVersion, appBuild, appBuiltAt } from '../services/app-version';
import { createBackupFile } from '../services/backup';

const props = defineProps<{
  app: TimeTrackerAppContext;
  mobile?: boolean;
}>();

const synchronizing = ref(false);
const preparingBackup = ref(false);
const sharingBackup = ref(false);
const backupFile = ref<File | null>(null);
const backupUrl = ref('');
const backupError = ref('');
const backupCreatedAt = ref('');
let disposed = false;
const canShareBackup = computed(() => {
  const file = backupFile.value;
  return Boolean(file && navigator.canShare?.({ files: [file] }));
});

function clearBackup() {
  if (backupUrl.value) URL.revokeObjectURL(backupUrl.value);
  backupUrl.value = '';
  backupFile.value = null;
  backupCreatedAt.value = '';
  backupError.value = '';
}

async function synchronize() {
  if (synchronizing.value || props.app.syncState.syncing) return;
  synchronizing.value = true;
  try {
    await props.app.synchronizeFromRemote();
  } finally {
    synchronizing.value = false;
  }
}

async function prepareBackup() {
  const userId = props.app.userId;
  if (!userId || preparingBackup.value || sharingBackup.value) return;
  preparingBackup.value = true;
  clearBackup();
  try {
    const file = await createBackupFile(userId);
    if (disposed || props.app.userId !== userId) return;
    backupUrl.value = URL.createObjectURL(file);
    backupFile.value = file;
    backupCreatedAt.value = new Date().toLocaleString();
  } catch (error) {
    if (!disposed && props.app.userId === userId) {
      backupError.value = error instanceof Error ? error.message : 'Could not create the backup.';
    }
  } finally {
    preparingBackup.value = false;
  }
}

async function shareBackup() {
  const file = backupFile.value;
  const userId = props.app.userId;
  if (!file || sharingBackup.value) return;
  backupError.value = '';
  sharingBackup.value = true;
  try {
    // Keep this call directly in the tap handler: generating the archive first
    // here would lose the transient user activation required by iOS.
    await navigator.share({ files: [file], title: 'Time Tracker backup' });
  } catch (error) {
    if (!disposed && props.app.userId === userId && !(error instanceof Error && error.name === 'AbortError')) {
      backupError.value = 'Could not share the backup. Try the Download ZIP link instead.';
    }
  } finally {
    sharingBackup.value = false;
  }
}

watch(() => props.app.userId, clearBackup);
onBeforeUnmount(() => {
  disposed = true;
  clearBackup();
});
</script>

<template>
  <div class="grid gap-3">
    <div class="rounded-lg border border-line bg-panel p-3">
      <div class="flex items-center justify-between gap-3">
        <span class="font-normal">Connection</span>
        <span class="inline-flex min-h-9 items-center gap-2 rounded-full border px-3 text-sm font-normal" :class="app.syncState.online ? 'border-line bg-panel' : 'border-red-900/70 bg-red-950/70 text-red-100'">
          <Wifi v-if="app.syncState.online" :size="16" />
          <WifiOff v-else :size="16" />
          {{ app.syncState.online ? 'Online' : 'Offline' }}
        </span>
      </div>
    </div>
    <div class="rounded-lg border border-line bg-panel p-3">
      <div class="flex items-center justify-between gap-3">
        <span class="font-normal">Pending operations</span>
        <span class="inline-flex min-h-9 items-center gap-2 rounded-full border border-line bg-panel px-3 text-sm font-normal">
          <Circle :size="12" :fill="app.syncState.pendingCount ? '#c7792b' : '#4f8f6b'" />
          {{ app.syncState.pendingCount }}
        </span>
      </div>
    </div>
    <div class="rounded-lg border border-line bg-panel p-3">
      <div class="flex items-center justify-between gap-3">
        <span class="font-normal">Sync</span>
        <span class="rounded-full border border-line bg-panel px-3 py-2 text-sm font-normal">{{ app.syncState.syncing ? 'Syncing' : 'Idle' }}</span>
      </div>
      <button
        class="btn-primary mt-3 inline-flex min-h-11 w-full items-center justify-center rounded-xl px-4 font-normal"
        type="button"
        :disabled="!app.syncState.online || app.syncState.syncing || synchronizing"
        @click="synchronize"
      >
        {{ synchronizing ? 'Synchronizing…' : 'Synchronize' }}
      </button>
      <p class="mt-2 text-xs text-stone-400">Uploads pending changes before downloading. Edits made during synchronization stay on this device until uploaded.</p>
      <p v-if="app.syncState.lastError" class="mt-3 rounded-lg bg-red-700 px-3 py-2 text-sm font-normal text-white">{{ app.syncState.lastError }}</p>
    </div>
    <div class="rounded-lg border border-line bg-panel p-3">
      <h3 class="font-normal">Backup</h3>
      <p class="mt-2 text-sm text-stone-400">Export all data stored on this device for your account, including archived items, deleted logs and pending changes. Works offline.</p>
      <p class="mt-2 text-xs text-stone-400">One ZIP with separate CSV files and an exact JSON copy. It is not encrypted; keep it private. This exports data only—automatic restore is not available yet.</p>
      <button
        class="btn-primary mt-3 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl px-4 font-normal"
        type="button"
        :disabled="!app.userId || preparingBackup || sharingBackup"
        @click="prepareBackup"
      >
        <Download :size="18" />
        {{ preparingBackup ? 'Preparing backup…' : backupFile ? 'Prepare a fresh backup' : 'Prepare CSV backup' }}
      </button>
      <div v-if="backupFile" class="mt-3 grid gap-2">
        <p class="break-all text-xs text-stone-400">Prepared {{ backupCreatedAt }} · {{ (backupFile.size / 1024).toFixed(1) }} KB</p>
        <button
          v-if="canShareBackup"
          class="btn-primary inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-4 font-normal"
          type="button"
          :disabled="sharingBackup"
          @click="shareBackup"
        >
          <Share2 :size="18" /> {{ sharingBackup ? 'Sharing…' : 'Share / Save to Files' }}
        </button>
        <a :href="backupUrl" :download="backupFile.name" class="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-line px-4 text-sm">
          <Download :size="16" /> Download ZIP
        </a>
        <p class="text-xs text-stone-400">On iPhone, tap Share and choose Save to Files. If sharing is unavailable, download the ZIP and use the file preview’s share menu. Open the ZIP in Files to extract the CSVs.</p>
      </div>
      <p v-if="backupError" role="alert" class="mt-3 rounded-lg bg-red-700 px-3 py-2 text-sm text-white">{{ backupError }}</p>
    </div>
    <div class="rounded-lg border border-line bg-panel p-3 text-sm">
      <div class="flex items-center justify-between gap-3">
        <span>Version</span>
        <span class="font-mono">{{ appVersion }} ({{ appBuild }})</span>
      </div>
      <p class="mt-2 text-xs text-stone-400">Built {{ new Date(appBuiltAt).toLocaleString() }}</p>
    </div>
    <button class="btn-danger mt-2 inline-flex min-h-12 items-center justify-center gap-2 rounded-xl px-4 font-normal" type="button" @click="app.signOut">
      <LogOut :size="18" /> Sign out
    </button>
  </div>
</template>
