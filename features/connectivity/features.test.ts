import { runFeatures } from '../support/gherkin';
import { ConnectivityWorld, connectivity } from './steps';

runFeatures({
  directory: import.meta.dir,
  steps: [connectivity],
  world: () => new ConnectivityWorld(),
});
