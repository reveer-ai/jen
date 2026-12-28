# agent-workspace Delta

## MODIFIED Requirements

### Requirement: run_command's description says how the workspace works
`run_command`'s description SHALL say, in no more words than it takes: that the call returns the command's exit code and output once it ends; that file changes use `write_file` or `edit_file` rather than shell quoting or heredocs; that each command starts in the home directory, which keeps its files; what the workspace has, its tools including `pip` and `ssh`, and whether commands reach the internet, following the agent's grant: with `internet`, public addresses over TCP and UDP with DNS, but not ping or IPv6, with private and local addresses refused, a refused connection closing with no reply and a refused UDP packet getting no answer, and without it, no network beyond its own localhost and no way to install anything; that commands in one response run at the same time; that a command carries on as a job when a message arrives before it ends or when `background` is set, and its output then comes as a message from the job; that a job ends when its shell exits, so a server is detached with `&` and its output redirected; and that output past 8 KB is cut to its start and end and names the file that holds all of it. The defaults and limits of a timeout SHALL be on the `timeout` field. The limit on a command's size SHALL be in the error a longer one gets, not in the description.

#### Scenario: An agent with internet
- **WHEN** an agent with `workspace` and `internet` calls the model
- **THEN** `run_command`'s description says commands reach public addresses over TCP and UDP with DNS, not ping or IPv6, and what a refused connection and a refused UDP packet look like

#### Scenario: An agent without internet
- **WHEN** an agent with `workspace` and not `internet` calls the model
- **THEN** `run_command`'s description says commands have no network beyond localhost and no way to install anything

#### Scenario: The model is told the limits
- **WHEN** an agent with `workspace` calls the model
- **THEN** `run_command`'s description says a message moves the command to the background and names `background`, the 8 KB output cap, `write_file` and `edit_file`, and its `timeout` gives the 10-minute default and the 60-minute maximum in seconds
