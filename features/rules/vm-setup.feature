Feature: A disposable VM starts only from a known fixture
  A test setup failure is not a memory-policy result. The runner freezes a
  committed source snapshot and selects its entrypoint explicitly, so a
  changed checkout or an image's default command cannot change the test.

  Scenario Outline: The host is checked before a guest is started
    Given the VM host has these properties:
      | platform     | linux    |
      | architecture | x64      |
      | bun          | <bun>    |
      | pinnedBun    | 1.4.5    |
      | docker       | <docker> |
      | git          | true     |
      | kvm          | <kvm>    |
    When the VM host setup is checked
    Then the VM setup problem is "<problem>"

    Examples:
      | bun   | docker | kvm   | problem |
      | 1.4.5 | true   | true  | none |
      | 1.4.4 | true   | true  | The VM fixture needs Bun 1.4.5; found 1.4.4. |
      | 1.4.5 | false  | true  | The VM fixture cannot reach Docker. Check tool resolution (including mise shims) and the Docker engine. |
      | 1.4.5 | true   | false | The VM fixture needs readable and writable /dev/kvm. |

  Scenario: The source snapshot and Python entrypoint are explicit
    Given the VM has these frozen inputs:
      | workspace    | /fixture/source |
      | artifacts    | /fixture/artifacts |
      | verification | /fixture/verification |
      | image        | sha256:fixture |
      | mode         | baseline |
    When the VM container command is prepared
    Then the VM container arguments are:
      | create |
      | --device |
      | /dev/kvm |
      | --entrypoint |
      | python3 |
      | -e |
      | HOMELAB_VM_MODE=baseline |
      | -v |
      | /fixture/source:/workspace:ro |
      | -v |
      | /fixture/artifacts:/artifacts |
      | -v |
      | /fixture/verification:/verification:ro |
      | sha256:fixture |
      | /workspace/ansible/ubuntu/tests/vm.py |

  Scenario: A soak run hands its length to the guest and nothing else changes
    Given the VM has these frozen inputs:
      | workspace    | /fixture/source |
      | artifacts    | /fixture/artifacts |
      | verification | /fixture/verification |
      | image        | sha256:fixture |
      | mode         | baseline |
      | soakSeconds  | 1200 |
    When the VM container command is prepared
    Then the VM container arguments are:
      | create |
      | --device |
      | /dev/kvm |
      | --entrypoint |
      | python3 |
      | -e |
      | HOMELAB_VM_MODE=baseline |
      | -e |
      | FLEET_SOAK_SECONDS=1200 |
      | -v |
      | /fixture/source:/workspace:ro |
      | -v |
      | /fixture/artifacts:/artifacts |
      | -v |
      | /fixture/verification:/verification:ro |
      | sha256:fixture |
      | /workspace/ansible/ubuntu/tests/vm.py |

  Scenario Outline: The tooling image is resolved in the local Docker store
    Given Docker returns "<local ID>" for the VM tooling image
    When the VM tooling image is built from "/fixture/source/ansible/ubuntu/tests" with tag "personal-fleet-test-tools:fleet-vm-baseline.example"
    Then the VM image resolution reports "<result>"
    And Docker receives these VM image commands:
      | docker build -t personal-fleet-test-tools:fleet-vm-baseline.example /fixture/source/ansible/ubuntu/tests |
      | docker image inspect --format={{.Id}} personal-fleet-test-tools:fleet-vm-baseline.example |

    Examples:
      | local ID | result |
      | sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa |
      | temporary-tag | Docker did not report an immutable VM tooling image. |
