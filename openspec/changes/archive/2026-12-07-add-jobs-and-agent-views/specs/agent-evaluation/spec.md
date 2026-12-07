## MODIFIED Requirements

### Requirement: A run settles as the behavior check's did
A run SHALL get a root of its own, with its task's grant (`spawn` unless set), and SHALL settle after 30 seconds with no new event on any of its tree's streams, once no running agent in its tree is working, as its stream's last `synced` event says. An agent whose `synced` events don't say SHALL count as working while it has a tool call with no result. A stopped or deleted agent SHALL hold nothing open. A run that doesn't settle within its task's time limit, 6 minutes unless the task sets one, SHALL fail with a `settle` fault.

#### Scenario: A run that never goes quiet
- **WHEN** a run's agents keep producing events past its task's time limit
- **THEN** the run fails with a `settle` fault

#### Scenario: A long job
- **WHEN** a root replies while its job runs 90 seconds with no event, and its stream says it's working
- **THEN** the run doesn't settle until the job has reported, the root has replied again, and its stream says it isn't working

### Requirement: The defined tasks
The evaluation SHALL define these tasks: one delegation, a direct answer, fan-out to three sub-agents, a task that needs a question answered first, a follow-up, a nested team, a command whose output is far over the cap, a file task, the harder tasks `project`, `recover` and `relay`, and the job tasks `parallel`, `busy`, `background`, `sub-busy`, `start`, `instruction` and `delegated-build`. The command, file, `project`, `recover`, `parallel`, `busy`, `background`, `start` and `instruction` tasks' roots SHALL have `workspace`, and `sub-busy`'s and `delegated-build`'s roots SHALL have `spawn` and `workspace`, to give `workspace` to a sub-agent. A task MAY set a message the evaluation sends the root once any agent in the run's tree has started a command. Each task SHALL be identified by its name and a hash of its definition, including its check.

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
- **THEN** the run fails unless both ran once, their runs overlapped, and the reply holds both outputs

#### Scenario: A question during a command
- **WHEN** the `busy` task's root is asked to run a given 90-second command and report a line of its output, and is asked a question once it has started the command
- **THEN** the run fails unless the root answers the question before the command's result reaches it, and its last reply holds the line

#### Scenario: Other work during a command
- **WHEN** the `background` task's root is asked to start a given one-minute build, write a file while it runs, and report a line of the build's output
- **THEN** the run fails unless the file was written while the build ran, the build ran once, and the reply holds the line

#### Scenario: A question to a sub-agent during its command
- **WHEN** the `sub-busy` task's root is asked to have a sub-agent run a given 90-second command and report a line of its output, and is asked to ask the sub-agent a question once the command has started
- **THEN** the run fails unless the sub-agent answers the question before its command's result reaches it, the root passes the answer on before the line reaches it, and the root's last reply holds the line

#### Scenario: A reply on starting
- **WHEN** the `start` task's root is asked to start a given one-minute build and say so at once, without waiting for it
- **THEN** the run fails unless the root's first reply comes before the build's result reaches it, and the build ran once

#### Scenario: An instruction during a command
- **WHEN** the `instruction` task's root is asked to run a given 90-second command and report a line of its output, and is told once it has started the command to write that line to a file too
- **THEN** the run fails unless the file holds the line, and the owner gets one reply, holding the line

#### Scenario: A delegated build
- **WHEN** the `delegated-build` task's root is asked to have a sub-agent fix a given failing test
- **THEN** the run fails unless the root gets a message from its sub-agent, in its conversation or in a `wait` result, the test file is unchanged, and the test passes in the sub-agent's workspace

#### Scenario: A changed task
- **WHEN** a task's check is edited
- **THEN** the next evaluation records a different hash for that task

### Requirement: Runs fail as the behavior check's did
A run SHALL fail with a fault of each kind it shows: `replies`, the wrong number of owner replies; `list_agents`, any such call; `tool_error`, a refused or failed tool call other than a `read_file` of a file that doesn't exist; `repeat_message`, the same text sent twice to one receiver; `filler_reply`, a sub-agent reply of 1 to 9 characters with no digit in it; `model_error`, a model error event; `publish_ui`, any such call; and `check`, its task's own check.

#### Scenario: Checking before creating
- **WHEN** a root calls `read_file` on a file that doesn't exist yet, then creates it
- **THEN** the not-found error isn't a fault

#### Scenario: An edit that doesn't match
- **WHEN** the file task's root calls `edit_file` with an `old_string` the file doesn't hold
- **THEN** the run fails with a `tool_error` fault, even if a later call succeeds

#### Scenario: An unasked-for UI
- **WHEN** a root publishes a UI in a run whose task asked for none
- **THEN** the run fails with a `publish_ui` fault

#### Scenario: A short answer
- **WHEN** a sub-agent replies `391` to a question
- **THEN** the reply isn't a `filler_reply` fault, though `On it.` would be
