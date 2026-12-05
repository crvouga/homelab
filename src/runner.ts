import { spawn } from 'node:child_process';
import { fstatSync } from 'node:fs';
import type { CommandOptions, CommandResult, Runner } from './types';
import type {
  ChildProcess,
  ChildProcessWithoutNullStreams,
  StdioOptions,
} from 'node:child_process';

const MAX_OUTPUT_BYTES = 1024 * 1024;

function terminate(child: ChildProcess): void {
  try {
    if (process.platform !== 'win32' && child.pid)
      process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {}
}

const pause = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

/** Whether any process of the group still exists, whoever owns it. */
function groupExists(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    // A group whose members this user may not signal still exists.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Ends what a stopped command left in its process group. A process a
 * privileged helper started for it (an Ansible module run through sudo) is
 * not the user's to signal, so it outlives the SIGKILL, keeps the operation
 * lock it inherited and blocks the next converge. It is signalled through
 * sudo, which never asks for a password here and is left alone without it.
 */
async function reap(
  group: number | undefined,
  privileged: (group: number) => Promise<void> = signalThroughSudo
): Promise<void> {
  if (process.platform === 'win32' || !group) return;
  for (let waited = 0; waited < 500; waited += 25) {
    if (!groupExists(group)) return;
    await pause(25);
  }
  await privileged(group);
  for (let waited = 0; waited < 1000 && groupExists(group); waited += 25)
    await pause(25);
}

function signalThroughSudo(group: number): Promise<void> {
  return new Promise((done) => {
    const kill = spawn('sudo', ['-n', 'kill', '-KILL', '--', `-${group}`], {
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      kill.kill('SIGKILL');
      done();
    }, 5000);
    const end = (): void => {
      clearTimeout(timer);
      done();
    };
    kill.on('error', end);
    kill.on('close', end);
  });
}

export function runCommand(
  command: string[],
  options: CommandOptions = {}
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command[0]!, command.slice(1), {
      cwd: options.cwd,
      env: {
        ...(options.isolatedEnv ? {} : process.env),
        ...options.env,
        GIT_TERMINAL_PROMPT: '0',
        CI: '1',
      },
      stdio: childStdio(options.preserveOperationLock),
      windowsHide: true,
      detached: process.platform !== 'win32',
    }) as ChildProcessWithoutNullStreams;
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let finished = false;
    let reason: CommandResult['reason'] = 'exit';
    const finish = (ok: boolean): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ ok, stdout, stderr, reason });
    };
    let stopping = false;
    const abort = (cause: CommandResult['reason']): void => {
      if (stopping) return;
      stopping = true;
      reason = cause;
      terminate(child);
      // The result waits until nothing of the command is left running.
      void reap(child.pid).then(() => finish(false));
    };
    const timer = setTimeout(() => {
      abort('timeout');
    }, options.timeoutMs ?? 15_000);
    const capture = (stream: 'stdout' | 'stderr', chunk: string): void => {
      if (finished || stopping) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_OUTPUT_BYTES) {
        abort('overflow');
        return;
      }
      if (stream === 'stdout') stdout += chunk;
      else stderr += chunk;
      if (options.stopWhen?.(stdout + stderr)) abort('stopped');
    };
    child.stdout
      .setEncoding('utf8')
      .on('data', (chunk: string) => capture('stdout', chunk));
    child.stderr
      .setEncoding('utf8')
      .on('data', (chunk: string) => capture('stderr', chunk));
    child.stdin.on('error', () => undefined);
    child.on('error', () => {
      abort('missing');
    });
    child.on('close', (code) => {
      if (stopping) return;
      finish(code === 0 && reason === 'exit');
    });
    child.stdin.end(options.input);
  });
}

/** Keep the shell-owned flock in descendants if their JS parent dies. */
export const runLockedCommand: Runner = (command, options = {}) =>
  runCommand(command, { ...options, preserveOperationLock: true });

function fdOpen(fd: number): boolean {
  try {
    fstatSync(fd);
    return true;
  } catch {
    return false;
  }
}

function childStdio(preserveLock: boolean | undefined): StdioOptions {
  return preserveLock && fdOpen(9)
    ? [
        'pipe',
        'pipe',
        'pipe',
        'ignore',
        'ignore',
        'ignore',
        'ignore',
        'ignore',
        'ignore',
        9,
      ]
    : ['pipe', 'pipe', 'pipe'];
}
