Feature: User and vendor commands remain independent of the shared toolchain
  Persistent shims make the same tool commands work in interactive shells,
  in agents and in the apps that inherit a shell's PATH. Setting the PATH up
  is repeatable and never rewrites what a person put in a startup file.

  Rule: Every shell finds the toolchain without overriding vendor commands
    In these scenarios {home}, {shims} and {tools} stand for the directories
    of the background, and {pinned directories} for the shims and the tools
    as one PATH entry, quoted for the shell.

    Background:
      Given a home directory with the tool directory "tool's bin" and the shims directory "tool shims"
      And "fleet-tool" in the shims directory prints "managed"

    @bash
    Scenario: PATH setup migrates old blocks before Bash early returns without clobbering user config
      An earlier version appended an unguarded block; many ".bashrc" files
      return early in a shell that is not interactive, before reaching it.
      Given ".bashrc" in the home directory reads:
        """
        case $- in *i*) ;; *) return ;; esac
        # user config

        # homelab toolchain
        export PATH={pinned directories}:"$PATH"
        """
      And ".bash_profile" in the home directory reads:
        """
        # existing login config
        """
      And the shell PATH has been set up
      When the shell PATH is set up again
      Then ".bashrc" in the home directory is unchanged
      And ".bashrc" in the home directory contains:
        """
        case $- in *i*) ;; *) return ;; esac
        # user config
        """
      And ".bashrc" in the home directory contains "# homelab toolchain" 1 time
      And ".bash_profile" in the home directory contains "# existing login config"
      And a noninteractive Bash with the PATH "/usr/bin:/bin" that reads ".bashrc" on startup can run "fleet-tool"
      And it prints "managed"
      And it prints nothing to standard error

    @zsh
    Scenario: Noninteractive zsh finds shims quietly and honors ZDOTDIR
      A nested shell does not add the directories a second time.
      Given zsh keeps its startup files in "zsh config" in the home directory
      When the shell PATH is set up
      Then the home directory holds no ".bash_profile"
      And the home directory holds no ".zshenv"
      And a noninteractive zsh with the PATH "/usr/bin:/bin" can run:
        """
        fleet-tool; zsh -c 'fleet-tool; print -r -- "$PATH"'
        """
      And it prints the line "managedmanaged{tools}:{shims}:/usr/bin:/bin"
      And it prints nothing to standard error

    @bash
    Scenario: Vendor PATH edits retain precedence after repeated setup
      A version manager or a vendor's installer prepends its own directory
      later in the file.
      Given "fleet-tool" in the directory "stray" of the home directory prints "stray"
      And ".bashrc" in the home directory reads:
        """
        export PATH='{home}/stray':"$PATH"
        """
      And the shell PATH has been set up
      When the shell PATH is set up again
      Then ".bashrc" in the home directory is unchanged
      And a noninteractive Bash with the PATH "/usr/bin:/bin" that reads ".bashrc" on startup can run "fleet-tool"
      And it prints "stray"

  Rule: Retired fleet launchers are not added to PATH
    Coding agents are T3's to install and update, so no directory of the
    fleet's own launchers is added to PATH.

    Background:
      Given a home directory with the tool directory "tool's bin" and the shims directory "tool shims"
      And "fleet-tool" in the shims directory prints "managed"

    @bash
    Scenario: A directory of launchers an earlier release linked is not put first
      Given "fleet-tool" in the directory ".local/share/personal/fleet/agent-commands" of the home directory prints "launcher"
      When the shell PATH is set up
      Then a noninteractive Bash with the PATH "/usr/bin:/bin" that reads ".bashrc" on startup can run "fleet-tool"
      And it prints "managed"


    @bash
    Scenario: An external harness wins over a retired mise shim
      Given "claude" in the shims directory prints "broken-shim"
      And "claude" in the directory "tool's bin" of the home directory prints "vendor"
      And ".bashrc" in the home directory reads:
        """
        # user config
        # pinned tool shims first (dev-fleet, keep this last)
        case "$PATH" in
          '{shims}':*) ;;
          *) export PATH='{shims}':"$PATH" ;;
        esac
        """
      And the shell PATH has been set up
      When the shell PATH is set up again
      Then ".bashrc" in the home directory is unchanged
      And ".bashrc" in the home directory contains "# user config"
      And a noninteractive Bash with the PATH "/usr/bin:/bin" that reads ".bashrc" on startup can run "claude"
      And it prints "vendor"

  Rule: Upgraded machines report the external owner without running its executable

    @posix
    Scenario Outline: A former fleet install has <standing>
      Given a home directory with the tool directory ".local/bin" and the shims directory "mise/shims"
      And "claude" in the directory "<directory>" of the home directory prints "executable"
      And "claude" in the directory "mise/installs/claude/old/bin" of the home directory prints "legacy"
      When the harness handoff is checked
      Then the handoff check for "claude" reports "<status>" with "<detail>"

      Examples:
        | standing           | directory   | status | detail         |
        | an external owner  | .local/bin  | pass   | external-owner |
        | only a legacy copy | not-on-path | warn   | missing-owner  |

    @posix
    Scenario: The doctor distinguishes a stale mise shim from a missing external owner
      Given a home directory with the tool directory ".local/bin" and the shims directory "mise/shims"
      And "mise" in the directory ".local/bin" of the home directory prints "mise"
      And "grok" in the directory ".local/bin" of the home directory prints "external"
      And the shim for "grok" links to ".local/bin/mise" in the home directory
      When the harness handoff is checked
      Then the handoff check for "grok" reports "warn" with "stale-shim"
