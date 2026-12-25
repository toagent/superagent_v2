import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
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
