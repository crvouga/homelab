import { diskGc } from './disk-gc';
import { idleReboot } from './idle-reboot';
import { installer } from './installer';
import { mise } from './mise';
import { packageSmoke } from './package-smoke';
import { packageStores } from './package-stores';
import { pins } from './pins';
import { projectAction } from './project-action';
import { notes } from './release-notes';
import { publishing } from './publishing';
import { toolchain } from './toolchain';
import { windows } from './windows';
import { worker } from './worker';
import { BootstrapWorld, common } from './world';

export { BootstrapWorld };
/** Every step of this area. */
export const bootstrap = [
  common,
  publishing,
  installer,
  toolchain,
  mise,
  windows,
  worker,
  diskGc,
  idleReboot,
  pins,
  projectAction,
  packageSmoke,
  packageStores,
  notes,
];
