#!/usr/bin/env node
'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { spawnSync } = require('node:child_process');
try {
  const input = fs.readFileSync(0);
  let payload;
  try { payload = JSON.parse(input); } catch {}
  const live = require('./live.cjs'), declared = process.argv[2], client = live.resolveHookClient(declared, process.env, payload || {});
  if (live.shouldYieldClaudeCompat(declared, client, process.env)) process.exit(0);
  const bun =
    [
      process.env.BUN_INSTALL && path.join(process.env.BUN_INSTALL, 'bin/bun'),
      path.join(os.homedir(), '.bun/bin/bun'),
      '/opt/homebrew/bin/bun',
    ].find(p => p && fs.existsSync(p)) || 'bun';
  const result = spawnSync(bun, [path.join(__dirname, '../src/intake-hook.ts'), client], {
    input,
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 65536,
  });
  if (result.status !== 0) throw new Error('adapter unavailable');
  process.stdout.write(result.stdout);
} catch {
  process.stdout.write(
    JSON.stringify({
      systemMessage: 'SUPERAGENT intake advisory: adapter unavailable; original prompt allowed.',
    }) + '\n'
  );
}
