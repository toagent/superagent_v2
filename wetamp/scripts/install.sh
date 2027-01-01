#!/usr/bin/env bash
# 幂等安装：$ARCHON_HOME/.env 两行、config.yaml 只写 aliases/workflows/concurrency.providers（先备份）、建 gen/runs；
# 断言 @sa-coder ≠ @sa-reviewer；装 hooks/board 的自有依赖（wetamp/package.json，按 root workspace bun.lock 冻结，失败只警告）；渲染 supervise-tick 的 launchd plist（相同不动，不同先备份并重载）；
# 末尾 doctor 摘要。可重复跑。plist 目录默认 ~/Library/LaunchAgents，SA_LAUNCHD_DIR 可改（测试与 selftest 用）。
# config.yaml 另写 assistants.codex.codexBinaryPath=wetamp/bin/codex-worker（worker 禁嵌套，见 docs/04-hooks-and-nesting.md）。
# 单独步骤（互斥，不走上面的默认安装）：
#   --hooks [--dry-run]     三端 hook 条目改指 wetamp/hooks/（src/install-hooks.ts），再写这些 Codex 条目的 trusted_hash
#                           （scripts/codex-trust.cjs，只动自己的键、先备份、原子写）；--dry-run 只打印统一 diff
#   --purge-v1 [--dry-run]  清 V1 hook 条目并把 V1 残留移到 $SUPERAGENT_HOME/backups/v1-<UTC>/（不删除）
#   --remote-hooks          dev/mini 用：node 与已投送的 wetamp 依赖，校验 hooks 与 tiers.json，写 twin-toolkit 读取的 install.json 台账（role=worker），
#                           并把 ~/.local/bin/superagent 指向本仓库 bin/superagent（worker 上即桩；原为普通文件时先备份）
set -euo pipefail
WETAMP="$(cd -P "$(dirname "$0")/.." && pwd)"
SUPERAGENT_HOME_ROOT="${SUPERAGENT_HOME:-$HOME/.superagent}"
if [ -d "$SUPERAGENT_HOME_ROOT" ]; then SUPERAGENT_HOME_ROOT="$(cd -P "$SUPERAGENT_HOME_ROOT" && pwd)"; fi
SNAPSHOT_RELATIVE="${WETAMP#"$SUPERAGENT_HOME_ROOT"/}"
if [[ "$SNAPSHOT_RELATIVE" =~ ^engine/[0-9a-fA-F]{40}/wetamp$ ]]; then
  echo "install.sh: 当前位于引擎快照，请从主检出运行 wetamp/scripts/install.sh" >&2
  exit 64
fi
mode="" dry=""
while [ $# -gt 0 ]; do
  case "$1" in
    --hooks|--purge-v1|--remote-hooks|--jail-off) [ -z "$mode" ] || { echo "install.sh: $mode and $1 are exclusive" >&2; exit 64; }; mode="$1";;
    --dry-run) dry=--dry-run;;
    *) echo "install.sh: unknown arg $1" >&2; exit 64;;
  esac
  shift
done

jail="$HOME/.wetamp/jail"
jail_probe_listed() {
  command ls -A "$jail" 2>/dev/null | command grep -Fxq .probe
}
update_jail_rc() {
  local action="$1" file
  for file in "$HOME/.zshenv" "$HOME/.zshrc"; do
    node -e '
const fs = require("node:fs"), [file, action] = process.argv.slice(1);
const start = "# >>> superagent ai-jail >>>", end = "# <<< superagent ai-jail <<<";
let raw = "";
try { raw = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code !== "ENOENT") throw e; }
const lines = raw.split("\n"), kept = [];
let managed = false;
for (const line of lines) {
  if (line === start) { managed = true; continue; }
  if (managed && line === end) { managed = false; continue; }
  if (!managed) kept.push(line);
}
let next = kept.join("\n").replace(/\n+$/, "");
if (action === "add") next += (next ? "\n" : "") + start + "\n" +
  "typeset -gU path PATH\npath=(\"$HOME/.wetamp/jail/bin\" $path)\nexport PATH\n" + end;
next += "\n";
if (next === raw || (!raw && action === "remove")) process.exit(0);
if (raw) fs.copyFileSync(file, file + ".bak-" + new Date().toISOString().replace(/[-:.TZ]/g, ""));
fs.writeFileSync(file, next);
' "$file" "$action"
  done
}
install_jail() {
  if [ -f "$jail/installed" ] && jail_probe_listed && [ ! -r "$jail/.probe" ]; then
    echo "install.sh: 当前已在 ai-jail 内，跳过 jail 资产更新" >&2
    return
  fi
  local resolved cache quicklook=""
  resolved="$(realpath "$HOME")"
  if cache="$(getconf DARWIN_USER_CACHE_DIR 2>/dev/null)" && [ -n "$cache" ] && cache="$(realpath "$cache" 2>/dev/null)"; then
    quicklook="$cache/com.apple.quicklook.ThumbnailsAgent"
  else
    echo "install.sh: 无法解析 DARWIN_USER_CACHE_DIR，跳过 QuickLook 缓存 jail 规则" >&2
  fi
  mkdir -p "$jail/bin"
  HOME_REAL="$resolved" node -e '
const fs = require("node:fs");
const {spawnSync} = require("node:child_process");
const home = process.env.HOME_REAL;
const literal = home.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"");
const regex = home.replace(/[\\^$.*+?()[\]{}|\"]/g, "\\$&");
let text = fs.readFileSync(process.argv[1], "utf8");
const paths = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const quote = (s) => s.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"");
const denies = paths.os.map(p => `  (subpath "${literal}/${quote(p)}")`).join("\n");
const regexQuote = (s) => s.replace(/[\\^$.*+?()[\]{}|\"]/g, "\\$&");
const execDenies = (paths.os_exec || []).flatMap(name => {
  const found = spawnSync("/bin/sh", ["-c", "command -v -- \"$1\"", "sh", name], {encoding: "utf8"}).stdout.trim();
  if (!found) return [];
  const resolved = fs.realpathSync(found), versioned = resolved.match(/^(.*\/(?:Caskroom|Cellar)\/[^/]+)\/[^/]+(\/.*)$/);
  return [versioned ? `(deny process-exec (regex "^${regexQuote(versioned[1])}\/[^/]+${regexQuote(versioned[2])}$"))` : `(deny process-exec (literal "${quote(resolved)}"))`];
}).join("\n");
const quicklook = process.argv[4] ? `(deny file-read* file-write* (subpath "${quote(process.argv[4])}"))` : "";
const launchctl = process.argv[5] === "1" ? `(allow process-exec (literal "/bin/launchctl") (with no-sandbox))` : "";
text = text.replaceAll("__HOME_LITERAL__", literal).replaceAll("__HOME_REGEX__", regex).replace("__SECRET_OS_DENIES__", denies).replace("__SECRET_EXEC_DENIES__", execDenies).replace("__QUICKLOOK_DENY__", quicklook).replace("__LAUNCHCTL_ALLOW__", launchctl);
fs.writeFileSync(process.argv[2], text);
if (process.argv[6]) fs.writeFileSync(process.argv[6], text.replace(launchctl, ""));
' "$WETAMP/jail/ai-deny.sb.tmpl" "$jail/ai-deny.sb" "$WETAMP/hooks/secret-paths.json" "$quicklook" 1 "$jail/ai-deny-cli.sb"
  # The firewall activates once sa-redact.cjs exists, so publish it last and only with gitleaks present:
  # an active redactor without its scanner or config would replace every shell output with scan_failed.
  command -v gitleaks >/dev/null || { echo "install.sh: 未找到 gitleaks（brew install gitleaks），不发布秘密防火墙" >&2; return 1; }
  cp "$WETAMP/secrets/gitleaks.toml" "$jail/gitleaks.toml"
  cp "$WETAMP/hooks/secret-paths.json" "$jail/secret-paths.json"
  sed -e "s|__SA_NODE__|$(command -v node)|" -e "s|__SA_TOOL_DIRS__|$(dirname "$(command -v gitleaks)")|" "$WETAMP/secrets/sa-redact.sh" >"$jail/sa-redact.sh"
  bun "$WETAMP/src/secrets/build.ts" "$jail"
  cp "$WETAMP/bin/ai-jail" "$jail/ai-jail"
  cp "$WETAMP/bin/ai-jail-shim" "$jail/ai-jail-shim"
  cp "$WETAMP/bin/secret-env.sh" "$jail/secret-env.sh"
  chmod 755 "$jail/ai-jail" "$jail/ai-jail-shim" "$jail/secret-env.sh"
  : >"$jail/.probe"
  for client in claude codex agy grok; do ln -sfn ../ai-jail-shim "$jail/bin/$client"; done
  update_jail_rc add
  : >"$jail/installed"
}
disable_jail() {
  if [ -f "$jail/installed" ] && jail_probe_listed && [ ! -r "$jail/.probe" ]; then
    echo "install.sh --jail-off: 当前在 ai-jail 内，拒绝关闭" >&2
    exit 126
  fi
  [ ! -e "$jail" ] || rm -rf -- "$jail"
  update_jail_rc remove
}
# Both installation paths publish the same role fact; lock the full RMW and keep
# user-owned fields. The unchanged ledger is left byte-for-byte intact.
publish_mode() {
  local role="$1" state="${XDG_STATE_HOME:-$HOME/.local/state}/superagent"
  node -e '
const fs = require("node:fs"), [state, wetamp, commit, role] = process.argv.slice(1), file = state + "/install.json";
const {withLock, atomicWrite} = require(wetamp + "/hooks/hook-state.cjs");
withLock(file, () => {
  let old = {}, raw = "";
  try { raw = fs.readFileSync(file, "utf8"); old = JSON.parse(raw); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
  if (!old || typeof old !== "object" || Array.isArray(old)) throw new Error("install.json must be an object");
  const managed = {installer: "superagent_v2", mode: role === "worker" ? "remote-hooks" : "controller", role, wetamp, commit,
    hooks: fs.readdirSync(wetamp + "/hooks").filter(f => f.endsWith(".cjs")).sort()};
  if (Object.entries(managed).every(([k,v]) => JSON.stringify(old[k]) === JSON.stringify(v))) return;
  if (raw && old.installer !== "superagent_v2") fs.copyFileSync(file, file + ".v1-" + Date.now());
  atomicWrite(file, JSON.stringify({...old, ...managed, installed_at: new Date().toISOString()}, null, 2) + "\n");
  console.log("updated " + file);
});
console.log("install: mode=" + role);
' "$state" "$WETAMP" "$(git -C "$WETAMP" rev-parse HEAD 2>/dev/null || echo unknown)" "$role"
}
install_launchd() {
  local label="$1" dir="${SA_LAUNCHD_DIR:-$HOME/Library/LaunchAgents}"
  local plist="$dir/$label.plist"
  # PATH 取安装时的 PATH 并把 bun 放最前：tick 触发的 resume 要找到 bun、git 与各家 CLI；路径按 XML 转义后代入
  local new
  new="$(SA_ARCHON="${SA_ARCHON:-}" SA_REPO="${WETAMP%/wetamp}" SA_PATH="$(dirname "$(command -v bun)"):$PATH${2:-}" bun -e '
const x = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const e = process.env as Record<string, string>;
const { normalizeLaunchdPath } = await import(process.argv[2]);
let t = await Bun.file(process.argv[1]).text();
t = e.SA_ARCHON ? t.replaceAll("__ARCHON_HOME__", x(e.SA_ARCHON)) : t.replace(/ *<key>ARCHON_HOME<\/key>\n *<string>__ARCHON_HOME__<\/string>\n/, "");
console.log(t.replaceAll("__HOME__", x(e.SUPERAGENT_HOME || "")).replaceAll("__REPO__", x(e.SA_REPO)).replaceAll("__PATH__", x(normalizeLaunchdPath(e.SA_PATH))).trimEnd());
' "$WETAMP/launchd/$label.plist.tmpl" "$WETAMP/src/launchd-path.ts")"
  if ! { [ -f "$plist" ] && [ "$(cat "$plist")" = "$new" ]; }; then
    mkdir -p "$dir"
    [ -f "$plist" ] && cp "$plist" "$plist.bak-$(date +%Y%m%d%H%M%S)"
    printf '%s\n' "$new" >"$plist"
    echo "updated ${plist/#$HOME/~}"
    if [ "${SA_SKIP_LAUNCHD_RELOAD:-}" != 1 ]; then
      bun "$WETAMP/src/launchd.ts" reload "$plist"
    fi
  fi
}
case "$mode" in
  ""|--remote-hooks) [ -z "$dry" ] || { echo "install.sh: --dry-run only applies to --hooks/--purge-v1" >&2; exit 64; };;
  --jail-off) [ -z "$dry" ] || { echo "install.sh: --dry-run does not apply to --jail-off" >&2; exit 64; }; disable_jail; exit 0;;
  # --hooks 之后为本 wetamp/hooks/ 的 Codex 条目写信任（scripts/codex-trust.cjs；--dry-run 按当前 hooks.json 估计条目数）
  --hooks) bun "$WETAMP/src/install-hooks.ts" "$mode" ${dry:+"$dry"}; bun "$WETAMP/scripts/codex-trust.cjs" write ${dry:+"$dry"};
    [ -n "$dry" ] || publish_mode controller; exit 0;;
  *) exec bun "$WETAMP/src/install-hooks.ts" "$mode" ${dry:+"$dry"};;
esac
has_shared_node_modules() {
  { [ -L "$WETAMP/node_modules" ] && [ -d "$WETAMP/node_modules" ]; } ||
    { [ -L "$WETAMP/../node_modules" ] && [ -d "$WETAMP/../node_modules" ]; }
}
if [ "$mode" = --remote-hooks ]; then
  command -v node >/dev/null || { echo "install.sh --remote-hooks: node not found" >&2; exit 1; }
  for f in "$WETAMP"/hooks/*.cjs; do node --check "$f"; done
  export PATH="$PATH:${BUN_INSTALL:-$HOME/.bun}/bin:/opt/homebrew/bin:/usr/local/bin"
  # twin-toolkit 的 git bundle 不带依赖；有 bun 且非共享软链 worktree 时冻结安装，否则必须已预装。
  if command -v bun >/dev/null && ! has_shared_node_modules; then
    (cd "$WETAMP" && bun install --frozen-lockfile >/dev/null) || { echo 'install.sh --remote-hooks: shell parser dependencies unavailable' >&2; exit 1; }
  fi
  node -e 'const p = require(process.argv[1] + "/hooks/shell-ast.cjs"); (async () => { const e = await p.init(); if (e) throw new Error(e); const r = p.analyze("echo ok", process.cwd(), {}, () => null, s => s); if (r) throw new Error(r); })().catch(e => { console.error(e.message); process.exitCode = 1; });' "$WETAMP"
  # 真跑一次 guard：require 链（../tiers.json 的键）断了会在这里而不是在用户会话里暴露
  node -e '
const {spawnSync} = require("node:child_process");
const p = spawnSync(process.execPath, [process.argv[1] + "/hooks/guard.cjs", "claude"],
  {input: JSON.stringify({hook_event_name: "Stop"}), encoding: "utf8"});
try {
  if (p.error || p.status !== 0) throw new Error("guard probe failed (exit " + p.status + ")");
  const r = p.stdout.trim() ? JSON.parse(p.stdout) : {};
  if (!r || typeof r !== "object" || Array.isArray(r) || r.ok === false || r.decision === "block" || r.continue === false ||
      r.hookSpecificOutput?.permissionDecision === "deny") throw new Error("guard probe rejected Stop");
} catch (e) {
  if (p.stderr) process.stderr.write(p.stderr);
  console.error("install.sh --remote-hooks: " + e.message); process.exitCode = 1;
}
' "$WETAMP"
  command -v bun >/dev/null || { echo "install.sh --remote-hooks: secret-sync 需要 bun" >&2; exit 1; }
  # 远端 hooks.json 由 agentcfg 维度下推；这里为其中指向本 wetamp/hooks/ 的条目写 Codex 信任
  node "$WETAMP/scripts/codex-trust.cjs" write
  install_jail
  publish_mode worker
  entry="$HOME/.local/bin/superagent"; mkdir -p "$HOME/.local/bin"
  if [ -e "$entry" ] && [ ! -L "$entry" ]; then mv "$entry" "$entry.bak-$(date +%Y%m%d%H%M%S)"; fi
  [ "$(readlink "$entry" 2>/dev/null)" = "$WETAMP/bin/superagent" ] || { ln -sfn "$WETAMP/bin/superagent" "$entry"; echo "linked $entry -> $WETAMP/bin/superagent"; }
  install_launchd com.wetamp.superagent.secret-sync ":/opt/homebrew/bin:/usr/local/bin"
  exit 0
fi
export SUPERAGENT_HOME="${SUPERAGENT_HOME:-$HOME/.superagent}"
# 安装时显式给出的 ARCHON_HOME 才写进 plist；未给出则省略，tick 与这里取同一默认值
SA_ARCHON="${ARCHON_HOME:-}"
export ARCHON_HOME="${ARCHON_HOME:-$SUPERAGENT_HOME/archon}"
install_jail
bun -e "import { install } from '$WETAMP/src/config.ts'; for (const f of install()) console.log('updated ' + f.replace(process.env.HOME, '~'))"
# hooks 解析器与 board 使用 wetamp 自有依赖；共享软链 worktree 沿用主检出依赖，避免穿透改写主仓 workspace 软链。
if ! has_shared_node_modules; then
  (cd "$WETAMP" && bun install --frozen-lockfile >/dev/null 2>&1) || echo "install.sh: wetamp bun install --frozen-lockfile failed; 派生会话 Bash 将全部被 redline 拒绝；board 不可用" >&2
fi
install_launchd com.wetamp.superagent.supervise-tick
install_launchd com.wetamp.superagent.secret-sync ":/opt/homebrew/bin:/usr/local/bin"
publish_mode controller
[ "${SA_SKIP_DOCTOR:-}" = 1 ] && exit 0
if out="$("$WETAMP/bin/archon" doctor 2>&1)"; then echo "doctor: ok"; else echo "$out" | grep -v "^[○✓]" | tail -20; echo "doctor: FAILED" >&2; exit 1; fi
