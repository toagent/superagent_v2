import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';

type SqliteDatabase = import('bun:sqlite').Database;

export interface StateRun {
  run_id: string;
  archon_run_id: string;
  repo: string;
  branch: string;
  workflow: string;
  started_at?: string | null;
  status: string;
  ledger_json: string;
  source_mtime: number;
  source_hash: string;
  updated_at: string;
}

export interface StateAsk {
  key: string;
  run_id: string;
  hold: string;
  status: string;
  ask_json: string;
  generation?: number | null;
  updated_at: string;
}

export function stateDbPath(sa = process.env.SUPERAGENT_HOME): string {
  if (!sa) throw new Error('SUPERAGENT_HOME unset');
  return join(sa, 'state.db');
}

export function openStateDb(path = stateDbPath()): SqliteDatabase {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.run('PRAGMA busy_timeout = 5000');
  db.run('PRAGMA journal_mode = WAL');
  db.run(`
    CREATE TABLE IF NOT EXISTS runs (
      run_id TEXT PRIMARY KEY, archon_run_id TEXT NOT NULL, repo TEXT NOT NULL,
      branch TEXT NOT NULL, workflow TEXT NOT NULL, started_at TEXT, status TEXT NOT NULL,
      ledger_json TEXT NOT NULL, source_mtime INTEGER NOT NULL, source_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS runs_started_at_id ON runs(started_at, archon_run_id);
    CREATE INDEX IF NOT EXISTS runs_status_started_at ON runs(status, started_at);
    CREATE TABLE IF NOT EXISTS unreadable_ledgers(run_id TEXT PRIMARY KEY,error TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS decision_states (root TEXT PRIMARY KEY, state_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS asks (
      key TEXT PRIMARY KEY, run_id TEXT NOT NULL, hold TEXT NOT NULL, status TEXT NOT NULL,
      ask_json TEXT NOT NULL, generation INTEGER, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS asks_run_hold_status ON asks(run_id, hold, status);
    CREATE TABLE IF NOT EXISTS policy_attempts (
      run_id TEXT NOT NULL, node TEXT NOT NULL, attempt_id TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL,
      tokens_json TEXT, failure TEXT, reassignment_json TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY (run_id, node, attempt_id)
    );
    CREATE INDEX IF NOT EXISTS policy_attempts_run_node ON policy_attempts(run_id, node);
    CREATE TABLE IF NOT EXISTS state_sources (
      source_path TEXT PRIMARY KEY, source_mtime INTEGER NOT NULL, source_hash TEXT NOT NULL,
      imported_at TEXT NOT NULL
    );
  `);
  return db;
}

export const initStateDb = openStateDb;
export const getStateDb = openStateDb;
export const stateTransaction = withStateTransaction;

export function withStateTransaction<T>(fn: (db: SqliteDatabase) => T, path?: string): T {
  const db = openStateDb(path);
  try {
    db.run('BEGIN IMMEDIATE');
    try {
      const result = fn(db);
      db.run('COMMIT');
      return result;
    } catch (error) {
      db.run('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

export const sourceHash = (content: string): string =>
  createHash('sha256').update(content).digest('hex');

export function upsertRun(db: SqliteDatabase, run: StateRun): void {
  db.query(
    `INSERT INTO runs
    (run_id, archon_run_id, repo, branch, workflow, started_at, status, ledger_json,
     source_mtime, source_hash, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET archon_run_id=excluded.archon_run_id,
      repo=excluded.repo, branch=excluded.branch, workflow=excluded.workflow,
      started_at=excluded.started_at, status=excluded.status, ledger_json=excluded.ledger_json,
      source_mtime=excluded.source_mtime, source_hash=excluded.source_hash,
      updated_at=excluded.updated_at`
  ).run(
    run.run_id,
    run.archon_run_id,
    run.repo,
    run.branch,
    run.workflow,
    run.started_at ?? null,
    run.status,
    run.ledger_json,
    run.source_mtime,
    run.source_hash,
    run.updated_at
  );
}

export function getStateRun(runId: string, path?: string): StateRun | null {
  const db = openStateDb(path);
  try {
    return db.query('SELECT * FROM runs WHERE run_id = ?').get(runId) as StateRun | null;
  } finally {
    db.close();
  }
}

export function listStateRunIds(path?: string): string[] {
  const db = openStateDb(path);
  try {
    return (
      db.query('SELECT run_id FROM runs ORDER BY started_at, run_id').all() as { run_id: string }[]
    ).map(r => r.run_id);
  } finally {
    db.close();
  }
}

export function upsertAsk(db: SqliteDatabase, ask: StateAsk): void {
  db.query(
    `INSERT INTO asks (key, run_id, hold, status, ask_json, generation, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET run_id=excluded.run_id,
    hold=excluded.hold, status=excluded.status, ask_json=excluded.ask_json,
    generation=excluded.generation, updated_at=excluded.updated_at`
  ).run(
    ask.key,
    ask.run_id,
    ask.hold,
    ask.status,
    ask.ask_json,
    ask.generation ?? null,
    ask.updated_at
  );
}

export function listStateAsks(path?: string): StateAsk[] {
  const db = openStateDb(path);
  try {
    return db.query("SELECT * FROM asks WHERE status!='removed' ORDER BY key").all() as StateAsk[];
  } finally {
    db.close();
  }
}
