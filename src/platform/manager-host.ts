import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import macos from '../../ansible/macos/policy.json';
import { record } from '../config';
import { hostId } from '../topology';
import { ansibleCommand } from './ansible';
import type { Runner } from '../types';

/** One thing a manager needs to come back by itself after a power cut. */
export interface BootItem {
  item: string;
  /** `fail` stops unattended recovery; `warn` is a trade-off to know about. */
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

/** `notApplicable` names settings the machine lacks (a virtual Mac has no
 * womp): the playbook skips them, so they are not drift.
 */
export interface PowerDrift {
  drifted: string[];
  notApplicable: string[];
}

/** Where the manager runs, behind one interface: how it is named, how it is
 * kept awake, how its services are supervised and where they keep data. The
 * macOS host is the default and the reference.
 */
export interface ManagerHost {
  platform: 'macOS' | 'linux';
  serviceManager: 'launchd' | 'systemd';
  containerEngine: 'Docker Desktop' | 'Docker Engine';
  /** The Tailscale command line. */
  tailscale: string[];
  /** Where the manager's services keep their data. */
  dataDirectory(home: string): string;
  /** The machine's local host name, as `manager.id` must name it. */
  localHostName(run: Runner): Promise<string | null>;
  /** The power settings that differ from the manager's policy, and those
   * this machine does not have at all. */
  powerDrift(run: Runner): Promise<PowerDrift>;
  /** What brings the manager's services back after a power cut, unattended. */
  bootRecovery(run: Runner, home: string): Promise<BootItem[]>;
  /** How a person applies what bootRecovery measures. */
  bootRemedy(workspace: string): string;
}

const item = (
  name: string,
  ok: boolean,
  [pass, failure, status = 'fail']: [string, string, ('warn' | 'fail')?]
): BootItem => ({
  item: name,
  status: ok ? 'pass' : status,
  detail: ok ? pass : failure,
});

/** `pmset -g custom`'s AC Power section, as key and value; `absent` when the
 * section was read and this Mac has no such setting (a laptop has no
 * autorestart: its battery carries it through a power cut). */
async function acPower(run: Runner): Promise<{
  (key: string): string | undefined;
  absent: (key: string) => boolean;
}> {
  const result = await run(['pmset', '-g', 'custom']);
  const section = result.ok ? result.stdout.split('AC Power:')[1] : undefined;
  const ac = section ?? '';
  const observed = (key: string) =>
    new RegExp(`^\\s*${key}\\s+(\\S+)`, 'm').exec(ac)?.[1];
  return Object.assign(observed, {
    absent: (key: string) =>
      section !== undefined && observed(key) === undefined,
  });
}

/** Whether homelab's own LaunchAgent opens Docker Desktop at login. It is
 * read with launchctl, which needs no access to Docker's group container, so
 * a scheduled job measures it like a signed-in session. Only the agent that
 * opens the policy's bundle counts. */
async function dockerLoginAgent(run: Runner): Promise<boolean> {
  const result = await run(
    [
      '/bin/launchctl',
      'print',
      `gui/${userInfo().uid}/${macos.dockerDesktop.loginAgent}`,
    ],
    { timeoutMs: 10_000 }
  );
  return result.ok && result.stdout.includes(macos.dockerDesktop.bundleId);
}

async function dockerAutostart(
  run: Runner,
  home: string
): Promise<boolean | undefined> {
  if (await dockerLoginAgent(run)) return true;
  let settings: string;
  try {
    settings = readFileSync(join(home, macos.dockerDesktop.settings), 'utf8');
  } catch (error) {
    if (process.env['HOMELAB_TRIGGER'] !== 'schedule') return undefined;
    if (record(error) && error['code'] === 'ENOENT') return undefined;
    // The user-selected shortcut reads the current file by name. Keep its JSON
    // types intact so strings such as "true" cannot authorize publication.
    const result = await run([
      '/usr/bin/shortcuts',
      'run',
      macos.dockerDesktop.settingsShortcut,
      '--output-path',
      '-',
      '--output-type',
      'public.plain-text',
    ]);
    if (!result.ok) return undefined;
    settings = result.stdout;
  }
  try {
    const value: unknown = JSON.parse(settings);
    const setting = record(value) ? value[macos.dockerDesktop.key] : undefined;
    return typeof setting === 'boolean' ? setting : undefined;
  } catch {
    return undefined;
  }
}

export const MACOS_MANAGER: ManagerHost = {
  platform: 'macOS',
  serviceManager: 'launchd',
  containerEngine: 'Docker Desktop',
  tailscale: ['tailscale'],
  dataDirectory: (home) => join(home, 'Library/Application Support'),
  async localHostName(run) {
    const result = await run(['scutil', '--get', 'LocalHostName']);
    return result.ok ? hostId(result.stdout.trim()) : null;
  },
  async powerDrift(run) {
    const result = await run(['pmset', '-g', 'custom']);
    const ac = result.ok ? result.stdout.split('AC Power:')[1] : undefined;
    const observed = (key: string) =>
      new RegExp(`^\\s*${key}\\s+(\\S+)`, 'm').exec(ac ?? '')?.[1];
    const absent = (key: string) =>
      ac !== undefined && observed(key) === undefined;
    return {
      drifted: Object.entries(macos.pmset)
        .filter(([key, value]) => !absent(key) && observed(key) !== value)
        .map(([key]) => key),
      notApplicable: Object.keys(macos.pmset).filter(absent),
    };
  },
  async bootRecovery(run, home) {
    const observed = await acPower(run);
    const docker = await dockerAutostart(run, home);
    const vault = await run(['fdesetup', 'status']);
    const filevault = vault.ok && /FileVault is On/.test(vault.stdout);
    const login = await run([
      'defaults',
      'read',
      '/Library/Preferences/com.apple.loginwindow',
      'autoLoginUser',
    ]);
    const agent = await run([
      'launchctl',
      'print',
      `gui/${userInfo().uid}/${macos.beszelDaemon}`,
    ]);
    return [
      observed.absent('autorestart')
        ? item('autorestart', true, [
            'The Mac has no autorestart setting (a laptop): its battery carries it through a power cut.',
            '',
          ])
        : item(
            'autorestart',
            observed('autorestart') === macos.pmset.autorestart,
            [
              'The Mac starts again by itself when power returns.',
              'The Mac stays off after a power cut (pmset autorestart is not 1).',
            ]
          ),
      docker === undefined
        ? item('docker-autostart-unverified', false, [
            '',
            process.env['HOMELAB_TRIGGER'] === 'schedule'
              ? `The scheduled manager could not verify Start at Login: the LaunchAgent ${macos.dockerDesktop.loginAgent} that opens Docker Desktop at login is not loaded, and Docker Desktop’s settings could not be read. Converge loads that agent; otherwise Configure the read-only Docker settings shortcut in docs/manager-recovery.md, “Docker Desktop settings from a scheduled run”. Run the installed LaunchAgent again to verify.`
              : `Could not verify Docker Desktop autostart: the LaunchAgent ${macos.dockerDesktop.loginAgent} is not loaded and Docker Desktop’s settings could not be read. Converge loads that agent. Otherwise open Docker Desktop as the manager’s user and confirm Start at Login in Settings. If macOS denies access to the settings file, rerun converge from a signed-in session for that user with access to both Docker Desktop’s settings and GitHub authentication.`,
          ])
        : item('docker-autostart', docker, [
            'Docker Desktop starts at login, and with it the proxy and the hub.',
            `Docker Desktop does not start at login: the CLI proxy and the monitoring hub stay down after a restart. Run converge to load the LaunchAgent ${macos.dockerDesktop.loginAgent}, or Enable Start at Login in Docker Desktop Settings.`,
          ]),
      filevault
        ? item('login', false, [
            '',
            'FileVault is on: after a restart the Mac waits at the login window until a person signs in, and no LaunchAgent or Docker Desktop starts before that. Turn FileVault off for unattended recovery, or accept that a power cut needs a person (docs/manager-recovery.md).',
            'warn',
          ])
        : item('login', login.ok && login.stdout.trim().length > 0, [
            'FileVault is off and a user signs in automatically after a restart.',
            'No user signs in automatically after a restart, so no LaunchAgent starts. Turn on automatic login for the manager’s user in System Settings (it asks for that user’s password).',
            'warn',
          ]),
      item('launch-agents', agent.ok, [
        'The fleet’s LaunchAgents are loaded.',
        `The LaunchAgent ${macos.beszelDaemon} is not loaded.`,
      ]),
    ];
  },
  bootRemedy: (workspace) =>
    `converge applies ansible/macos/manager.yml on every run (autorestart, Docker Desktop at login, LaunchAgents); autorestart needs the one grant an administrator gives: cd ${workspace} && ${ansibleCommand('darwin').join(' ')} -e user=$(id -un) -K ansible/macos/manager-privilege.yml. FileVault and automatic login are a person’s choice: docs/manager-recovery.md.`,
};

/** The sleep states a Linux manager must never enter. */
const SLEEP_TARGETS = [
  'sleep.target',
  'suspend.target',
  'hibernate.target',
  'hybrid-sleep.target',
];

export const LINUX_MANAGER: ManagerHost = {
  platform: 'linux',
  serviceManager: 'systemd',
  containerEngine: 'Docker Engine',
  tailscale: ['tailscale'],
  dataDirectory: (home) => join(home, '.local/share'),
  async localHostName(run) {
    const result = await run(['hostnamectl', '--static']);
    return result.ok ? hostId(result.stdout.trim()) : null;
  },
  async powerDrift(run) {
    const drifted: string[] = [];
    for (const target of SLEEP_TARGETS) {
      const result = await run(['systemctl', 'is-enabled', target]);
      if (result.stdout.trim() !== 'masked') drifted.push(target);
    }
    return { drifted, notApplicable: [] };
  },
  async bootRecovery(run) {
    const user = userInfo().username;
    const linger = await run([
      'loginctl',
      'show-user',
      user,
      '--property=Linger',
    ]);
    const docker = await run(['systemctl', 'is-enabled', 'docker.service']);
    return [
      item('linger', linger.stdout.trim() === 'Linger=yes', [
        'The manager’s user services start at boot, without a login.',
        'The manager’s user services wait for a login (loginctl linger is off).',
      ]),
      item('docker-autostart', docker.stdout.trim() === 'enabled', [
        'Docker Engine starts at boot, and with it the proxy and the hub.',
        'Docker Engine does not start at boot: the CLI proxy and the monitoring hub stay down after a restart.',
      ]),
    ];
  },
  bootRemedy: () =>
    'Enable lingering for the manager’s user and the docker service with the Linux manager policy; a Linux manager role is not shipped yet.',
};

export function managerHost(platform: 'macOS' | 'linux'): ManagerHost {
  return platform === 'linux' ? LINUX_MANAGER : MACOS_MANAGER;
}
