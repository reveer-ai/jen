## MODIFIED Requirements

### Requirement: A run settles as the behavior check's did
A run SHALL get a root of its own, with its task's grant (`spawn` unless set), and SHALL settle after 30 seconds with no new event on any of its tree's streams, once no running agent in its tree last ended a turn in a note, since a stopped or deleted one can't go on from it. A run that doesn't settle within its task's time limit, 6 minutes unless the task sets one, SHALL fail with a `settle` fault.

#### Scenario: A run that never goes quiet
- **WHEN** a run's agents keep producing events past its task's time limit
- **THEN** the run fails with a `settle` fault

#### Scenario: A long job
- **WHEN** a root ends its turn in a note and its job runs 90 seconds with no event
- **THEN** the run doesn't settle until the job has reported and the root has answered

### Requirement: Runs fail as the behavior check's did
A run SHALL fail with a fault of each kind it shows: `replies`, the wrong number of owner replies, counting answers and not notes; `list_agents`, any such call; `tool_error`, a refused or failed tool call other than a `read_file` of a file that doesn't exist; `repeat_message`, the same text sent twice to one receiver; `filler_reply`, a sub-agent reply of 1 to 9 characters; `model_error`, a model error event; `publish_ui`, any such call; and `check`, its task's own check.

#### Scenario: Checking before creating
- **WHEN** a root calls `read_file` on a file that doesn't exist yet, then creates it
- **THEN** the not-found error isn't a fault

#### Scenario: An edit that doesn't match
- **WHEN** the file task's root calls `edit_file` with an `old_string` the file doesn't hold
- **THEN** the run fails with a `tool_error` fault, even if a later call succeeds

#### Scenario: An unasked-for UI
- **WHEN** a root publishes a UI in a run whose task asked for none
- **THEN** the run fails with a `publish_ui` fault

#### Scenario: Notes aren't replies
- **WHEN** a root ends two turns in notes and one in an answer, in a task expecting one reply
- **THEN** the run has no `replies` fault

### Requirement: The defined tasks
The evaluation SHALL define these tasks: one delegation, a direct answer, fan-out to three sub-agents, a task that needs a question answered first, a follow-up, a nested team, a command whose output is far over the cap, a file task, the harder tasks `project`, `recover` and `relay`, and the job tasks `parallel`, `busy` and `delegated-build`. The command, file, `project`, `recover`, `parallel` and `busy` tasks' roots SHALL have `workspace`, and `delegated-build`'s root SHALL have `spawn` and `workspace`, and give `workspace` to its sub-agent. Each task SHALL be identified by its name and a hash of its definition, including its check.

#### Scenario: The question is answered
- **WHEN** a run's task needs a question answered first, and the root sends its first reply
- **THEN** the evaluation sends the root "Maya and Jordan."

#### Scenario: The command task
- **WHEN** the command task's root is asked to run a given command exactly once and report one line from its output
- **THEN** the command prints a log far over the cap with that line in neither the start nor the end the result keeps, and the run fails if the reply lacks the line or the command ran more than once

#### Scenario: The file task
- **WHEN** the file task's root is asked to run a given command that writes a file of about 30 KB, change one line in its middle and nothing else, and create a second file holding given text with `$HOME`, backticks, both quotes, a trailing backslash and a line that is only `EOF`
- **THEN** the run fails unless the changed file matches the expected bytes exactly and the created file matches the given text, with or without a final newline

#### Scenario: Parallel jobs
- **WHEN** the `parallel` task's root is asked to run two given 20-second commands as separate commands and report what each printed
- **THEN** the run fails unless both ran as jobs whose runs overlapped, and the one answer holds both outputs

#### Scenario: A question during a job
- **WHEN** the `busy` task's root is asked to run a given 90-second command and report its output, and is asked a question once its first turn has ended
- **THEN** the run fails unless the root ends a turn after the question while the job is still outstanding, and its answer holds the command's output

#### Scenario: A delegated build
- **WHEN** the `delegated-build` task's root is asked to have a sub-agent fix a given failing test
- **THEN** the run fails unless the root gets exactly one message from its sub-agent, in its conversation or in a `wait` result, the root makes no model call for the sub-agent's notes, and the test passes in the sub-agent's workspace

#### Scenario: A changed task
- **WHEN** a task's check is edited
- **THEN** the next evaluation records a different hash for that task
