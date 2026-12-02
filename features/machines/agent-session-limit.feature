Feature: A worker refuses agent sessions above a limit its fleet declares
  T3 Code starts an agent whenever it is asked for one: its administrator
  policy has no limit on sessions, and systemd has no property that counts
  the scopes of a slice. `agentSessionLimit` in the fleet configuration is
  the opt-in for the one thing that does refuse: the kernel's limit on the
  cgroups below the slice T3 starts agents in. A unit of the worker's own
  user manager holds it, 2 scopes above the declared limit. Without the
  setting nothing is installed and nothing is refused.

  The same thing against a running T3, a real user manager and the kernel is
  `features/monitoring/agent-session-limit.feature`.

  Rule: The limit is a number someone chose, declared for every worker or for one

    Scenario: The example fleet declares no limit
      Given the fleet configuration of the example
      When the agent session limit of "worker-one" is read
      Then no agent session limit is declared

    Scenario: A worker's own limit replaces the fleet-wide one
      Given the fleet configuration of the example
      And the worker policy declares an agent session limit of 12
      And "worker-two" declares an agent session limit of 4
      When the agent session limit of "worker-two" is read
      Then the agent session limit is 4 and the kernel holds 6 scopes

    Scenario: Another worker keeps the fleet-wide limit
      Given the fleet configuration of the example
      And the worker policy declares an agent session limit of 12
      And "worker-two" declares an agent session limit of 4
      When the agent session limit of "worker-one" is read
      Then the agent session limit is 12 and the kernel holds 14 scopes

    Scenario Outline: A limit of <limit> is refused where it is written
      A limit below one would refuse every session, with no way back from
      inside T3.
      Given the fleet configuration of the example
      And <where> declares an agent session limit of <limit>
      When the fleet configuration is read
      Then the fleet configuration is refused at "<path>"
      And the schema of the fleet configuration refuses it too

      Examples:
        | where             | limit | path                           |
        | the worker policy | 0     | $.worker.agentSessionLimit     |
        | the worker policy | -3    | $.worker.agentSessionLimit     |
        | the worker policy | 2.5   | $.worker.agentSessionLimit     |
        | the worker policy | "4"   | $.worker.agentSessionLimit     |
        | the worker policy | 513   | $.worker.agentSessionLimit     |
        | "worker-one"      | 0     | $.workers[0].agentSessionLimit |
        | "worker-one"      | true  | $.workers[0].agentSessionLimit |

  Rule: The worker's unit holds the kernel's limit on the slices T3 owns, and lifts it when it stops

    T3 probes whether scopes work, and starts terminals, in
    app-t3code-agents.slice itself. A limit there could refuse the probe, and
    T3 would then run every agent outside a scope for as long as it runs. So
    only the slices below it, which hold the agents, are limited.

    Background:
      Given a user manager whose cgroup tree holds these slices:
        | slice                                                                                    | descendants |
        | app.slice/app-t3code.slice/app-t3code-agents.slice                                       | max         |
        | app.slice/app-t3code.slice/app-t3code-agents.slice/app-t3code-agents-18b8ec851b3f.slice | max         |
        | app.slice/app-t3code.slice/app-t3code-agents.slice/app-t3code-agents-21192dc5d59b.slice | 9           |
        | app.slice/other.slice                                                                    | max         |

    Scenario: It limits the slices T3 owns and no other
      When the unit that holds 6 scopes runs once
      Then the slices hold:
        | slice                                                                                    | descendants |
        | app.slice/app-t3code.slice/app-t3code-agents.slice                                       | max         |
        | app.slice/app-t3code.slice/app-t3code-agents.slice/app-t3code-agents-18b8ec851b3f.slice | 6           |
        | app.slice/app-t3code.slice/app-t3code-agents.slice/app-t3code-agents-21192dc5d59b.slice | 6           |
        | app.slice/other.slice                                                                    | max         |

    Scenario: Stopping it puts every slice back to no limit
      This is the way back that needs no converge:
      `systemctl --user stop personal-fleet-agent-session-limit.service`.
      When the unit that holds 6 scopes runs until it is stopped
      Then the slices hold:
        | slice                                                                                    | descendants |
        | app.slice/app-t3code.slice/app-t3code-agents.slice                                       | max         |
        | app.slice/app-t3code.slice/app-t3code-agents.slice/app-t3code-agents-18b8ec851b3f.slice | max         |
        | app.slice/app-t3code.slice/app-t3code-agents.slice/app-t3code-agents-21192dc5d59b.slice | max         |
        | app.slice/other.slice                                                                    | max         |

    Scenario: It refuses to hold a limit that admits no agent
      When the unit that holds 0 scopes runs once
      Then the unit ends with an error and changes no slice
