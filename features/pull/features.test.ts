import { runFeatures } from '../support/gherkin';
import { pullSteps, PullWorld } from './steps';

runFeatures({
  directory: import.meta.dir,
  steps: [pullSteps],
  world: () => new PullWorld(),
});
