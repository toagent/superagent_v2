import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSqliteLeaseStore } from '@archon/core/workflows/sqlite-lease-store';
import * as lc from '@archon/workflows/execution-lifecycle';
import type { ExecutionLeaseStore } from '@archon/workflows/spi';
import { home } from '../config';

/** fail-closed 读取恢复围栏，替代内核直接探查 SUPERAGENT_HOME。 */
function admissionAt(run: lc.ExecutionRunView, path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    const c = JSON.parse(readFileSync(path, 'utf8')) as
      | (Partial<Omit<lc.RecoveryAdmission, 'owner'>> & {
          owner?: lc.RecoveryAdmission['owner'] | null;
        })
      | null;
    const o = c?.owner;
    if (
      !c ||
      typeof c.token !== 'string' ||
      !(c.started_at === null || typeof c.started_at === 'string') ||
      (o !== undefined && (!o || typeof o.pid !== 'number' || typeof o.host !== 'string'))
    )
      return true;
    return lc.sameRecoveryOwner(run, {
      token: c.token,
      started_at: c.started_at,
      owner: o ?? undefined,
    });
  } catch {
    return true;
  }
}

export const createSuperagentLeaseStore = (
  archonRoot?: string,
  saRoot?: string
): ExecutionLeaseStore => ({
  acquire: lc.executionLock,
  claimInterrupted: (run, claim) =>
    createSqliteLeaseStore(archonRoot ?? home().archon).claimInterrupted(run, claim),
  recoveryAdmissionUnknown: run => {
    const sa = saRoot ?? process.env.SUPERAGENT_HOME;
    return (
      lc.recoveryAdmissionUnknown(run) ||
      Boolean(
        archonRoot && admissionAt(run, join(archonRoot, 'execution-admissions', `${run.id}.json`))
      ) ||
      Boolean(sa && admissionAt(run, join(sa, 'runs', `${run.id}.recovery`)))
    );
  },
});
