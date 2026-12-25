import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('wetamp SPI boundary has no deep packages imports', () => {
  const root = join(import.meta.dir, '..');
  const result = Bun.spawnSync(
    [
      'rg',
      '--count-matches',
      '--glob',
      '*.ts',
      '--glob',
      '*.tsx',
      String.raw`(\.\./)+packages/|packages/.*/node_modules/`,
      join(root, 'src'),
      join(root, 'templates'),
      join(root, 'scripts'),
    ],
    { stdout: 'pipe', stderr: 'pipe' }
  );
  const output = result.stdout.toString().trim();
  const violations = output.split('\n').filter(line => line && !line.includes('/web/server.ts:'));
  expect(violations).toEqual([]);
});
