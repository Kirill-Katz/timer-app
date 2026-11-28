require('fake-indexeddb/auto');
const assert = require('node:assert/strict');
const { beforeEach, afterEach, test } = require('node:test');
const { resolve } = require('node:path');
const { unzipSync, strFromU8 } = require('fflate');
const createLoader = require('./helpers/load-ts.cjs');

if (!global.CustomEvent) global.CustomEvent = class CustomEvent extends Event {};
let db, backup;
const user = 'account-a';
const version = { appVersion: '0.2.0', appBuild: 'abc1234', appBuiltAt: '2026-01-01T00:00:00Z' };
beforeEach(async () => {
  const load = createLoader({ [resolve('src/services/app-version.ts')]: version });
  ({ db } = load('src/services/local-db.ts'));
  backup = load('src/services/backup.ts');
  await db.open();
});
afterEach(async () => { await db.delete(); });

async function unpack() {
  const file = await backup.createBackupFile(user);
  const entries = unzipSync(new Uint8Array(await file.arrayBuffer()));
  return { file, entries, text: (name) => strFromU8(entries[name]) };
}

test('ZIP includes every local table, scoped to the current account, including hidden and pending data', async () => {
  const rows = {
    projects: [{ id: 'p', user_id: user, name: '=SUM(1,2)', archived: true, color: '#fff', created_at: '', updated_at: '', extra_field: 'Preserved' }],
    tasks: [{ id: 't', user_id: user, project_id: 'p', name: '東京, "task"\nnext line', archived: true, completed: true, created_at: '', updated_at: '' }],
    time_logs: [
      { id: 'deleted', user_id: user, project_id: 'p', task_id: 't', start_time: '', end_time: '', deleted_at: '2026-01-01T00:00:00Z' },
      { id: 'running', user_id: user, project_id: 'p', task_id: null, start_time: '2026-01-01T00:00:00Z', end_time: null, deleted_at: null }
    ],
    operation_queue: [{ id: 'op', user_id: user, entity_type: 'project', entity_id: 'p', operation: 'update', payload: { name: '=SUM(1,2)', nested: [1, null, 'a,b'] }, status: 'saved_locally', created_at: '' }],
    log_aggregates: [{ id: 'aggregate', user_id: user, entity_type: 'project', entity_id: 'p', total_ms: 1234, updated_at: '' }],
    bootstrap_state: [{ user_id: user, completed_at: '2026-01-01T00:00:00Z' }]
  };
  for (const table of db.tables) {
    const own = rows[table.name];
    const otherAccount = { ...own[0], user_id: 'account-b' };
    if ('id' in otherAccount) otherAccount.id += '-other';
    await table.bulkPut([...own, otherAccount]);
  }
  const { file, entries, text } = await unpack();
  assert.equal(file.type, 'application/zip');
  assert.match(file.name, /^time-tracker-backup-.*\.zip$/);
  for (const table of db.tables) assert.ok(entries[`${table.name}.csv`]);
  const snapshot = JSON.parse(text('backup.json'));
  assert.equal(snapshot.formatVersion, 1);
  assert.equal(snapshot.databaseVersion, db.verno);
  assert.equal(snapshot.appVersion, version.appVersion);
  assert.equal(snapshot.appBuild, version.appBuild);
  assert.equal(snapshot.appBuiltAt, version.appBuiltAt);
  assert.equal(snapshot.userId, user);
  assert.ok(Number.isFinite(Date.parse(snapshot.exportedAt)));
  // IndexedDB returns primary-key order, independently of insertion order.
  for (const table of db.tables) {
    assert.deepEqual(snapshot.tables[table.name], await table.where('user_id').equals(user).toArray());
  }
  assert.ok(text('projects.csv').includes('"extra_field"'));
  assert.ok(text('projects.csv').includes('"\'=SUM(1,2)"'));
  assert.ok(text('tasks.csv').includes('東京, ""task""\nnext line'));
  assert.ok(text('README.txt').includes('NOT encrypted'));
  assert.ok(text('README.txt').includes('automatic backup import/restore'));
  for (const name of Object.keys(entries)) assert.ok(!text(name).includes('account-b'));
  assert.equal((await db.time_logs.get('running')).end_time, null, 'backup must not stop the timer');
  assert.equal(await db.operation_queue.count(), 2, 'backup must not drain queued changes');
});

test('empty database still exports all CSV headers and valid metadata', async () => {
  const { entries, text } = await unpack();
  assert.equal(Object.keys(entries).length, db.tables.length + 2);
  for (const table of db.tables) {
    const csv = text(`${table.name}.csv`);
    assert.deepEqual([...entries[`${table.name}.csv`].slice(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.ok(csv.includes('"user_id"'));
    assert.ok(csv.endsWith('\r\n'));
  }
  assert.deepEqual(JSON.parse(text('backup.json')).tables.projects, []);
});

test('CSV escapes delimiters, quotes and Unicode, and preserves typed values in cells', () => {
  const csv = backup.encodeCsv([{ name: 'a,"b"\n東京', active: true, empty: null, payload: { x: 'a,b' }, count: -5 }]);
  assert.equal(csv, '\uFEFF"name","active","empty","payload","count"\r\n"a,""b""\n東京","true","","{""x"":""a,b""}","-5"\r\n');
});

test('spreadsheet formulas are neutralized without changing ordinary strings or numeric values', () => {
  for (const value of ['=1+1', '+1', '-1', '@SUM(A1)', '  =1', '\tformula', '\rformula', '\nformula']) {
    assert.ok(backup.encodeCsv([{ value }]).includes(`"'${value}"`), value);
  }
  assert.ok(backup.encodeCsv([{ value: 'ordinary' }]).includes('"ordinary"'));
  assert.ok(backup.encodeCsv([{ value: -2 }]).includes('"-2"'));
});

test('backup requires an explicit account', async () => {
  await assert.rejects(backup.createBackupFile(''), /Sign in/);
});
