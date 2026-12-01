GC failures retain the existing timestamp marker and a companion
`state/status/gc-failed.json` containing only the operation, stage and stable
error code. Stages distinguish credentials, checkpoint freshness, integrity,
retention, pruning and local worktrees. Subprocess output and exception text
are suppressed. A successful backup does not clear a GC failure.

`homelab proxy gc --dry-run` checks credentials without renewing them, reads
checkpoint freshness and integrity, and asks Restic to preview retention and
pruning without repository locks or writes. It checks local retirement
eligibility without removing worktrees or changing status markers. The preview
is an observation, not a reservation: apply rechecks all conditions.

`homelab proxy gc --local-only --dry-run` previews only clean retired worktree
cleanup; omit `--dry-run` to apply it without cloud access. Local cleanup never
advances cloud GC freshness or clears its failure marker.
