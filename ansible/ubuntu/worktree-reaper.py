"""Reap attributed tools using T3 v2 projections on workers and the manager."""
import argparse
import ctypes
from contextlib import ExitStack, closing
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
import sys
from typing import NamedTuple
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
    exe = Path(os.readlink(proc / 'exe'))
    cwd = Path(os.readlink(proc / 'cwd').removesuffix(' (deleted)'))
    return attribute_paths(args, exe, cwd, root)


def attribute_paths(args, exe, cwd, root):
    names = {Path(os.fsdecode(arg)).name.lower() for arg in args}
    provider_paths = ('/@openai/codex/', '/@anthropic-ai/claude-code/', '/@google/gemini-cli/',
                      '/@github/copilot/', '/opencode-ai/', '/@t3tools/')
    if (not args or not args[0] or 'app-server' in names or
            any(marker in os.fsdecode(arg) for arg in args for marker in provider_paths) or
            any(re.fullmatch(r'(?:codex|claude|opencode|gemini|copilot|t3code)(?:[.-].*)?|t3(?:\.js)?', n)
                for n in names | {exe.name.lower()})):
        return None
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


class BsdInfo(ctypes.Structure):
    # Darwin's public proc_bsdinfo ABI (libproc.h / sys/proc_info.h).
    _fields_ = [(name, ctypes.c_uint32) for name in (
        'flags', 'status', 'xstatus', 'pid', 'ppid', 'uid', 'gid',
        'ruid', 'rgid', 'svuid', 'svgid', 'rfu')]
    _fields_ += [('comm', ctypes.c_char * 16), ('name', ctypes.c_char * 32)]
    _fields_ += [(name, ctypes.c_uint32) for name in (
        'nfiles', 'pgid', 'pjobc', 'tdev', 'tpgid', 'nice')]
    _fields_ += [('start_sec', ctypes.c_uint64), ('start_usec', ctypes.c_uint64)]


class MacProcess(NamedTuple):
    pid: int
    uid: int
    ruid: int
    ppid: int
    tdev: int
    started: tuple
    exe: Path
    cwd: Path
    args: tuple

    def orphan(self):
        return (self.uid == self.ruid == os.getuid() and self.ppid == 1
                and self.tdev == 0xffffffff)


def mac_argv(raw):
    # KERN_PROCARGS2: argc, executable path, NUL padding, then exactly argc
    # NUL-terminated arguments. Never interpret the trailing environment.
    if len(raw) < 4:
        raise ValueError('unreadable process arguments')
    argc = int.from_bytes(raw[:4], sys.byteorder, signed=True)
    end = raw.find(b'\0', 4)
    if argc <= 0 or end < 0:
        raise ValueError('unreadable process arguments')
    offset = end + 1
    while offset < len(raw) and raw[offset] == 0:
        offset += 1
    args = []
    for _ in range(argc):
        end = raw.find(b'\0', offset)
        if end < 0:
            raise ValueError('truncated process arguments')
        args.append(raw[offset:end])
        offset = end + 1
    return tuple(args)


def mac_cwd(pid):
    # Field output is NUL-delimited, so whitespace/newlines in paths are data.
    # Select only cwd and require exactly one process, descriptor and name.
    result = subprocess.run(['/usr/sbin/lsof', '-a', '-p', str(pid), '-d', 'cwd', '-Fpnf0'],
                            capture_output=True, timeout=5, check=True)
    fields = result.stdout.split(b'\0')
    if (len(fields) != 4 or fields[0] != os.fsencode(f'p{pid}')
            or fields[1] != b'\nfcwd' or not fields[2].startswith(b'n/')
            or fields[3] != b'\n'):
        raise ValueError('ambiguous process cwd')
    return Path(os.fsdecode(fields[2][1:]))


class MacInspector:
    def __init__(self):
        if sys.platform != 'darwin':
            raise ValueError('macOS process inspection requires macOS')
        self.lib = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
        self.lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64,
                                          ctypes.c_void_p, ctypes.c_int]
        self.lib.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
        self.lib.proc_listpids.argtypes = [ctypes.c_uint32, ctypes.c_uint32,
                                           ctypes.c_void_p, ctypes.c_int]
        self.libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
        self.libc.sysctl.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_uint,
                                     ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t),
                                     ctypes.c_void_p, ctypes.c_size_t]

    def pids(self):
        # PROC_ALL_PIDS. Truncation simply defers newly spawned processes.
        size = self.lib.proc_listpids(1, 0, None, 0)
        if size <= 0:
            raise OSError('process enumeration unavailable')
        buf = (ctypes.c_int * (size // ctypes.sizeof(ctypes.c_int) + 256))()
        used = self.lib.proc_listpids(1, 0, buf, ctypes.sizeof(buf))
        if used <= 0 or used > ctypes.sizeof(buf) or used % ctypes.sizeof(ctypes.c_int):
            raise OSError('process enumeration unavailable')
        return [pid for pid in buf[:used // ctypes.sizeof(ctypes.c_int)] if pid > 1]

    def bsd(self, pid):
        info = BsdInfo()
        if self.lib.proc_pidinfo(pid, 3, 0, ctypes.byref(info), ctypes.sizeof(info)) != ctypes.sizeof(info):
            raise OSError('process identity unavailable')
        if info.pid != pid or not info.start_sec or info.start_usec >= 1000000:
            raise ValueError('invalid process identity')
        return (info.pid, info.uid, info.ruid, info.ppid, info.tdev,
                (info.start_sec, info.start_usec))

    def inspect(self, pid):
        identity = self.bsd(pid)
        # Avoid inspecting argv/cwd of unrelated users or attached processes.
        if not MacProcess(*identity, Path('/'), Path('/'), ()).orphan():
            return None
        exe = ctypes.create_string_buffer(4096)  # PROC_PIDPATHINFO_MAXSIZE
        if self.lib.proc_pidpath(pid, exe, len(exe)) <= 0 or not exe.value.startswith(b'/'):
            raise OSError('process executable unavailable')
        # KERN_ARGMAX bounds the KERN_PROCARGS2 response.
        mib = (ctypes.c_int * 2)(1, 8)
        argmax = ctypes.c_int()
        size = ctypes.c_size_t(ctypes.sizeof(argmax))
        if self.libc.sysctl(mib, 2, ctypes.byref(argmax), ctypes.byref(size), None, 0) != 0:
            raise OSError('process argument limit unavailable')
        if not 0 < argmax.value <= 16 * 1024 * 1024:
            raise ValueError('invalid process argument limit')
        buf = ctypes.create_string_buffer(argmax.value)
        size = ctypes.c_size_t(len(buf))
        mib = (ctypes.c_int * 3)(1, 49, pid)
        if self.libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0 or size.value > len(buf):
            raise OSError('process arguments unavailable')
        args = mac_argv(buf.raw[:size.value])
        cwd = mac_cwd(pid)
        if self.bsd(pid) != identity:
            raise ValueError('process identity changed')
        return MacProcess(*identity, Path(os.fsdecode(exe.value)), cwd, args)


def reap_macos(evidence, inspector, root, term_seconds, report):
    pending = []
    for pid in dict.fromkeys(inspector.pids()):
        try:
            process = inspector.inspect(pid)
            if process is None or not process.orphan():
                continue
            tree = attribute_paths(process.args, process.exe, process.cwd, root)
            if tree and mac_signal(evidence, inspector, process, tree, signal.SIGTERM):
                pending.append((process, tree))
                report['term'].append(pid)
                report['worktrees'].add(tree.name)
        except (OSError, ValueError, subprocess.SubprocessError):
            continue
    if pending:
        time.sleep(term_seconds)
    for process, tree in pending:
        try:
            if mac_signal(evidence, inspector, process, tree, signal.SIGKILL):
                report['kill'].append(process.pid)
        except (OSError, ValueError, subprocess.SubprocessError):
            continue


def mac_signal(evidence, inspector, process, tree, sig):
    # macOS has no pidfd: checking the microsecond birth timestamp immediately
    # before kill narrows but cannot eliminate the check-to-kill PID reuse race.
    # Compare the whole snapshot too, so changed ownership/argv/cwd fails closed.
    if not process.orphan() or inspector.inspect(process.pid) != process:
        return False
    # Inspection may wait for lsof: read thread evidence afterwards, then
    # recheck birth/ownership once more immediately before the signal.
    closed = evidence.eligible().get(tree, 0)
    if process.started >= (closed, 0) or inspector.bsd(process.pid) != process[:6]:
        return False
    os.kill(process.pid, sig)
    return True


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
    parser.add_argument('--agent-tree', type=Path)
    parser.add_argument('--macos', action='store_true')
    parser.add_argument('--grace-minutes', type=int, required=True)
    parser.add_argument('--term-seconds', type=int, required=True)
    args = parser.parse_args()
    if not args.macos and args.agent_tree is None:
        parser.error('--agent-tree is required on Linux')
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
                if args.macos:
                    reap_macos(evidence, MacInspector(), root, args.term_seconds, report)
                else:
                    reap(evidence, scope_processes(args.agent_tree, Path('/sys/fs/cgroup')),
                         Path('/proc'), root, args.term_seconds, report)
    except (OSError, ValueError, sqlite3.Error):
        report['unknown'] = True
    report['worktrees'] = sorted(report['worktrees'])
    print(json.dumps(report))
    return 2 if report['unknown'] else 0


if __name__ == '__main__':
    raise SystemExit(main())
