import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import {
  inMemoryMergeTree,
  integrationLockPath,
  planBisectMergeTrain,
  publish,
  sync,
  type PublishRun,
} from '../src/integration';
import { mergirafMergeConfig } from '../src/mergiraf';
import { diffHash } from '../templates/.archon/scripts/sa-check';
import { gitRepo, sh, tmp } from './helpers';

const fixture = () => {
  const root = tmp();
  const target = gitRepo(root);
  sh('git config user.name t && git config user.email t@l && git branch -m wetamp', target);
  const worktree = join(root, 'run');
  sh(`git worktree add -qb sa/run '${worktree}'`, target);
  const targetSpec = { checkout: target, branch: 'wetamp' };
  const expected = () => ({ target_tip: sh('git rev-parse wetamp', target).trim() });
  const run = (path = worktree): PublishRun => ({
    worktree: path,
    target: targetSpec,
    task: 'r1',
    contract: 'contract',
    evidence: root,
    receipt: join(root, `${path === worktree ? 'run' : 'run-2'}-publish.json`),
    review: { required: false },
    fence: () => undefined,
  });
  return { root, target, worktree, targetSpec, expected, run };
};

const commit = (cwd: string, file: string, value: string): string => {
  writeFileSync(join(cwd, file), value);
  sh(`git add '${file}' && git commit -qm '${file}'`, cwd);
  return sh('git rev-parse HEAD', cwd).trim();
};

const gitDiffHash = (cwd: string, base: string): string => {
  const result = Bun.spawnSync(
    ['git', '-C', cwd, 'diff', '--no-ext-diff', '--no-textconv', '--binary', base, 'HEAD', '--'],
    { stdout: 'pipe', stderr: 'pipe' }
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return diffHash(result.stdout);
};
const indexLock = (cwd: string): string =>
  join(sh('git rev-parse --absolute-git-dir', cwd).trim(), 'index.lock');
const withArtifacts = <T>(value: string | undefined, action: () => T): T => {
  const previous = process.env.ARTIFACTS_DIR;
  process.env.ARTIFACTS_DIR = value ?? '';
  try {
    return action();
  } finally {
    process.env.ARTIFACTS_DIR = previous ?? '';
    if (previous === undefined) delete process.env.ARTIFACTS_DIR;
  }
};
const holdIntegrationLock = (path: string, marker: string, milliseconds: number) =>
  Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { writeFileSync } from 'node:fs'; import { executionLock } from ${JSON.stringify(Bun.resolveSync('@archon/workflows/execution-lifecycle', import.meta.dir))}; const lease = executionLock(process.env.LOCK_PATH!); if (!lease.ok) throw new Error('lock unavailable'); writeFileSync(process.env.LOCK_MARKER!, 'held'); Bun.sleepSync(Number(process.env.LOCK_MS)); lease.release();`,
    ],
    {
      env: {
        ...process.env,
        LOCK_PATH: path,
        LOCK_MARKER: marker,
        LOCK_MS: String(milliseconds),
      },
      stdout: 'ignore',
      stderr: 'pipe',
    }
  );
test('sync reports noop when the target tip is already present', () => {
  const f = fixture();
  const result = sync(f.worktree, f.targetSpec);
  expect(result).toEqual({
    status: 'noop',
    target_tip: f.expected().target_tip,
    merge_base: f.expected().target_tip,
    head: f.expected().target_tip,
  });
});

test('sync merges the current local target tip into the run worktree', () => {
  const f = fixture();
  const targetTip = commit(f.target, 'target.txt', 'target\n');
  const result = sync(f.worktree, f.targetSpec);
  expect(result.status).toBe('merged');
  if (result.status !== 'merged') throw new Error('expected merged');
  expect(result.target_tip).toBe(targetTip);
  expect(result.merge_base).toBe(targetTip);
  expect(readFileSync(join(f.worktree, 'target.txt'), 'utf8')).toBe('target\n');
});

test('sync preserves a dirty worktree when merge fails before creating conflicts', () => {
  const f = fixture();
  commit(f.target, 'README.md', 'target\n');
  const before = commit(f.worktree, 'README.md', 'run\n');
  writeFileSync(join(f.worktree, 'README.md'), 'local\n');

  expect(() => sync(f.worktree, f.targetSpec)).toThrow(/exit code 2[\s\S]*would be overwritten/);
  expect(readFileSync(join(f.worktree, 'README.md'), 'utf8')).toBe('local\n');
  expect(sh('git rev-parse HEAD', f.worktree).trim()).toBe(before);
  expect(existsSync(join(f.worktree, '.git/MERGE_HEAD'))).toBe(false);
});

test('sync preserves and recovers an unheld stale worktree index lock', () => {
  const f = fixture();
  commit(f.target, 'target.txt', 'target\n');
  const lock = indexLock(f.worktree);
  writeFileSync(lock, '');
  utimesSync(lock, new Date(0), new Date(0));
  withArtifacts(f.root, () => {
    expect(sync(f.worktree, f.targetSpec).status).toBe('merged');
  });
  expect(existsSync(lock)).toBe(false);
  expect(readdirSync(f.root).filter(name => name.startsWith('stale-index-lock-'))).toHaveLength(1);
});

test('sync reports the pid holding a worktree index lock without moving it', async () => {
  const f = fixture();
  commit(f.target, 'target.txt', 'target\n');
  const lock = indexLock(f.worktree);
  const holder = Bun.spawn(['sh', '-c', 'exec 9>"$1"; sleep 30', 'holder', lock]);
  try {
    for (let i = 0; i < 40 && !existsSync(lock); i++) Bun.sleepSync(10);
    expect(() => sync(f.worktree, f.targetSpec)).toThrow(
      new RegExp(`holder pid ${String(holder.pid)}`)
    );
    expect(existsSync(lock)).toBe(true);
  } finally {
    holder.kill();
    await holder.exited;
  }
  for (const artifacts of [f.root, '']) {
    const guarded = fixture();
    commit(guarded.target, 'target.txt', 'target\n');
    const guardedLock = indexLock(guarded.worktree);
    writeFileSync(guardedLock, '');
    const mtime = artifacts ? new Date(Date.now() + 60_000) : new Date(0);
    utimesSync(guardedLock, mtime, mtime);
    withArtifacts(artifacts || undefined, () => {
      expect(() => sync(guarded.worktree, guarded.targetSpec)).toThrow('holder unknown');
      expect(existsSync(guardedLock)).toBe(true);
    });
  }
}, 15_000);

const withEnv = <T>(patch: Record<string, string | undefined>, fn: () => T): T => {
  const prev = Object.fromEntries(Object.keys(patch).map(k => [k, process.env[k]]));
  const put = (e: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(e))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  };
  put(patch);
  try {
    return fn();
  } finally {
    put(prev);
  }
};
const tsSrc = (imp: string, body = '') =>
  `import { ${imp} } from './a';\nexport class Svc {\n  keep() { return a; }\n${body}}\n`;
const cleanEnv = { SA_DISABLE_MERGIRAF: undefined, SA_MERGIRAF_BIN: undefined };
const seedTs = (f: ReturnType<typeof fixture>) => {
  commit(f.target, 'mod.ts', tsSrc('a'));
  sync(f.worktree, f.targetSpec);
  commit(f.target, 'mod.ts', tsSrc('a, c', '  right() { return c; }\n'));
  commit(f.worktree, 'mod.ts', tsSrc('a, b', '  left() { return b; }\n'));
};

test('sync resolves adjacent TypeScript AST edits via mergiraf without polluting target repo', () => {
  const f = fixture();
  seedTs(f);
  const result = withEnv({ ...cleanEnv, SUPERAGENT_HOME: join(f.root, 'sa-home') }, () => {
    const cfg = mergirafMergeConfig();
    expect(cfg).toEqual(mergirafMergeConfig());
    expect(cfg[1]).toContain(join(f.root, 'sa-home', 'cache', 'mergiraf-'));
    return sync(f.worktree, f.targetSpec);
  });
  expect(result.status).toBe('merged');
  const merged = readFileSync(join(f.worktree, 'mod.ts'), 'utf8');
  expect(merged).toContain('left()');
  expect(merged).toContain('right()');
  expect(merged).not.toContain('<<<<<<<');
  for (const dir of [f.target, f.worktree]) {
    const attrs = sh('git rev-parse --path-format=absolute --git-path info/attributes', dir).trim();
    expect(existsSync(join(dir, '.gitattributes')) || existsSync(attrs)).toBe(false);
    expect(sh('git status --porcelain', dir)).toBe('');
  }
});

test('sync returns conflicts on real semantic clashes and unsupported extensions cleanly', () => {
  for (const [file, base, left, right] of [
    ['conflict.ts', 'export const V = 1;\n', 'export const V = 2;\n', 'export const V = 3;\n'],
    ['README.md', '', 'target\n', 'run\n'],
  ] as const) {
    const f = fixture();
    if (base) {
      commit(f.target, file, base);
      sync(f.worktree, f.targetSpec);
    }
    commit(f.target, file, left);
    commit(f.worktree, file, right);
    const env = { ...cleanEnv, SUPERAGENT_HOME: join(f.root, 'sa-home') };
    const res = withEnv(env, () => sync(f.worktree, f.targetSpec));
    expect(res).toMatchObject({ status: 'conflict', files: [file] });
    expect(sh('git status --porcelain', f.worktree)).toBe('');
    expect(existsSync(join(f.worktree, '.git/MERGE_HEAD'))).toBe(false);
  }
});

test('sync and mergirafMergeConfig fall back cleanly when disabled, missing, or broken', () => {
  const f = fixture();
  const [broken, stub, badHome] = ['broken', 'stub', 'file'].map(n => join(f.root, n));
  writeFileSync(broken, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const stubSrc = '#!/bin/sh\n[ "$1" = --version ] && echo 0.20.0 || echo "*.ts merge=mergiraf"\n';
  writeFileSync(stub, stubSrc, { mode: 0o755 });
  writeFileSync(badHome, 'x');
  for (const env of [
    { PATH: '', SA_DISABLE_MERGIRAF: '1' },
    { PATH: process.env.PATH, SA_DISABLE_MERGIRAF: '1' },
    { PATH: '', SA_MERGIRAF_BIN: join(f.root, 'missing') },
    { PATH: '', SA_MERGIRAF_BIN: broken },
    { PATH: process.env.PATH, SUPERAGENT_HOME: badHome },
  ])
    expect(mergirafMergeConfig(env)).toEqual([]);
  const custom = { PATH: '', SA_MERGIRAF_BIN: stub, SUPERAGENT_HOME: join(f.root, 'sa') };
  expect(mergirafMergeConfig(custom)[5]).toContain(stub);
  seedTs(f);
  withEnv({ PATH: '/usr/bin:/bin', SA_DISABLE_MERGIRAF: '1', SA_MERGIRAF_BIN: undefined }, () => {
    expect(sync(f.worktree, f.targetSpec)).toMatchObject({ status: 'conflict', files: ['mod.ts'] });
    expect(sh('git status --porcelain', f.worktree)).toBe('');
    const plain = fixture();
    commit(plain.target, 'other.txt', 'ok\n');
    expect(sync(plain.worktree, plain.targetSpec).status).toBe('merged');
  });
});

test('publish advances the target with CAS and writes its receipt', () => {
  const f = fixture();
  const head = commit(f.worktree, 'feature.txt', 'feature\n');
  const receipt = join(f.root, 'publish.json');
  const result = publish({ ...f.run(), receipt }, f.expected());
  expect(result.status).toBe('published');
  if (result.status !== 'published') throw new Error('expected published');
  expect(result.receipt.integrated).toBe(head);
  expect(result.receipt.commits).toEqual([{ sha: head.slice(0, 9), title: 'feature.txt' }]);
  expect(JSON.parse(readFileSync(receipt, 'utf8'))).toEqual(result.receipt);
  expect(publish({ ...f.run(), receipt }, f.expected())).toEqual(result);
  expect(publish(f.run(), f.expected())).toMatchObject({ receipt: { commits: [] } });
  expect(sh('git rev-parse wetamp', f.target).trim()).toBe(head);
  expect(sh('git status --porcelain', f.target)).toBe('');
  sh("git commit --allow-empty --allow-empty-message -qm ''", f.worktree);
  expect(publish(f.run(), f.expected())).toMatchObject({ receipt: { commits: [{ title: '' }] } });
});

test('publish lists at most 30 commits and reports the total', () => {
  const f = fixture();
  sh('for i in $(seq 1 31); do git commit --allow-empty -qm "change $i" || exit; done', f.worktree);
  const result = publish(f.run(), f.expected());
  expect(result.status).toBe('published');
  if (result.status !== 'published') throw new Error('expected published');
  expect(result.receipt.commits).toHaveLength(30);
  expect(result.receipt.commits?.[0]?.title).toBe('change 31');
  expect(result.receipt.commit_count).toBe(31);
});

test('publish recovers the original range after a receipt finalization failure', () => {
  const f = fixture(),
    run = f.run();
  const head = commit(f.worktree, 'feature.txt', 'feature\n');
  const before = f.expected();
  mkdirSync(run.receipt);
  expect(() => publish(run, before)).toThrow();
  expect(f.expected().target_tip).toBe(head);
  rmdirSync(run.receipt);
  expect(publish(run, f.expected())).toMatchObject({
    receipt: {
      target_tip: before.target_tip,
      commits: [{ sha: head.slice(0, 9), title: 'feature.txt' }],
    },
  });
});

test('publish outlives a released integration lock and times out structurally when it stays held', async () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { NODE_ENV: 'test', SA_INTEGRATION_LOCK_TIMEOUT_MS: '1000' });
    const released = fixture(),
      marker = join(released.root, 'held');
    commit(released.worktree, 'feature.txt', 'feature\n');
    const lockPath = integrationLockPath(
      sh('git rev-parse --path-format=absolute --git-common-dir', released.target).trim(),
      'wetamp'
    );
    const holder = holdIntegrationLock(lockPath, marker, 300);
    for (let i = 0; i < 100 && !existsSync(marker); i++) await Bun.sleep(10);
    expect(publish(released.run(), released.expected()).status).toBe('published');
    expect(await holder.exited, await new Response(holder.stderr).text()).toBe(0);

    const timedOut = fixture(),
      held = join(timedOut.root, 'held');
    process.env.SA_INTEGRATION_LOCK_TIMEOUT_MS = '100';
    const stuck = holdIntegrationLock(
      integrationLockPath(
        sh('git rev-parse --path-format=absolute --git-common-dir', timedOut.target).trim(),
        'wetamp'
      ),
      held,
      2000
    );
    for (let i = 0; i < 100 && !existsSync(held); i++) await Bun.sleep(10);
    expect(() => publish(timedOut.run(), timedOut.expected())).toThrow(
      'timed out waiting for integration lock'
    );
    stuck.kill();
    await stuck.exited;
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('publish accepts reviewed changes after sync changes the full diff', () => {
  const f = fixture();
  const base = '1\n2\n3\n4\n5\n6\n7\n8\n9\n';
  commit(f.target, 'lines.txt', base);
  sync(f.worktree, f.targetSpec);
  const reviewedBase = f.expected().target_tip;
  const reviewedHead = commit(f.worktree, 'lines.txt', base.replace('3\n', 'feature\n'));
  const reviewedHash = gitDiffHash(f.worktree, reviewedBase);
  commit(f.target, 'lines.txt', base.replace('6\n', 'target\n'));
  expect(sync(f.worktree, f.targetSpec).status).toBe('merged');
  const result = publish(
    {
      ...f.run(),
      review: { required: true, reviewed_head: reviewedHead, reviewed_diff_hash: reviewedHash },
    },
    f.expected()
  );
  expect(result).toMatchObject({ status: 'published' });
  if (result.status === 'published')
    expect(result.receipt.evidence).toContain('review=normalized_diff');
});

test('publish rejects changed additions after a reviewed candidate is resynced', () => {
  const f = fixture();
  const reviewedBase = f.expected().target_tip;
  const reviewedHead = commit(f.worktree, 'feature.txt', 'reviewed\n');
  const reviewedHash = gitDiffHash(f.worktree, reviewedBase);
  commit(f.target, 'target.txt', 'target\n');
  sync(f.worktree, f.targetSpec);
  commit(f.worktree, 'feature.txt', 'changed\n');
  expect(
    publish(
      {
        ...f.run(),
        review: { required: true, reviewed_head: reviewedHead, reviewed_diff_hash: reviewedHash },
      },
      f.expected()
    )
  ).toMatchObject({
    status: 'rejected',
    reason: 'review_stale',
    evidence: expect.stringContaining('normalized_diff'),
  });
});

test('publish reports an advanced target without changing it', () => {
  const f = fixture();
  const expected = f.expected();
  commit(f.worktree, 'feature.txt', 'feature\n');
  const advanced = commit(f.target, 'target.txt', 'target\n');
  expect(publish(f.run(), expected)).toEqual({ status: 'advanced', target_tip: advanced });
  expect(sh('git rev-parse wetamp', f.target).trim()).toBe(advanced);
});

test('publish reports a dirty target without changing history', () => {
  const f = fixture();
  commit(f.worktree, 'feature.txt', 'feature\n');
  writeFileSync(join(f.target, 'dirty.txt'), 'dirty\n');
  const before = f.expected().target_tip;
  expect(publish(f.run(), f.expected())).toEqual({
    status: 'dirty',
    paths: ['untracked: "dirty.txt"'],
  });
  expect(sh('git rev-parse wetamp', f.target).trim()).toBe(before);

  const raced = fixture();
  commit(raced.worktree, 'feature.txt', 'feature\n');
  const racedBefore = raced.expected().target_tip;
  expect(() =>
    publish(
      {
        ...raced.run(),
        fence: () => writeFileSync(join(raced.target, 'feature.txt'), 'operator\n'),
      },
      raced.expected()
    )
  ).toThrow();
  expect(readFileSync(join(raced.target, 'feature.txt'), 'utf8')).toBe('operator\n');
  expect(sh('git rev-parse wetamp', raced.target).trim()).toBe(racedBefore);
  expect(existsSync(raced.run().receipt)).toBe(false);
});

test('two runs racing the same expected tip publish only the first', () => {
  const f = fixture();
  const second = join(f.root, 'run-2');
  sh(`git worktree add -qb sa/run-2 '${second}' wetamp`, f.target);
  const expected = f.expected();
  const firstHead = commit(f.worktree, 'first.txt', 'first\n');
  const secondHead = commit(second, 'second.txt', 'second\n');
  expect(publish(f.run(), expected).status).toBe('published');
  expect(publish(f.run(second), expected)).toEqual({ status: 'advanced', target_tip: firstHead });
  expect(sh('git rev-parse wetamp', f.target).trim()).toBe(firstHead);
  expect(
    Bun.spawnSync(['git', '-C', f.target, 'merge-base', '--is-ancestor', secondHead, 'wetamp'])
      .exitCode
  ).toBe(1);
});

test('publish fast-forwards master and rejects non-descendant history', () => {
  const master = fixture();
  sh('git branch -m master', master.target);
  const before = sh('git rev-parse HEAD', master.target).trim();
  const head = commit(master.worktree, 'feature.txt', 'feature\n');
  expect(
    publish(
      { ...master.run(), target: { checkout: master.target, branch: 'master' } },
      { target_tip: before }
    )
  ).toMatchObject({ status: 'published', receipt: { integrated: head } });
  expect(sh('git rev-parse HEAD', master.target).trim()).toBe(head);
  expect(readFileSync(join(master.target, 'feature.txt'), 'utf8')).toBe('feature\n');

  const f = fixture();
  commit(f.worktree, 'feature.txt', 'feature\n');
  const targetTip = commit(f.target, 'target.txt', 'target\n');
  expect(publish(f.run(), { target_tip: targetTip })).toMatchObject({
    status: 'rejected',
    reason: 'not_descendant',
  });
  expect(sh('git rev-parse wetamp', f.target).trim()).toBe(targetTip);
});

test('publish rejects a required review without a head before comparing Git revisions', () => {
  const f = fixture();
  const expected = f.expected();
  commit(f.worktree, 'feature.txt', 'feature\n');
  for (const reviewed_head of ['', ' \t']) {
    expect(
      publish(
        { ...f.run(), review: { required: true, reviewed_head, reviewed_diff_hash: '' } },
        expected
      )
    ).toEqual({
      status: 'rejected',
      reason: 'review_stale',
      evidence: 'review=missing_head; review required without reviewed_head',
    });
  }
  expect(f.expected()).toEqual(expected);
  expect(existsSync(f.run().receipt)).toBe(false);
});

test('publish accepts matching review evidence and rejects drift or a stale owner', () => {
  const review = fixture();
  const reviewHead = commit(review.worktree, 'feature.txt', 'feature\n');
  const reviewBefore = review.expected().target_tip;
  expect(
    publish(
      {
        ...review.run(),
        review: {
          required: true,
          reviewed_head: reviewHead,
          reviewed_diff_hash: gitDiffHash(review.worktree, reviewBefore),
        },
      },
      review.expected()
    )
  ).toMatchObject({ status: 'published' });

  const drifted = fixture();
  const driftedHead = commit(drifted.worktree, 'feature.txt', 'feature\n');
  const driftedBefore = drifted.expected().target_tip;
  expect(
    publish(
      {
        ...drifted.run(),
        review: {
          required: true,
          reviewed_head: driftedHead,
          reviewed_diff_hash: 'reviewed',
        },
      },
      drifted.expected()
    )
  ).toMatchObject({ status: 'rejected', reason: 'review_stale' });
  expect(sh('git rev-parse wetamp', drifted.target).trim()).toBe(driftedBefore);
  expect(existsSync(drifted.run().receipt)).toBe(false);

  const fenced = fixture();
  commit(fenced.worktree, 'feature.txt', 'feature\n');
  const fencedBefore = fenced.expected().target_tip;
  expect(() =>
    publish(
      {
        ...fenced.run(),
        fence: () => {
          throw new Error('owner generation changed');
        },
      },
      fenced.expected()
    )
  ).toThrow('owner generation changed');
  expect(sh('git rev-parse wetamp', fenced.target).trim()).toBe(fencedBefore);
  expect(existsSync(fenced.run().receipt)).toBe(false);
});

test('publish advances an unoccupied target without changing the operator checkout', () => {
  const switched = fixture();
  const integrated = commit(switched.worktree, 'feature.txt', 'feature\n');
  const switchedBefore = switched.expected().target_tip;
  sh('git switch -qc operator', switched.target);
  const operatorHead = sh('git rev-parse HEAD', switched.target).trim();
  const operatorIndex = sh('git write-tree', switched.target).trim();
  const operatorStatus = sh('git status --porcelain=v1', switched.target);
  expect(publish(switched.run(), { target_tip: switchedBefore })).toMatchObject({
    status: 'published',
    receipt: { integrated },
  });
  expect(sh('git rev-parse wetamp', switched.target).trim()).toBe(integrated);
  expect(sh('git rev-parse HEAD', switched.target).trim()).toBe(operatorHead);
  expect(sh('git write-tree', switched.target).trim()).toBe(operatorIndex);
  expect(sh('git status --porcelain=v1', switched.target)).toBe(operatorStatus);
  expect(existsSync(switched.run().receipt)).toBe(true);
});

test('publish holds a switched default target and retries after the branch is restored', () => {
  const f = fixture();
  const before = f.expected();
  const head = commit(f.worktree, 'feature.txt', 'feature\n');
  const run = { ...f.run(), target: { ...f.targetSpec, require_checkout: true as const } };
  sh('git switch -qc operator', f.target);
  expect(publish(run, before)).toMatchObject({
    status: 'rejected',
    reason: 'target_switched',
    evidence: expect.stringMatching(/wetamp.*operator/),
  });
  expect(f.expected()).toEqual(before);
  expect(existsSync(run.receipt)).toBe(false);
  sh('git switch -q wetamp', f.target);
  expect(publish(run, before)).toMatchObject({
    status: 'published',
    receipt: { integrated: head },
  });
});

test('publish rejects an occupied target and reports an unoccupied CAS race', () => {
  const occupied = fixture(),
    before = occupied.expected().target_tip;
  commit(occupied.worktree, 'feature.txt', 'feature\n');
  sh('git switch -qc operator', occupied.target);
  sh(`git worktree add -q '${join(occupied.root, 'occupied')}' wetamp`, occupied.target);
  expect(publish(occupied.run(), { target_tip: before })).toMatchObject({
    status: 'rejected',
    reason: 'target_checkout_changed',
  });
  expect(sh('git rev-parse wetamp', occupied.target).trim()).toBe(before);

  const raced = fixture(),
    expected = raced.expected(),
    head = commit(raced.worktree, 'feature.txt', 'feature\n');
  sh('git switch -qc operator', raced.target);
  expect(
    publish(
      { ...raced.run(), fence: () => sh(`git update-ref refs/heads/wetamp ${head}`, raced.target) },
      expected
    )
  ).toEqual({ status: 'advanced', target_tip: head });
  expect(existsSync(raced.run().receipt)).toBe(false);
});

test('inMemoryMergeTree merges cleanly or reports conflicts without touching the worktree', () => {
  const f = fixture();
  const base = commit(f.target, 'shared.txt', 'base\n');
  sync(f.worktree, f.targetSpec);
  const left = commit(f.target, 'left.txt', 'left\n');
  const right = commit(f.worktree, 'right.txt', 'right\n');
  const clean = inMemoryMergeTree(f.target, left, right);
  expect(clean.clean).toBe(true);
  if (!clean.clean) throw new Error('expected clean');
  expect(sh(`git ls-tree -r --name-only ${clean.treeSha}`, f.target).split('\n')).toEqual(
    expect.arrayContaining(['left.txt', 'right.txt', 'shared.txt'])
  );
  const c1 = commit(f.target, 'shared.txt', 'target-edit\n');
  const c2 = commit(f.worktree, 'shared.txt', 'run-edit\n');
  expect(inMemoryMergeTree(f.target, c1, c2)).toEqual({ clean: false, files: ['shared.txt'] });
  expect(sh('git status --porcelain', f.target)).toBe('');
  expect(existsSync(join(f.target, '.git/MERGE_HEAD'))).toBe(false);
  expect(base).not.toBe(c1);
});

test('fastDisjointTrain publishes disjoint parallel runs in one lock pass and aligns worktree', () => {
  const f = fixture();
  const second = join(f.root, 'run-2');
  sh(`git worktree add -qb sa/run-2 '${second}' wetamp`, f.target);
  const expected = f.expected();
  const firstHead = commit(f.worktree, 'first.txt', 'first\n');
  const secondHead = commit(second, 'second.txt', 'second\n');
  expect(publish({ ...f.run(), fastDisjointTrain: true }, expected).status).toBe('published');
  const res = publish({ ...f.run(second), fastDisjointTrain: true }, expected);
  expect(res.status).toBe('published');
  if (res.status !== 'published') throw new Error('expected published');
  expect(res.receipt.source).toBe(secondHead);
  expect(res.receipt.target_tip).toBe(firstHead);
  expect(res.receipt.commits?.some(c => c.sha === secondHead.slice(0, 9))).toBe(true);
  expect(readFileSync(join(f.target, 'first.txt'), 'utf8')).toBe('first\n');
  expect(readFileSync(join(f.target, 'second.txt'), 'utf8')).toBe('second\n');
  expect(sh('git rev-parse HEAD', second).trim()).toBe(res.receipt.integrated);
  const author = (sha: string) => sh(`git log -1 --format='%an <%ae>' ${sha}`, f.target).trim();
  expect(author(res.receipt.integrated)).toBe('t <t@l>');
  const third = join(f.root, 'run-3');
  sh(`git worktree add -qb sa/run-3 '${third}' ${expected.target_tip}`, f.target);
  commit(third, 'third.txt', 'third\n');
  sh('git config --unset-all user.name && git config --unset-all user.email', f.target);
  const cfg = join(f.root, 'empty.gitconfig');
  writeFileSync(cfg, '');
  const noId = Object.fromEntries(
    'GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL EMAIL'
      .split(' ')
      .map(k => [k, undefined] as const)
  );
  const env = { ...noId, HOME: f.root, XDG_CONFIG_HOME: f.root, GIT_CONFIG_GLOBAL: cfg };
  const fallback = withEnv({ ...env, GIT_CONFIG_NOSYSTEM: '1' }, () =>
    publish({ ...f.run(third), fastDisjointTrain: true }, expected)
  );
  if (fallback.status !== 'published') throw new Error(`expected published: ${fallback.status}`);
  expect(readFileSync(join(f.target, 'third.txt'), 'utf8')).toBe('third\n');
  expect(author(fallback.receipt.integrated)).toBe('superagent <superagent@local>');
  expect(sh('git status --porcelain', f.target)).toBe('');
});

test('fastDisjointTrain falls back to advanced on overlapping files or review.required', () => {
  const f = fixture();
  const second = join(f.root, 'run-2');
  sh(`git worktree add -qb sa/run-2 '${second}' wetamp`, f.target);
  const expected = f.expected();
  const firstHead = commit(f.worktree, 'same.txt', 'first\n');
  commit(second, 'same.txt', 'second\n');
  expect(publish({ ...f.run(), fastDisjointTrain: true }, expected).status).toBe('published');
  expect(publish({ ...f.run(second), fastDisjointTrain: true }, expected)).toEqual({
    status: 'advanced',
    target_tip: firstHead,
  });
  const third = join(f.root, 'run-3');
  sh(`git worktree add -qb sa/run-3 '${third}' ${expected.target_tip}`, f.target);
  const thirdHead = commit(third, 'disjoint.txt', 'ok\n');
  expect(
    publish(
      {
        ...f.run(third),
        fastDisjointTrain: true,
        review: { required: true, reviewed_head: thirdHead, reviewed_diff_hash: 'h' },
      },
      expected
    )
  ).toEqual({ status: 'advanced', target_tip: firstHead });
});

test('planBisectMergeTrain isolates a conflicting lane out of 8 and merges the remaining 7', () => {
  const f = fixture();
  const base = commit(f.target, 'shared.txt', 'base\n');
  const tip = commit(f.target, 'shared.txt', 'main-change\n');
  const lanes = Array.from({ length: 8 }, (_, idx) => {
    const dir = join(f.root, `lane-${String(idx)}`);
    sh(`git worktree add -qb sa/lane-${String(idx)} '${dir}' ${base}`, f.target);
    const head =
      idx === 4
        ? commit(dir, 'shared.txt', 'bad-lane-conflict\n')
        : commit(dir, `lane-${String(idx)}.txt`, `ok-${String(idx)}\n`);
    return { id: `lane-${String(idx)}`, head };
  });
  const plan = planBisectMergeTrain(f.target, tip, lanes);
  expect(plan.accepted.map(l => l.id)).toEqual([
    'lane-0',
    'lane-1',
    'lane-2',
    'lane-3',
    'lane-5',
    'lane-6',
    'lane-7',
  ]);
  expect(plan.rejected).toEqual([{ id: 'lane-4', head: lanes[4]!.head, files: ['shared.txt'] }]);
  expect(plan.splits).toBeLessThanOrEqual(4);
  const files = sh(`git ls-tree -r --name-only ${plan.treeSha}`, f.target).split('\n');
  for (const id of [0, 1, 2, 3, 5, 6, 7]) expect(files).toContain(`lane-${String(id)}.txt`);
  expect(sh('git status --porcelain', f.target)).toBe('');
});
