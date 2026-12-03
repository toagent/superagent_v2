#!/usr/bin/env bash
set -euo pipefail

bin="$(cd -P "$(dirname "$0")/../bin" && pwd)"
fixture="$(mktemp -d)"
trap 'rm -r -- "$fixture"' EXIT
jail="$fixture/.wetamp/jail"
real_bin="$fixture/real"
mkdir -p "$jail/bin" "$real_bin"
cp "$bin/ai-jail-shim" "$bin/secret-env.sh" "$bin/ai-jail" "$jail/"

cat >"$real_bin/agy" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
for key in HTTPS_PROXY HTTP_PROXY ALL_PROXY https_proxy http_proxy all_proxy; do
  if [[ "${!key:-}" != "$EXPECTED_PROXY" ]]; then
    printf '%s 未得到预期值\n' "$key"
    exit 1
  fi
done
[[ "$NO_PROXY" == localhost,.toagent.io && "$no_proxy" == 127.0.0.1 ]]
SH
cp "$real_bin/agy" "$real_bin/codex"
chmod +x "$real_bin/agy" "$real_bin/codex"
for client in agy codex; do
  ln -s ../ai-jail-shim "$jail/bin/$client"
done

new_proxy='socks5://u:p@127.0.0.1:1'
old_proxy='http://127.0.0.1:2'
notice='AGY_UPSTREAM_PROXY 不可用，agy 沿用当前代理环境'
failed=0

check() {
  local label="$1" client="$2" upstream="$3" expected="$4" expect_notice="$5"
  local actual_notice=0 status=0
  env -i HOME="$fixture" PATH="$jail/bin:$real_bin:/usr/bin:/bin" \
    AGY_UPSTREAM_PROXY="$upstream" EXPECTED_PROXY="$expected" \
    HTTPS_PROXY="$old_proxy" HTTP_PROXY="$old_proxy" ALL_PROXY="$old_proxy" \
    https_proxy="$old_proxy" http_proxy="$old_proxy" all_proxy="$old_proxy" \
    NO_PROXY=localhost,.toagent.io no_proxy=127.0.0.1 \
    "$client" >"$fixture/stdout" 2>"$fixture/stderr" || status=$?
  actual_notice="$(grep -Fxc "$notice" "$fixture/stderr" || true)"
  if [[ "$status" == 0 && "$actual_notice" == "$expect_notice" ]]; then
    printf '通过：%s\n' "$label"
  else
    printf '失败：%s（启动退出码 %s，提示行数 %s）\n' "$label" "$status" "$actual_notice" >&2
    failed=1
  fi
}

check 'agy 覆盖六个代理变量并继承 NO_PROXY' agy "$new_proxy" "$new_proxy" 0
check 'agy 缺少代理时提示一次并继承原代理' agy '' "$old_proxy" 1
check 'codex 继承原代理且无 agy 提示' codex "$new_proxy" "$old_proxy" 0
exit "$failed"
