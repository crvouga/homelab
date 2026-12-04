import type { Check, Runner } from './types';
import { notApplicable } from './worker-features';

/** Named zz-* so NetworkManager loads it after Ubuntu's
 * `/etc/NetworkManager/conf.d/default-wifi-powersave-on.conf`. */
export const WIFI_POWERSAVE_CONFIG =
  '/etc/NetworkManager/conf.d/zz-personal-fleet-wifi-powersave.conf';

const REMEDY = {
  action:
    'Run homelab converge to disable NetworkManager Wi-Fi power saving on always-on workers, then rerun homelab check --workers.',
  command: 'homelab converge --node <worker>',
};

function connectedWifiInterfaces(stdout: string): string[] {
  const found: string[] = [];
  for (const raw of stdout.split('\n')) {
    const match = /^([A-Za-z0-9._-]+):wifi:connected$/.exec(raw.trim());
    if (match?.[1]) found.push(match[1]);
  }
  return found;
}

/** True when `[connection]` in a NetworkManager drop-in sets `wifi.powersave = 2`. */
export function disablesWifiPowerSave(content: string): boolean {
  let section = '';
  let value: string | undefined;
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header?.[1]) {
      section = header[1].trim();
      continue;
    }
    if (section !== 'connection') continue;
    const setting = /^wifi\.powersave\s*=\s*(\S+)$/.exec(line);
    if (setting?.[1]) value = setting[1];
  }
  return value === '2';
}

/** Measure Wi-Fi power-saving policy and runtime state when a worker has an
 * active NetworkManager Wi-Fi connection. Wired-only and headless machines
 * report not-applicable. */
export async function wifiPowerSaveCheck(run: Runner): Promise<Check> {
  const id = 'worker:wifi-powersave';
  const devices = await run([
    'nmcli',
    '-t',
    '-f',
    'DEVICE,TYPE,STATE',
    'device',
    'status',
  ]);
  const interfaces = devices.ok ? connectedWifiInterfaces(devices.stdout) : [];
  if (interfaces.length === 0)
    return notApplicable(id, 'no active NetworkManager Wi-Fi interface');

  const config = await run(['cat', WIFI_POWERSAVE_CONFIG]);
  const configured = config.ok && disablesWifiPowerSave(config.stdout);
  if (!configured)
    return {
      id,
      status: 'fail',
      summary: `WIFI_POWERSAVE_UNCONFIGURED: ${WIFI_POWERSAVE_CONFIG} does not disable Wi-Fi power saving (wifi.powersave = 2) for active interface(s) ${interfaces.join(', ')}.`,
      remedy: REMEDY,
    };

  const enabled: string[] = [];
  const unverified: string[] = [];
  for (const iface of interfaces) {
    const state = await run([
      '/usr/sbin/iw',
      'dev',
      iface,
      'get',
      'power_save',
    ]);
    if (!state.ok) {
      unverified.push(iface);
      continue;
    }
    if (/^\s*Power save:\s*on\b/im.test(state.stdout)) enabled.push(iface);
    else if (!/^\s*Power save:\s*off\b/im.test(state.stdout))
      unverified.push(iface);
  }
  if (enabled.length > 0)
    return {
      id,
      status: 'fail',
      summary: `WIFI_POWERSAVE_ENABLED: runtime Wi-Fi power saving is on for ${enabled.join(', ')}.`,
      remedy: REMEDY,
    };
  if (unverified.length > 0)
    return {
      id,
      status: 'warn',
      summary: `WIFI_POWERSAVE_UNVERIFIED: managed NetworkManager configuration is present, but runtime power_save could not be read on ${unverified.join(', ')}.`,
      remedy: {
        action:
          'Inspect iw dev <interface> get power_save on the worker; the NetworkManager drop-in is present, so check whether the driver exposes power_save or reconnect the interface.',
      },
    };
  return {
    id,
    status: 'pass',
    summary: `NetworkManager disables Wi-Fi power saving and runtime power_save is off on ${interfaces.join(', ')}.`,
  };
}
