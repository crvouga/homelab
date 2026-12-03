Feature: An agent that uses too much is slowed first and killed last
  A heavy build in one agent scope is slowed by reclaim at memory.high before
  the kernel kills one of its processes at memory.max, and no agent takes
  every core. The tool wrapper that puts each shell command in its own scope
  applies the same limits to it, so the kill lands on the tool and not on the
  agent. The numbers are in the Ubuntu policy and follow the worker's memory
  and cores.

  Scenario: An agent scope is slowed before it is killed
    Then an agent scope is slowed at memory.high below the memory.max where the kernel kills it
    And the scopes of detached builds are slowed and bounded the same way
    And the per-user task cap sits above the agent slices

  Scenario: An agent scope cannot take every core
    Then every agent scope has a CPU quota sized from the cores of the worker

  Scenario: A shell tool is bounded by memory and CPU in its own scope
    Then the tool wrapper bounds each tool by memory.high and a CPU quota
