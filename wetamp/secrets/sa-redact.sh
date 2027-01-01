# Sourced by the secret-firewall command prefix: route this shell's output through sa-redact
# and, on exit, wait (bounded) until the redactor has flushed, because clients read output
# as soon as the shell exits and process substitutions are not waitable in zsh.
if [ "${__sa_pid:-}" = "$$" ]; then return 0; fi
__sa_done="$(/usr/bin/mktemp -u /tmp/sa-done.XXXXXX)"
__sa_sentinel="__SA_REDACT_$(/usr/bin/basename "$__sa_done")_$$__"
__sa_pid="$$"
if [ -n "${ZSH_VERSION:-}" ]; then
  eval 'exec {__sa_out}>&1 {__sa_err}>&2'
else
  exec 7>&1 8>&2
fi
# install.sh renders the absolute node path: non-login shells (Codex core env) may lack node on PATH.
__sa_node="${SA_NODE:-__SA_NODE__}"
[ -x "$__sa_node" ] || __sa_node=node
__sa_tools="__SA_TOOL_DIRS__"
# A redactor that cannot start must say so instead of silently dropping all output.
exec > >(PATH="$PATH:$__sa_tools" SA_REDACT_SENTINEL="$__sa_sentinel" SA_REDACT_ACK="$__sa_done" "$__sa_node" "${SA_REDACT_CJS:-$HOME/.wetamp/jail/sa-redact.cjs}" || { : >"$__sa_done"; cat >/dev/null; printf '[REDACTED:scan_failed redactor_unavailable]\n'; }) 2>&1
if [ -n "${ZSH_VERSION:-}" ]; then
  eval 'exec {__sa_pipe}>&1'
else
  exec 9>&1
fi
__sa_finish() {
  [ "${__sa_pid:-}" = "$$" ] || return 0
  __sa_pid=""
  if [ -n "${ZSH_VERSION:-}" ]; then
    eval 'printf "%s\n" "$__sa_sentinel" >&"$__sa_pipe" 2>/dev/null || :
      exec {__sa_pipe}>&-
      exec 1>&"$__sa_out" 2>&"$__sa_err"
      exec {__sa_out}>&- {__sa_err}>&-'
  else
    printf '%s\n' "$__sa_sentinel" >&9 2>/dev/null || :
    exec 9>&-
    exec 1>&7 2>&8
    exec 7>&- 8>&-
  fi
  __sa_i=0
  while [ ! -e "$__sa_done" ] && [ "$__sa_i" -lt 500 ]; do sleep 0.01; __sa_i=$((__sa_i + 1)); done
  /bin/rm -f "$__sa_done"
}
if [ -n "${ZSH_VERSION:-}" ]; then
  # zsh 会用末尾的外部命令替换自身并跳过 zshexit_functions。
  trap : EXIT
  eval 'typeset -ga zshexit_functions; (( ${zshexit_functions[(Ie)__sa_finish]} )) || zshexit_functions+=(__sa_finish)'
else
  trap __sa_finish EXIT
fi
