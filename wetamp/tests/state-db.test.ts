import { afterEach, describe, expect, test } from 'bun:test';
import {
  readPolicyAttempts,
  writePolicyAttempts,
} from '../../packages/workflows/src/provider-attempts';
import { importState } from '../src/state-import';
import { DecisionStore } from '../src/decisions';
import { listStateAsks } from '../src/state-db';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listStateRunIds, openStateDb, upsertRun, withStateTransaction } from '../src/state-db';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('state db', () => {
  test('creates WAL schema and writes atomically', () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-state-'));
    roots.push(root);
    const path = join(root, 'state.db');
    withStateTransaction(
      db =>
        upsertRun(db, {
          run_id: 'r1',
          archon_run_id: 'a1',
          repo: 'repo',
          branch: 'main',
          workflow: 'sa',
          status: 'running',
          ledger_json: '{}',
          source_mtime: 1,
          source_hash: 'h',
          updated_at: new Date().toISOString(),
        }),
      path
    );
    expect(listStateRunIds(path)).toEqual(['r1']);
    const db = openStateDb(path);
    expect((db.query('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe(
      'wal'
    );
    db.close();
  });

  test('rollback leaves no partial state', () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-state-'));
    roots.push(root);
    const path = join(root, 'state.db');
    expect(() =>
      withStateTransaction(db => {
        db.run("INSERT INTO runs VALUES ('x','a','r','b','w',NULL,'running','{}',1,'h','now')");
        throw new Error('stop');
      }, path)
    ).toThrow('stop');
    expect(listStateRunIds(path)).toEqual([]);
  });
});

test('legacy asks and attempt settlement survive repeated imports and receipt rollback', () => {
  const root = mkdtempSync(join(tmpdir(), 'sa-state-'));
  roots.push(root);
  const saved = [process.env.SUPERAGENT_HOME, process.env.ARCHON_HOME];
  Object.assign(process.env, { SUPERAGENT_HOME: root, ARCHON_HOME: root });
  try {
    writeFileSync(join(root, 'asks.json'), JSON.stringify({ 'r:approval': { status: 'pending' } }));
    expect(importState().asks).toBe(1);
    expect(importState().asks).toBe(0);
    const store = new DecisionStore(join(root, 'decisions'));
    expect(() =>
      store.transaction(
        () => {
          throw new Error('abort');
        },
        { 'r:approval': { status: 'yes' } }
      )
    ).toThrow('abort');
    expect(listStateAsks()[0]?.status).toBe('pending');
    store.transaction(() => {}, { 'r:approval': { status: 'yes' } });
    expect(importState().asks).toBe(0);
    expect(listStateAsks()[0]?.status).toBe('yes');
    const attempt = {
      id: 'one',
      node: 'code',
      provider: 'codex',
      model: 'm',
      status: 'started',
    } as const;
    writePolicyAttempts(root, [attempt]);
    writePolicyAttempts(root, [{ ...attempt, status: 'completed' }]);
    expect(readPolicyAttempts(root)[0]?.status).toBe('completed');
    const db = openStateDb();
    try {
      expect(db.query('SELECT status FROM policy_attempts').all()).toEqual([
        { status: 'completed' },
      ]);
    } finally {
      db.close();
    }
  } finally {
    ['SUPERAGENT_HOME', 'ARCHON_HOME'].forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    });
  }
});
