// Every step of the area registers itself in the one registry.
import './checkout';
import './cli';
import './common';
import './first-boot';
import './interrupted-packages';
import './fleet-sync';
import './repairs';
import './tailnet-health';
import './worker-bootstrap';
import './worker-configuration-copy';

export { OrchestrationWorld, orchestration } from '../support/world';
