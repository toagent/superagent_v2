import type { ExecutionLeaseStore } from '@archon/workflows/spi';
import { executionLock } from '@archon/workflows/execution-lifecycle';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import type { ExecutionRunView, RecoveryAdmission } from '@archon/workflows/execution-lifecycle';

export type SqliteLeaseDatabase = InstanceType<typeof Database>;

/** Open the CLI host database through the core adapter so callers do not depend on bun:sqlite. */
export function openSqliteLeaseDatabase(
  root: string,
  options: ConstructorParameters<typeof Database>[1] = { readonly: true }
): SqliteLeaseDatabase {
  if (process.env.DATABASE_URL)
    throw new Error('SQLite adapter cannot open a PostgreSQL-backed run');
  return new Database(join(root, 'archon.db'), options);
}

/** SQLite CLI host adapter. The engine validated liveness and reconciliation before this CAS. */
export function claimInterruptedExecution(
  root: string,
  run: ExecutionRunView,
  claim: RecoveryAdmission
): boolean {
  if (process.env.DATABASE_URL)
    throw new Error('interrupted execution: SQLite adapter cannot mutate a PostgreSQL run');
  const o = run.metadata?.execution_owner;
  if (!o) return false;
  const db = openSqliteLeaseDatabase(root, { create: false, readwrite: true });
  try {
    const r = db.run(
      `update remote_agent_workflow_runs set status='failed',
             metadata=json_set(metadata,'$.execution_admission',json(?))
             where id=? and status='running'
             and json_extract(metadata,'$.execution_owner.pid')=?
             and json_extract(metadata,'$.execution_owner.host')=?
             and json_extract(metadata,'$.execution_owner.uid') is ?
             and (started_at is ? or julianday(started_at)=julianday(?))
             and json_extract(metadata,'$.execution_admission.token') is ?`,
      [
        JSON.stringify(claim),
        run.id,
        o.pid,
        o.host,
        o.uid ?? null,
        run.started_at ?? null,
        run.started_at ?? null,
        run.metadata?.execution_admission?.token ?? null,
      ]
    );
    return r.changes === 1;
  } finally {
    db.close();
  }
}

export function createSqliteLeaseStore(root: string): ExecutionLeaseStore {
  return {
    acquire: executionLock,
    claimInterrupted: (run, claim) => claimInterruptedExecution(root, run, claim),
  };
}
