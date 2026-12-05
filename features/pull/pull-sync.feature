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

    Scenario: Republishing overwrites a corrupted bundle in the bucket
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"one"}'
      And the revision bundle in the bucket is corrupted
      When the manager publishes revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"one"}'
      Then the revision bundle was uploaded
      And the published manifest verifies its config and bundle digests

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

    Scenario: Non-canary workers defer until the canary converges
      Given a pull bucket and a worker "worker-two"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      When worker "worker-two" reconciles
      Then the reconcile outcome is "deferred-canary"
      And no local commands ran during the reconcile

    Scenario Outline: Other workers defer when the canary verification is <reason>
      Given a pull bucket and a worker "worker-two"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      And worker "worker-one" reported "<status>" for the current deployment
      When worker "worker-two" reconciles at "<time>"
      Then the reconcile outcome is "deferred-canary"
      And no local commands ran during the reconcile

      Examples:
        | reason | status    | time                 |
        | parked | parked    | 2026-12-01T10:02:00Z |
        | stale  | converged | 2026-12-02T10:02:00Z |

    Scenario: A corrupted canary status defers other workers safely
      Given a pull bucket and a worker "worker-two"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      And the status object for "worker-one" cannot be read
      When worker "worker-two" reconciles at "2026-12-01T10:02:00Z"
      Then the reconcile outcome is "deferred-canary"
      And no local commands ran during the reconcile

    Scenario: A non-canary worker proceeds once the canary reports converged
      Given a pull bucket and a worker "worker-two"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      And worker "worker-one" reported "converged" for the current deployment
      When worker "worker-two" reconciles at "2026-12-01T10:02:00Z"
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

    Scenario: Watch overview summarizes converged, failed, parked and pending workers
      Given a pull bucket
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" reported "converged" for the current deployment
      And worker "worker-two" reported "failed" for the current deployment
      And worker "worker-three" reported "parked" for the current deployment
      When the fleet pull overview is inspected for "worker-one,worker-two,worker-three,worker-four"
      Then the pull overview counts are:
        | worker       | state     |
        | worker-one   | converged |
        | worker-two   | failed    |
        | worker-three | parked    |
        | worker-four  | pending   |

    Scenario: A stopped timer goes stale on the same deployment and a bucket read error is distinct
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00Z"
      And the status object for "worker-two" cannot be read
      When the timer has stopped and the overview for "worker-one,worker-two,worker-three" is inspected at "2026-12-01T12:01:00Z"
      Then the pull overview counts are:
        | worker       | state      |
        | worker-one   | stale      |
        | worker-two   | unreadable |
        | worker-three | pending    |

    Scenario: A worker verification within minor clock skew stays fresh
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:10Z"
      When the timer has stopped and the overview for "worker-one" is inspected at "2026-12-01T10:00:00Z"
      Then the pull overview counts are:
        | worker     | state     |
        | worker-one | converged |

    Scenario: A worker verification dated in the future is stale
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3}'
      And worker "worker-one" has already reconciled at "2026-12-02T10:00:00Z"
      When the timer has stopped and the overview for "worker-one" is inspected at "2026-12-01T10:00:00Z"
      Then the pull overview counts are:
        | worker     | state |
        | worker-one | stale |

    Scenario: Worker bucket serialization prefers dedicated worker credentials over manager keys
      When a worker bucket is serialized with dedicated worker credentials
      Then the serialized worker bucket holds the dedicated worker credentials and not the manager credentials

  Rule: The manager can follow published releases on its schedule

    Scenario: A second release reaches an online worker and an offline worker catches up when it returns
      Given a pull bucket
      And the following schedule ticks with published version "1.0.0" at revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And worker "worker-one" reconciles
      And worker "worker-two" reconciles
      And the following schedule ticks with published version "1.1.0" at revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      When worker "worker-one" reconciles
      Then the published deployment preserves busy T3 turns
      And worker "worker-one" reported status "converged" for revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      And worker "worker-two" reported status "converged" for revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And worker "worker-two" reconciles
      And worker "worker-two" reported status "converged" for revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    Scenario: A failed install preserves the verified deployment for recovery
      Given a pull bucket
      And the following schedule ticks with published version "1.1.0" at revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      When the next release installation fails
      Then the schedule reports "SCHEDULE_RELEASE_INSTALL_FAILED"
      And the current pointer names revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    Scenario: No-wait publication still reports an already known worker failure
      Given a pull bucket
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3}'
      And worker "worker-one" reported "failed" for the current deployment
      When the manager checks worker "worker-one" without waiting
      Then the no-wait pull check reports failure "BASELINE_FAILED"
