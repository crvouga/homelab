# Managed by personal converge. BASH_ENV runs before a noninteractive Bash
# command. The T3 units set it, so every shell T3 or its agents start reads
# this. Only an agent's command, one inside app-t3code-agents.slice and not a
# person's terminal, is re-executed in a separately bounded tool scope; any
# other shell (T3's own, a terminal's) runs unchanged. The helper clears
# BASH_ENV only for that job: nested shells stay in its cap.
if [[ -r /proc/$$/cgroup ]]; then
  homelab_shell_cgroup=$(</proc/$$/cgroup)
  case $homelab_shell_cgroup in
    */app-t3code-agents.slice/*t3code-terminal-*) ;;
    */app-t3code-agents.slice/*)
      if [[ -r /proc/$$/cmdline ]]; then
        mapfile -d '' -t homelab_shell_argv < /proc/$$/cmdline
        exec /usr/bin/python3 -I -B /usr/local/lib/personal-fleet-agent-tool/agent-tool.py "${homelab_shell_argv[@]:1}"
      fi
      printf '%s\n' 'AGENT_TOOL_UNISOLATED: cannot identify the shell command; it runs without a tool scope.' >&2
      ;;
  esac
  unset homelab_shell_cgroup
fi
