import { runFeatures } from '../support/gherkin';
import { IdeWorld, ide } from './steps/world';
import './steps/seam';
import './steps/legacy-providers';
import './steps/client-settings';
import './steps/customizations';
import './steps/manager';
import './steps/pairing';
import './steps/mesh';
import './steps/work-in-progress';
import './steps/super';
import './steps/remote-mesh';
import './steps/background-activity';

runFeatures({
  directory: import.meta.dir,
  steps: [ide],
  world: () => new IdeWorld(),
  skip: (tags) =>
    (tags.includes('@posix') && process.platform === 'win32') ||
    (tags.includes('@t3-desktop') &&
      !process.env['HOMELAB_TEST_MANAGER_DESKTOP']),
  timeoutMs: 30_000,
});
