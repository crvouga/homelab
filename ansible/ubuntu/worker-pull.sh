#!/bin/sh
# Managed by personal converge: ansible/ubuntu/worker-pull.sh
# Runs one serialized worker pull reconciliation against the fleet bucket.
set -eu
umask 077

root="$HOME/.local/share/personal/fleet"
mkdir -p "$root"
[ ! -L "$root" ] && [ ! -L "$root/remote-operation.lock" ] || exit 1

exec 9>"$root/remote-operation.lock"
flock -n 9 || exit 0

checkout=''
if [ -d "$root/current" ] && [ -f "$root/current/src/worker-pull.ts" ] && [ -d "$root/current/node_modules" ]; then
  checkout="$root/current"
elif [ -d "$root/revisions" ]; then
  # shellcheck disable=SC2012
  for candidate in $(ls -1t "$root/revisions"); do
    if [ -f "$root/revisions/$candidate/src/worker-pull.ts" ] && [ -d "$root/revisions/$candidate/node_modules" ]; then
      checkout="$root/revisions/$candidate"
      break
    fi
  done
fi

[ -n "$checkout" ] || exit 0
[ -f "$HOME/.config/homelab/worker-bucket.json" ] || exit 0

export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin"
cd "$checkout"
exec mise exec --locked bun -- bun src/worker-pull.ts "$@"
