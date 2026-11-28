const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');

const source = readFileSync(resolve(__dirname, '../src/components/SettingsPanel.vue'), 'utf8')
  .match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
const { outputText } = ts.transpileModule(`${source}
return { prepareBackup, shareBackup, backupFile, backupUrl, backupError, canShareBackup };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
});

function settings(createBackupFile) {
  const props = { app: { userId: 'account-a' } };
  const lifecycle = {};
  const revoked = [];
  const shares = [];
  const navigator = {
    canShare: ({ files }) => files.length === 1,
    share: async (data) => { shares.push(data); }
  };
  const vue = {
    ref: (value) => ({ value }),
    computed: (get) => ({ get value() { return get(); } }),
    watch(_get, callback) { lifecycle.accountChanged = callback; },
    onBeforeUnmount(callback) { lifecycle.unmount = callback; }
  };
  const requireModule = (name) => {
    if (name === 'vue') return vue;
    if (name.endsWith('/backup')) return { createBackupFile };
    return {};
  };
  const component = new Function('require', 'defineProps', 'exports', 'navigator', 'URL', outputText)(
    requireModule, () => props, {}, navigator,
    { createObjectURL: () => 'blob:backup', revokeObjectURL: (url) => revoked.push(url) }
  );
  return { ...component, props, lifecycle, revoked, shares, navigator };
}
const file = () => new File(['backup'], 'backup.zip', { type: 'application/zip' });

test('preparation never opens a share sheet; the next tap shares the ready file immediately', async () => {
  const archive = file();
  const s = settings(async () => archive);
  await s.prepareBackup();
  assert.equal(s.shares.length, 0);
  assert.equal(s.backupFile.value, archive);
  assert.equal(s.canShareBackup.value, true);
  const sharing = s.shareBackup();
  assert.equal(s.shares[0].files[0], archive, 'share must be called before yielding user activation');
  await sharing;
  s.lifecycle.unmount();
  assert.deepEqual(s.revoked, ['blob:backup']);
});

test('share cancellation is not shown as an error and the download stays available', async () => {
  const s = settings(async () => file());
  await s.prepareBackup();
  s.navigator.share = async () => { throw new DOMException('Cancelled', 'AbortError'); };
  await s.shareBackup();
  assert.equal(s.backupError.value, '');
  assert.equal(s.backupUrl.value, 'blob:backup');
  s.navigator.share = async () => { throw new Error('Sharing unavailable'); };
  await s.shareBackup();
  assert.match(s.backupError.value, /Download ZIP/);
});

test('switching accounts discards prepared files and ignores an in-progress old-account export', async () => {
  const ready = settings(async () => file());
  await ready.prepareBackup();
  ready.props.app.userId = 'account-b';
  ready.lifecycle.accountChanged();
  assert.equal(ready.backupFile.value, null);
  assert.deepEqual(ready.revoked, ['blob:backup']);

  let finish;
  const inProgress = settings(() => new Promise((resolve) => { finish = resolve; }));
  const preparation = inProgress.prepareBackup();
  inProgress.props.app.userId = 'account-b';
  inProgress.lifecycle.accountChanged();
  finish(file());
  await preparation;
  assert.equal(inProgress.backupFile.value, null);
  assert.equal(inProgress.backupUrl.value, '');
});

test('preparation failure leaves no stale download and reports the failure', async () => {
  const s = settings(async () => { throw new Error('Device storage could not be read'); });
  await s.prepareBackup();
  assert.equal(s.backupFile.value, null);
  assert.equal(s.backupUrl.value, '');
  assert.match(s.backupError.value, /Device storage/);
});
