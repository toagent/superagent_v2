import type { RunView } from '../src/archon';

import { describe, expect, spyOn, test } from 'bun:test';

import * as launcherModule from '../src/launcher';
import * as relay from '../src/relay-quota';

import { Database } from 'bun:sqlite';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

import * as fs from 'node:fs';
import * as archonMod from '../src/archon';
import * as cliMod from '../src/cli';
import { Intake, intakeRoot } from '../src/intake';
import { nativeIntake } from '../src/intake-hook';

import {
  classify,
  classifyRun,
  decisionQuestion,
  EXIT,
  EXIT_ALIAS_DRIFT,
  EXIT_USAGE,
  HOLD_POLICY,
  ledgerPath,
  loadLedger,
  main,
  type Hold,
  type Ledger,
  type Policy,
} from '../src/cli';
import { mergeCli } from '../src/cli-subcommands';
import { renderAliases, loadTiers, resolveRoute, WETAMP } from '../src/config';

import { engineHash } from '../src/generate';
import { type Plan } from '../src/plan';

import { fixturePlan, gitRepo, sh, tmp } from './helpers';
import { fixtureArchon, fixtureOptions } from './fixtures/archon-stub';
import { nativeSpawnSync } from './preload';

import {
  captured,
  cleanEngine,
  engineBoundary,
  eventually,
  fastGenerate,
  featureRepo,
  fixtureDecision,
  fixtureSpies,
  generatorModule,
  humanWait,
  LOST,
  run,
  stub,
} from './cli-harness';

describe('verbs (archon stub)', () => {
  test('gc 透传预览参数，定时维护到期时汇总事件清理结果', () => {
    stub([]);
    const compact = spyOn(archonMod, 'compactWorkflowEvents');
    try {
      for (const dry of [true, false]) {
        const { out } = captured(() => main(['gc', ...(dry ? ['--dry-run'] : []), '--json']));
        expect(JSON.parse(out)).toMatchObject({ gc: [], archon_events: { action: 'skipped' } });
        expect(Boolean(compact.mock.calls.at(-1)?.[0])).toBe(dry);
      }
      const result = cliMod.maintenanceTick(process.env.SUPERAGENT_HOME!, {
        memory: () => {},
        gc: () => [],
        scratch: () => [],
      });
      expect(result.gc).toMatchObject({ archon_events: { action: 'skipped' } });
      expect(compact).toHaveBeenCalledTimes(3);
    } finally {
      compact.mockRestore();
    }
  });
  const abandon = (...ids: string[]) =>
    captured(() => main(['abandon', ...ids, '--reason', 'obsolete']));
  // prettier-ignore
  test('abandon isolates invalid runs, preserves decide rejection, and filters --mine', () => {
    const s = stub([run('failed')]);
    const other = { ...s.ledger.controller!, pid: s.ledger.controller!.pid + 1 };
    writeFileSync(ledgerPath('sa1'), JSON.stringify({ ...s.ledger, controller: other }));
    const mixed = abandon('missing', 'sa1').out;
    expect(mixed).toContain('"type": "unknown_run"'); expect(mixed).toContain('"type": "not_controller"');
    const own = stub([run('failed')]);
    const started_at = '2026-01-01T00:00:00Z';
    writeFileSync(ledgerPath('sa1'), JSON.stringify({ ...own.ledger, started_at }));
    writeFileSync(ledgerPath('sa2'), JSON.stringify({ ...own.ledger, run_id: 'sa2', controller: other, started_at }));
    const selected = captured(() => main(['abandon', '--mine', '--status', 'failed,cancelled', '--before', '20260102', '--reason', 'obsolete']));
    expect(selected.out).toContain('"runs": [\n    "sa1"');
    expect(selected.out).not.toContain('"sa2"');
    expect(loadLedger('sa1').rejected).toBe('r');
    expect(loadLedger('sa2').rejected).toBeUndefined();
    expect(captured(() => main(['abandon', '--mine', '--status', 'failed', '--before', '2026-01-02', '--reason', 'obsolete'])).out).toContain('"type": "already_abandoned"');
    for (const bad of ['2026-02-31', '20261301', ''])
      expect(() => main(['abandon', '--mine', '--status', 'failed', '--before', bad, '--reason', 'obsolete'])).toThrow();
    stub([humanWait()]);
    captured(() => main(['decide', 'sa1', 'reject']));
    expect(captured(() => main(['recover', 'sa1'])).out).not.toContain('run was abandoned');
  });
  test('cancel records an operational reason on its append-only receipt', () => {
    stub([run('running')]);
    expect(captured(() => main(['cancel', 'sa1', '--reason', 'superseded'])).code).toBe(0);
    expect(loadLedger('sa1').intervention_events?.at(-1)).toMatchObject({
      action: 'cancel',
      ok: true,
      reason: 'superseded',
    });
  });
  test('cancel without reason records unstated and rejects labels outside the closed set', () => {
    stub([run('running')]);
    expect(() => main(['cancel', 'sa1', '--reason', 'invented_label'])).toThrow(
      'operational label'
    );
    expect(captured(() => main(['cancel', 'sa1'])).code).toBe(0);
    expect(loadLedger('sa1').intervention_events?.at(-1)).toMatchObject({
      action: 'cancel',
      ok: true,
      reason: 'unstated',
    });
  });
  test('cancel rejects free text and credential-shaped reasons before any action', () => {
    const s = stub([run('running')]);
    expect(() => main(['cancel', 'sa1', '--reason', 'token=secret'])).toThrow('operational label');
    expect(s.calls()).toHaveLength(0);
  });
  test('status prints summary and exits with the classified code', () => {
    stub([
      run('paused', {
        metadata: {
          wait: { nodeId: 'human-m1', kind: 'event', event: 'sa.human.m1', resumeAt: 't' },
        },
      }),
    ]);
    expect(main(['status', 'sa1'])).toBe(EXIT.held);
  });
  test('cancel: a running run goes through archon workflow cancel with the archon run id', () => {
    const s = stub([run('running')]);
    expect(captured(() => main(['cancel', 'sa1'])).code).toBe(0);
    expect(s.calls()).toContain('workflow cancel r --json');
    expect(s.calls().some(c => c.startsWith('workflow abandon'))).toBe(false);
    expect(loadLedger('sa1').intervention_events?.at(-1)?.reason).toBe('unstated');
  });
  test('cancel: a paused or failed run is abandoned (the engine refuses cancel for them)', () => {
    for (const r of [humanWait(), run('failed')]) {
      const s = stub([r]);
      expect(captured(() => main(['cancel', 'sa1'])).code).toBe(0);
      expect(s.calls()).toContain('workflow abandon r --json');
      expect(s.calls().some(c => c.startsWith('workflow cancel'))).toBe(false);
    }
  });
  test('cancel: a run that paused between get and cancel returns the refusal without guessing abandon', () => {
    const s = stub([run('running'), humanWait()]);
    const { code, out } = captured(() => main(['cancel', 'sa1']));
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({
      run_id: 'sa1',
      ok: false,
      action: 'cancel',
      error: expect.stringContaining("Cannot cancel run with status 'paused'"),
    });
    expect(s.calls().filter(c => c.startsWith('workflow get'))).toHaveLength(1);
    expect(s.calls().filter(c => /^workflow (cancel|abandon)/.test(c))).toEqual([
      'workflow cancel r --json',
    ]);
  });
  test('cancel: a completed run is refused by abandon and exits 1', () => {
    const s = stub([run('completed')]);
    const { code, out } = captured(() => main(['cancel', 'sa1']));
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({
      run_id: 'sa1',
      ok: false,
      action: 'abandon',
      error: expect.stringContaining("Cannot abandon run with status 'completed'"),
    });
    expect(s.calls()).toContain('workflow abandon r --json');
  });
  test('resume refuses a run whose owner may be alive', () => {
    stub([run('running', { metadata: { execution_owner: { host: 'elsewhere', pid: 1 } } })]);
    expect(main(['resume', 'sa1'])).toBe(EXIT.held);
  });
  test('unknown run id fails clearly', () => {
    stub([]);
    expect(() => main(['wait', 'nope'])).toThrow(/unknown run nope/);
  });
  test('unknown verb prints usage and exits 64', () => {
    expect(main(['frobnicate'])).toBe(64);
  });
});

describe('run (archon stub)', () => {
  // prettier-ignore
  test('19 merge-lock 拒绝新接纳，释放后正常启动', async () => {
    const s = stub([]), repo = featureRepo(s.root), linked = join(s.root, 'task');
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    sh(`git worktree add -qb task/merge-lock "${linked}"`, repo);
    const plan = fixturePlan(s.root, repo, p => { p.delivery_checkout = linked; });
    const { mergeLock } = await import('../src/merge');
    const held = mergeLock(linked);
    if (!held.ok) throw new Error('fixture lock unavailable');
    const before = readdirSync(join(s.root, 'home/runs'));
    const args = ['run', plan, '--fake', '--allow-overlap', 'fixture'];
    try {
      const refused = captured(() => main(args));
      expect(refused.code, refused.out).toBe(75);
      expect(existsSync(join(s.root, 'home/intents'))).toBe(false);
      expect(readdirSync(join(s.root, 'home/runs'))).toEqual(before);
      expect(s.calls().some(c => c.startsWith('workflow run'))).toBe(false);
    } finally { held.release(); }
    expect(captured(() => main(args)).code).toBe(0);
    expect(s.calls().filter(c => c.startsWith('workflow run'))).toHaveLength(1);
  });
  // prettier-ignore
  test('19 对账先落 ledger 再删 intent，merge 仍拦截已迁移 run', async () => {
    const s = stub([run('paused')]), repo = gitRepo(tmp()), linked = join(s.root, 'task');
    sh(`git worktree add -qb task/reconcile "${linked}"`, repo);
    const intents = join(s.root, 'home/intents'), path = join(intents, 'migration.json');
    mkdirSync(intents);
    writeFileSync(path, JSON.stringify({ host: 'fixture', pid: 1, ledger: {
      ...s.ledger, repo, run_id: 'migration', workflow: 'sa-migration',
      started_at: '2026-01-01', delivery: { checkout: linked, branch: 'task/reconcile' },
    } }));
    const db = new Database(join(process.env.ARCHON_HOME!, 'archon.db'));
    db.exec("create table remote_agent_workflow_runs (id text, workflow_name text); insert into remote_agent_workflow_runs values ('r','sa-migration')");
    db.close();
    expect(cliMod.reconcileIntents()).toMatchObject([{ run_id: 'migration', ok: true }]);
    expect(existsSync(path)).toBe(false);
    const out = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await mergeCli(['merge', linked, '--dry-run', '--json'])).toBe(3);
      expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toMatchObject({
        reason: 'run_not_terminal', run_id: 'migration',
      });
    } finally { out.mockRestore(); }
  });
  test('successful start warns after two recent failures with the same typed reason', () => {
    const s = stub([run('failed', { metadata: { stop_reason: { reason: 'launch_failed' } } })]),
      repo = featureRepo(s.root),
      started_at = new Date().toISOString();
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    for (const id of ['old-a', 'old-b'])
      writeFileSync(ledgerPath(id), JSON.stringify({ ...s.ledger, run_id: id, repo, started_at }));
    const out = JSON.parse(
      captured(() =>
        main(['run', fixturePlan(s.root, repo), '--fake', '--allow-overlap', 'fixture'])
      ).out
    );
    expect(out.recent_failures, JSON.stringify(out)).toEqual([
      expect.objectContaining({
        reason: 'launch_failed',
        count: 2,
        action: expect.stringContaining('superagent recover'),
      }),
    ]);
  });
  test.each([
    ['run', 'master', false],
    ['run', 'dev', true],
    ['run', 'release-1.2', false],
    ['quick', 'main', false],
  ] as const)(
    '%s from a linked worktree selects its delivery target (%s, explicit=%p)',
    (command, branch, explicit) => {
      const s = stub([]),
        repo = gitRepo(s.root),
        linked = join(s.root, 'linked worktree');
      process.env.SUPERAGENT_WRITE_ROOTS = s.root;
      engineBoundary!.mockImplementation(() => cleanEngine(repo));
      sh(`git branch -m ${branch} && git worktree add -qb feature/launch '${linked}'`, repo);
      const plan = fixturePlan(s.root, linked, p => {
        p.base_ref = branch;
        if (explicit) p.delivery_checkout = linked;
      });
      const args =
        command === 'run'
          ? ['run', plan]
          : ['quick', '--repo', linked, '--goal', 'x', '--accept', 'true'];
      const result = captured(() => main([...args, '--fake']));
      expect(result.code, result.out).toBe(0);
      const ledger = loadLedger(JSON.parse(result.out).run_id);
      expect(ledger.launch_branch).toBe('feature/launch');
      expect(ledger.delivery).toEqual({
        checkout: fs.realpathSync(explicit ? linked : repo),
        branch: explicit ? 'feature/launch' : branch,
        head: sh('git rev-parse HEAD', repo).trim(),
        ...(explicit ? {} : { require_checkout: true }),
      });
    }
  );
  // prettier-ignore
  test('run rejects an untracked delivery target before generation', () => {
    const s = stub([]), repo = featureRepo(s.root);
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    writeFileSync(join(repo, 'untracked.txt'), 'local');
    const before = readdirSync(join(s.root, 'home/runs'));
    const result = captured(() => main(['run', fixturePlan(s.root, repo)]));
    expect(result.code).toBe(EXIT_USAGE);
    expect(JSON.parse(result.out)).toEqual({
      ok: false, status: 'rejected', reason: 'target_dirty', paths: ['untracked: "untracked.txt"'],
      action: '先 commit/stash 目标检出的改动后重跑',
    });
    expect(readdirSync(join(s.root, 'home/runs'))).toEqual(before);
    expect(s.calls().some(c => c.startsWith('workflow run'))).toBe(false);
  });
  test('BYPASS_CAPACITY run launches with eight active runs and observes low disk', () => {
    const s = stub([]),
      repo = featureRepo(s.root);
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    engineBoundary!.mockImplementation(() => cleanEngine(repo));
    const db = new Database(join(process.env.ARCHON_HOME!, 'archon.db'));
    db.exec('create table remote_agent_workflow_runs (id text, status text)');
    for (let i = 0; i < 8; i++)
      db.query('insert into remote_agent_workflow_runs values (?, ?)').run(String(i), 'running');
    db.close();
    const disk = spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 0, bsize: 4096 } as ReturnType<
      typeof fs.statfsSync
    >);
    const warning = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = captured(() => main(['run', fixturePlan(s.root, repo), '--fake']));
      expect(result.code, result.out).toBe(0);
      expect(s.calls().some(c => c.startsWith('workflow run'))).toBe(true);
      expect(
        warning.mock.calls.flat().some(v => String(v).includes('superagent.disk_observed'))
      ).toBe(true);
    } finally {
      disk.mockRestore();
      warning.mockRestore();
    }
  });
  test.each(['dirty', 'changed'] as const)(
    'P4a failed generation publishes no ledger: %s',
    sample => {
      const s = stub([]),
        repo = featureRepo(s.root),
        engine = gitRepo(tmp());
      process.env.SUPERAGENT_WRITE_ROOTS = s.root;
      engineBoundary!.mockImplementation(() => cleanEngine(engine));
      if (sample === 'dirty') writeFileSync(join(engine, 'dirty'), 'changed');
      const validation = spyOn(archonMod, 'archon').mockImplementation(args => {
        if (sample === 'changed' && args[0] === 'validate')
          sh('git -c user.name=t -c user.email=t@l commit --allow-empty -qm changed', engine);
        return fixtureArchon(s.dir, args);
      });
      const before = readFileSync(ledgerPath('sa1'), 'utf8');
      try {
        const result = captured(() => main(['run', fixturePlan(s.root, repo)]));
        expect(result.code).toBe(1);
        expect(JSON.parse(result.out).reason).toContain(
          sample === 'dirty' ? '工作树不干净' : '引擎提交在生成期间变化'
        );
        expect(readdirSync(join(s.root, 'home/runs'))).toEqual(['sa1.json']);
        expect(readFileSync(ledgerPath('sa1'), 'utf8')).toBe(before);
        expect(s.calls().some(c => c.startsWith('workflow run'))).toBe(false);
      } finally {
        validation.mockRestore();
      }
    }
  );
  for (const detached of [false, true])
    test(`LAND run records plan.repo launch branch, detached=${String(detached)}, with a SHA comparison base`, () => {
      const s = stub([]),
        repo = gitRepo(s.root);
      process.env.SUPERAGENT_WRITE_ROOTS = s.root;
      if (!detached) {
        mkdirSync(join(repo, '.superagent'));
        writeFileSync(
          join(repo, '.superagent/rules.json'),
          JSON.stringify({
            frozen: ['core.txt'],
            required_checks: [{ when: ['core.txt'], check: { cmd: 'required', timeout_s: 1 } }],
          })
        );
        sh(
          'git add .superagent/rules.json && git -c user.name=t -c user.email=t@l commit -qm rules',
          repo
        );
      }
      const sha = sh('git rev-parse HEAD', repo).trim();
      engineBoundary!.mockImplementation(() => cleanEngine(repo));
      const launch = detached ? join(s.root, 'detached') : repo;
      sh(
        detached ? `git worktree add -q --detach '${launch}'` : 'git switch -qc feature/launch',
        repo
      );
      const plan = fixturePlan(s.root, launch, p => {
        p.base_ref = sha;
      });
      const quota = spyOn(relay, 'relayQuota').mockReturnValue({ quota: 'relay fixture' });
      const result = captured(() =>
        main([
          'run',
          plan,
          '--fake',
          ...(!detached ? ['--lint-override', 'approved exception'] : []),
        ])
      );
      expect(JSON.parse(result.out).quota).toBe('relay fixture');
      quota.mockRestore();
      expect(result.code, result.out).toBe(0);
      const id = JSON.parse(result.out).run_id as string;
      const ledger = loadLedger(id);
      expect(ledger.engine_commit).toBe(sha);
      expect(
        JSON.parse(readFileSync(join(ledger.gen_dir, 'engine.json'), 'utf8')).engine_commit
      ).toBe(sha);
      expect(ledger.intervention_events).toEqual([]);
      expect(ledger.launch_branch).toBe(detached ? undefined : 'feature/launch');
      expect(ledger.delivery?.branch).toBe(detached ? 'main' : 'feature/launch');
      expect(JSON.parse(readFileSync(join(ledger.gen_dir, 'plan.json'), 'utf8')).base_ref).toBe(
        sha
      );
      expect(s.calls().find(c => c.startsWith('workflow run'))).toContain(`--from ${sha}`);
      if (!detached) {
        expect(ledger.plan_lint?.override).toBe('approved exception');
        expect(
          JSON.parse(readFileSync(join(ledger.gen_dir, 'plan.json'), 'utf8')).packages[0].accept.at(
            -1
          ).cmd
        ).toBe('required');
        const frozenRules = readFileSync(join(ledger.gen_dir, 'project-rules.json'), 'utf8');
        fixtureSpies.push(spyOn(generatorModule, 'generate').mockImplementation(fastGenerate));
        engineBoundary!.mockReturnValue(sha);
        writeFileSync(
          join(repo, '.superagent/rules.json'),
          JSON.stringify({
            required_checks: [{ when: ['core.txt'], check: { cmd: 'changed', timeout_s: 1 } }],
          })
        );
        Object.assign(ledger, { engine_hash: 'old', workflow_hash: 'old' });
        writeFileSync(ledgerPath(id), JSON.stringify(ledger));
        writeFileSync(
          join(s.dir, 'get-000.json'),
          JSON.stringify(run('failed', { nodes: [{ nodeId: 'code-core', state: 'completed' }] }))
        );
        expect(captured(() => main(['resume', id])).code).toBe(0);
        const resumed = loadLedger(id);
        expect(s.calls().some(call => call.includes('--adopt'))).toBe(true);
        expect(
          JSON.parse(
            readFileSync(join(resumed.gen_dir, 'plan.json'), 'utf8')
          ).packages[0].accept.at(-1).cmd
        ).toBe('required');
        expect(
          JSON.parse(readFileSync(join(resumed.gen_dir, 'project-rules.json'), 'utf8')).rules
            .required_checks[0].check.cmd
        ).toBe('required');
        expect(readFileSync(join(resumed.gen_dir, 'project-rules.json'), 'utf8')).toBe(frozenRules);
      }
    });
  test('E5 run preflight refuses before engine launch and failure ledger records the phase', () => {
    const s = stub([]);
    const repo = join(s.root, 'repo');
    mkdirSync(repo);
    sh('git init -q -b feature/fixture', repo);
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    const result = captured(() => main(['run', fixturePlan(s.root, repo)]));
    expect(result.code).toBe(1);
    const failure = JSON.parse(result.out);
    expect(failure).toMatchObject({
      phase: 'preflight',
      reason: expect.stringContaining('worktree.baseBranch'),
    });
    expect(
      JSON.parse(
        readFileSync(join(s.root, 'home/launch-failures', `${failure.run_id}.json`), 'utf8')
      )
    ).toEqual(failure);
    expect(s.calls().some(c => c.startsWith('workflow run'))).toBe(false);
  });
  test('engine launch rejection is recorded separately from preflight', () => {
    const s = stub([]),
      repo = featureRepo(s.root);
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    fixtureOptions(s.dir, { launchReply: { ok: false, error: 'fixture_launch_rejected' } });
    const result = captured(() => main(['run', fixturePlan(s.root, repo), '--fake']));
    expect(result.code).toBe(1);
    const failure = JSON.parse(result.out);
    expect(failure).toMatchObject({
      phase: 'engine',
      reason: expect.stringContaining('fixture_launch_rejected'),
    });
    expect(
      JSON.parse(
        readFileSync(join(s.root, 'home/launch-failures', `${failure.run_id}.json`), 'utf8')
      )
    ).toEqual(failure);
  });
  const start = (console?: string): string[] => {
    const s = stub([]);
    const repo = featureRepo(s.root);
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    const plan = fixturePlan(s.root, repo, p => (console ? (p.console = console) : undefined));
    const result = captured(() => main(['run', plan, '--json']));
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).coder_routes).toEqual({
      core: { vendor: 'codex', share_source: 'global' },
      api: { vendor: 'codex', share_source: 'global' },
    });
    return s.calls().filter(c => c.startsWith('workflow run'));
  };
  test('delivery defaults: launch succeeds without deadline or budget', () => {
    const s = stub([]),
      repo = featureRepo(s.root);
    fixtureSpies.push(spyOn(generatorModule, 'generate').mockImplementation(fastGenerate));
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    const plan = fixturePlan(s.root, repo, p => {
      delete p.deadline;
      delete p.budget;
    });
    expect(captured(() => main(['run', plan])).code).toBe(0);
  });
  /** workflow run 的 --config 文件里钉住的别名。 */
  const pinned = (call: string): Record<string, unknown> => {
    const m = /--config (\S+)/.exec(call);
    expect(m).not.toBeNull();
    return (
      Bun.YAML.parse(readFileSync(m?.[1] ?? '', 'utf8')) as { aliases: Record<string, unknown> }
    ).aliases;
  };
  const want = renderAliases(loadTiers());
  test('run freezes the launcher console with explicit precedence', () => {
    expect(launcherModule.cliOf(['/bin/agy'], true)).toEqual({ kind: 'agy', headless: false });
    expect(launcherModule.cliOf(['/bin/agy', '--print', 'task'], true)).toEqual({
      kind: 'agy',
      headless: true,
    });
    expect(launcherModule.cliOf(['/bin/opencode'], true)).toBeNull();
    for (const [client, explicit, expected] of [
      ['agy', undefined, 'gemini'],
      ['codex', undefined, 'claude'],
      ['claude', undefined, 'claude'],
      ['agy', 'claude', 'claude'],
      ['codex', 'codex', 'codex'],
    ] as const) {
      const identity = launcherModule.inspectProcess(process.pid);
      expect(identity.state).toBe('online');
      const s = stub([], {
        client,
        pid: process.pid,
        pid_start: identity.start,
        tty: null,
        cwd: process.cwd(),
        host: hostname(),
      });
      const repo = featureRepo(s.root);
      process.env.SUPERAGENT_WRITE_ROOTS = s.root;
      const path = fixturePlan(s.root, repo, plan => {
        if (explicit) plan.console = explicit;
        else delete plan.console;
      });
      const started = captured(() => main(['run', path, '--json']));
      expect(started.code).toBe(0);
      const ledger = loadLedger(JSON.parse(started.out).run_id);
      expect(ledger.controller?.client).toBe(client);
      expect(cliMod.planOf(ledger).console).toBe(expected);
      if (expected === 'gemini') {
        const call = s.calls().find(c => c.startsWith('workflow run'))!;
        expect(pinned(call)['@sa-agy-coder']).toBeUndefined();
        expect(pinned(call)['@sa-coder']).toMatchObject({
          provider: 'codex',
          model: loadTiers().routing.coder.models[0],
        });
      }
    }
  }, 30_000);

  test.each(['codex', 'claude'] as const)(
    'console=%s pins routed models and effort in the run config layer',
    console => {
      const call = start(console)[0];
      expect(call).not.toContain('--model');
      const tiers = loadTiers();
      const coder = resolveRoute(tiers, console).candidates[0];
      const reviewers = resolveRoute(tiers, console, 'auto', 'review', 'G1', 1, [
        coder.model,
      ]).candidates;
      const reviewer = reviewers[0];
      expect(pinned(call)).toEqual({
        '@sa-coder': { ...coder, effort: 'high' },
        '@sa-reviewer': { ...reviewer, effort: 'high' },
        '@sa-reviewer-alt': {
          ...(reviewers.find(a => a.provider !== reviewer.provider) ?? reviewers.at(1) ?? reviewer),
          effort: 'high',
        },
        '@sa-reviewer-G0': resolveRoute(tiers, console, 'auto', 'review', 'G0', 1, [coder.model])
          .candidates[0],
      });
      expect(coder.provider).toBe('codex');
      expect(reviewer.model).not.toBe(coder.model);
    }
  );
  test('new runs freeze live routing without changing engine identity or old snapshots', () => {
    const s = stub([]),
      repo = featureRepo(s.root),
      path = join(s.root, 'home/model-routing.json');
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    writeFileSync(join(s.root, 'home/archon/config.yaml'), Bun.YAML.stringify({ aliases: want }));
    const plan = fixturePlan(s.root, repo, p => {
      p.mode = 'single:chatgpt';
    });
    const dispatch = () => {
      const started = captured(() => main(['run', plan, '--fake', '--allow-overlap', 'fixture']));
      expect(started.code, started.out).toBe(0);
      return loadLedger(JSON.parse(started.out).run_id);
    };
    const before = dispatch();
    const policy = (l: Ledger) => JSON.parse(readFileSync(join(l.gen_dir, 'policy.json'), 'utf8'));
    const original = policy(before);
    const models = ['gpt-live-first', 'gpt-live-second'];
    writeFileSync(path, JSON.stringify({ coder: { models } }));
    const after = dispatch();
    expect(policy(after).routing.coder.models).toEqual(models);
    expect(policy(before)).toEqual(original);
    expect(after.workflow_hash).toBe(before.workflow_hash);
    expect(after.workflow_hash).toBe(engineHash());
    const calls = s.calls().filter(call => call.startsWith('workflow run'));
    expect(pinned(calls.at(-1)!)['@sa-coder']).toMatchObject({ model: models[0] });
    expect(pinned(calls[0])['@sa-coder']).toMatchObject({
      model: original.routing.coder.models[0],
    });
    writeFileSync(path, '{"coder":{"models":[]}}');
    const rejected = captured(() => main(['run', plan]));
    expect(rejected.code).not.toBe(0);
    expect(rejected.out).toContain(path);
    expect(rejected.out).toContain('/coder/models');
    expect(s.calls().filter(call => call.startsWith('workflow run'))).toEqual(calls);
  });
  test('run reports the frozen frontend and global route sources per package', () => {
    const s = stub([]),
      repo = featureRepo(s.root);
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    writeFileSync(join(s.root, 'home/archon/config.yaml'), Bun.YAML.stringify({ aliases: want }));
    const path = join(s.root, 'home/model-routing.json');
    const by_kind = { frontend: { share: { codex: 100 } } };
    writeFileSync(path, JSON.stringify({ coder: { by_kind } }));
    const plan = fixturePlan(s.root, repo, p => {
      (p.packages as Record<string, unknown>[])[0].kind = 'frontend';
    });
    const result = captured(() => main(['run', plan, '--json']));
    expect(result.code, result.out).toBe(0);
    const { coder_routes, gen_dir } = JSON.parse(result.out);
    expect(coder_routes).toEqual({
      core: { vendor: 'codex', share_source: 'kind:frontend' },
      api: { vendor: 'codex', share_source: 'global' },
    });
    writeFileSync(path, '{}');
    expect(
      JSON.parse(readFileSync(join(gen_dir, 'policy.json'), 'utf8')).routing.coder.by_kind
    ).toEqual(by_kind);
    const routes = JSON.parse(readFileSync(join(gen_dir, 'execution.json'), 'utf8'));
    expect(routes['repair-core'].coder).toEqual(routes['code-core'].coder);
  });
  const drifted = (where: 'global' | 'repo'): { code: number; out: string; calls: string[] } => {
    const s = stub([]);
    const repo = gitRepo(s.root);
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    const dir = where === 'global' ? join(s.root, 'home', 'archon') : join(repo, '.archon');
    mkdirSync(dir, { recursive: true });
    const alias = { ...want['@sa-reviewer'], model: 'other-model' };
    writeFileSync(
      join(dir, 'config.yaml'),
      Bun.YAML.stringify({ aliases: { '@sa-reviewer': alias } })
    );
    const r = captured(() => main(['run', fixturePlan(s.root, repo)]));
    return { ...r, calls: s.calls() };
  };
  test('a target repo @sa-* alias that differs from tiers refuses to start with exit 5', () => {
    const r = drifted('repo');
    expect(r.code).toBe(EXIT_ALIAS_DRIFT);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, reason: 'alias_drift' });
    expect(r.calls.some(c => c.startsWith('workflow run'))).toBe(false);
  });
  test('a drifted global alias also refuses; health --cwd runs the same check', () => {
    expect(drifted('global').code).toBe(EXIT_ALIAS_DRIFT);
    const repo = join(process.env.SUPERAGENT_HOME ?? '', '..', 'repo');
    process.env.HOME = tmp();
    process.env.CLAUDE_CONFIG_DIR = process.env.CODEX_HOME = '';
    const h = captured(() => main(['health', '--cwd', repo]));
    expect(h.code).toBe(EXIT_ALIAS_DRIFT);
    expect((JSON.parse(h.out) as { alias_drift: string[] }).alias_drift).toHaveLength(1);
  }, 30000);
});

// Value: protects=health JSON summary/verbose and check failures; seam=native subprocess fixture; no_claim=live provider acceptance.
describe('health upstream reporting', () => {
  test('global hooks contamination only warns and preserves health status', () => {
    const root = tmp(),
      config = join(tmp(), 'gitconfig');
    for (const name of ['pre-commit', 'pre-push', '.backup']) writeFileSync(join(root, name), '');
    writeFileSync(config, `[core]\n\thooksPath = ${root}\n`);
    process.env.GIT_CONFIG_GLOBAL = config;
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const before = check([]);
      expect(warn).not.toHaveBeenCalled();
      writeFileSync(join(root, 'prepare-commit-msg'), '');
      expect(check([]).code).toBe(before.code);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain(
        'prepare-commit-msg；可能被 lefthook/husky install 写入全局 hooksPath'
      );
      expect(existsSync(join(root, 'prepare-commit-msg'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
  const check = (
    files: string[],
    exitCode = 0,
    verbose = false,
    consoleError?: string,
    tick: Record<string, unknown> = {}
  ) => {
    const fixture = stub([]);
    writeFileSync(
      join(fixture.root, 'home/tick.json'),
      JSON.stringify({
        at: new Date().toISOString(),
        collect: { ok: true },
        publish: { ok: true },
        orca: { ok: true },
        console: { ok: true },
        failover: { ok: true },
        actions: { ok: true },
        ...tick,
      })
    );
    if (consoleError) {
      mkdirSync(join(fixture.root, 'home/console'), { recursive: true });
      writeFileSync(join(fixture.root, 'home/console/error'), consoleError);
    }
    const home = tmp();
    const capabilities = JSON.parse(readFileSync(join(WETAMP, 'capabilities.json'), 'utf8')) as {
      use: Record<string, string>;
    }[];
    for (const capability of capabilities)
      for (const [provider, skill] of Object.entries(capability.use)) {
        const dir = join(home, `.${provider}`, 'skills', skill);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'SKILL.md'), 'fixture');
      }
    const previousHome = process.env.HOME;
    const previousGrokHome = process.env.GROK_HOME;
    process.env.HOME = home;
    process.env.CLAUDE_CONFIG_DIR = process.env.CODEX_HOME = process.env.GROK_HOME = '';
    const checkSpawn = <
      const In extends Bun.SpawnOptions.Writable = 'ignore',
      const Out extends Bun.SpawnOptions.Readable = 'pipe',
      const Err extends Bun.SpawnOptions.Readable = 'pipe',
    >(
      cmd: string[] | (Bun.SpawnOptions.SpawnSyncOptions<In, Out, Err> & { cmd: string[] }),
      options?: Bun.SpawnOptions.SpawnSyncOptions<In, Out, Err>
    ): Bun.SyncSubprocess<Out, Err> => {
      const command = Array.isArray(cmd) ? cmd : cmd.cmd;
      return nativeSpawnSync(
        command[0] === join(WETAMP, 'scripts', 'check-upstream-clean.sh')
          ? [
              process.execPath,
              '-e',
              `process.stdout.write(${JSON.stringify(files.join('\n'))}); process.exit(${String(exitCode)})`,
            ]
          : command,
        Array.isArray(cmd) ? options : cmd
      );
    };
    const spy = spyOn(Bun, 'spawnSync').mockImplementation(checkSpawn);
    try {
      const result = captured(() => main(['health', ...(verbose ? ['--verbose'] : [])]));
      return { code: result.code, json: JSON.parse(result.out) };
    } finally {
      spy.mockRestore();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousGrokHome === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = previousGrokHome;
    }
  };
  test('dirty upstream gives a reason and count, expanding files only with --verbose', () => {
    const files = Array.from({ length: 45 }, (_, i) => `packages/file-${String(i)}.ts`);
    const summary = check(files);
    expect(summary.code).toBe(1);
    expect(summary.json).toMatchObject({
      ok: false,
      reason: 'upstream_dirty',
      upstream_clean: false,
      upstream_file_count: 45,
    });
    expect(summary.json).not.toHaveProperty('upstream_files');
    expect(JSON.stringify(summary.json)).not.toContain(files[0]);
    const detail = check(files, 0, true);
    expect(detail.code).toBe(1);
    expect(detail.json.upstream_files).toEqual(files);
  });
  test('empty successful upstream check reports zero files without a dirty reason', () => {
    const result = check([]);
    expect(result.code).toBe(1);
    expect(result.json).toMatchObject({ ok: false, upstream_clean: true, upstream_file_count: 0 });
    expect(result.json.guard_selftest.map((entry: { client: string }) => entry.client)).toEqual(
      Bun.which('grok') ? ['claude', 'codex', 'agy', 'grok'] : ['claude', 'codex', 'agy']
    );
    expect(result.json).not.toHaveProperty('reason');
    const failed = check([], 0, false, undefined, { ntfy_sync: { ok: false, error: 'offline' } });
    expect(failed.code).toBe(1);
    expect(failed.json.tick.messages).toContain('ntfy 回收失败：offline');
  });
  test('failed upstream check with empty output cannot report clean', () => {
    const result = check([], 1);
    expect(result.code).toBe(1);
    expect(result.json).toMatchObject({
      ok: false,
      upstream_clean: false,
      reason: 'upstream_check_failed',
    });
  });
});

describe('decide (archon stub)', () => {
  const packageRework = (s: ReturnType<typeof stub>): void => {
    writeFileSync(
      join(s.ledger.gen_dir, 'plan.json'),
      JSON.stringify({
        packages: [
          { id: 'core', risk: 'G1', milestone: 'm1', signoff: 'human' },
          { id: 'api', risk: 'G1', milestone: 'm1', deps: ['core'] },
        ],
      })
    );
    const workflow = join(s.ledger.gen_dir, '.archon/workflows', s.ledger.workflow);
    mkdirSync(workflow, { recursive: true });
    writeFileSync(
      join(workflow, `${s.ledger.workflow}.yaml`),
      Bun.YAML.stringify({
        nodes: [
          { id: 'package-attempt-core' },
          { id: 'package-attempt-api' },
          { id: 'attempt-m1' },
        ],
      })
    );
  };
  test('approve signals the exact wait occurrence in the background', async () => {
    const s = stub([humanWait(), run('running')]);
    expect(captured(() => main(['decide', 'sa1', 'approve'])).code).toBe(0);
    expect(await eventually(s.calls, 'workflow signal')).toBe(
      'workflow signal r --event sa.human.m2 --resume-at 2099-01-01T00:00:00.000Z --data {"decision":"approve"} --json'
    );
  });
  test('approve refuses a run that is not at a signoff gate', () => {
    const s = stub([run('running')]);
    expect(captured(() => main(['decide', 'sa1', 'approve'])).code).toBe(1);
    expect(s.calls().some(c => c.startsWith('workflow signal'))).toBe(false);
  });
  test('approve past the plan deadline is refused without signalling', () => {
    const s = stub([humanWait(), run('running')]);
    writeFileSync(
      join(s.root, 'gen', 'plan.json'),
      JSON.stringify({ deadline: '2020-01-01T00:00:00Z', packages: [{ id: 'core' }] })
    );
    const { code, out } = captured(() => main(['decide', 'sa1', 'approve']));
    expect(code).toBe(1);
    expect(out).toContain('deadline');
    expect(s.calls().some(c => c.startsWith('workflow signal'))).toBe(false);
  });
  test('reject ends the paused run through abandon', () => {
    const s = stub([humanWait()]);
    expect(captured(() => main(['decide', 'sa1', 'reject'])).code).toBe(0);
    expect(loadLedger('sa1').intervention_events?.at(-1)).toMatchObject({
      action: 'cancel',
      reason: 'rejected',
      ok: true,
    });
    expect(s.calls()).toContain('workflow abandon r --json');
  });
  test('reject --pkg advances the target and later packages, rejects natively, then resumes', () => {
    const approval = { nodeId: 'human-m1' };
    const s = stub([run('paused', { metadata: { approval } })]);
    packageRework(s);
    expect(
      captured(() => main(['decide', 'sa1', 'reject', '--pkg', 'core', '--hint', 'use X'])).code
    ).toBe(0);
    expect(s.calls()).toContain('workflow reject r use X --json');
    expect(s.calls()).toContain('workflow resume r --detach --json');
    expect(readFileSync(join(s.ledger.gen_dir, 'hints/core.md'), 'utf8')).toBe('use X\n');
    for (const scope of ['.packages/core', '.packages/api', 'm1'])
      expect(readFileSync(join(s.ledger.gen_dir, 'attempts', scope), 'utf8')).toBe('1');
  });
  // prettier-ignore
  test('scope decision request holds and approval preserves earlier paths', () => {
    const scope = stub([run('failed', { nodes: [{ nodeId: 'diff-m1-r2', state: 'failed' }] })]);
    packageRework(scope);
    const art = join(scope.root, 'out/artifacts/runs/r');
    mkdirSync(art, { recursive: true });
    writeFileSync(join(art, 'diff-m1-r2.json'), JSON.stringify({ diff_hash: 'diff-a', out_of_scope: ['tests/core.test.ts'], scope_package: 'core', scope_blobs: { 'tests/core.test.ts': 'a'.repeat(40) }, decision: { kind: 'block', reason: 'scope_approval', evidence: [], debt: [] } }));
    const view = JSON.parse(readFileSync(join(scope.dir, 'get-000.json'), 'utf8'));
    view.output_root = join(scope.root, 'out');
    writeFileSync(join(scope.dir, 'get-000.json'), JSON.stringify(view));
    const approvalPath = join(scope.ledger.gen_dir, 'approvals/human-scope-core.json');
    mkdirSync(join(scope.ledger.gen_dir, 'approvals'), { recursive: true });
    const previous = { files: ['previously-approved.ts'], diff_hash: 'diff-previous' };
    writeFileSync(approvalPath, JSON.stringify(previous));
    expect(captured(() => main(['decide', 'sa1', 'approve'])).code).toBe(0);
    const current = { files: ['tests/core.test.ts'], blobs: { 'tests/core.test.ts': 'a'.repeat(40) } };
    expect(JSON.parse(readFileSync(approvalPath, 'utf8'))).toEqual({ ...current, approvals: [previous, current] });

    const budget = stub([run('paused', { metadata: { approval: { nodeId: 'human-budget-core' } } })]);
    expect(captured(() => main(['decide', 'sa1', 'reject', '--hint', 'remove wrapper'])).code).toBe(0);
    expect(budget.calls()).toContain('workflow abandon r --json');
    expect(loadLedger('sa1').intervention_events?.at(-1)).toMatchObject({
      action: 'cancel',
      reason: 'rejected',
      ok: true,
    });
  });
  // prettier-ignore
  test('settle scope approval records the paths before resuming', () => {
    const scope = stub([run('failed', { nodes: [{ nodeId: 'settle-a', state: 'failed' }] })]);
    packageRework(scope);
    const art = join(scope.root, 'out/artifacts/runs/r');
    mkdirSync(art, { recursive: true });
    writeFileSync(join(art, 'settle-a.json'), JSON.stringify({ out_of_scope: ['src/outside.ts'], scope_package: 'core', scope_blobs: { 'src/outside.ts': 'b'.repeat(40) }, decision: { kind: 'block', reason: 'scope_approval', evidence: [], debt: [] } }));
    const view = JSON.parse(readFileSync(join(scope.dir, 'get-000.json'), 'utf8'));
    view.output_root = join(scope.root, 'out');
    writeFileSync(join(scope.dir, 'get-000.json'), JSON.stringify(view));
    expect(captured(() => main(['decide', 'sa1', 'approve'])).code).toBe(0);
    expect(JSON.parse(readFileSync(join(scope.ledger.gen_dir, 'approvals/human-scope-core.json'), 'utf8'))).toEqual({ files: ['src/outside.ts'], blobs: { 'src/outside.ts': 'b'.repeat(40) } });
  });
  test('reject --pkg rolls counters back when native reject fails', () => {
    const s = stub([run('paused', { metadata: { approval: { nodeId: 'human-m1' } } })]);
    packageRework(s);
    fixtureOptions(s.dir, { rejectReply: { ok: false, error: 'injected reject failure' } });
    expect(() => main(['decide', 'sa1', 'reject', '--pkg', 'core', '--hint', 'use X'])).toThrow(
      /injected reject failure/
    );
    for (const scope of ['.packages/core', '.packages/api', 'm1'])
      expect(existsSync(join(s.ledger.gen_dir, 'attempts', scope))).toBe(false);
    expect(s.calls().some(call => call.startsWith('workflow resume'))).toBe(false);
  });
  test('retry --hint writes the package hint, then resumes', () => {
    const failed = run('failed', {
      nodes: [
        { nodeId: 'start-m1', state: 'completed' },
        { nodeId: 'code-core', state: 'failed' },
      ],
    });
    const s = stub([failed, failed]);
    expect(
      captured(() => main(['decide', 'sa1', 'retry', '--pkg', 'core', '--hint', 'use X'])).code
    ).toBe(0);
    expect(readFileSync(join(s.root, 'gen', 'hints', 'core.md'), 'utf8')).toBe('use X\n');
    expect(s.calls()).toContain('workflow resume r --detach --json');
  });
  test('retry without new input keeps attempt', () => {
    const retry = (node: string, decision?: ReturnType<typeof fixtureDecision>, hint = false) => {
      const view = run('failed', {
        output_root: '',
        nodes: [{ nodeId: node, state: 'failed' }],
      });
      const s = stub([view, view]);
      packageRework(s);
      view.output_root = join(s.root, 'out');
      writeFileSync(join(s.dir, 'get-000.json'), JSON.stringify(view));
      if (decision) {
        const art = join(s.root, 'out/artifacts/runs/r');
        mkdirSync(art, { recursive: true });
        writeFileSync(join(art, `${node}.json`), JSON.stringify({ decision }));
      }
      const args = ['decide', 'sa1', 'retry', ...(hint ? ['--pkg', 'core', '--hint', 'new'] : [])];
      expect(captured(() => main(args)).code).toBe(0);
      return s;
    };
    for (const node of ['verify-core', 'settle-core', 'gate-m1-r1']) {
      const s = retry(node);
      expect(existsSync(join(s.root, 'gen/attempts/.packages/core'))).toBe(false);
      expect(existsSync(join(s.root, 'gen/attempts/m1'))).toBe(false);
    }
    expect(
      readFileSync(
        join(retry('verify-core', undefined, true).root, 'gen/attempts/.packages/core'),
        'utf8'
      )
    ).toBe('1');
    expect(
      readFileSync(
        join(retry('gate-m1-r1', fixtureDecision('block', 'coder_needs')).root, 'gen/attempts/m1'),
        'utf8'
      )
    ).toBe('1');
    const allView = run('failed', { nodes: [{ nodeId: 'verify-core', state: 'failed' }] });
    const all = stub([allView]);
    packageRework(all);
    expect(captured(() => main(['decide', 'retry', '--all-held'])).code).toBe(0);
    expect(existsSync(join(all.root, 'gen/attempts/.packages/core'))).toBe(false);
    const scopeView = run('failed', {
      output_root: '',
      nodes: [{ nodeId: 'settle-core', state: 'failed' }],
    });
    const scope = stub([scopeView]);
    packageRework(scope);
    scopeView.output_root = join(scope.root, 'out');
    const art = join(scope.root, 'out/artifacts/runs/r');
    mkdirSync(art, { recursive: true });
    writeFileSync(
      join(art, 'settle-core.json'),
      JSON.stringify({
        out_of_scope: ['outside'],
        scope_package: 'core',
        scope_blobs: { outside: 'b'.repeat(40) },
        decision: fixtureDecision('block', 'scope_approval'),
      })
    );
    writeFileSync(join(scope.dir, 'get-000.json'), JSON.stringify(scopeView));
    expect(captured(() => main(['decide', 'sa1', 'approve'])).code).toBe(0);
    expect(existsSync(join(scope.root, 'gen/attempts/.packages/core'))).toBe(false);
    expect(existsSync(join(scope.root, 'gen/approvals/human-scope-core.json'))).toBe(true);
  });
  test('retry --hint rejects a package outside the plan (no path from user text)', () => {
    stub([run('failed', { nodes: [{ nodeId: 'code-core', state: 'failed' }] })]);
    expect(() => main(['decide', 'sa1', 'retry', '--pkg', '../x', '--hint', 'h'])).toThrow(/--pkg/);
  });
  test('retry on an escalated gate fails clearly instead of re-running the same verdict', () => {
    const view = run('failed', {
      output_root: '',
      nodes: [{ nodeId: 'gate-m1-r3', state: 'failed' }],
    });
    const s = stub([view]);
    view.output_root = join(s.root, 'out');
    const art = join(s.root, 'out/artifacts/runs/r');
    mkdirSync(art, { recursive: true });
    writeFileSync(
      join(art, 'gate-m1-r3.json'),
      JSON.stringify({ decision: fixtureDecision('block', 'coder_needs') })
    );
    writeFileSync(join(s.dir, 'get-000.json'), JSON.stringify(view));
    expect(() => main(['decide', 'sa1', 'retry'])).toThrow(/gate-m1-r3 escalated/);
  });
});

describe('brief / land (archon stub)', () => {
  const withArtifacts = (status: RunView['status'], files: Record<string, unknown>): string => {
    const s = stub([]);
    const art = join(s.root, 'out', 'artifacts', 'runs', 'r');
    mkdirSync(art, { recursive: true });
    for (const [f, v] of Object.entries(files)) writeFileSync(join(art, f), JSON.stringify(v));
    writeFileSync(
      join(s.dir, 'get-000.json'),
      JSON.stringify(run(status, { output_root: join(s.root, 'out') }))
    );
    return art;
  };
  test('brief: one line per gate round with verdict, reason and debt count, ≤20 lines', () => {
    const art = withArtifacts('completed', {
      'gate-m1-r1.json': { verdict: 'fix', reason: 'review_failed', debt: [] },
      'gate-m1-r1.review.json': {},
      'gate-m1-r2.json': { verdict: 'pass', reason: null, debt: ['d1'] },
      'verify-core.coder.json': {
        unverified: ['mock only', 'not run', 'inferred', 'fourth'],
        deviations: [{ path: 'src/a.ts', why: 'plan mismatch' }],
      },
      'land.json': { commands: ['git switch main', 'git merge --ff-only sa/sa1'] },
    });
    const { code, out } = captured(() => main(['brief', 'sa1']));
    expect(code).toBe(0);
    const lines = out.split('\n');
    expect(lines[0]).toStartWith('sa1 completed');
    expect(lines[1]).toStartWith('receipt: completed - unclassified →');
    expect(lines).toContain('unverified: mock only；not run；inferred（另 1 条）');
    expect(lines).toContain('deviations: src/a.ts: plan mismatch');
    expect(lines).toContain('gate-m1-r1: unknown debt=0');
    expect(lines).toContain('gate-m1-r2: unknown debt=0');
    expect(lines).toContain('git merge --ff-only sa/sa1');
    expect(lines).toContain(`evidence: ${art}`);
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(JSON.parse(captured(() => main(['status', 'sa1', '--json'])).out)).toMatchObject({
      unverified: ['mock only', 'not run', 'inferred', 'fourth'],
      deviations: [{ path: 'src/a.ts', why: 'plan mismatch' }],
    });
  });
  test('report: states, review rounds, first pass, escalations, node seconds, debt, recoveries', () => {
    const art = withArtifacts('failed', {
      'gate-m1-r1.json': {
        decision: { kind: 'debt', reason: null, evidence: [], debt: ['d1', 'd2'] },
      },
      'gate-m2-r1.json': {
        decision: { kind: 'repair', reason: 'review_failed', evidence: [], debt: [] },
      },
      'gate-m2-r2.json': {
        decision: { kind: 'repair', reason: 'review_failed', evidence: [], debt: [] },
      },
      'gate-m2-r3.json': {
        decision: { kind: 'block', reason: 'review_failed+review_limit', evidence: [], debt: [] },
      },
    });
    const nodes = [
      { nodeId: 'code-core', state: 'completed', durationMs: 61_400 },
      { nodeId: 'review-m1-r1', state: 'completed', durationMs: 30_000 },
      { nodeId: 'gate-m2-r3', state: 'failed', durationMs: 100 },
    ];
    const root = join(art, '..', '..', '..', '..');
    writeFileSync(
      join(root, 'stub', 'get-000.json'),
      JSON.stringify(run('failed', { output_root: join(root, 'out'), nodes }))
    );
    const home = process.env.SUPERAGENT_HOME ?? '';
    const l = JSON.parse(readFileSync(join(home, 'runs', 'sa1.json'), 'utf8')) as Ledger;
    writeFileSync(join(home, 'runs', 'sa1.json'), JSON.stringify({ ...l, recoveries: ['t'] }));
    const { code, out } = captured(() => main(['report', '--full']));
    expect(code).toBe(0);
    const { usage, full_usage, ...counts } = JSON.parse(out) as Record<string, unknown>;
    expect(full_usage).toMatchObject({ label: '全量（ccusage）', total: null });
    // 桩输出没有事件：没有调用，用量是 unknown 而不是 0（F-22 细节见 report.test.ts）
    expect(usage).toMatchObject({ total: { calls: 0, input: 'unknown' }, unreadable: [] });
    expect(counts).toMatchObject({
      runs: 1,
      debt: 2,
      'escalate:review_failed+review_limit': 1,
      first_pass: 1,
      'node_s:code': 61,
      'node_s:gate': 0,
      'node_s:review': 30,
      recoveries: 1,
      'rounds:1': 1,
      'rounds:3': 1,
      'state:failed': 1,
      metrics: { firstPass: 0, firstPass_unknown: 0 },
      unreadable: [],
    });
    // An unreadable ledger is reported explicitly rather than inferred from a missing repo.
    writeFileSync(join(home, 'runs', 'gone.json'), '{"run_id":"gone"');
    const bad = captured(() => main(['report', '--full']));
    expect(bad.code).toBe(1);
    expect((JSON.parse(bad.out) as { unreadable: string[] }).unreadable[0]).toStartWith('gone: ');
  });
  test('land prints land.json; exits 1 before the land node ran', () => {
    withArtifacts('completed', { 'land.json': { commands: ['c'] } });
    expect(captured(() => main(['land', 'sa1'])).out).toContain('"c"');
    expect(() => main(['land', 'sa1', '--apply'])).toThrow(
      'legacy delivery removed; run is terminal'
    );
    withArtifacts('running', {});
    expect(captured(() => main(['land', 'sa1'])).code).toBe(1);
  });
  test('integration states stay typed and land --apply retries PUBLISH without legacy delivery', () => {
    const s = stub([run('failed')]),
      output = join(s.root, 'home'),
      dirty = run('failed', {
        output_root: output,
        nodes: [
          { nodeId: 'integrate-m1', state: 'failed', startedAt: '2026-11-03T01:00:00Z' },
          {
            nodeId: 'integrate-m1.resync-m1',
            state: 'completed',
            startedAt: '2026-11-03T01:00:01Z',
          },
          { nodeId: 'integrate-m1.publish-m1', state: 'failed', startedAt: '2026-11-03T01:00:02Z' },
        ],
      }),
      art = join(output, 'artifacts/runs/r');
    writeFileSync(join(s.dir, 'get-000.json'), JSON.stringify(dirty));
    mkdirSync(art, { recursive: true });
    writeFileSync(
      join(art, 'publish-m1.json'),
      JSON.stringify({ status: 'dirty', reason: 'target_dirty', paths: ['untracked: "dirty.txt"'] })
    );
    expect(classifyRun(s.ledger, dirty).state).toBe('target_dirty');
    writeFileSync(
      join(art, 'resolve-resync-m1-decision.json'),
      JSON.stringify({
        decision: { kind: 'block', reason: 'coder_partial', evidence: [], debt: [] },
      })
    );
    expect(
      classifyRun(
        s.ledger,
        run('failed', {
          output_root: output,
          nodes: [
            { nodeId: 'integrate-m1', state: 'failed', startedAt: '2026-11-03T02:00:00Z' },
            {
              nodeId: 'integrate-m1.resolve-resync-m1-decision',
              state: 'failed',
              startedAt: '2026-11-03T02:00:01Z',
            },
            {
              nodeId: 'integrate-m1.publish-m1',
              state: 'failed',
              startedAt: '2026-11-03T01:00:02Z',
            },
          ],
        })
      )
    ).toMatchObject({ state: 'held:gate', node: 'integrate-m1.resolve-resync-m1-decision' });
    const status = captured(() => main(['wait', 'sa1', '--json', '--timeout', '1']));
    expect(JSON.parse(status.out).receipt).toMatchObject({
      reason: 'target_dirty',
      evidence_path: join(art, 'publish-m1.json'),
      action: 'superagent land --apply sa1',
    });
    const target = gitRepo(tmp()),
      occupied = join(tmp(), 'occupied');
    sh('git branch available && git branch wetamp', target);
    writeFileSync(
      join(art, 'publish-m1.json'),
      JSON.stringify({ status: 'rejected', reason: 'target_checkout_changed' })
    );
    s.ledger.delivery = { checkout: target, branch: 'available', head: 'a'.repeat(40) };
    writeFileSync(ledgerPath('sa1'), JSON.stringify(s.ledger));
    expect(
      JSON.parse(captured(() => main(['wait', 'sa1', '--json', '--timeout', '1'])).out).receipt
        .action
    ).toBe(`把 ${target} 切回 available 后执行 superagent land --apply sa1`);
    sh(`git worktree add -q ${JSON.stringify(occupied)} wetamp`, target);
    s.ledger.delivery = {
      checkout: target,
      branch: 'wetamp',
      head: 'a'.repeat(40),
    };
    writeFileSync(ledgerPath('sa1'), JSON.stringify(s.ledger));
    expect(classifyRun(s.ledger, dirty).state).toBe('target_checkout_changed');
    const switched = captured(() => main(['wait', 'sa1', '--json', '--timeout', '1']));
    expect(JSON.parse(switched.out).receipt).toMatchObject({
      reason: 'target_checkout_changed',
      evidence_path: join(art, 'publish-m1.json'),
      action: `先在 ${occupied} 切走 wetamp，再把 ${target} 切回 wetamp 后执行 superagent land --apply sa1`,
    });
    delete s.ledger.delivery;
    writeFileSync(ledgerPath('sa1'), JSON.stringify(s.ledger));
    const missingDelivery = captured(() => main(['wait', 'sa1', '--json', '--timeout', '1']));
    expect(classifyRun(s.ledger, dirty).state).toBe('target_checkout_changed');
    expect(JSON.parse(missingDelivery.out).receipt).toMatchObject({
      reason: 'target_checkout_changed',
      action: '读 evidence_path',
    });
    writeFileSync(join(art, 'publish-m1.json'), JSON.stringify({ reason: 'target_advanced' }));
    const advanced = run('failed', {
      output_root: output,
      nodes: [{ nodeId: 'integrate-m1.publish-m1', state: 'failed' }],
    });
    expect(classifyRun(s.ledger, advanced).state).toBe('target_advanced');
    writeFileSync(join(art, 'publish-m1.json'), JSON.stringify({ reason: 'review_stale' }));
    expect(classifyRun(s.ledger, advanced).state).toBe('review_stale');
    writeFileSync(join(art, 'resync-m1.json'), JSON.stringify({ status: 'conflict' }));
    const conflict = run('failed', {
      output_root: output,
      nodes: [{ nodeId: 'integrate-m1.resync-m1', state: 'failed' }],
    });
    expect(classifyRun(s.ledger, conflict).state).toBe('sync_conflict');
    mkdirSync(join(s.root, 'gen/.archon/workflows/sa-sa1'), { recursive: true });
    writeFileSync(
      join(s.root, 'gen/.archon/workflows/sa-sa1/sa-sa1.yaml'),
      'nodes:\n  - id: attempt-m1\n  - id: resolve-resync-m1-decision\n'
    );
    const blockedResolve = run('failed', {
      output_root: output,
      nodes: [{ nodeId: 'integrate-m1.resolve-resync-m1-decision', state: 'failed' }],
    });
    expect(classifyRun(s.ledger, blockedResolve)).toMatchObject({
      state: 'held:gate',
      node: 'integrate-m1.resolve-resync-m1-decision',
    });
    writeFileSync(
      join(art, 'publish-m1.json'),
      JSON.stringify({ status: 'rejected', reason: 'target_switched' })
    );
    s.ledger.delivery = { checkout: target, branch: 'main', head: 'a'.repeat(40) };
    writeFileSync(ledgerPath('sa1'), JSON.stringify(s.ledger));
    const held = captured(() => main(['wait', 'sa1', '--json', '--timeout', '1']));
    expect(held.code).toBe(EXIT.held);
    expect(JSON.parse(held.out).receipt).toMatchObject({
      state: 'held:target_switched',
      reason: 'target_switched',
      evidence_path: join(art, 'publish-m1.json'),
      action: `把 ${target} 切回 main 后执行 superagent land --apply sa1`,
    });
    expect(captured(() => main(['land', 'sa1', '--apply'])).code).toBe(0);
    expect(s.calls()).toContain('workflow resume r --detach --json');
  });
  // prettier-ignore
  test('land --apply retries target_dirty explicitly', () => {
    const s = stub([run('failed')]), output = join(s.root, 'home'), failed = run('failed', {
      output_root: output, nodes: [{ nodeId: 'integrate-m1.publish-m1', state: 'failed' }],
    }), art = join(output, 'artifacts/runs/r');
    writeFileSync(join(s.dir, 'get-000.json'), JSON.stringify(failed)); mkdirSync(art, { recursive: true });
    writeFileSync(join(art, 'publish-m1.json'), JSON.stringify({ status: 'dirty', reason: 'target_dirty', paths: ['untracked: "dirty.txt"'] }));
    expect(classifyRun(s.ledger, failed).state).toBe('target_dirty');
    expect(captured(() => main(['land', 'sa1', '--apply'])).code).toBe(0);
    expect(s.calls().find(call => call.startsWith('workflow run sa-sa1 '))).toContain('--supersedes r');
  });
  test('LAND CLI prints a missing-target reason and returns failure without merge commands', () => {
    withArtifacts('failed', {
      'land.json': { commands: [], reason: 'land_target_unknown', action: 'Choose a local branch' },
    });
    const result = captured(() => main(['land', 'sa1']));
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({ commands: [], reason: 'land_target_unknown' });
  });
});

describe('HF9 decision titles', () => {
  const artifact = (file: string, data: unknown) => {
    const out = data as { verdict?: string; reason?: string };
    return (file.startsWith('verify-') || file.startsWith('gate-')) && file.split('.').length === 2
      ? {
          ...out,
          decision: fixtureDecision(
            out.verdict === 'pass' ? 'advance' : 'block',
            out.reason ?? null
          ),
        }
      : data;
  };
  const setup = () => {
    const s = stub([]),
      repo = join(s.root, 'BestIFA');
    mkdirSync(repo);
    cpSync(join(s.root, 'gen'), join(repo, 'gen'), { recursive: true });
    Object.assign(s.ledger, { repo, gen_dir: join(repo, 'gen'), stalled: 3 });
    writeFileSync(ledgerPath('sa1'), JSON.stringify(s.ledger));
    const plan = {
      deadline: '2099-01-01T00:00:00Z',
      budget: { enforcement: 'hard', launches: 1, weighted_tokens: 100 },
      packages: [
        {
          id: 'W4',
          title: 'W4验收',
          milestone: 'm1',
          accept: [{ cmd: 'synthetic-check', timeout_s: 1 }],
        },
      ],
    };
    writeFileSync(join(s.ledger.gen_dir, 'plan.json'), JSON.stringify(plan));
    const wf = join(s.ledger.gen_dir, '.archon/workflows/sa-sa1');
    mkdirSync(wf, { recursive: true });
    writeFileSync(
      join(wf, 'sa-sa1.yaml'),
      'nodes:\n  - id: attempt-m1\n' +
        Array.from({ length: 61 }, (_, i) => `  - id: n${i}\n`).join('')
    );
    const r = run('failed', {
      output_root: join(repo, 'out'),
      nodes: [
        ...Array.from({ length: 13 }, (_, i) => ({ nodeId: `n${i}`, state: 'completed' })),
        { nodeId: 'verify-W4', state: 'failed' },
      ],
    });
    const art = join(repo, 'out/artifacts/runs/r');
    mkdirSync(art, { recursive: true });
    const put = (file: string, data: unknown): void =>
      writeFileSync(join(art, file), JSON.stringify(artifact(file, data)));
    put('verify-W4.json', { reason: 'acceptance_failed', failed: ['synthetic-check'] });
    put('verify-W4.coder.json', {
      milestone: 'm1',
      error_class: 'redline',
      blockers: ['只读检索命令被拒：无法确认shell写入目标（解析失败）'],
      needs: [{ cap: 'network', why: '依赖', minimal_ask: '请补齐依赖下载能力' }],
    });
    put('gate-m1-r3.json', {
      verdict: 'pass',
      rounds: 3,
      reason: 'review_not_independent:same_model',
    });
    put('gate-m1-r3.ledger.json', { blocking: [{ id: 'R1-1' }] });
    writeFileSync(
      join(s.dir, 'get-000.json'),
      JSON.stringify({ ...r, events: [{ event_type: 'node_started', step_name: 'code-W4' }] })
    );
    return { s, r, put, art };
  };
  const details: Record<string, string> = {
    redline: '将军命中红线',
    needs: '证据缺失',
    coder_blocked: '将军受执行约束阻断',
    review_limit: '轮次3，未决1',
    review_not_independent: 'same_model',
    approval: '等待批准',
    signoff: '验收/评审通过',
  };
  for (const [hold, policy] of Object.entries(HOLD_POLICY) as [Hold, Policy][]) {
    if (policy.do !== 'ask' && policy.do !== 'signoff') continue;
    if (hold === 'stalled' || hold === 'auto_recover') continue;
    test(`HF9 ${hold}: project, node, evidence, truthful actions and ≤200 characters`, () => {
      const { s, r } = setup();
      const node = hold.startsWith('review')
        ? 'gate-m1-r3'
        : hold === 'signoff'
          ? 'human-m1'
          : 'verify-W4';
      r.metadata = { approval: { nodeId: node, type: 'merge_review' } };
      const q = decisionQuestion(
        s.ledger,
        r,
        { state: node.startsWith('gate-') ? 'held:gate' : 'failed', exit: 1, node },
        hold
      );
      expect(q).toContain('BestIFA/');
      expect(q).toContain(node);
      expect(q).toContain('已完成13/62节点');
      expect(q).toContain(details[hold] ?? '验收失败');
      expect(q).toContain('是=');
      expect(q).toContain('否=终止整个run（保留证据）');
      expect(q).not.toContain('放行');
      expect(q).not.toContain('synthetic-check');
      expect(Array.from(q).length).toBeLessThanOrEqual(200);
      if (policy.do === 'ask' && policy.yes === 'retry')
        expect(q).toContain('重跑m1累计验收→评审一次');
    });
  }
  const bestIFA = () => {
    const f = setup(),
      plan = JSON.parse(readFileSync(join(f.s.ledger.gen_dir, 'plan.json'), 'utf8')) as Plan;
    plan.packages = Array.from({ length: 11 }, (_, i) => ({
      ...plan.packages[0],
      id: `W${i + 1}`,
      title: `W${i + 1}验收`,
    }));
    writeFileSync(join(f.s.ledger.gen_dir, 'plan.json'), JSON.stringify(plan));
    f.r.nodes = [
      ...['W1', 'W2', 'W3'].flatMap(id =>
        ['code', 'verify', 'repair', 'settle'].map(kind => ({
          nodeId: `${kind}-${id}`,
          state: 'completed',
        }))
      ),
      { nodeId: 'start-m1', state: 'completed' },
      { nodeId: 'verify-W4', state: 'failed' },
    ];
    return f;
  };
  test('HF9 R3 maximum identifiers and unbounded schema names preserve reasons, facts, actions and marker', () => {
    // schema: id ≤64, milestone ≤32; repo basename ≤255 on disk, title has no maximum.
    for (const hold of ['signoff'] as Hold[]) {
      const { s, r, put } = bestIFA();
      const oldRepo = s.ledger.repo,
        repo = join(s.root, 'R'.repeat(255));
      mkdirSync(repo);
      cpSync(s.ledger.gen_dir, join(repo, 'gen'), { recursive: true });
      Object.assign(s.ledger, { repo, gen_dir: join(repo, 'gen'), engine_hash: 'old-engine' });
      r.output_root = join(oldRepo, 'out');
      const plan = JSON.parse(readFileSync(join(s.ledger.gen_dir, 'plan.json'), 'utf8')) as Plan;
      const m = 'M'.repeat(32);
      plan.packages = plan.packages.slice(0, 4).map((p, i) => ({
        ...p,
        id: `W${String(i)}`.padEnd(64, 'x'),
        milestone: m,
        title: '长标题'.repeat(1000),
      }));
      writeFileSync(join(s.ledger.gen_dir, 'plan.json'), JSON.stringify(plan));
      const wf = join(s.ledger.gen_dir, '.archon/workflows/sa-sa1/sa-sa1.yaml');
      writeFileSync(
        wf,
        `nodes:\n  - id: attempt-${m}\n` +
          [
            ...plan.packages.slice(0, 3).map(p => `settle-${p.id}`),
            hold === 'signoff'
              ? `human-${m}`
              : hold === 'review_limit'
                ? `gate-${m}-r3`
                : `verify-${plan.packages[3].id}`,
          ]
            .map(id => `  - id: ${id}\n`)
            .join('')
      );
      const node =
        hold === 'signoff'
          ? `human-${m}`
          : hold === 'review_limit'
            ? `gate-${m}-r3`
            : `verify-${plan.packages[3].id}`;
      r.nodes = [
        ...plan.packages.slice(0, 3).map(p => ({ nodeId: `settle-${p.id}`, state: 'completed' })),
        { nodeId: node, state: 'failed' },
      ];
      if (hold === 'review_limit') {
        put(`${node}.json`, { rounds: 3, reason: 'coder_redline+review_limit' });
        put(`${node}.ledger.json`, { blocking: [{ id: 'R1' }] });
      }
      const q = decisionQuestion(s.ledger, r, { state: 'held:gate', exit: 1, node }, hold);
      const policy = HOLD_POLICY[hold];
      expect(policy.do === 'ask' || policy.do === 'signoff').toBe(true);
      if (policy.do === 'ask' || policy.do === 'signoff') expect(q).toContain(policy.text);
      expect(q).toContain('已完成3/5节点');
      if (hold !== 'signoff') expect(q).toContain('将新开run从首个节点重跑');
      expect(q).toContain('是=');
      expect(q).toContain('否=终止整个run（保留证据）');
      expect(q).toMatch(/；\[sa:[a-f0-9]{32}\]$/);
      expect(Array.from(q).length).toBeLessThanOrEqual(200);
    }
  });
  test.each(['code', 'repair'])(
    'HF10 explicit retry at %s-W4 bumps only the package count',
    kind => {
      const { s, r, put } = bestIFA();
      const node = `${kind}-W4`;
      s.ledger.workflow_hash = engineHash();
      appendFileSync(
        join(s.ledger.gen_dir, '.archon/workflows/sa-sa1/sa-sa1.yaml'),
        '  - id: package-attempt-W4\n'
      );
      put(`${node}.json`, { reason: 'coder_redline' });
      r.nodes = [
        { nodeId: 'start-m1', state: 'completed' },
        { nodeId: node, state: 'failed' },
      ];
      writeFileSync(ledgerPath('sa1'), JSON.stringify(s.ledger));
      writeFileSync(join(s.dir, 'get-000.json'), JSON.stringify(r));
      expect(captured(() => main(['decide', 'sa1', 'retry'])).code).toBe(0);
      expect(readFileSync(join(s.ledger.gen_dir, 'attempts/.packages/W4'), 'utf8')).toBe('1');
      expect(existsSync(join(s.ledger.gen_dir, 'attempts/m1'))).toBe(false);
      expect(s.calls()).toContain('workflow resume r --detach --json');
    }
  );
  test.each(['NaN', 'null', '-1', '1.5', '9007199254740991'])(
    'HF10 invalid or exhausted package counter %s fails without writing',
    raw => {
      const { s, r, put } = bestIFA();
      s.ledger.workflow_hash = engineHash();
      appendFileSync(
        join(s.ledger.gen_dir, '.archon/workflows/sa-sa1/sa-sa1.yaml'),
        '  - id: package-attempt-W4\n'
      );
      put('code-W4.json', { reason: 'coder_redline' });
      r.nodes = [{ nodeId: 'code-W4', state: 'failed' }];
      writeFileSync(ledgerPath('sa1'), JSON.stringify(s.ledger));
      writeFileSync(join(s.dir, 'get-000.json'), JSON.stringify(r));
      const path = join(s.ledger.gen_dir, 'attempts/.packages/W4');
      mkdirSync(join(s.ledger.gen_dir, 'attempts/.packages'), { recursive: true });
      writeFileSync(path, raw);
      expect(() => captured(() => main(['decide', 'sa1', 'retry']))).toThrow(/attempt counter/);
      expect(readFileSync(path, 'utf8')).toBe(raw);
      expect(existsSync(join(s.ledger.gen_dir, 'attempts/m1'))).toBe(false);
      expect(s.calls().some(c => c.startsWith('workflow resume'))).toBe(false);
    }
  );
});

describe('launch intents (run + supervise-tick reconcile)', () => {
  const tickOut = (): Record<string, unknown>[] =>
    JSON.parse(captured(() => main(['supervise-tick'])).out).actions as Record<string, unknown>[];
  /** 意图 sa2（工作流 sa-sa2），启动进程 pid、started_at 可调；archon.db 的 runs 表按 rows 建。 */
  const intent = (pid: number, rows: string[], startedAt = '2020-01-01T00:00:00.000Z') => {
    const s = stub([run('completed')]);
    const ledger = {
      ...s.ledger,
      run_id: 'sa2',
      archon_run_id: '',
      workflow: 'sa-sa2',
      started_at: startedAt,
    };
    mkdirSync(join(s.root, 'home', 'intents'), { recursive: true });
    const file = join(s.root, 'home', 'intents', 'sa2.json');
    writeFileSync(file, JSON.stringify({ ledger, host: hostname(), pid }));
    const db = new Database(join(s.root, 'home', 'archon', 'archon.db'));
    db.run(
      'create table remote_agent_workflow_runs (id text, workflow_name text, status text, metadata text)'
    );
    for (const id of rows)
      db.run("insert into remote_agent_workflow_runs values (?, 'sa-sa2', 'running', '{}')", [id]);
    db.close();
    return { ...s, file };
  };
  test('run writes the intent before starting and removes it once the ledger is saved', () => {
    const s = stub([]);
    const repo = featureRepo(s.root);
    fixtureSpies.push(spyOn(generatorModule, 'generate').mockImplementation(fastGenerate));
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    const plan = fixturePlan(s.root, repo);
    const dir = join(s.root, 'home', 'intents');
    fixtureOptions(s.dir, { snapshotIntents: dir });
    expect(captured(() => main(['run', plan])).code).toBe(0);
    expect(readFileSync(join(s.root, 'at-run'), 'utf8').trim()).toMatch(
      /^\d{8}-\d{6}-[0-9a-f]{4}\.json$/
    );
    expect(readdirSync(dir)).toEqual([]);
  });
  test('a dead launcher whose archon run exists gets its ledger written; the intent goes away', () => {
    const s = intent(LOST.pid, ['r2']);
    expect(tickOut()[0]).toEqual({
      run_id: 'sa2',
      action: 'reconcile',
      ok: true,
      archon_run_id: 'r2',
    });
    expect(loadLedger('sa2')).toMatchObject({
      archon_run_id: 'r2',
      workflow: 'sa-sa2',
      reconciled_at: expect.any(String),
    });
    expect(existsSync(s.file)).toBe(false);
    expect(s.calls().filter(c => c.startsWith('workflow run'))).toEqual([]);
  });
  test('no archon run: concluded once on the intent, never restarted; a live or recent launcher is left alone', () => {
    const s = intent(LOST.pid, []);
    expect(tickOut()[0]).toMatchObject({
      run_id: 'sa2',
      action: 'reconcile',
      ok: false,
      reason: expect.stringContaining('superagent run'),
    });
    expect(JSON.parse(readFileSync(s.file, 'utf8'))).toMatchObject({
      no_run_at: expect.any(String),
    });
    expect(tickOut().filter(x => x.run_id === 'sa2')).toEqual([]);
    expect(existsSync(ledgerPath('sa2'))).toBe(false);
    expect(s.calls().filter(c => c.startsWith('workflow run'))).toEqual([]);
    const live = intent(process.pid, ['r2']);
    expect(tickOut().filter(x => x.run_id === 'sa2')).toEqual([]);
    expect(existsSync(live.file)).toBe(true);
    const recent = intent(LOST.pid, ['r2'], new Date().toISOString());
    expect(tickOut().filter(x => x.run_id === 'sa2')).toEqual([]);
    expect(existsSync(recent.file)).toBe(true);
  });
  test('two archon runs with the same workflow name are not guessed: error, intent kept', () => {
    const s = intent(LOST.pid, ['r2', 'r3']);
    expect(tickOut()[0]).toMatchObject({
      run_id: 'sa2',
      action: 'error',
      error: expect.stringContaining('2 archon runs'),
    });
    expect(existsSync(s.file)).toBe(true);
  });
});

describe('lock (flock, real processes)', () => {
  const SRC = JSON.stringify(join(import.meta.dir, '..', 'src', 'archon.ts'));
  /** 子进程：取锁后打印 ok，再执行 body；readLine 读子进程 stdout 的下一行。 */
  function child(path: string, body: string, pre = '') {
    const p = Bun.spawn(
      [
        'bun',
        '-e',
        `const { lock } = await import(${SRC}); ${pre} const l = lock(${JSON.stringify(path)}); console.log(l.ok); ${body}`,
      ],
      { stdout: 'pipe', stderr: 'inherit' }
    );
    const reader = p.stdout.getReader();
    let buf = '';
    const readLine = async (): Promise<string> => {
      while (!buf.includes('\n')) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`child exited before a line: ${buf}`);
        buf += new TextDecoder().decode(value);
      }
      const line = buf.slice(0, buf.indexOf('\n'));
      buf = buf.slice(line.length + 1);
      return line;
    };
    return { p, readLine };
  }
  test('while a child process holds the lock, the parent gets locked', async () => {
    const path = join(tmp(), 'x.lock');
    const c = child(path, 'await Bun.sleep(60_000);');
    try {
      expect(await c.readLine()).toBe('true');
      expect(archonMod.lock(path)).toEqual({ ok: false, reason: 'locked' });
    } finally {
      c.p.kill('SIGKILL');
      await c.p.exited;
    }
  });
  test('once the holder is SIGKILLed the parent gets the lock immediately', async () => {
    const path = join(tmp(), 'x.lock');
    const c = child(path, 'await Bun.sleep(60_000);');
    expect(await c.readLine()).toBe('true');
    c.p.kill('SIGKILL');
    await c.p.exited;
    const l = archonMod.lock(path);
    expect(l.ok).toBe(true);
    if (l.ok) l.release();
  });
  test('three concurrent processes each holding 300ms: exactly one gets the lock', async () => {
    const root = tmp();
    const path = join(root, 'x.lock');
    const go = join(root, 'go');
    // 三个子进程都就绪后同时放行，持锁 300ms 覆盖其余两个的尝试
    const wait = `console.log('ready'); while (!(await Bun.file(${JSON.stringify(go)}).exists())) await Bun.sleep(5);`;
    const cs = [0, 1, 2].map(() => child(path, 'await Bun.sleep(300);', wait));
    for (const c of cs) expect(await c.readLine()).toBe('ready');
    writeFileSync(go, '');
    const got = await Promise.all(cs.map(c => c.readLine()));
    await Promise.all(cs.map(c => c.p.exited));
    expect(got.filter(x => x === 'true')).toHaveLength(1);
    expect(got.filter(x => x === 'false')).toHaveLength(2);
  });
  test('after release (holder still alive) another process gets the lock', async () => {
    const path = join(tmp(), 'x.lock');
    const c = child(path, "l.release(); console.log('released'); await Bun.sleep(60_000);");
    try {
      expect(await c.readLine()).toBe('true');
      expect(await c.readLine()).toBe('released');
      const l = archonMod.lock(path);
      expect(l.ok).toBe(true);
      if (l.ok) l.release();
    } finally {
      c.p.kill('SIGKILL');
      await c.p.exited;
    }
  });
});

test.each(['verify-a', 'settle-a', 'diff-m1-r3', 'gate-m1-r3'])(
  'NO_HOLD failed %s is terminal without a hold',
  nodeId => {
    const r = run('failed', { nodes: [{ nodeId, state: 'failed' }] });
    const c = classify(r);
    expect(c).toEqual({ state: 'failed', exit: EXIT.failed, node: nodeId });
    expect(cliMod.holdOf({} as Ledger, r, c)).toBeUndefined();
  }
);

test('quick sets default max_net_lines by size and plan check honors double-runaway --lint-override', () => {
  const root = tmp(),
    repo = gitRepo(root),
    budget = loadTiers().policy.net_lines_budget;
  const saved = [process.env.SUPERAGENT_HOME, process.env.SUPERAGENT_WRITE_ROOTS];
  process.env.SUPERAGENT_HOME = join(root, 'sa');
  process.env.SUPERAGENT_WRITE_ROOTS = root;
  const log = spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    for (const size of ['S', 'M', 'L'] as const) {
      const path = cliMod.quickPlan(
        cliMod.parseArgs([
          'quick',
          '--repo',
          repo,
          '--goal',
          'g',
          '--accept',
          'true',
          '--size',
          size,
        ])
      );
      expect((JSON.parse(readFileSync(path, 'utf8')) as Plan).packages[0].max_net_lines).toBe(
        budget[size]
      );
    }
    const runaway = fixturePlan(root, repo, p => {
      const pkg = (p.packages as Record<string, unknown>[])[0];
      delete pkg.review;
      delete pkg.review_reason;
      pkg.max_net_lines = budget.S * 2 + 1;
    });
    expect(() => main(['plan', 'check', runaway])).toThrow(/non_goals.*--lint-override/);
    expect(main(['plan', 'check', runaway, '--lint-override', 'justified'])).toBe(0);
  } finally {
    log.mockRestore();
    if (saved[0] === undefined) delete process.env.SUPERAGENT_HOME;
    else process.env.SUPERAGENT_HOME = saved[0];
    if (saved[1] === undefined) delete process.env.SUPERAGENT_WRITE_ROOTS;
    else process.env.SUPERAGENT_WRITE_ROOTS = saved[1];
  }
});

// prettier-ignore
test('quick --console, probeOptions and nativeIntake support grok', () => {
  const root = tmp(), repo = fs.realpathSync(gitRepo(root)), sa = join(root, 'sa');
  const saved = [process.env.SUPERAGENT_HOME, process.env.SUPERAGENT_WRITE_ROOTS];
  process.env.SUPERAGENT_HOME = sa;
  process.env.SUPERAGENT_WRITE_ROOTS = root;
  const log = spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    const planPath = cliMod.quickPlan(cliMod.parseArgs(['quick', '--repo', repo, '--goal', 'g', '--accept', 'true', '--console', 'grok']));
    expect((JSON.parse(readFileSync(planPath, 'utf8')) as Plan).console).toBe('grok');
    expect(() => cliMod.quickPlan(cliMod.parseArgs(['quick', '--repo', repo, '--goal', 'g', '--accept', 'true', '--console', 'other']))).toThrow(/grok/);
    expect(cliMod.probeOptions(cliMod.parseArgs(['engine', 'probe', '--console', 'grok']))).toMatchObject({ level: 'G1', console: 'grok' });
    const store = new Intake(intakeRoot(sa, repo));
    store.apply({ source: 'grok', session: 'gs', message: 'seed', text: 'seed', repo, actor: 'u', owner: 'o' }, [{ kind: 'create', ref: 'a', brief: 'p', acceptance: 'c' }]);
    const out = nativeIntake({ cwd: repo, session_id: 'gs', hook_event_name: 'UserPromptSubmit', prompt: 'hello grok' }, 'grok', { ...process.env, SUPERAGENT_HOME: sa, SUPERAGENT_ROLE: '', AI_DISPATCH_ROLE: '', TWIN_AGENT_REMOTE: '' }) as { hookSpecificOutput?: { additionalContext?: string } };
    const ctx = JSON.parse(out.hookSpecificOutput?.additionalContext ?? '{}') as { inputKey?: string; transport?: string };
    expect(ctx.inputKey).toContain('"grok","gs"');
    expect(ctx.transport).toContain('Random invocation ID');
  } finally {
    log.mockRestore();
    if (saved[0] === undefined) delete process.env.SUPERAGENT_HOME; else process.env.SUPERAGENT_HOME = saved[0];
    if (saved[1] === undefined) delete process.env.SUPERAGENT_WRITE_ROOTS; else process.env.SUPERAGENT_WRITE_ROOTS = saved[1];
  }
});
