# ␊ stands for a line break.
Feature: A computer's sign-ins are proved by the tools themselves
  Whether a computer is signed in to a service is what that tool's own status
  command says, in so many words. Coding agents are not measured here: the
  app that starts them reports their sign-in. A saved file, an installed
  binary or a command that merely succeeds proves nothing. Whatever the tool
  printed, an account name or a token, is never kept.

  Rule: A service is signed in when its own command names an identity

    Scenario: Every service names an identity, and none of them is kept
      Given these commands print:
        | command  | prints                                               |
        | railway  | {"id":"private-account"}                             |
        | vercel   | private-account␊                                     |
        | wrangler | {"loggedIn":true,"token":"private-secret"}           |
        | aws      | {"Account":"private-account","Arn":"private-secret"} |
        | npm      | private-account␊                                     |
      When the sign-ins to the services are checked
      Then 5 checks pass
      And every command was given 15 seconds to answer
      And nothing reported contains "private-account"
      And nothing reported contains "private-secret"

    Scenario: A command that succeeds without naming an identity proves nothing
      Given every command prints "{}"
      When the sign-ins to the services are checked
      Then 0 checks pass

    Scenario: A missing command is no sign-in
      Nothing is signed in on the computer's behalf, and no service is
      certified by a check that does not exist.
      Given every command fails with the error "private-secret"
      When the sign-ins to the services are checked
      Then 5 checks fail
      And no command was run with the argument "login"
      And nothing reported contains "private-secret"
