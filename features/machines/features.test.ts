import { ansibleAvailable } from '../support/ansible';
import { runFeatures } from '../support/gherkin';
import { MachinesWorld, machines } from './steps/world';
import './steps/agent-limits';
import './steps/ansible';
import './steps/launchd';
import './steps/manager';
import './steps/legacy-monitoring';
import './steps/platforms';
import './steps/power';
import './steps/power-play';
import './steps/session-limit';
import './steps/t3';
import './steps/tailscale';
import './steps/workers';
import './steps/ubuntu-baseline';
import './steps/unattended-recovery';

runFeatures({
  directory: import.meta.dir,
  steps: [machines],
  world: () => new MachinesWorld(),
  // plutil is macOS's own: the manager job of CI runs these on macOS.
  skip: (tags) =>
    (tags.includes('@macos') && process.platform !== 'darwin') ||
    (tags.includes('@ansible') && !ansibleAvailable),
});
