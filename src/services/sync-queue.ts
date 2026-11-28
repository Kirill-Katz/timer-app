import { db, getPendingOperationCount, hasCompletedBootstrap, markBootstrapComplete, newId } from './local-db';
import { rebuildLogAggregates } from './log-aggregates';
import Dexie, { type Table } from 'dexie';
import { supabase } from './supabase';
import type { EntityType, OperationQueueItem, Project, QueueOperation, Task, TimeLog } from '../types';

type SyncListener = (state: SyncState) => void;

export interface SyncState {
  online: boolean;
  syncing: boolean;
  pendingCount: number;
  lastError: string | null;
}

const listeners = new Set<SyncListener>();
let syncing = false;
let syncWork: Promise<void> = Promise.resolve();
const backgroundSync = new Map<string, Promise<void>>();
let intervalId: number | undefined;
const bootstrappingUsers = new Set<string>();

export function subscribeSyncState(listener: SyncListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function emit(userId: string | null, lastError: string | null = null) {
  const pendingCount = userId ? await getPendingOperationCount(userId) : 0;
  const state: SyncState = {
    online: navigator.onLine,
    syncing,
    pendingCount,
    lastError
  };

  listeners.forEach((listener) => listener(state));
}

export async function enqueueOperation(
  userId: string,
  entityType: EntityType,
  entityId: string,
  operation: QueueOperation,
  payload: object,
  applyLocal: () => Promise<unknown>
): Promise<void> {
  const op: OperationQueueItem = {
    id: newId(),
    user_id: userId,
    entity_type: entityType,
    entity_id: entityId,
    operation,
    payload,
    status: 'pending',
    created_at: new Date().toISOString()
  };

  await db.transaction('rw', [db.operation_queue, db.projects, db.tasks, db.time_logs, db.log_aggregates], async () => {
    await db.operation_queue.add(op);
    await applyLocal();
    await db.operation_queue.update(op.id, { status: 'saved_locally' });
  });

  await emit(userId);
  void syncQueue(userId);
}

export function startBackgroundSync(userId: string): () => void {
  const onOnline = () => void syncQueue(userId);
  const onOffline = () => void emit(userId);

  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);
  intervalId = window.setInterval(() => {
    if (navigator.onLine) {
      void syncQueue(userId);
    } else {
      void emit(userId);
    }
  }, 30_000);

  void syncQueue(userId);

  return () => {
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
    if (intervalId) {
      window.clearInterval(intervalId);
      intervalId = undefined;
    }
  };
}

export async function ensureBootstrapData(userId: string, requireOnline = true): Promise<boolean> {
  if (await hasCompletedBootstrap(userId)) {
    return false;
  }

  if (!navigator.onLine) {
    if (requireOnline) {
      throw new Error('Initial download requires an internet connection.');
    }

    await emit(userId);
    return false;
  }

  if (bootstrappingUsers.has(userId)) {
    await emit(userId);
    return false;
  }

  bootstrappingUsers.add(userId);

  try {
    await reloadFromRemote(userId);
    return true;
  } finally {
    bootstrappingUsers.delete(userId);
    await emit(userId);
  }
}

export async function reloadFromRemote(userId: string): Promise<void> {
  if (!navigator.onLine) {
    throw new Error('Remote synchronization requires an internet connection.');
  }

  await runSyncWork(userId, async () => {
    // Stop on an upload failure: never replace local data after a failed flush.
    await flushQueue(userId);
    await hydrateFromRemote(userId);
    await markBootstrapComplete(userId);
  });
}

// Serialize uploads and downloads. Otherwise a background upload can remove the
// queue entry protecting a local edit while an older remote snapshot is loading.
function runSyncWork(userId: string, work: () => Promise<void>): Promise<void> {
  const execute = async () => {
    syncing = true;
    let lastError: string | null = null;
    try {
      await emit(userId);
      await work();
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      syncing = false;
      await emit(userId, lastError);
    }
  };
  // Also coordinate browser tabs that share the same IndexedDB database.
  const job = syncWork.then(async () => {
    if (navigator.locks) await navigator.locks.request('time-tracker-sync', execute);
    else await execute();
  });
  syncWork = job.catch(() => {});
  return job;
}

export function syncQueue(userId: string): Promise<void> {
  // Coalesce automatic retries; callers of manual refresh still receive errors.
  const existing = backgroundSync.get(userId);
  if (existing) return existing;
  const job = runSyncWork(userId, async () => {
    if (navigator.onLine) await flushQueue(userId);
  }).catch(() => {
    // runSyncWork has already published the error to the UI.
  }).finally(() => { backgroundSync.delete(userId); });
  backgroundSync.set(userId, job);
  return job;
}

async function flushQueue(userId: string): Promise<void> {
  while (true) {
    if (!navigator.onLine) throw new Error('Synchronization requires an internet connection. Local changes are safe on this device.');
    const front = await db.operation_queue
      .where('[user_id+created_at]')
      .between([userId, Dexie.minKey], [userId, Dexie.maxKey])
      .first();
    if (!front) return;
    if (front.status !== 'saved_locally') {
      throw new Error('A local change is not ready to upload. Synchronization was stopped to protect your data.');
    }
    const { error } = await syncOperation(front);
    if (error) throw error;
    await db.operation_queue.delete(front.id);
    await emit(userId);
  }
}

async function syncOperation(op: OperationQueueItem): Promise<{ error: Error | null }> {
  try {
    const table = tableFor(op.entity_type);
    const payload = withRemoteSyncFields(op);

    if (op.entity_type === 'time_log' && op.operation === 'delete') {
      const { error } = await supabase.from(table).upsert(payload);
      return { error: error ? new Error(error.message) : null };
    }

    if (op.operation === 'create' || op.operation === 'update' || op.operation === 'archive' || op.operation === 'unarchive') {
      const { error } = await supabase.from(table).upsert(payload);
      return { error: error ? new Error(error.message) : null };
    }

    return { error: new Error(`Unsupported operation: ${op.operation}`) };
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
}

function tableFor(entityType: EntityType): 'projects' | 'tasks' | 'time_logs' {
  if (entityType === 'project') return 'projects';
  if (entityType === 'task') return 'tasks';
  return 'time_logs';
}

function withRemoteSyncFields(op: OperationQueueItem): Record<string, unknown> {
  return op.payload as Record<string, unknown>;
}

async function hydrateFromRemote(userId: string): Promise<void> {
  if (!navigator.onLine) throw new Error('Remote synchronization requires an internet connection.');

  const [projects, tasks, timeLogs] = await Promise.all([
    fetchAllRows<Project>('projects', userId),
    fetchAllRows<Task>('tasks', userId),
    fetchAllRows<TimeLog>('time_logs', userId)
  ]);

  await db.transaction('rw', [db.projects, db.tasks, db.time_logs, db.operation_queue, db.log_aggregates], async () => {
    // Local writes also include operation_queue in their transaction, so edits
    // cannot slip between this check and replacement. Keep entire dirty rows,
    // including soft-deleted logs, rather than merging individual fields.
    const pending = await db.operation_queue.where('user_id').equals(userId).toArray();
    const dirtyIds = (type: EntityType) => new Set(pending.filter((op) => op.entity_type === type).map((op) => op.entity_id));
    await replaceSyncedRows(db.projects, userId, projects, dirtyIds('project'));
    await replaceSyncedRows(db.tasks, userId, tasks, dirtyIds('task'));
    await replaceSyncedRows(db.time_logs, userId, timeLogs, dirtyIds('time_log'));
    await rebuildLogAggregates(userId);
  });
}

async function replaceSyncedRows<T extends { id: string; user_id: string }>(
  table: Table<T, string>, userId: string, remoteRows: T[], dirtyIds: Set<string>
): Promise<void> {
  await table.where('user_id').equals(userId).filter((row) => !dirtyIds.has(row.id)).delete();
  const cleanRows = remoteRows.filter((row) => !dirtyIds.has(row.id));
  if (cleanRows.length) await table.bulkPut(cleanRows);
}

async function fetchAllRows<T>(table: 'projects' | 'tasks' | 'time_logs', userId: string, pageSize = 1000): Promise<T[]> {
  const rows: T[] = [];

  for (let from = 0; ; from += pageSize) {
    const to = from + pageSize - 1;
    const { data, error } = await supabase
      .from(table)
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: true })
      .range(from, to);

    if (error) {
      throw error;
    }

    const page = (data ?? []) as T[];
    rows.push(...page);

    if (page.length < pageSize) {
      break;
    }
  }

  return rows;
}
