Feature: An agent that uses too much is slowed first and killed last
  A heavy build in one agent scope is slowed by reclaim at memory.high before
  the kernel kills one of its processes at memory.max, and no agent takes
  every core. The tool wrapper that puts each shell command in its own scope
  caps it, so the kill lands on the tool and not on the agent. The numbers are in the Ubuntu policy and follow the worker's memory
  and cores.

  Scenario: An agent scope is slowed before it is killed
    Then an agent scope is slowed at memory.high below the memory.max where the kernel kills it
    And the scopes of detached builds are slowed and bounded the same way
    And the per-user task cap sits above the agent slices

  Scenario: A larger worker lets an agent scope grow before it reclaims
    A full development stack in one Claude scope next to shared Codex jobs
    reclaimed millions of times at 22% of a 64 GB worker while memory was
    plentiful and nothing was killed. The line is a tier of the worker's
    memory; the hard cap and the swap cap do not move with it.
    Then an agent scope on a larger worker begins reclaim at a higher share of memory
    And the hard memory cap of an agent scope is the same share on every worker

  Scenario: An agent scope cannot take every core
    Then every agent scope has a CPU quota sized from the cores of the worker

  Scenario: A shell tool is killed at its cap, not slowed into a hang
    A tool scope with no swap left that is throttled above memory.high stalls
    in the kernel for hours, and the agent cannot tell that from work. A tool
    is therefore capped by memory.max and a CPU quota, with no memory.high.
    Then the tool wrapper bounds each tool by memory.max and a CPU quota, with no memory.high
