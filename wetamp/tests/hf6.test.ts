import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
await (
  createRequire(import.meta.url)('../hooks/redline.cjs') as { init: () => Promise<unknown> }
).init();

const { reason } = createRequire(import.meta.url)('../hooks/redline.cjs') as {
  reason: (args: object) => string | null;
};
const root = resolve(import.meta.dir, '../..');
const check = (shell: string, derived = true, env: object = {}) =>
  reason({
    client: 'claude',
    name: 'Bash',
    input: {},
    cwd: root,
    root,
    shell: shell.replaceAll('ROOT', root),
    derived,
    env,
  });

const allowed = [
  'for f in a b; do echo $f; done',
  'if [ -f x ]; then echo y; fi',
  'cat <<EOF > notes.md\ncd /Users/Shared\neval code\nEOF',
  'cd wetamp && bunx tsc --noEmit',
  'git -C ROOT commit -m "cd fix"',
  'bash scripts/selftest.sh --fake',
  'bash -n scripts/selftest.sh',
  'bash -ex scripts/selftest.sh --fake',
  'env sh -c "echo ok"',
  'xargs sh -c "echo ok"',
  'nohup sh -c "echo ok"',
  'echo "source eval pushd cd"',
  '(cd /Users/Shared); touch local',
  '{ echo ok; }; echo done',
];
test.each(allowed)('HF6 preserves modeled commands and ordinary data: %s', shell => {
  expect(check(shell)).toBeNull();
});
