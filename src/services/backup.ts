import { db } from './local-db';
import { appVersion, appBuild, appBuiltAt } from './app-version';

// Stable headers make empty tables useful too. Any additional stored fields are
// appended automatically, so a backup does not silently drop newer fields.
const tableColumns: Record<string, string[]> = {
  projects: ['id', 'user_id', 'name', 'color', 'archived', 'created_at', 'updated_at'],
  tasks: ['id', 'user_id', 'project_id', 'name', 'archived', 'completed', 'created_at', 'updated_at'],
  time_logs: ['id', 'user_id', 'project_id', 'task_id', 'start_time', 'end_time', 'deleted_at', 'created_at', 'updated_at'],
  operation_queue: ['id', 'user_id', 'entity_type', 'entity_id', 'operation', 'payload', 'status', 'created_at'],
  log_aggregates: ['id', 'user_id', 'entity_type', 'entity_id', 'total_ms', 'updated_at'],
  bootstrap_state: ['user_id', 'completed_at']
};

type BackupRow = Record<string, unknown>;

function csvCell(value: unknown): string {
  let text = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  // Quoting alone does not prevent spreadsheet formula execution. Preserve the
  // exact original values separately in backup.json for lossless recovery.
  if (typeof value === 'string' && (/^\s*[=+\-@]/u.test(text) || /^[\t\r\n]/u.test(text))) {
    text = `'${text}`;
  }
  return `"${text.replaceAll('"', '""')}"`;
}

export function encodeCsv(rows: BackupRow[], defaultColumns: string[] = []): string {
  const columns = [...new Set([...defaultColumns, ...rows.flatMap((row) => Object.keys(row))])];
  return '\uFEFF' + [columns.map(csvCell).join(','), ...rows.map((row) => columns.map((column) => csvCell(row[column])).join(','))].join('\r\n') + '\r\n';
}

export async function createBackupFile(userId: string): Promise<File> {
  if (!userId) throw new Error('Sign in before creating a backup.');
  const snapshot = await db.transaction('r', db.tables, async () => {
    const exportedAt = new Date().toISOString();
    const tables: Record<string, BackupRow[]> = {};
    // Read the database, not filtered/paginated UI state. The single transaction
    // gives every file the same snapshot and excludes other accounts entirely.
    for (const table of db.tables) {
      tables[table.name] = await table.where('user_id').equals(userId).toArray();
    }
    return {
      formatVersion: 1,
      appVersion, appBuild, appBuiltAt, exportedAt, userId,
      databaseVersion: db.verno,
      tables
    };
  });

  const { zip, strToU8 } = await import('fflate');
  const entries: Record<string, Uint8Array> = {};
  for (const [table, rows] of Object.entries(snapshot.tables)) {
    entries[`${table}.csv`] = strToU8(encodeCsv(rows, tableColumns[table]));
  }
  entries['backup.json'] = strToU8(JSON.stringify(snapshot, null, 2));
  entries['README.txt'] = strToU8([
    'Offline Time Tracker backup',
    `Exported: ${snapshot.exportedAt}`,
    `App: ${appVersion} (${appBuild}), built ${appBuiltAt}`,
    '',
    'Includes all locally stored data for the signed-in account: archived projects/tasks,',
    'completed tasks, deleted and running logs, pending sync operations, totals and bootstrap state.',
    'A running log has an empty end_time; export does not stop the timer or force a sync.',
    'Data not yet downloaded from another device cannot be included.',
    'No authentication tokens, passwords or browser storage from other accounts are included.',
    '',
    'CSV files: UTF-8 with BOM, comma-separated, double-quoted fields, CRLF line endings.',
    'Objects (including queued payloads) are JSON within their CSV cell; nulls are empty cells.',
    'Spreadsheet-formula-like strings have a leading apostrophe for safety.',
    'backup.json contains exact values, including nulls and original strings, for lossless recovery.',
    'Keep IDs and user_id fields when processing records to preserve relationships.',
    'This app does not currently provide an automatic backup import/restore feature.',
    '',
    'This archive is NOT encrypted. Store it somewhere private; it contains your tracking data.',
    ...Object.entries(snapshot.tables).map(([name, rows]) => `${name}: ${rows.length} records`)
  ].join('\r\n'));

  const archive = await new Promise<Uint8Array>((resolve, reject) => {
    zip(entries, { level: 6 }, (error, data) => error ? reject(error) : resolve(data));
  });
  const timestamp = snapshot.exportedAt.replaceAll(':', '-').replace(/\.\d{3}Z$/, 'Z');
  return new File([new Uint8Array(archive)], `time-tracker-backup-${timestamp}.zip`, { type: 'application/zip' });
}
