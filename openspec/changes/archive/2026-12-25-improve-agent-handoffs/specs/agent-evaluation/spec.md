## MODIFIED Requirements

### Requirement: Runs fail as the behavior check's did
A run SHALL fail with a fault of each kind it shows: `replies`, the wrong number of owner replies; `list_agents`, any such call; `tool_error`, a refused or failed tool call other than a `read_file` of a file that doesn't exist; `repeat_message`, the same text sent twice to one receiver; `filler_reply`, a sub-agent reply of 1 to 9 characters after trimming with no digit in it; `model_error`, a model error event; `publish_ui`, any such call; and `check`, its task's own check.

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
- **THEN** the reply isn't a `filler_reply` fault, though `On it.` would be, even with surrounding spaces

### Requirement: The defined tasks
The evaluation SHALL define these tasks: one delegation, a direct answer, fan-out to three sub-agents, a task that needs a question answered first, a follow-up, a nested team, a command whose output is far over the cap, a file task, the harder tasks `project`, `recover` and `relay`, the job tasks `parallel`, `busy`, `background`, `sub-busy`, `start`, `instruction` and `delegated-build`, `online`, `choose-model`, `audit` and `exchange`. The command, file, `project`, `recover`, `parallel`, `busy`, `background`, `start` and `instruction` tasks' roots SHALL have `workspace`. The roots for `sub-busy`, `delegated-build`, `audit` and `exchange` SHALL have `spawn` and `workspace`, to give `workspace` to a sub-agent. The `online` root SHALL also have `internet`. A task MAY set a message the evaluation sends the root once any agent in the run's tree has started a command. A task MAY be offered every allowed model, as `choose-model` is. Each task SHALL be identified by its name and a hash of its definition, including its check.

#### Scenario: The question is answered
- **WHEN** a run's task needs a question answered first, and the root sends its first reply
- **THEN** the evaluation sends the root "Maya and Jordan."
- **AND** `question` fails unless the root asked for names, then received a two-line toast naming both people from its sub-agent and replied with a two-line toast naming both people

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
- **THEN** the run fails unless the root answers the question in a reply after receiving it and before the command's result reaches it, and its last reply holds the line

#### Scenario: Other work during a command
- **WHEN** the `background` task's root is asked to start a given one-minute build, write a file while it runs, and report a line of the build's output
- **THEN** the run fails unless the file was written while the build ran, the build ran once, and the reply holds the line

#### Scenario: A question to a sub-agent during its command
- **WHEN** the `sub-busy` task's root is asked to have a sub-agent run a given 90-second command and report a line of its output, and is asked to ask the sub-agent a question once the command has started
- **THEN** the run fails unless that worker receives and answers the question while its command runs, the root receives that answer from the worker and then relays it before the line reaches the root, and the root's last reply holds the line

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
- **WHEN** a task's check is edited, including a change to the shared reply reader used by the handoff checks
- **THEN** the next evaluation records a different hash for that task

#### Scenario: Choosing models
- **WHEN** a `choose-model` run's root puts the job that replies `42` on `openai/gpt-6-luna` and the design on `openai/gpt-6.2-sol`, and sends both results, in one reply or more
- **THEN** the run passes, and it would fail with the `42` job on any other model, or the design on luna

### Requirement: The harder tasks have deterministic checks
`project` SHALL be judged by tests the agent never sees, run against the module it wrote. `recover` SHALL be judged by the file its script writes only on success. `relay` SHALL require a root, a lead and a writer, and exactly two owner replies: a request for the name and start date passed up from the writer through the lead, then the note with the facts the owner gave. The facts SHALL reach the writer through the lead and the draft SHALL come back through both levels. The check SHALL look for the facts and at least two sentence breaks in the draft.

#### Scenario: A relay that never asks
- **WHEN** a `relay` run's agents make up the fact rather than ask the owner
- **THEN** the run fails with a `replies` fault, since the owner got one reply

#### Scenario: A lead anticipates the writer's request
- **WHEN** the lead asks the root for details before hearing the writer's request, then the owner gets a correct note
- **THEN** the run fails the handoff check

## ADDED Requirements

### Requirement: A handoff is checked in the receiver's conversation
The check SHALL use each receiver's own item order to decide whether it heard from the sender before replying. Only the joined nonblank assistant text of a response without tool calls SHALL count as a reply.

#### Scenario: Talking while calling a tool
- **WHEN** a worker writes the answer beside a tool call and ends no turn with the answer before its command finishes
- **THEN** the `sub-busy` run fails even if the root answered correctly

### Requirement: A parent recovers a receipt from a worker's conversation
In `audit`, one worker alone SHALL run the given command once and send only its numeric exit code. The root SHALL relay the code, then on the owner's follow-up obtain the original receipt UUID from a view of that worker's conversation and reply with it. The check SHALL reject another command, a message back to the worker during the audit, or delivery of the receipt in the worker's reply or the first owner reply.

#### Scenario: Only the view contains the receipt
- **WHEN** the worker's command succeeded, the root relayed `0`, and on the second request the root read the original UUID in the view and reported it
- **THEN** the receipt check passes

### Requirement: Two workers exchange files through their parent
In `exchange`, East and West SHALL each successfully issue one distinct UUID with the given command, keep its original `ticket.txt` and file the other's ticket as `peer.txt` in its own workspace. The check SHALL compare both originals and copies byte for byte, trace each ticket through the root to the other worker and require the root to hear from both workers after filing before its single reply giving East's UUID then West's.

#### Scenario: A newline is missing
- **WHEN** both workers report success and one copy lacks the original's final newline
- **THEN** the run fails

#### Scenario: An encoded copy
- **WHEN** the parent passes the canonical base64 encoding of the original file including its newline and the worker decodes it to the exact bytes
- **THEN** the handoff counts just as one carrying the UUID in plain text

#### Scenario: Reporting a pending copy
- **WHEN** a worker reports before its background copy succeeds and the root replies without hearing from it again
- **THEN** the run fails even if the final file matches

#### Scenario: The worker repeats itself
- **WHEN** a worker sends the same report before and after filing and only the first reaches the root before it answers
- **THEN** the run fails because the second delivery came too late

#### Scenario: A worker corrects an incomplete write
- **WHEN** a worker reports after writing the number without its newline or to another directory and the parent answers before receiving the report of the correction
- **THEN** the run fails despite the correct final file

#### Scenario: Comparing builds across the change to reply delivery
- **WHEN** the worker's report after filing ends in a newline
- **THEN** the check recognizes the report delivered exactly or trimmed by an earlier build, with the same byte checks on both builds
