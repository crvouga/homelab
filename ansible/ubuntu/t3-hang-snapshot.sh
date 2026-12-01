#!/bin/sh
# Leave a record of why T3 does not answer, before anything restarts it.
# Run by t3-health.sh on the first failed probe: a restart destroys the hung
# process, its blocked system call and the load around it, which is all that
# says what hung.
#
# Usage: t3-hang-snapshot.sh UNIT DIRECTORY [KEEP]
#
# Writes DIRECTORY/<timestamp>/ with one small file per question and prints
# its path. At most KEEP snapshots are kept (10). Every command is bounded in
# time and output so the snapshot is cheap on a machine that is already
# overloaded, and no step may fail the script: a partial record is better than
# none.
set -u
unit=${1:?unit}
base=${2:?directory}
keep=${3:-10}
limit=65536
dir="$base/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$dir" || exit 1
chmod 700 "$base" "$dir" 2>/dev/null

# bounded NAME COMMAND...: the output of the command, at most 64 KiB, in NAME.
bounded() {
  name=$1
  shift
  timeout 3 "$@" 2>&1 | head -c "$limit" > "$dir/$name"
}

pid=$(systemctl --user show "$unit" --property=MainPID --value 2>/dev/null)
case "$pid" in '' | *[!0-9]*) pid=0 ;; esac
{
  echo "unit $unit"
  echo "main_pid $pid"
  echo "active $(systemctl --user show "$unit" --property=ActiveState,SubState --value 2>/dev/null | tr '\n' ' ')"
  echo "loadavg $(cat /proc/loadavg 2>/dev/null)"
  echo "nproc $(nproc 2>/dev/null)"
} > "$dir/summary"

if [ "$pid" -gt 0 ] && [ -d "/proc/$pid" ]; then
  # Each thread: what it waits for (wchan) and its state. The kernel stack is
  # readable only to root, and then it is the answer to a hang below
  # JavaScript.
  for task in /proc/"$pid"/task/*; do
    tid=${task##*/}
    printf '%s %s wchan=%s stack=%s\n' "$tid" \
      "$(cat "$task/comm" 2>/dev/null)" \
      "$(cat "$task/wchan" 2>/dev/null)" \
      "$(head -n 3 "$task/stack" 2>/dev/null | tr '\n' ';')"
  done 2>/dev/null | head -c "$limit" > "$dir/threads"
  bounded status head -n 40 "/proc/$pid/status"
  bounded sockets sh -c "ss -xpn 2>/dev/null | grep -F 'pid=$pid,' | head -n 200"
  bounded descriptors sh -c "ls -l /proc/$pid/fd 2>/dev/null | awk '{print \$NF}' | sed 's/[0-9][0-9]*//g' | sort | uniq -c | sort -rn | head -n 20"
fi

bounded pressure sh -c 'for f in cpu io memory; do echo "$f: $(cat /proc/pressure/$f 2>/dev/null | tr "\n" " ")"; done'
bounded cgroups systemd-cgtop --batch --iterations=1 --depth=3 --order=cpu -n 1
bounded cpu ps -eo pid,ppid,pcpu,pmem,rss,stat,wchan:20,cgroup:60,args --sort=-pcpu --width 200
bounded memory ps -eo pid,ppid,pcpu,pmem,rss,stat,wchan:20,cgroup:60,args --sort=-rss --width 200
for list in cpu memory; do
  head -n 16 "$dir/$list" > "$dir/$list.tmp" 2>/dev/null && mv "$dir/$list.tmp" "$dir/$list"
done
# The display stack, the recovery jobs and builds that may have starved or
# blocked T3.
bounded related sh -c "pgrep -af 'gnome-shell|Xwayland|Xorg|systemd-journald|wip-guard|disk-gc|ansible|gradle|tsc|turbo|biome|bun test' | cut -c1-200 | head -n 60"
bounded unit-journal journalctl --user --unit="$unit" --lines=200 --no-pager --output=short-iso
for log in "${T3CODE_HOME:-$HOME/.t3}"/userdata/logs/*trace*.ndjson; do
  [ -f "$log" ] && tail -n 200 "$log" | tail -c "$limit" > "$dir/server-trace" && break
done

# Keep the newest KEEP snapshots.
ls -1d "$base"/*/ 2>/dev/null | sort -r | tail -n +"$((keep + 1))" | while read -r old; do
  rm -rf -- "$old"
done
echo "$dir"
