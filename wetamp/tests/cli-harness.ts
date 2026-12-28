import type { RunView } from '../src/archon';

import { afterEach, beforeEach, spyOn } from 'bun:test';

import * as coordModule from '../src/coord';
import * as launcherModule from '../src/launcher';

import { Database } from 'bun:sqlite';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import * as archonMod from '../src/archon';
import * as cliMod from '../src/cli';
import * as gcMod from '../src/gc';

import { ledgerPath, type Ledger } from '../src/cli';
import { loadTiers, WETAMP } from '../src/config';

import { buildWorkflow, engineHash, generate } from '../src/generate';
import { milestones } from '../src/plan';

import { gitRepo, sh, tmp } from './helpers';
import { fixtureArchon } from './fixtures/archon-stub';

const req = createRequire(import.meta.url);
const generatorModule = req('../src/generate.ts') as typeof import('../src/generate');
const realGenerate = generate;
const fastGenerate = (...args: Parameters<typeof generate>): ReturnType<typeof generate> => {
  const [plan, run, fake = false, previousHash, carried, delivery, engineSnapshot, routingState] =
    args;
  const dir = join(process.env.SUPERAGENT_HOME!, 'gen', run);
  const workflow = `sa-${run}`;
  const archon = join(dir, '.archon');
  if (previousHash !== undefined) {
    if (existsSync(archon)) renameSync(archon, `${archon}.old`);
    rmSync(join(dir, 'review-checkpoints'), { recursive: true, force: true });
  }
  const workflowDir = join(archon, 'workflows', workflow);
  mkdirSync(workflowDir, { recursive: true });
  writeFileSync(
    join(workflowDir, `${workflow}.yaml`),
    Bun.YAML.stringify(
      buildWorkflow(
        plan,
        milestones(plan),
        run,
        dir,
        fake,
        Date.now(),
        loadTiers(),
        carried,
        delivery,
        engineSnapshot,
        routingState
      )
    )
  );
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan));
  writeFileSync(join(dir, 'engine.json'), JSON.stringify({ fake }));
  return {
    dir,
    workflow,
    config: join(dir, 'run-config.yaml'),
    engine_hash: engineHash(),
    engine_commit: 'a'.repeat(40),
  };
};
const engineRecoverLock = () => {
  const root = join(process.env.ARCHON_HOME ?? '', 'execution-admissions');
  mkdirSync(root, { recursive: true });
  return archonMod.lock(join(root, 'r.lock'));
};
const BIN = join(import.meta.dir, '..', 'bin', 'superagent');
const fixtureDecision = (
  kind: 'advance' | 'debt' | 'repair' | 'block',
  reason: string | null = null
) => ({
  kind,
  reason,
  evidence: [],
  debt: [],
});
let engineBoundary: ReturnType<typeof spyOn<typeof coordModule, 'cleanEngine'>> | undefined;
const cleanEngine = coordModule.cleanEngine;
const isolatedEnvKeys = [
  'HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'BUN_OPTIONS',
  'SUPERAGENT_MEMORY',
  'GIT_CONFIG_GLOBAL',
  'SA_ARCHON_BIN',
  'SA_ENGINE_AUTO_PROMOTE',
  'SA_GITLEAKS_CONFIG',
  'SA_SUPERVISOR',
  'SA_NO_AUTO_SHARD',
  'SUPERAGENT_WRITE_ROOTS',
  'AGENT_SUPERVISOR_STATE',
  'SUPERAGENT_HOME',
  'ARCHON_HOME',
] as const;
const originalEnv = Object.fromEntries(isolatedEnvKeys.map(key => [key, process.env[key]]));
beforeEach(() => {
  // Scratch commits must not execute the operator's unrelated global Git hooks
  // or signing setup. Repository-local configuration still applies.
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.SA_GITLEAKS_CONFIG = join(WETAMP, 'secrets', 'gitleaks.toml');
});
const fixtureSpies: { mockRestore(): void }[] = [];
let fixtureCaller: ReturnType<typeof coordModule.caller> | undefined;
const restoreFixtures = (): void => {
  for (const spy of fixtureSpies.splice(0).reverse()) spy.mockRestore();
};
afterEach(() => {
  restoreFixtures();
  for (const key of isolatedEnvKeys) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  engineBoundary?.mockRestore();
  engineBoundary = undefined;
});
const run = (status: RunView['status'], extra: Partial<RunView> = {}): RunView => ({
  id: 'r',
  status,
  ...(status === 'running'
    ? { metadata: { execution_owner: { host: hostname(), pid: process.pid } } }
    : {}),
  ...extra,
});

function stub(
  responses: RunView[],
  identity?: launcherModule.Launcher
): {
  dir: string;
  root: string;
  ledger: Ledger;
  calls: () => string[];
  due: ReturnType<typeof spyOn<typeof archonMod, 'dueWorkflowContinuations'>>;
  gc: ReturnType<typeof spyOn<typeof gcMod, 'gc'>>;
  scratch: ReturnType<typeof spyOn<typeof gcMod, 'scratchClean'>>;
} {
  restoreFixtures();
  fixtureSpies.push(spyOn(launcherModule, 'launcher').mockReturnValue(identity));
  const root = tmp();
  sh('git init -q -b fixture', root);
  // These tests isolate recovery calls; cleanEngine itself has real dirty/committed fixtures in coord.test.ts.
  engineBoundary?.mockRestore();
  engineBoundary = spyOn(coordModule, 'cleanEngine').mockReturnValue('a'.repeat(40));
  const dir = join(root, 'stub');
  mkdirSync(join(dir, 'used'), { recursive: true });
  responses.forEach((r, i) =>
    writeFileSync(join(dir, `get-${String(i).padStart(3, '0')}.json`), JSON.stringify(r))
  );
  const bin = join(dir, 'archon');
  writeFileSync(
    bin,
    `#!/usr/bin/env bash\nif [[ "$1 $2" == "workflow runs" ]]; then printf '%s\\n' '{"runs":[]}'; exit 0; fi\nexec '${process.execPath}' '${join(import.meta.dir, 'fixtures/archon-stub.ts')}' '${dir}' "$@"\n`
  );
  chmodSync(bin, 0o755);
  const home = join(root, 'home');
  mkdirSync(join(home, 'runs'), { recursive: true });
  mkdirSync(join(home, 'archon'), { recursive: true });
  Object.assign(process.env, {
    // Memory selection/reflection has its own tests; it must not run in CLI control fixtures.
    SUPERAGENT_MEMORY: 'off',
    SA_ARCHON_BIN: bin,
    SUPERAGENT_HOME: home,
    ARCHON_HOME: join(home, 'archon'),
    AGENT_SUPERVISOR_STATE: join(root, 'sv-state'),
  });
  let elapsed = 0;
  const due = spyOn(archonMod, 'dueWorkflowContinuations').mockReturnValue(['r']),
    scratch = spyOn(gcMod, 'scratchClean').mockReturnValue([]),
    gc = spyOn(gcMod, 'gc').mockReturnValue([]);
  fixtureSpies.push(
    // Scratch cleanup has dedicated real-process coverage in scratch.test.ts.
    // Control fixtures must not scan or clean unrelated operator sessions.
    scratch,
    gc,
    spyOn(cliMod.waitClock, 'now').mockImplementation(() => Date.now() + elapsed),
    spyOn(cliMod.waitClock, 'sleep').mockImplementation(ms => {
      elapsed += ms;
    }),
    spyOn(coordModule, 'caller').mockReturnValue(
      identity ? coordModule.caller() : (fixtureCaller ??= coordModule.caller())
    ),
    due,
    spyOn(archonMod, 'archon').mockImplementation((args, _cwd, intent) => {
      if (args[1] === 'wait') elapsed += Number(args[args.indexOf('--timeout') + 1]) * 1000;
      if (intent) {
        // The stub launch has no surviving executor, just like its executable entry.
        const reservation = JSON.parse(readFileSync(intent.path, 'utf8'));
        writeFileSync(
          intent.path,
          JSON.stringify({
            ...reservation,
            pid: 2 ** 22 + 1,
            pid_start: 'fixture',
            host: hostname(),
          })
        );
      }
      return fixtureArchon(dir, args);
    }),
    spyOn(archonMod, 'archonDetached').mockImplementation(args => {
      fixtureArchon(dir, args);
      return process.pid;
    })
  );
  const ledger: Ledger = {
    run_id: 'sa1',
    engine_hash: engineHash(),
    archon_run_id: 'r',
    plan: '',
    gen_dir: join(root, 'gen'),
    repo: root,
    branch: 'sa/sa1',
    workflow: 'sa-sa1',
    console: 'claude',
    started_at: '',
    transcript: '',
    log: '',
    recoveries: [],
    controller: coordModule.coord().claim(coordModule.repoScope(root), coordModule.caller())
      .controller,
  };
  writeFileSync(join(home, 'runs', 'sa1.json'), JSON.stringify(ledger));
  mkdirSync(join(root, 'gen', 'hints'), { recursive: true });
  writeFileSync(
    join(root, 'gen', 'plan.json'),
    JSON.stringify({ packages: [{ id: 'core' }, { id: 'api' }] })
  );
  const calls = (): string[] =>
    existsSync(join(dir, 'calls'))
      ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n')
      : [];
  return { dir, root, ledger, calls, due, gc, scratch };
}

function activateEngineFixture(s: ReturnType<typeof stub>): string {
  const snapshot = realpathSync(join(WETAMP, '..')),
    engine = join(s.root, 'home', 'engine');
  mkdirSync(engine, { recursive: true });
  symlinkSync(snapshot, join(engine, 'current'));
  process.env.SA_ENGINE_AUTO_PROMOTE = '0';
  s.ledger.engine_snapshot = snapshot;
  writeFileSync(ledgerPath(s.ledger.run_id), JSON.stringify(s.ledger));
  return snapshot;
}
const humanWait = (resumeAt = '2099-01-01T00:00:00.000Z'): RunView =>
  run('paused', {
    metadata: {
      wait: {
        nodeId: 'human-m2',
        kind: 'event',
        event: 'sa.human.m2',
        resumeAt,
        waitingSince: '2026-11-01T00:00:00.000Z',
      },
    },
  });

const LOST = { host: hostname(), pid: 2 ** 22 + 1 };
/** archon.db 的 runs 表（只含 recover 读写的列），行 r 处于指定状态、metadata 记着 owner。 */
function runsDb(
  owner: { host: string; pid: number },
  status: RunView['status'] = 'running'
): Database {
  const db = new Database(join(process.env.ARCHON_HOME ?? '', 'archon.db'));
  db.run(
    'create table remote_agent_workflow_runs (id text, status text, metadata text, started_at text)'
  );
  db.run("insert into remote_agent_workflow_runs values ('r', ?, ?, null)", [
    status,
    JSON.stringify({ execution_owner: owner }),
  ]);
  return db;
}

function revisionDb(): Database {
  const db = new Database(join(process.env.ARCHON_HOME ?? '', 'archon.db'));
  db.exec(`create table remote_agent_workflow_runs (id text, status text, last_activity_at text, completed_at text, metadata text);
    create table remote_agent_workflow_events (workflow_run_id text);`);
  db.run("insert into remote_agent_workflow_runs values ('r', 'completed', 'a', 'b', '{}')");
  return db;
}

/** 后台子进程（signal/wake）异步写 calls：轮询到出现为止。 */
async function eventually(calls: () => string[], prefix: string): Promise<string | undefined> {
  for (let i = 0; i < 40; i++) {
    const hit = calls().find(c => c.startsWith(prefix));
    if (hit) return hit;
    await Bun.sleep(50);
  }
  return undefined;
}

/** main() 打印的 stdout 文本。 */
function captured(fn: () => number): { code: number; out: string } {
  const spy = spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    const code = fn();
    return { code, out: spy.mock.calls.map(c => String(c[0])).join('\n') };
  } finally {
    spy.mockRestore();
  }
}
const featureRepo = (root: string): string => {
  const repo = gitRepo(root);
  sh('git switch -qc feature/fixture', repo);
  return repo;
};

export {
  BIN,
  activateEngineFixture,
  captured,
  cleanEngine,
  engineBoundary,
  engineRecoverLock,
  eventually,
  fastGenerate,
  featureRepo,
  fixtureCaller,
  fixtureDecision,
  fixtureSpies,
  generatorModule,
  humanWait,
  LOST,
  realGenerate,
  restoreFixtures,
  revisionDb,
  run,
  runsDb,
  stub,
};
