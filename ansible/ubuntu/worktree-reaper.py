"""Reap individual processes in T3 agent scopes using the worker's T3 v2 projections."""
import argparse
from contextlib import ExitStack, closing
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import time


def worktree(path, root):
    """Attribute only absolute, normalized paths inside one managed worktree."""
    if '..' in path.parts or not path.is_relative_to(root):
        return None
    parts = path.relative_to(root).parts
    if len(parts) >= 2 and re.fullmatch(r't3-[a-zA-Z0-9-]+', parts[1]):
        return root / parts[0] / parts[1]
    return None


# A missing thread is never evidence. A deleted thread still has a tombstone
# in the projection. An unknown run status, pending run, or invalid timestamp
# prevents cleanup, including for another thread sharing the same worktree.
THREADS = """
SELECT json_type(t.payload_json,'$.worktreePath'),
       json_extract(t.payload_json,'$.worktreePath'), p.workspace_root,
       unixepoch(coalesce(t.deleted_at, json_extract(t.payload_json,'$.settledAt'))),
       julianday(t.updated_at) <= julianday('now', :grace)
       AND (CASE WHEN t.deleted_at IS NOT NULL THEN julianday(t.deleted_at)
                 WHEN json_extract(t.payload_json,'$.settledOverride') = 'settled'
                 AND json_extract(t.payload_json,'$.unsettledAt') IS NULL
                 THEN julianday(json_extract(t.payload_json,'$.settledAt')) END
            <= julianday('now', :grace))
       AND NOT EXISTS (
           SELECT 1 FROM orchestration_v2_projection_runs r
           WHERE r.thread_id = t.thread_id AND (
               r.status NOT IN ('completed','cancelled','interrupted','failed','rolled_back')
               OR julianday(r.completed_at) IS NULL
               OR julianday(r.completed_at) > julianday('now', :grace)
               OR julianday(r.requested_at) IS NULL
               OR julianday(r.requested_at) > julianday('now', :grace)))
FROM orchestration_v2_projection_threads t
LEFT JOIN projection_projects p ON p.project_id = t.project_id
"""


class Evidence:
    def __init__(self, db, root, grace, state, identity):
        self.db, self.root, self.grace = db, root, grace
        self.state, self.identity = state, identity
        self.version = None
        self.safe = {}

    def eligible(self):
        # A server recovery can replace the file. A reader holding the old
        # inode would otherwise keep returning a perfectly consistent snapshot.
        if not os.path.samestat(self.identity, self.state.stat()):
            raise ValueError('state database replaced')
        version, = self.db.execute('PRAGMA data_version').fetchone()
        if self.version != version:
            safe, protected = {}, set()
            for kind, path, project, closed, settled in self.db.execute(
                    THREADS, {'grace': f'-{self.grace} minutes'}):
                if kind == 'null':
                    path = project
                if kind not in ('null', 'text') or not isinstance(path, str):
                    raise ValueError('unknown workspace')
                path = Path(path)
                if not path.is_absolute() or '..' in path.parts:
                    raise ValueError('unknown workspace')
                tree = worktree(path, self.root)
                if tree:
                    if settled and path == tree:
                        safe[tree] = max(safe.get(tree, 0), closed)
                    else:
                        protected.add(tree)
            self.safe = {tree: closed for tree, closed in safe.items() if tree not in protected}
            self.version = version
        return self.safe


def process_started(proc, boot_time, ticks):
    # stat's parenthesized comm can contain spaces and closing parentheses.
    fields = (proc / 'stat').read_text().rsplit(')', 1)[-1].split()
    # Both boot time and the terminal timestamp have second precision. Round
    # conservatively so a process born around settlement is never signalled.
    return boot_time + 1 + int(fields[19]) / ticks


def attribution(proc, group, root):
    if (proc / 'cgroup').read_text().splitlines() != ['0::' + group]:
        return None
    args = (proc / 'cmdline').read_bytes().rstrip(b'\0').split(b'\0')
    names = {Path(os.fsdecode(arg)).name.lower() for arg in args}
    exe = Path(os.readlink(proc / 'exe'))
    provider_paths = ('/@openai/codex/', '/@anthropic-ai/claude-code/', '/@google/gemini-cli/',
                      '/@github/copilot/', '/opencode-ai/', '/@t3tools/')
    if (not args[0] or 'app-server' in names or
            any(marker in os.fsdecode(arg) for arg in args for marker in provider_paths) or
            any(re.fullmatch(r'(?:codex|claude|opencode|gemini|copilot|t3code)(?:[.-].*)?|t3(?:\.js)?', n)
                for n in names | {exe.name.lower()})):
        return None
    cwd = Path(os.readlink(proc / 'cwd').removesuffix(' (deleted)'))
    candidates = {worktree(cwd, root), worktree(exe, root)}
    # A script's absolute entry point can survive a later chdir. Arbitrary
    # arguments, flags and shell source are references, not ownership.
    if len(args) > 1 and re.fullmatch(r'node|bun|python[0-9.]*|bash|sh', exe.name):
        candidates.add(worktree(Path(os.fsdecode(args[1])), root))
    candidates.discard(None)
    if len(candidates) != 1:
        return None
    tree = candidates.pop()
    # Ambiguous even if the other worktree only occurs in a flag or shell text.
    for arg in args:
        for suffix in os.fsdecode(arg).split(str(root) + '/')[1:]:
            prefix = str(tree.relative_to(root))
            if suffix != prefix and not suffix.startswith(prefix + '/'):
                return None
    return tree


def scope_processes(agent_tree, cgroups):
    for members in agent_tree.rglob('cgroup.procs'):
        group = members.parent
        units = group.relative_to(agent_tree).parts
        if any(unit.startswith(('t3code-terminal-', 't3code-preview-browser-')) for unit in units):
            continue
        if not any(re.fullmatch(r'(?:t3code-|homelab-tool-).+\.scope|run-.+\.(?:scope|service)', unit)
                   for unit in units):
            continue
        try:
            for pid in members.read_text().split():
                yield int(pid), '/' + str(group.relative_to(cgroups))
        except FileNotFoundError:
            continue


def reap(evidence, members, procfs, root, term_seconds, report):
    boot_time = next(int(line.split()[1]) for line in (procfs / 'stat').read_text().splitlines()
                     if line.startswith('btime '))
    ticks = os.sysconf('SC_CLK_TCK')
    with ExitStack() as handles:
        pending = []
        seen = set()
        for pid, group in members:
            if pid in seen:
                continue
            seen.add(pid)
            try:
                # Open before reading /proc: if the number is recycled at any
                # point, this fd still targets only the original process.
                fd = os.pidfd_open(pid)
                keep = False
                try:
                    process = procfs / str(pid)
                    tree = attribution(process, group, root)
                    if tree and process_started(process, boot_time, ticks) < evidence.eligible().get(tree, 0):
                        signal.pidfd_send_signal(fd, signal.SIGTERM)
                        handles.callback(os.close, fd)
                        keep = True
                        pending.append((pid, fd, group, tree))
                        report['term'].append(pid)
                        report['worktrees'].add(tree.name)
                finally:
                    if not keep:
                        os.close(fd)
            except (FileNotFoundError, ProcessLookupError, PermissionError):
                continue
        if pending:
            time.sleep(term_seconds)
        for pid, fd, group, tree in pending:
            try:
                if attribution(procfs / str(pid), group, root) == tree and tree in evidence.eligible():
                    signal.pidfd_send_signal(fd, signal.SIGKILL)
                    report['kill'].append(pid)
            except (FileNotFoundError, ProcessLookupError, PermissionError):
                continue


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--home', type=Path, required=True)
    parser.add_argument('--agent-tree', type=Path, required=True)
    parser.add_argument('--grace-minutes', type=int, required=True)
    parser.add_argument('--term-seconds', type=int, required=True)
    args = parser.parse_args()
    if min(args.grace_minutes, args.term_seconds) <= 0:
        parser.error('positive grace periods required')
    state = args.home / '.t3/userdata/statev2.sqlite'
    root = args.home / '.t3/worktrees'
    report = {'term': [], 'kill': [], 'worktrees': set(), 'unknown': False}
    try:
        identity = state.stat()
        with closing(sqlite3.connect(state.as_uri() + '?mode=ro', uri=True)) as db:
            evidence = Evidence(db, root, args.grace_minutes, state, identity)
            if evidence.eligible():
                reap(evidence, scope_processes(args.agent_tree, Path('/sys/fs/cgroup')),
                     Path('/proc'), root, args.term_seconds, report)
    except (OSError, ValueError, sqlite3.Error):
        report['unknown'] = True
    report['worktrees'] = sorted(report['worktrees'])
    print(json.dumps(report))
    return 2 if report['unknown'] else 0


if __name__ == '__main__':
    raise SystemExit(main())
