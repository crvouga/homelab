Feature: A lost worker loses at most one interval of work in progress
  Workers are disposable, so the work in their agent worktrees is pushed on a
  timer to a recovery ref of each worktree's own remote. The worktree, its
  index and its branches are never touched.

  Background:
    Given an agent worktree on the branch "feature" whose remote holds its first commit

  @posix
  Scenario: Changed and new files are saved to the recovery ref of the worker
    Given the worktree has a changed file "README.md" and a new file "notes.txt"
    When the work-in-progress guard runs for the worker "worker-one"
    Then the remote holds "refs/recovery/worker-one/feature"
    And that ref holds "README.md" as changed and "notes.txt"
    And the repository of the worktree holds the same "refs/recovery/worker-one/feature", for the disk GC
    And the worktree still shows "README.md" as changed and "notes.txt" as new
    And the branch "feature" did not move

  @posix
  Scenario: A worktree whose work is already on its remote pushes nothing
    When the work-in-progress guard runs for the worker "worker-one"
    Then the remote holds no recovery ref

  @posix
  Scenario: Committed work that was never pushed is saved
    Given the worktree has a commit that was never pushed
    When the work-in-progress guard runs for the worker "worker-one"
    Then the remote holds "refs/recovery/worker-one/feature" at the branch "feature"

  @posix
  Scenario: A worktree whose work was saved and has not changed is not read again
    Given the worktree has a changed file "README.md" and a new file "notes.txt"
    And the work-in-progress guard has run for the worker "worker-one"
    When the work-in-progress guard runs again for the worker "worker-one"
    Then the guard skipped the worktree because it is "unchanged"
    And the run reports its duration and peak memory

  @posix
  Scenario: A file changed again after it was saved is saved again
    Given the worktree has a changed file "README.md" and a new file "notes.txt"
    And the work-in-progress guard has run for the worker "worker-one"
    And the worktree changes the file "README.md" again
    When the work-in-progress guard runs again for the worker "worker-one"
    Then "README.md" of the ref "refs/recovery/worker-one/feature" holds "changed again"

  @posix
  Scenario Outline: A run over its budget resumes where it stopped and starves no worktree
    A busy worker spends a bounded amount of work per tick. Each run visits at
    least one worktree and the next run continues after it, in a stable order:
    "second", "task" (the clean one), "third".
    Given the remote holds a worktree of the branch "second" with a changed file
    And the remote holds a worktree of the branch "third" with a changed file
    When the work-in-progress guard runs <runs> times with a budget of "0.000001" seconds
    Then the run left 2 of the 3 worktrees for the next run
    And the remote holds <saved> recovery refs

    Examples:
      | runs | saved |
      | 1    | 1     |
      | 2    | 1     |
      | 3    | 2     |

  Scenario: The guard is a timer of every worker, declared in its role
    When the worker recovery tasks are read
    Then they install the timer "personal-worker-wip-guard.timer" that runs "ansible/ubuntu/wip-guard.py" every "15min"
    And the recovery service yields CPU and storage with these settings:
      | Nice              | 19   |
      | CPUWeight         | 1    |
      | IOWeight          | 1    |
      | IOSchedulingClass | idle |
      | TimeoutStartSec   | 600  |
    And the recovery service is bounded by the "wipGuard" policy, which allows:
      | memoryHighMiB          | 256 |
      | memoryMaxMiB           | 1024 |
      | tasks                  | 64  |
      | budgetSeconds          | 240 |
      | randomizedDelaySeconds | 120 |
    And the recovery timer waits a random delay of that policy, so it does not line up with the other timers
