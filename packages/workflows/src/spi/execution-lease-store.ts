import type { ExecutionRunView, RecoveryAdmission, Lock } from '../execution-lifecycle';

export interface ExecutionLeaseStore {
  acquire(path: string): Lock;
  claimInterrupted(run: ExecutionRunView, claim: RecoveryAdmission): boolean;
  recoveryAdmissionUnknown?(run: ExecutionRunView): boolean;
}
