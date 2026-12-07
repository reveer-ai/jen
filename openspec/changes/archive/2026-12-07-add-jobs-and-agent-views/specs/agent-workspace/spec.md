## MODIFIED Requirements

### Requirement: The command route refuses what it can't run
The route SHALL answer `403` to an agent whose grant lacks `workspace`, `404` to the owner, `400` to a body that isn't JSON or whose `command` isn't a string or whose `timeout` isn't a number from 1 to 3600, and `413` to a body over 64 KiB, which it SHALL stop reading once it passes that size. A missing `timeout` SHALL mean 600 seconds.

#### Scenario: No grant
- **WHEN** an agent whose grant lacks `workspace` posts to `/workspace/commands`
- **THEN** it gets `403`

#### Scenario: The owner
- **WHEN** the owner posts to `/workspace/commands`
- **THEN** it gets `404`

#### Scenario: A timeout over the maximum
- **WHEN** an agent posts a command with `timeout` 3601
- **THEN** it gets `400` and nothing runs

#### Scenario: The default timeout
- **WHEN** an agent posts `sleep 700` with no `timeout`
- **THEN** it gets `200` with `timedOut` true after about 600 seconds

### Requirement: An agent with the grant is offered run_command
An agent whose grant has `workspace` SHALL be offered `run_command`, taking `command`, an optional `timeout` in seconds and an optional `background`. It SHALL start the command as a job, `job-<n>`, numbered from 1 for each agent: record the job as outstanding, and post the command to the command route with the agent's own token. In the foreground, the call SHALL be held open on the job, as `agent-loop` says. With `background` true, it SHALL return at once, saying the job started in the background, that its output comes as a message from the job, and not to run it again. A `background` that isn't a boolean SHALL fail the call, starting nothing.

#### Scenario: A successful command
- **WHEN** the model calls `run_command` with `echo hi`
- **THEN** the call's result gives exit code 0 and the output `hi`

#### Scenario: A cut
- **WHEN** the runtime answers a job's command with `cut`
- **THEN** the job's message ends with the full size and the file's path

#### Scenario: A job in the background
- **WHEN** the model calls `run_command` with `sleep 30` and `background` true, for the agent's first job
- **THEN** the result is returned at once: `Started job-1 in the background. Its output comes to you as a message from job-1 once it ends. Don't run it again.`

#### Scenario: Two jobs run at the same time
- **WHEN** the model calls `run_command` with `sleep 5` and then again with `sleep 5`, in one response
- **THEN** both calls are answered within about 5 seconds of the first call

#### Scenario: A refusal
- **WHEN** the runtime refuses the command
- **THEN** the job's message starts with `Error:` and holds the runtime's status

### Requirement: run_command refuses what the runtime would
`run_command` SHALL fail, without calling the runtime or starting a job, on a timeout over 3600 seconds or below 1, or a command whose request body, as the UTF-8 JSON it would send with its timeout, would be over 64 KiB. The error for a long command SHALL say to write files with `write_file`. No command it sends SHALL get `413`.

#### Scenario: A long heredoc
- **WHEN** the model calls `run_command` with a command of 70 KiB
- **THEN** nothing is sent to the runtime, no job is recorded, and the result starts with `Error:` and names `write_file`

#### Scenario: Escaping counts
- **WHEN** the model calls `run_command` with a timeout and a command of 64,000 bytes of short lines with quotes and backslashes, whose JSON body is over 64 KiB
- **THEN** nothing is sent to the runtime, and the result names `write_file`

### Requirement: run_command's description says how the workspace works
`run_command`'s description SHALL say that each command runs in bash in the home directory, which persists, with no network and no way to install anything; that the call returns the command's exit code and output once it ends, unless a message arrives first, when the command carries on in the background and its output comes as a message from its job; that `background` returns at once, to carry on with other work while it runs; that commands in one response run at the same time, so dependent commands are chained with `&&`; that the timeout defaults to 10 minutes and is at most 60; that a process meant to keep running, such as a server, is started detached with `&` and its output redirected; that output is capped at about 8 KB, so large output belongs in a file, and output cut anyway is saved whole; that a command is limited to 64 KB as sent, escaping included, so files are written with `write_file`; that file changes use `write_file` or `edit_file` rather than shell quoting or heredocs; and that `stop_command` kills a job.

#### Scenario: The model is told the limits
- **WHEN** an agent with `workspace` calls the model
- **THEN** `run_command`'s description says a message moves the command to the background, names `background`, `&&`, the 10-minute default, the 60-minute maximum, the 8 KB output cap, the 64 KB command limit, `write_file` and `edit_file`

## ADDED Requirements

### Requirement: A command ends when its caller hangs up
When the caller hangs up before the command finishes, the runtime SHALL kill the command's process group. A caller that stays connected until the answer SHALL NOT count as hanging up, however long the command takes.

#### Scenario: A caller that waits
- **WHEN** a caller posts `sleep 3; echo done` and stays connected
- **THEN** it gets `200` with the output `done`, and nothing was killed

#### Scenario: A caller that hangs up
- **WHEN** a caller posts `sleep 100` and disconnects while it runs
- **THEN** the command's processes are killed

#### Scenario: Stopped by the agent
- **WHEN** a job is running and the agent calls `stop_command` for it
- **THEN** the command's processes are killed

### Requirement: A workspace runs at most 16 commands at once
The command route SHALL answer `429` to a command while 16 commands from the same workspace are running, and run nothing. The bound is fixed, and no caller can change it.

#### Scenario: The seventeenth command
- **WHEN** an agent has 16 commands running and posts another
- **THEN** it gets `429`, and the 16 keep running

#### Scenario: Room again
- **WHEN** one of the 16 ends and the agent posts another command
- **THEN** the new command runs

### Requirement: A job's result arrives as a message from the job
When the command route answers a job's command, the agent SHALL accept a message from `job-<n>` into its inbox, which answers the job's held call in the foreground and is delivered as any message in the background. Its text SHALL name the command and give its exit code and output, or say it was killed by its timeout. When the output was cut, it SHALL give the full size and the file that holds it.

#### Scenario: A job that exits
- **WHEN** `job-1`, running `echo hi; exit 3`, ends
- **THEN** the agent gets a message from `job-1` naming the command, exit code 3, and the output `hi`

#### Scenario: A job that times out
- **WHEN** `job-2`, running `sleep 100` with `timeout` 1, is killed
- **THEN** the agent gets a message from `job-2` saying it was killed by its timeout

### Requirement: A job that ends without a result says so
A job whose request ends without the route's answer SHALL still end in one message from the job, saying it ended without a result and why. When the agent starts, every job still recorded as outstanding SHALL get that message, saying the agent was stopped or restarted while it ran. When the request fails, the message SHALL say the runtime couldn't be reached, so whether the command finished is unknown.

#### Scenario: The agent restarted
- **WHEN** an agent's process restarts while `job-1` runs
- **THEN** after the start, the agent gets a message from `job-1` saying it ended without a result because the agent stopped or restarted

#### Scenario: The runtime restarted
- **WHEN** the runtime restarts while `job-1` runs
- **THEN** the agent gets a message from `job-1` saying the runtime couldn't be reached and whether the command finished is unknown

### Requirement: stop_command kills a job
An agent with `workspace` SHALL be offered `stop_command`, taking `job`. For an outstanding job, it SHALL end the job's request, so the runtime kills the command, record the job as no longer outstanding, and return that it stopped. A stopped job SHALL send no message, so a call held on it SHALL get, in the same transaction, a result saying it was stopped before it ended. For a job that has ended but whose message hasn't been delivered, it SHALL return that the job has ended and its message reaches the agent next. For anything else it SHALL fail, naming the jobs that are running.

#### Scenario: Stopping a running job
- **WHEN** the model calls `stop_command` with `job-1` while `sleep 100` runs as `job-1`
- **THEN** the result says it stopped, the `sleep` is killed, and no message from `job-1` arrives

#### Scenario: Stopping a held job
- **WHEN** one response holds `run_command` with `sleep 100` in the foreground, as `job-1`, then `stop_command` with `job-1`
- **THEN** the `run_command` call's result says `job-1` was stopped before it ended, the command isn't run again, and nothing is outstanding

#### Scenario: A job that already ended
- **WHEN** the model calls `stop_command` with a job whose message has been delivered
- **THEN** the result starts with `Error:`

#### Scenario: A job whose message is waiting
- **WHEN** the model calls `stop_command` with a job that has ended while its message waits in the inbox
- **THEN** the result says the job has ended and its message reaches the agent next

## REMOVED Requirements

### Requirement: A command ends with its caller
**Reason**: Replaced by "A command ends when its caller hangs up", which is the same rule with `stop_command` in place of an urgent message, since urgent messages are removed.
**Migration**: None. A hang-up still kills the command.
