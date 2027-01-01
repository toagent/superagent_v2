'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { policy } = require('../tiers.json');
const limit = policy.micro_edit;
if (
  !Number.isInteger(limit.max_lines) ||
  limit.max_lines < 0 ||
  !Number.isInteger(limit.max_files) ||
  limit.max_files < 0 ||
  typeof limit.allow_new_code_files !== 'boolean'
)
  throw new Error('Invalid micro_edit policy');
function validateCommanderGate(gate) {
  if (
    !['block', 'advisory'].includes(gate?.mode) ||
    !Number.isSafeInteger(gate.investigate_calls) ||
    gate.investigate_calls < 0
  )
    throw new Error('Invalid commander_gate policy');
  if (gate.rules !== undefined && (!Array.isArray(gate.rules) || gate.rules.some(rule =>
    !Array.isArray(rule?.prefix) || !rule.prefix.length ||
    rule.prefix.some(word => typeof word !== 'string' || !word.trim()) ||
    !['read', 'exec', 'neutral'].includes(rule.class)
  ))) throw new Error('Invalid commander_gate policy: rules');
  if (gate.read_tools !== undefined && (!Array.isArray(gate.read_tools) || gate.read_tools.some(tool =>
    typeof tool !== 'string' || !/^[^\s*]+\*?$/.test(tool)
  ))) throw new Error('Invalid commander_gate policy: read_tools');
}
function glob(pattern) {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    if (pattern.slice(i, i + 3) === '**/') {
      source += '(?:.*/)?';
      i += 2;
    } else if (pattern.slice(i, i + 2) === '**') {
      source += '.*';
      i++;
    } else if (pattern[i] === '*') source += '[^/]*';
    else if (pattern[i] === '?') source += '[^/]';
    else source += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + source + '$', 'i');
}
const patterns = list =>
  list.map(value => ({ basename: !value.includes('/'), regex: glob(value) }));
const risks = patterns(policy.risk_paths),
  exemptions = patterns(policy.exempt_paths);
const matches = (file, list) =>
  list.some(item => item.regex.test(item.basename ? path.posix.basename(file) : file));
const riskPath = file => matches(file, risks);
// Risk paths take precedence over documentation/scratch exemptions.
const guardedPath = file => riskPath(file) || !matches(file, exemptions);
const lines = text =>
  text === '' ? [] : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
function changedLines(oldText, newText) {
  let before = lines(oldText),
    after = lines(newText);
  let start = 0,
    oldEnd = before.length,
    newEnd = after.length;
  while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  before = before.slice(start, oldEnd);
  after = after.slice(start, newEnd);
  // Replacements count max(added, removed); unchanged lines don't consume quota.
  // Large inputs use a conservative bound instead of quadratic work.
  if (before.length * after.length > 1000000) return Math.max(before.length, after.length);
  const row = new Uint32Array(after.length + 1);
  for (const value of before) {
    let diagonal = 0;
    for (let j = 1; j <= after.length; j++) {
      const previous = row[j];
      row[j] = value === after[j - 1] ? diagonal + 1 : Math.max(row[j], row[j - 1]);
      diagonal = previous;
    }
  }
  return Math.max(before.length, after.length) - row[after.length];
}
function patchEdits(input) {
  const patch =
    typeof input === 'string' ? input : input.command || input.input || input.patch || '';
  const rows = patch.trim().split('\n');
  if (rows.shift() !== '*** Begin Patch' || rows.pop() !== '*** End Patch')
    throw new Error('无法确认 patch 写入范围');
  const edits = [];
  let edit;
  for (const row of rows) {
    const header = /^\*\*\* (Add File|Update File|Delete File): (.+)$/.exec(row);
    if (header) {
      edit = { file: header[2], kind: header[1], added: 0, removed: 0 };
      edits.push(edit);
    } else if (edit && row.startsWith('*** Move to: ') && edit.kind === 'Update File') {
      edits.push({ file: row.slice(13), kind: 'Move', added: 0, removed: 0 });
    } else if (edit && row.startsWith('+')) edit.added++;
    else if (edit && edit.kind === 'Update File' && row.startsWith('-')) edit.removed++;
    else if (!(edit && edit.kind === 'Update File' && /^(?: |@@|\*\*\* End of File)/.test(row)))
      throw new Error('无法解析 patch 改动行数');
  }
  if (!edits.length) throw new Error('patch 没有目标文件');
  return edits;
}
function isEdit(client, name) {
  return client === 'claude'
    ? ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(name)
    : client === 'grok'
      ? ['Edit', 'Write', 'MultiEdit', 'StrReplace', 'search_replace', 'write', 'Delete', 'hashline_edit', 'EditNotebook', 'write_file', 'edit_file'].includes(name)
    : name === 'apply_patch';
}
function plan(client, payload, resolvePath, repositoryFor) {
  const input = payload.tool_input || {},
    cwd = payload.cwd || process.cwd();
  const edits =
    client === 'codex'
      ? patchEdits(input)
      : [{ file: input.file_path || input.notebook_path || input.path || input.file ||
          input.target_file || input.target_notebook || payload.resolvedPath, kind: payload.tool_name }];
  const result = { lines: 0, files: [], risk: [], newCode: [] };
  for (const edit of edits) {
    if (typeof edit.file !== 'string' || !edit.file) throw new Error('缺少编辑目标路径');
    const target = resolvePath(path.resolve(cwd, edit.file));
    const root = repositoryFor(target);
    if (!root) continue;
    const relative = path.relative(root, target).split(path.sep).join('/');
    const lexicalTarget = path.resolve(cwd, edit.file);
    // Resolve the cwd alias, retaining lexical target segments inside it so
    // an auth symlink cannot hide its policy name. Checkout alias ancestors
    // are not repository paths either (H1DE-01/07).
    const lexicalRoot = path.resolve(cwd, path.relative(resolvePath(cwd), root));
    const lexical = path.relative(lexicalRoot, lexicalTarget).split(path.sep).join('/');
    // H1DE-01: checkout ancestors must not influence repository-relative policy.
    const risky = [relative, lexical].some(riskPath);
    // Exempt only the resolved target: a .md/.context symlink must not exempt
    // a guarded code file. Lexical names remain additional risk evidence.
    if (risky) result.risk.push(target);
    if (matches(relative, exemptions) && !risky) continue;
    result.files.push(target);
    if (
      !fs.existsSync(target) &&
      policy.code_extensions.includes(path.extname(target).toLowerCase())
    )
      result.newCode.push(target);
    if (client === 'codex') {
      result.lines +=
        edit.kind === 'Delete File'
          ? lines(fs.readFileSync(target, 'utf8')).length
          : Math.max(edit.added, edit.removed);
    } else if (['Write', 'write', 'write_file'].includes(edit.kind)) {
      const content = input.content ?? (client === 'grok' ? input.contents : undefined);
      if (typeof content !== 'string') throw new Error('Write 缺少 content');
      result.lines += lines(content).length;
    } else if (edit.kind === 'Delete') {
      result.lines += fs.existsSync(target) ? lines(fs.readFileSync(target, 'utf8')).length : 0;
    } else if (['Edit', 'MultiEdit', 'StrReplace', 'search_replace', 'edit_file'].includes(edit.kind)) {
      const changes = edit.kind === 'MultiEdit' ? input.edits : [input];
      if (client === 'agy' && (!Array.isArray(changes) || !changes.length))
        throw new Error('缺少编辑列表');
      let content = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
      for (const change of changes || []) {
        const oldText = change?.old_string ?? change?.old_str;
        const newText = change?.new_string ?? change?.new_str;
        if (typeof oldText !== 'string' || typeof newText !== 'string')
          throw new Error('Edit 缺少 old/new 文本');
        const occurrences = oldText ? content.split(oldText).length - 1 : 1;
        result.lines +=
          changedLines(oldText, newText) *
          (change.replace_all ? Math.max(1, occurrences) : 1);
        content = change.replace_all
          ? content.split(oldText).join(newText)
          : content.replace(oldText, newText);
      }
    } else throw new Error('该工具无法可靠计量微改');
  }
  result.files = [...new Set(result.files)];
  return result;
}
// Git emits NUL-terminated, repo-relative paths so unusual names need no unquoting.
function snapshot(root) {
  const git = (...args) => {
    const result = spawnSync('git', ['-C', root, '--literal-pathspecs', ...args], {
      encoding: 'utf8', timeout: 3000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    if (result.status !== 0) throw new Error('无法读取 Git 工作树改动');
    return result.stdout.split('\0').filter(Boolean);
  };
  const status = git('status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-z', '-uall', '--no-renames');
  const head = status.find(row => row.startsWith('# branch.oid '))?.slice(13);
  if (!head) throw new Error('无法读取 Git HEAD');
  const files = Object.create(null);
  const fresh = new Set();
  const tracked = [];
  const diverged = [];
  for (const row of status) {
    if (row.startsWith('? ')) {
      const file = row.slice(2);
      fresh.add(file);
      if (guardedPath(file)) files[file] = [0, 0];
    } else if (/^[1u] /.test(row)) {
      const file = row.split(' ').slice(row[0] === '1' ? 8 : 10).join(' ');
      if (row[2] === 'A' || row[3] === 'A') fresh.add(file);
      if (!guardedPath(file)) continue;
      tracked.push(file);
      if (row[2] !== '.' && row[3] !== '.') diverged.push(file);
    }
  }
  const count = (targets, ...revision) => {
    if (!targets.length) return;
    const selected = new Set(targets);
    const paths = targets.length <= 64 ? targets : [];
    for (const row of git('diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv',
      '--no-renames', '--no-relative', ...revision, '--', ...paths)) {
      const [, added, removed, file] = /^([^\t]+)\t([^\t]+)\t([\s\S]+)$/.exec(row);
      if (!selected.has(file)) continue;
      const [beforeAdded, beforeRemoved] = files[file] ?? [0, 0];
      files[file] = [Math.max(beforeAdded, Number(added) || 0), Math.max(beforeRemoved, Number(removed) || 0)];
    }
  };
  if (head === '(initial)') {
    count(tracked, '--cached');
    count(diverged);
  } else {
    count(tracked, head);
    // A staged edit counts even when the working copy was restored to HEAD.
    count(diverged, '--cached', head);
  }
  return { head, files, fresh: [...fresh] };
}

function outcome(state, root) {
  const current = snapshot(root);
  const baselines = state.micro_baselines ??= {};
  const baseline = baselines[root];
  if (baseline?.head !== current.head) {
    baselines[root] = current;
    return [];
  }
  const fresh = new Set(baseline.fresh);
  const currentFresh = new Set(current.fresh);
  const actual = { lines: 0, files: [], risk: [], newCode: [] };
  for (const [file, [added, removed]] of Object.entries(current.files)) {
    const prior = Object.hasOwn(baseline.files, file) ? baseline.files[file] : undefined;
    const delta = Math.max(0, added - (prior?.[0] ?? 0), removed - (prior?.[1] ?? 0));
    const newCode = !fresh.has(file) && currentFresh.has(file) &&
      policy.code_extensions.includes(path.extname(file).toLowerCase());
    if (prior && !delta && !newCode) continue;
    actual.lines += delta;
    actual.files.push(file);
    if (riskPath(file)) actual.risk.push(file);
    if (newCode) actual.newCode.push(file);
  }
  return violations(actual);
}

function violations(micro) {
  const reasons = [];
  if (micro.lines > limit.max_lines) reasons.push(`累计 ${micro.lines} 行 > ${limit.max_lines} 行`);
  if (micro.files.length > limit.max_files)
    reasons.push(`累计 ${micro.files.length} 文件 > ${limit.max_files} 文件`);
  if (!limit.allow_new_code_files && micro.newCode.length)
    reasons.push(`禁止新建代码文件：${micro.newCode.join(', ')}`);
  if (micro.risk.length) reasons.push(`命中 risk_paths：${micro.risk.join(', ')}`);
  return reasons;
}
function accumulate(micro, edit) {
  if (
    !Number.isSafeInteger(micro.lines) ||
    micro.lines < 0 ||
    ['files', 'risk', 'newCode'].some(
      k => !Array.isArray(micro[k]) || micro[k].some(v => typeof v !== 'string')
    )
  )
    throw new Error('微改状态损坏');
  return {
    ...micro,
    lines: micro.lines + edit.lines,
    ...Object.fromEntries(
      ['files', 'risk', 'newCode'].map(key => [key, [...new Set([...micro[key], ...edit[key]])]])
    ),
  };
}
// F1: reuse patch target parsing when discovering repositories before writing.
module.exports = { guardedPath, outcome, plan, isEdit, violations, accumulate, patchEdits, validateCommanderGate };
