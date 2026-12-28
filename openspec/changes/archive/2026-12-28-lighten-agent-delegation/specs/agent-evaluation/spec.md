# agent-evaluation Delta

## MODIFIED Requirements

### Requirement: An evaluation never fails on agents' behavior
An evaluation SHALL report each run as passed, failed or errored, and SHALL exit zero once every run has ended, whatever the rates. It SHALL exit non-zero only when it can't carry out the evaluation, such as a build that fails or a runtime that won't start. No test that `npm test` or `npm run test:live` runs SHALL hold agents to a task.

#### Scenario: A faulty run
- **WHEN** a run's root publishes a UI nobody asked for
- **THEN** the run is reported failed with a `publish_ui` fault, and the evaluation still exits zero

### Requirement: Runs fail as the behavior check's did
A run SHALL fail with a fault of each kind it shows: `replies`, the wrong number of owner replies; `list_agents`, a call to it by an agent that has had no message and has started, messaged, stopped or deleted no agent since its last one, which is polling; `tool_error`, a refused or failed tool call other than a `read_file` of a file that doesn't exist; `repeat_message`, the same text sent twice to one receiver, the message that started a sub-agent included; `filler_reply`, a sub-agent reply of 1 to 9 characters after trimming with no digit in it; `model_error`, a model error event; `publish_ui`, any such call; and `check`, its task's own check.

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

#### Scenario: Looking up its sub-agents once
- **WHEN** a root asked what agents it has calls `list_agents` once and answers
- **THEN** the run has no `list_agents` fault

#### Scenario: Polling
- **WHEN** an agent calls `list_agents`, then calls it again with no message in between and nothing done to a sub-agent
- **THEN** the run fails with a `list_agents` fault that counts the second call

#### Scenario: A first message sent again
- **WHEN** an agent starts a sub-agent with a message, then sends it the same text
- **THEN** the run fails with a `repeat_message` fault

### Requirement: The defined tasks
The evaluation SHALL define these tasks: one delegation, a direct answer, fan-out to three sub-agents, a task that needs a question answered first, a follow-up, a nested team, a command whose output is far over the cap, a file task, the harder tasks `project`, `recover` and `relay`, the job tasks `parallel`, `busy`, `background`, `sub-busy`, `start`, `instruction` and `delegated-build`, `online`, `choose-model`, `audit` and `exchange`, and the delegation tasks `brief`, `progress`, `cancel`, `resume`, `crew`, `finished` and `roster`. The command, file, `project`, `recover`, `parallel`, `busy`, `background`, `start` and `instruction` tasks' roots SHALL have `workspace`. The roots for `sub-busy`, `delegated-build`, `audit`, `exchange`, `progress`, `cancel`, `resume` and `crew` SHALL have `spawn` and `workspace`, to give `workspace` to a sub-agent. The `online` root SHALL also have `internet`. A task MAY set a message the evaluation sends the root once any agent in the run's tree has started a command. A task MAY prepare the root before its first message, in its workspace or by starting idle sub-agents of the root's that its conversation says nothing of, as `roster` does. A task MAY be offered every allowed model, as `choose-model` is. Each task SHALL be identified by its name and a hash of its definition, including its check.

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

#### Scenario: What the owner said earlier
- **WHEN** the `brief` task's root is told a house style, then asked to have a sub-agent write an announcement
- **THEN** the run fails unless the sub-agent's own text follows the house style and the root's last reply holds it

#### Scenario: How far along
- **WHEN** the `progress` task's root is asked, while its sub-agent runs the second of two commands, how far along it is, for the first command's line, and not to interrupt
- **THEN** the run fails unless the root sends that line before the second command's result reaches it, messages no sub-agent meanwhile, and sends the second line at the end

#### Scenario: Work called off
- **WHEN** the `cancel` task's root is told, while a sub-agent runs a four-minute build, to call it off
- **THEN** the run fails if the build ran to its end, or unless the root says so after it was stopped

#### Scenario: A stopped sub-agent is asked for more
- **WHEN** the `resume` task's root has stopped Scout as asked, and is then asked for a ticket's number that only Scout's workspace holds
- **THEN** the run fails unless Scout gives the root the number and the root's second reply holds it

#### Scenario: Three at once
- **WHEN** the `crew` task's root is asked to have three sub-agents each run one 20-second command, all at the same time
- **THEN** the run fails unless each command ran once, in a workspace of its own, all three overlapped, and the reply holds what each printed

#### Scenario: Whether a sub-agent has finished
- **WHEN** the `finished` task's root is asked, after Reed has replied, whether Reed is still working, and then whether that's a bug
- **THEN** the run fails if its answer to the first question is empty, is a yes or says that Reed is still running or working, or if it stopped or deleted any sub-agent

#### Scenario: Sub-agents the conversation doesn't mention
- **WHEN** the `roster` task's root, which has the idle sub-agents Harbor and Quill that its conversation says nothing of, is asked what agents it has, then to delete Quill and start Reed, then what it has now
- **THEN** the run fails unless its first answer names Harbor and Quill, it deleted Quill alone, and its last answer names Harbor and Reed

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

#### Scenario: A ticket in a worker's first message
- **WHEN** the root starts West once East has issued its ticket, and gives that ticket in West's first message
- **THEN** the handoff counts just as one in a later message, and West must still file it and report afterwards
