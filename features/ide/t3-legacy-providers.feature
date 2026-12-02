Feature: The provider instances an earlier release added are removed once
  Earlier releases wrote provider instances into T3's settings that ran a
  launcher of the fleet, and recorded their ids. The launchers are gone and T3
  manages its own providers, so those instances are removed, and nothing else.

  Background:
    Given a T3 home whose settings hold:
      """
      {
        "fontSize": 14,
        "providerInstances": {
          "personal_grok_proxy": { "driver": "grok" },
          "mine": { "driver": "codex" }
        },
        "providerModelPreferences": { "personal_grok_proxy": {}, "mine": {} }
      }
      """

  Scenario: The instances the fleet recorded are removed, and the user's own stay
    Given the fleet recorded the provider instance "personal_grok_proxy" as its own
    When the legacy provider instances are retired
    Then the check "t3:legacy-providers" passes
    And T3's settings hold:
      """
      {
        "fontSize": 14,
        "providerInstances": { "mine": { "driver": "codex" } },
        "providerModelPreferences": { "mine": {} }
      }
      """
    And the fleet no longer holds a record of provider instances

  Scenario: A preview says what is pending and changes nothing
    Given the fleet recorded the provider instance "personal_grok_proxy" as its own
    When the legacy provider instances are previewed
    Then the check "t3:legacy-providers" warns with "T3_LEGACY_PROVIDERS_PENDING"
    And the fleet still holds a record of provider instances

  Scenario: A machine the fleet never recorded anything on has nothing to retire
    When the legacy provider instances are retired
    Then the check "t3:legacy-providers" passes
    And T3's setting "fontSize" is:
      """
      14
      """
    And T3's setting "providerInstances" is:
      """
      { "personal_grok_proxy": { "driver": "grok" }, "mine": { "driver": "codex" } }
      """
