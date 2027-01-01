import { expect, test } from 'bun:test';
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { guardSelftest } from '../src/guard-selftest';
import { agyGuardCommand } from '../src/install-hooks';
import { hookFixtureEnv, tmp } from './helpers';

function check(
  broken?: { client: 'codex' | 'agy' | 'agy-acp' | 'grok'; source?: string },
  withGrok = false
) {
  const home = tmp();
  const wetamp = join(tmp(), "安装'目录"),
    script = join(wetamp, 'hooks/guard.cjs'),
    bin = join(tmp(), 'bin');
  mkdirSync(dirname(script), { recursive: true });
  mkdirSync(bin, { recursive: true });
  symlinkSync(Bun.which('node')!, join(bin, 'node'));
  if (broken?.source !== undefined) writeFileSync(script, broken.source);
  const grokWetamp = join(tmp(), 'grok-guard');
  if (withGrok && broken?.client !== 'grok') {
    const repo = join(import.meta.dir, '..');
    mkdirSync(join(grokWetamp, 'hooks'), { recursive: true });
    writeFileSync(
      join(grokWetamp, 'hooks/guard.cjs'),
      `const fs=require('node:fs'),r=require(${JSON.stringify(join(repo, 'hooks/redline.cjs'))}),g=require(${JSON.stringify(join(repo, 'hooks/guard.cjs'))});
if(process.argv[2]!=='grok')process.exit(2);
(async()=>{await r.init();const o=g.decide(JSON.parse(fs.readFileSync(0,'utf8')),'grok');if(o)process.stdout.write(JSON.stringify(o)+'\\n');})();\n`
    );
  }
  const env = {
    ...hookFixtureEnv(home),
    GROK_HOME: '',
    PATH: `${bin}:/usr/bin:/bin`,
    SUPERAGENT_HOME: join(home, 'sa'),
    ARCHON_HOME: join(home, 'archon'),
  };
  const targets: readonly (readonly [string, string])[] = [
    ['claude', '.claude/settings.json'],
    ['codex', '.codex/hooks.json'],
    ['agy', '.gemini/config/hooks.json'],
    ['agy-acp', 'Library/Application Support/orca/antigravity-chat/config/hooks.json'],
    ...(withGrok ? ([['grok', '.grok/hooks/superagent.json']] as const) : []),
  ];
  for (const [client, file] of targets) {
    mkdirSync(dirname(join(home, file)), { recursive: true });
    const root =
      broken?.client === client
        ? wetamp
        : client === 'grok'
          ? grokWetamp
          : join(import.meta.dir, '..');
    const command = agyGuardCommand(root).replace(
      / agy$/,
      ` ${client === 'agy-acp' ? 'agy' : client}`
    );
    const group = { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command }] }] };
    const doc = client.startsWith('agy') ? { superagent: group } : { hooks: group };
    writeFileSync(join(home, file), JSON.stringify(doc));
  }
  const before = readdirSync(home, { recursive: true });
  const results = guardSelftest(env);
  expect(readdirSync(home, { recursive: true })).toEqual(before);
  return results;
}

test('真实护栏通过三端探针并在安装 grok 时覆盖 grok 探针', () => {
  expect(check().map(({ client, ok }) => (ok ? client : null))).toEqual(['claude', 'codex', 'agy']);
  expect(check(undefined, true).map(({ client, ok }) => (ok ? client : null))).toEqual([
    'claude',
    'codex',
    'agy',
    'grok',
  ]);
  expect(
    check({ client: 'grok', source: 'console.log("{}");' }, true).filter(result => !result.ok)
  ).toEqual([{ client: 'grok', ok: false, reason: '强制推送未被拒绝' }]);
});

test('已配置的 Codex 脚本缺失、无法加载或卡住时仅 Codex 失败', () => {
  for (const [source, reason] of [
    [undefined, '护栏脚本缺失'],
    ['const = ;', '护栏子进程异常退出'],
    ['for (;;) {}', '护栏子进程超时'],
  ] as const) {
    expect(check({ client: 'codex', source }).filter(result => !result.ok)).toEqual([
      { client: 'codex', ok: false, reason },
    ]);
  }
}, 15000);

test('已配置的 agy 脚本错误放行时仅 agy 失败', () => {
  const source = 'console.log(JSON.stringify({ decision: "allow" }));';
  const results = check({ client: 'agy', source });
  expect(results.filter(result => !result.ok)).toEqual([
    { client: 'agy', ok: false, reason: '强制推送未被拒绝' },
  ]);
});

test('Orca ACP 安装位置的护栏失效时 agy 健康检查失败', () => {
  const results = check({ client: 'agy-acp', source: 'console.log("{}");' });
  expect(results.filter(result => !result.ok)).toEqual([
    { client: 'agy', ok: false, reason: 'Orca ACP：无害命令未正常放行' },
  ]);
});
