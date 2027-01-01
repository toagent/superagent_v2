import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { CLI_COMMAND_USAGE, CLI_GLOBAL_OPTIONS } from '../src/cli';
import { WETAMP } from '../src/config';
import { INTAKE_USAGE } from '../src/intake';
import { validatePlan } from '../src/plan';

const doc = readFileSync(join(import.meta.dir, '../docs/agent.md'), 'utf8');

function snippets(markdown: string): string[] {
  const found = new Set<string>();
  for (const line of markdown.split('\n')) {
    const command = line.trim();
    if (command.startsWith('superagent ')) found.add(command);
    for (const match of line.matchAll(/`(superagent [^`\n]+)`/g)) found.add(match[1]);
  }
  return [...found];
}

describe('agent reference', () => {
  test('documents the optional non_goals plan field', () => {
    expect(doc).toMatch(/^- `non_goals`.*明确不做/m);
  });

  test('documents only registered commands and flags', () => {
    const entries = [...CLI_COMMAND_USAGE].sort((a, b) => b.command.length - a.command.length);
    const intakeCommands = INTAKE_USAGE.slice('intake '.length).split('|');

    for (const snippet of snippets(doc)) {
      if (snippet.startsWith('superagent --help')) continue;
      const entry = entries.find(({ command }) => {
        const prefix = `superagent ${command}`;
        return snippet === prefix || snippet.startsWith(`${prefix} `);
      });
      expect(entry, `unknown command in: ${snippet}`).toBeDefined();
      if (!entry) continue;

      if (entry.command === 'intake') {
        const action = snippet.split(/\s+/)[2];
        expect(intakeCommands, `unknown intake action in: ${snippet}`).toContain(action);
      }

      const allowed = new Set<string>([
        ...CLI_GLOBAL_OPTIONS,
        ...entry.flags,
        ...(entry.operatorFlags ?? []),
      ]);
      for (const flag of snippet.match(/--[a-z][a-z0-9-]*/g) ?? []) {
        expect(allowed, `unknown flag ${flag} in: ${snippet}`).toContain(flag.slice(2));
      }
    }
  });

  test('plan.json example passes schema and plan validation', () => {
    const section = doc.match(/## plan\.json\n[\s\S]*?```json\n([\s\S]*?)\n```/);
    expect(section).not.toBeNull();
    const sample = JSON.parse(section![1]) as Record<string, unknown>;
    const repo = resolve(WETAMP, '..');
    const plan = validatePlan({ ...sample, repo }, [dirname(repo)]);
    expect(plan.packages[0]?.accept[0]?.timeout_s).toBeGreaterThan(0);
  });

  test('covers all agent commands, avoids hardcoded routing versions, and aligns local model ID', () => {
    const documented = snippets(doc);
    const missing = CLI_COMMAND_USAGE.filter(entry => entry.audience === 'agent')
      .map(entry => entry.command)
      .filter(
        command =>
          !documented.some(
            snippet =>
              snippet === `superagent ${command}` || snippet.startsWith(`superagent ${command} `)
          )
      );
    expect(missing).toEqual([]);

    const routing = doc.match(/## 控制台模型路由\n([\s\S]*?)\n## /)?.[1] ?? '';
    expect(routing).toContain('superagent models --mode auto');
    expect(routing).not.toMatch(
      /\b(?:gpt-\d|claude-(?:opus|fable|sonnet|haiku)-\d|gemini-\d|grok-\d)/i
    );
    expect(doc).toContain('splash/qwen4-35b-a3b');
    expect(doc).not.toContain('splash/qwen3.8-27b');
  });

  test('documents four-client routing and explicit single:grok general mode without hardcoded grok versions', () => {
    const routing = doc.match(/## 控制台模型路由\n([\s\S]*?)\n## /)?.[1] ?? '';
    for (const token of [
      '`claude`',
      '`codex`',
      '`agy`',
      '`grok`',
      '### 显式使用 Grok 将军',
      'single:grok',
      'tiers.json',
    ]) {
      expect(routing).toContain(token);
    }
    expect(routing).toMatch(/自动分配为\s*0/);
    expect(routing).not.toMatch(/\bgrok-\d/i);
  });
});
