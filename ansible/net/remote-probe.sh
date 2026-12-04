# Read-only health probe that `homelab net check` pipes to each host over SSH (`sh -s`).
# Prints key=value lines; works on macOS and Linux (including WSL).
if [ "$(uname)" = Darwin ]; then
  echo "ncpu=$(sysctl -n hw.ncpu)"
  echo "load=$(sysctl -n vm.loadavg | awk '{print $2}')"
  echo "memfree=$(memory_pressure -Q 2>/dev/null | awk -F': ' '/percentage/{gsub("%","",$2); print $2}')"
  sysctl -n vm.swapusage | awk '{t=$3; u=$6; gsub("M","",t); gsub("M","",u); if (t>0) print "swap=" int(u*100/t); else print "swap=0"}'
else
  echo "ncpu=$(nproc)"
  if [ "${1:-}" = placement ] || [ "${1:-}" = dashboard ]; then
    awk '/^some /{split($2,a,"="); print "cpupressure=" a[2]}' /proc/pressure/cpu
  fi
  if [ "${1:-}" = placement ]; then
    awk '{split($4,a,"/"); print "runnable=" (a[1]>0 ? a[1]-1 : 0)}' /proc/loadavg
    curl --silent --fail --max-time 2 http://127.0.0.1:3773/.well-known/t3/environment |
      python3 -c 'import json,sys,uuid; print("environment=" + str(uuid.UUID(json.load(sys.stdin)["environmentId"])))' 2>/dev/null
  fi
  echo "load=$(cut -d' ' -f1 /proc/loadavg)"
  # Free inodes as a percentage: bytes can be free while every write fails.
  df -Pi "$HOME" | awk 'NR==2 && $2>0{print "inodefree=" int($4*100/$2)}'
  # Clock synchronisation, as systemd sees it: 1 or 0.
  timedatectl show -p NTPSynchronized -p NTP 2>/dev/null | awk -F= '{v=($2=="yes")?1:0} $1=="NTP"{print "ntp=" v} $1=="NTPSynchronized"{print "ntpsync=" v}'
  # The agents running now: the scopes T3 Code starts its agents in. T3 gives
  # the same name to a terminal a person opened and to a preview browser,
  # which are no agent and are left out. `agentshared` is how many of the
  # counted scopes are a process Codex or OpenCode serves all its sessions
  # from: those sessions cannot be told apart here. A reader that finds no
  # `agentshared` is reading a probe that counted every scope.
  uid=$(id -u)
  manager="${HOMELAB_PROBE_CGROUP:-/sys/fs/cgroup}/user.slice/user-$uid.slice/user@$uid.service"
  agents="$manager/app.slice/app-t3code.slice/app-t3code-agents.slice"
  if [ -d "$agents" ]; then
    scopes=$(find "$agents" -type d -name 't3code-*.scope' ! -name 't3code-terminal-*' ! -name 't3code-preview-browser-*' -printf '%f\n' 2>/dev/null) && {
      echo "agentsessions=$(echo "$scopes" | awk '/./{n++} END{print n+0}')"
      echo "agentshared=$(echo "$scopes" | awk '/^t3code-(codex|opencode)-/{n++} END{print n+0}')"
    }
  elif [ -d "$manager" ]; then
    echo 'agentsessions=0'
    echo 'agentshared=0'
  fi
  if [ -d "$agents" ]; then
    # The scopes a declared limit counts (those in the slices T3 owns, a
    # preview browser among them), and the lowest limit the kernel holds on
    # one of those slices.
    echo "agentscopes=$(find "$agents" -mindepth 2 -maxdepth 2 -type d -path '*/app-t3code-agents-*.slice/t3code-*.scope' -printf '1\n' 2>/dev/null | awk '/1/{n++} END{print n+0}')"
    cat "$agents"/app-t3code-agents-*.slice/cgroup.max.descendants 2>/dev/null | awk '/^[0-9]+$/{if (!n++ || $1<m) m=$1} END{if (n) print "agentlimitheld=" m}'
    # What the running agents took at their peak, each and added up, to hold
    # against the estimate and against the memory the policy leaves them.
    find "$agents" -type d -name 't3code-*.scope' ! -name 't3code-terminal-*' ! -name 't3code-preview-browser-*' -exec cat {}/memory.peak \; 2>/dev/null | sort -n |
      awk '/^[0-9]+$/{v[++n]=$1; s+=$1} END{if (n) {print "agentpeaks=" n; print "agentpeakmedianmb=" int(v[int((n+1)/2)]/1048576); print "agentpeakmaxmb=" int(v[n]/1048576); print "agentpeaksummb=" int(s/1048576)}}'
    # The most everything T3 started took at one moment, as the kernel kept
    # it for the slice: sessions that ended are in it, terminals too.
    awk '/^[0-9]+$/{print "agentsreachedmb=" int($1/1048576)}' "$agents/memory.peak" 2>/dev/null
  fi
  # The limit the worker's own unit holds: the number in the unit while it runs, 0 otherwise.
  limitunit=/etc/systemd/user/personal-fleet-agent-session-limit.service
  if XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$uid}" systemctl --user is-active --quiet "${limitunit##*/}" 2>/dev/null; then
    sed -n 's/^ExecStart=.* --limit \([0-9][0-9]*\) .*/agentlimitunit=\1/p' "$limitunit" 2>/dev/null
  else
    echo 'agentlimitunit=0'
  fi
  awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} /SwapTotal/{st=$2} /SwapFree/{sf=$2} END{print "memfree=" int(a*100/t); print "memtotalmb=" int(t/1024); if (st>0) print "swap=" int((st-sf)*100/st); else print "swap=0"}' /proc/meminfo
fi
echo "diskmb=$(df -Pk "$HOME" | awk 'NR==2{print int($4/1024)}')"
echo "disktotalmb=$(df -Pk "$HOME" | awk 'NR==2{print int($2/1024)}')"
echo "epoch=$(date +%s)"
