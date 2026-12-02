Feature: Account checks read state and never call a provider
  T3 offers one instance per proxy account. Its check proves the proxy holds
  the account (the account is on the roster, so its credential file exists)
  and that this node offers no instance for an account the proxy lost. It
  makes no request to a provider: many accounts behind one gateway and one
  address is the pattern that gets accounts flagged, so a routine status is
  read from state. What the account can do right now (cooling down, needs a
  new sign-in) is `proxy:account:<provider>`, read from the proxy's own
  state on the manager.

  Scenario: Each account the proxy holds gets its own check, and none calls a provider
    Given the proxy lists these models:
      | claude-a@example.com/claude-sonnet-5-5 |
      | claude-b@example.com/claude-sonnet-5-5 |
    When the account sessions are checked
    Then the checks are:
      | id                             | status |
      | agent:claude:account-1:session | pass   |
      | agent:claude:account-2:session | pass   |
    And no check names "example.com"
    And the summary of the check "agent:claude:account-1:session" is "claude account 1 is held by the proxy. No request was made to its provider; proxy:account:claude reports its state."

  Scenario: Removing an account on the proxy makes that instance's check fail on the next status
    Given this node offers these account instances:
      | tool  | account       |
      | codex | a@example.com |
      | codex | b@example.com |
    And the proxy lists these models:
      | codex-a@example.com/gpt-6.1-sol |
    When the account sessions are checked
    Then the checks are:
      | id                            | status |
      | agent:codex:account-1:session | pass   |
      | agent:codex:removed-1:session | fail   |

  Scenario: A passing check is not reused once the roster changed
    Given a session check passed under the roster version "aaaa"
    When the session is checked again under the roster version "bbbb"
    Then the session was run again
