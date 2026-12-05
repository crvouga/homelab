Feature: Workers automatically pull the approved deployment from the bucket
  The manager publishes an immutable deployment manifest, a content-addressed
  revision bundle and an atomic current pointer to the fleet bucket. Each
  enrolled worker polls the bucket, verifies digests, converges locally and
  reports structured status back to the bucket.

  Rule: Publishing writes immutable artifacts before updating the current pointer

    Scenario: Publishing a deployment uploads the bundle and updates the current pointer
      Given a pull bucket
      When the manager publishes revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"one"}'
      Then the current pointer names revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And the revision bundle was uploaded
      And the published manifest verifies its config and bundle digests

    Scenario: Publishing a config-only change reuses the uploaded bundle and advances the deployment ID
      Given a pull bucket
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"one"}'
      When the manager publishes revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"two"}'
      Then the revision bundle was not re-uploaded
      And the deployment ID changed

  Rule: Workers reconcile efficiently and safely from the bucket

    Scenario: A worker pulls a new deployment, converges locally and reports success
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      When worker "worker-one" reconciles
      Then the reconcile outcome is "applied"
      And worker "worker-one" reported status "converged" for the current deployment
      And the worker's installed configuration matches '{"version":3,"mark":"v1"}'

    Scenario: An already converged worker takes the fast no-op path within the drift interval
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      When worker "worker-one" reconciles at "2026-12-01T10:02:00.000Z"
      Then the reconcile outcome is "up-to-date"
      And no local commands ran during the reconcile

    Scenario: A periodic drift check runs once the drift interval elapses
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      When worker "worker-one" reconciles at "2026-12-01T11:05:00.000Z"
      Then the reconcile outcome is "applied"
      And worker "worker-one" reported status "converged" for the current deployment

    Scenario: A config-only change reconciles immediately without re-downloading the bundle
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v2"}'
      When worker "worker-one" reconciles at "2026-12-01T10:02:00.000Z"
      Then the reconcile outcome is "applied"
      And the worker's installed configuration matches '{"version":3,"mark":"v2"}'
      And the revision bundle was not fetched from git again

    Scenario: A rollback publishes the earlier revision and the worker rolls back
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with config '{"version":3,"mark":"v2"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      When worker "worker-one" reconciles at "2026-12-01T10:02:00.000Z"
      Then the reconcile outcome is "applied"
      And worker "worker-one" reported status "converged" for revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

    Scenario: A parked worker skips convergence and reports parked status
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with parked workers "worker-one"
      When worker "worker-one" reconciles
      Then the reconcile outcome is "parked"
      And worker "worker-one" reported status "parked" for the current deployment
      And no local commands ran during the reconcile

    Scenario: A manager pulls the approved deployment and reports converged
      Given a pull bucket and a manager "manager-mac"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" for manager "manager-mac"
      When manager "manager-mac" reconciles
      Then the reconcile outcome is "applied"
      And node "manager-mac" reported status "converged" for the current deployment

    Scenario: Workers defer until the manager has converged on the deployment
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" for manager "manager-mac"
      When worker "worker-one" reconciles
      Then the reconcile outcome is "deferred-manager"
      And no local commands ran during the reconcile

    Scenario: Workers proceed once the manager reports converged
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" for manager "manager-mac"
      And node "manager-mac" reported "converged" for the current deployment
      When worker "worker-one" reconciles
      Then the reconcile outcome is "applied"
      And node "worker-one" reported status "converged" for the current deployment

    Scenario: Non-canary workers defer until the canary converges
      Given a pull bucket and a worker "worker-two"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      When worker "worker-two" reconciles
      Then the reconcile outcome is "deferred-canary"
      And no local commands ran during the reconcile

    Scenario: A non-canary worker proceeds once the canary reports converged
      Given a pull bucket and a worker "worker-two"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      And worker "worker-one" reported "converged" for the current deployment
      When worker "worker-two" reconciles
      Then the reconcile outcome is "applied"
      And worker "worker-two" reported status "converged" for the current deployment

    Scenario: A hand-edited worker configuration copy is refused without overwriting it
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      And someone edited the worker's installed configuration to '{"version":3,"mark":"hand-edit"}'
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v2"}'
      When worker "worker-one" reconciles at "2026-12-01T10:02:00.000Z"
      Then the reconcile outcome is "applied"
      And worker "worker-one" reported failure "FLEET_CONFIGURATION_COPY_CHANGED"
      And the worker's installed configuration matches '{"version":3,"mark":"hand-edit"}'

    Scenario: A corrupted bundle is rejected before git runs
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And the revision bundle in the bucket is corrupted
      When worker "worker-one" reconciles
      Then the reconcile outcome is "applied"
      And worker "worker-one" reported failure "PULL_BUNDLE_DIGEST_MISMATCH"
      And no local commands ran during the reconcile

  Rule: Manager visibility and worker-scoped credentials

    Scenario: Watch overview summarizes converged, failed, parked and pending nodes
      Given a pull bucket
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And node "manager-mac" reported "converged" for the current deployment
      And node "worker-one" reported "converged" for the current deployment
      And node "worker-two" reported "failed" for the current deployment
      And node "worker-three" reported "parked" for the current deployment
      When the fleet pull overview is inspected for "manager-mac,worker-one,worker-two,worker-three,worker-four"
      Then the pull overview counts are:
        | node         | state     |
        | manager-mac  | converged |
        | worker-one   | converged |
        | worker-two   | failed    |
        | worker-three | parked    |
        | worker-four  | pending   |

    Scenario: Worker bucket serialization prefers dedicated worker credentials over manager keys
      When a worker bucket is serialized with dedicated worker credentials
      Then the serialized worker bucket holds the dedicated worker credentials and not the manager credentials
