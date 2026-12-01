# Managed by personal converge. BASH_ENV runs before a noninteractive Bash
# command. Re-exec its original arguments in a separately bounded tool scope.
# The helper clears BASH_ENV only for that job: nested shells stay in its cap.
if [[ -r /proc/$$/cmdline ]]; then
  mapfile -d '' -t homelab_shell_argv < /proc/$$/cmdline
  exec /usr/bin/python3 -I -B /usr/local/lib/personal-fleet-agent-tool/agent-tool.py "${homelab_shell_argv[@]:1}"
fi
printf '%s\n' 'AGENT_TOOL_REFUSED: cannot identify shell command for memory isolation.' >&2
exit 75
