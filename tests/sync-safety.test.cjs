require('fake-indexeddb/auto');
const assert = require('node:assert/strict');
const { beforeEach, afterEach, test } = require('node:test');
const { resolve } = require('node:path');
const createLoader = require('./helpers/load-ts.cjs');

if (!global.CustomEvent) global.CustomEvent = class CustomEvent extends Event {};
Object.defineProperty(global, 'navigator', { configurable: true, value: { onLine: true } });

const user = 'account-a';
const base = (id, user_id = user) => ({ id, user_id, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' });
const project = (id, name = 'Project', user_id = user) => ({ ...base(id, user_id), name, color: '#fff', archived: false });
const log = (id, extra = {}) => ({ ...base(id), project_id: 'p1', task_id: 't1', start_time: '2026-01-01T10:00:00Z', end_time: '2026-01-01T11:00:00Z', deleted_at: null, ...extra });
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

let db, sync, supabase, remote, events, uploadError, fetchError, onFetch, onUpload, states;
beforeEach(async () => {
  navigator.onLine = true;
  delete navigator.locks;
  remote = { projects: [], tasks: [], time_logs: [] };
  events = [];
  states = [];
  uploadError = fetchError = onFetch = onUpload = null;
  supabase = {
    from(table) {
      return {
        async upsert(payload) {
          events.push(`upload:${table}:${payload.id}`);
          if (onUpload) await onUpload(table, payload);
          if (uploadError) return { error: { message: uploadError } };
          const rows = remote[table];
          const index = rows.findIndex((row) => row.id === payload.id);
          if (index >= 0) rows[index] = structuredClone(payload);
          else rows.push(structuredClone(payload));
          return { error: null };
        },
        select() { return this; },
        eq(_column, userId) { this.userId = userId; return this; },
        order() { return this; },
        async range(from, to) {
          events.push(`download:${table}`);
          const data = structuredClone(remote[table].filter((row) => row.user_id === this.userId).slice(from, to + 1));
          if (onFetch) await onFetch(table);
          return { data, error: fetchError ? new Error(fetchError) : null };
        }
      };
    }
  };
  const load = createLoader({ [resolve('src/services/supabase.ts')]: { supabase } });
  ({ db } = load('src/services/local-db.ts'));
  sync = load('src/services/sync-queue.ts');
  sync.subscribeSyncState((state) => states.push(state));
  await db.open();
});
afterEach(async () => { await sync.syncQueue(user); await db.delete(); });

async function queue(entity_type, row, operation = 'update', status = 'saved_locally') {
  await db.operation_queue.add({
    id: `op-${row.id}`, user_id: user, entity_type, entity_id: row.id,
    operation, payload: row, status, created_at: '2026-01-02T00:00:00Z'
  });
}

test('manual refresh uploads all pending changes before downloading remote rows', async () => {
  const edited = project('p1', 'Offline edit');
  await db.projects.put(edited);
  await queue('project', edited);
  remote.projects = [project('p1', 'Old remote name')];
  await sync.reloadFromRemote(user);
  assert.equal(events[0], 'upload:projects:p1');
  assert.equal((await db.projects.get('p1')).name, 'Offline edit');
  assert.equal(await db.operation_queue.count(), 0);
  assert.ok(await db.bootstrap_state.get(user));
  assert.equal(states.at(-1).syncing, false);
});

test('upload failure prevents replacement, reports an error, and allows a later retry', async () => {
  const edited = project('p1', 'Unsynced');
  await db.projects.put(edited);
  await queue('project', edited);
  uploadError = 'Server unavailable';
  await assert.rejects(sync.reloadFromRemote(user), /Server unavailable/);
  assert.deepEqual(events, ['upload:projects:p1']);
  assert.equal((await db.projects.get('p1')).name, 'Unsynced');
  assert.equal(await db.operation_queue.count(), 1);
  assert.equal(await db.bootstrap_state.get(user), undefined);
  assert.equal(states.at(-1).lastError, 'Server unavailable');
  assert.equal(states.at(-1).syncing, false);
  uploadError = null;
  await sync.reloadFromRemote(user);
  assert.equal(await db.operation_queue.count(), 0);
});

test('manual refresh waits for an already-running automatic upload', async () => {
  const started = deferred();
  const release = deferred();
  onUpload = async () => { started.resolve(); await release.promise; };
  const edited = project('p1', 'Local');
  await db.projects.put(edited);
  await queue('project', edited);
  const automatic = sync.syncQueue(user);
  await started.promise;
  const manual = sync.reloadFromRemote(user);
  assert.deepEqual(events, ['upload:projects:p1']);
  release.resolve();
  await Promise.all([automatic, manual]);
  assert.equal(events.filter((event) => event.startsWith('upload')).length, 1);
  assert.equal((await db.projects.get('p1')).name, 'Local');
});

test('edits, creations and soft deletes during download survive stale remote data', async () => {
  const started = deferred();
  const release = deferred();
  remote.projects = [project('p1', 'Stale')];
  remote.tasks = [{ ...base('t1'), project_id: 'p1', name: 'Stale task', archived: false, completed: false }];
  remote.time_logs = [log('l1'), log('l2')];
  await db.projects.bulkPut(remote.projects);
  await db.tasks.bulkPut(remote.tasks);
  await db.time_logs.bulkPut(remote.time_logs);
  onFetch = async () => { started.resolve(); await release.promise; };
  const manual = sync.reloadFromRemote(user);
  await started.promise;
  const edited = project('p1', 'Edited during download');
  const created = project('p2', 'Created during download');
  const task = { ...remote.tasks[0], completed: true };
  const deleted = log('l1', { deleted_at: '2026-01-02T00:00:00Z' });
  const longerLog = log('l2', { end_time: '2026-01-01T12:00:00Z' });
  for (const [type, table, row] of [
    ['project', db.projects, edited], ['project', db.projects, created],
    ['task', db.tasks, task], ['time_log', db.time_logs, deleted], ['time_log', db.time_logs, longerLog]
  ]) {
    await sync.enqueueOperation(user, type, row.id, row.deleted_at ? 'delete' : 'update', row, () => table.put(row));
  }
  // Automatic uploads must wait until the old snapshot is merged. Keep them
  // pending afterward too, to verify the queue is not lost by the refresh.
  assert.equal(events.some((event) => event.startsWith('upload')), false);
  uploadError = 'Still offline at server';
  release.resolve();
  await manual;
  await sync.syncQueue(user);
  assert.equal((await db.projects.get('p1')).name, edited.name);
  assert.equal((await db.projects.get('p2')).name, created.name);
  assert.equal((await db.tasks.get('t1')).completed, true);
  assert.equal((await db.time_logs.get('l1')).deleted_at, deleted.deleted_at);
  assert.equal((await db.time_logs.get('l2')).end_time, longerLog.end_time);
  assert.equal(await db.operation_queue.count(), 5);
  const totals = await db.log_aggregates.toArray();
  assert.equal(totals.find((row) => row.entity_type === 'project').total_ms, 7200000);
  assert.equal(totals.find((row) => row.entity_type === 'task').total_ms, 7200000);
});

test('download failure leaves local rows and totals untouched', async () => {
  await db.projects.put(project('p1', 'Keep me'));
  await db.log_aggregates.put({ id: 'a', user_id: user, entity_type: 'project', entity_id: 'p1', total_ms: 100, updated_at: '' });
  fetchError = 'Download failed';
  await assert.rejects(sync.reloadFromRemote(user), /Download failed/);
  assert.equal((await db.projects.get('p1')).name, 'Keep me');
  assert.equal((await db.log_aggregates.get('a')).total_ms, 100);
});

test('refresh replaces clean rows only for the selected account', async () => {
  await db.projects.bulkPut([project('p1'), project('other-project', 'Other account', 'account-b')]);
  await db.time_logs.put(log('l1'));
  await sync.reloadFromRemote(user);
  assert.equal(await db.projects.get('p1'), undefined);
  assert.equal(await db.time_logs.count(), 0);
  assert.equal((await db.projects.get('other-project')).user_id, 'account-b');
});

test('remote replacement and aggregate rebuild roll back together on a local write failure', async () => {
  await db.projects.put(project('p1', 'Original'));
  remote.projects = [project('p1', 'Remote replacement')];
  remote.time_logs = [log('remote-log')];
  const fail = () => { throw new Error('Local storage write failed'); };
  db.log_aggregates.hook('creating', fail);
  await assert.rejects(sync.reloadFromRemote(user), /Local storage write failed/);
  db.log_aggregates.hook('creating').unsubscribe(fail);
  assert.equal((await db.projects.get('p1')).name, 'Original');
  assert.equal(await db.time_logs.count(), 0);
  assert.equal(await db.bootstrap_state.get(user), undefined);
});

test('Web Locks coordinate independent tabs so another tab cannot upload during a download', async () => {
  let lock = Promise.resolve();
  navigator.locks = {
    request(name, work) {
      assert.equal(name, 'time-tracker-sync');
      const job = lock.then(work);
      lock = job.catch(() => {});
      return job;
    }
  };
  const loadOtherTab = createLoader({ [resolve('src/services/supabase.ts')]: { supabase } });
  const otherDb = loadOtherTab('src/services/local-db.ts').db;
  const otherSync = loadOtherTab('src/services/sync-queue.ts');
  const started = deferred();
  const release = deferred();
  remote.projects = [project('p1', 'Stale remote')];
  onFetch = async () => { started.resolve(); await release.promise; };
  try {
    const manual = sync.reloadFromRemote(user);
    await started.promise;
    const edited = project('p1', 'Edited in another tab');
    await otherSync.enqueueOperation(user, 'project', edited.id, 'update', edited, () => otherDb.projects.put(edited));
    assert.equal(events.some((event) => event.startsWith('upload')), false);
    uploadError = 'Pause automatic uploads';
    release.resolve();
    await manual;
    await otherSync.syncQueue(user);
    assert.equal((await db.projects.get('p1')).name, edited.name);
    assert.equal(await db.operation_queue.count(), 1);
  } finally {
    release.resolve();
    await otherSync.syncQueue(user);
    otherDb.close();
  }
});

test('offline or incomplete local operations stop manual refresh without a download', async () => {
  navigator.onLine = false;
  await assert.rejects(sync.reloadFromRemote(user), /internet connection/);
  assert.equal(events.length, 0);
  navigator.onLine = true;
  const edited = project('p1');
  await db.projects.put(edited);
  await queue('project', edited, 'update', 'pending');
  await assert.rejects(sync.reloadFromRemote(user), /not ready to upload/);
  assert.equal(events.length, 0);
  assert.ok(await db.projects.get('p1'));
});
