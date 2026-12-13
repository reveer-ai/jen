## MODIFIED Requirements

### Requirement: The defined tasks
The evaluation SHALL define these tasks: one delegation, a direct answer, fan-out to three sub-agents, a task that needs a question answered first, a follow-up, a nested team, a command whose output is far over the cap, a file task, the harder tasks `project`, `recover` and `relay`, the job tasks `parallel`, `busy`, `background`, `sub-busy`, `start`, `instruction` and `delegated-build`, and `choose-model`. The command, file, `project`, `recover`, `parallel`, `busy`, `background`, `start` and `instruction` tasks' roots SHALL have `workspace`, and `sub-busy`'s and `delegated-build`'s roots SHALL have `spawn` and `workspace`, to give `workspace` to a sub-agent. A task MAY set a message the evaluation sends the root once any agent in the run's tree has started a command. A task MAY be offered every allowed model, as `choose-model` is. Each task SHALL be identified by its name and a hash of its definition, including its check.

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

#### Scenario: Choosing models
- **WHEN** a `choose-model` run's root puts the job that replies `42` on `openai/gpt-6-luna` and the design on `openai/gpt-6.2-sol`, and sends both results, in one reply or more
- **THEN** the run passes, and it would fail with the `42` job on any other model, or the design on luna

### Requirement: Every result is kept in `evals/`
Each evaluation SHALL write a folder under `evals/` named for its UTC start time and its ID, holding `summary.json`, with the command line, whether it ran every task, both sides' builds and models, each task's name and hash, the results and the verdicts, and `runs.jsonl`, with one line per run holding its outcome, faults, metrics and full transcript. Each run SHALL be appended when it ends. `evals/` SHALL not be git-ignored.

#### Scenario: An interrupted evaluation
- **WHEN** an evaluation is interrupted after some runs have ended
- **THEN** `runs.jsonl` holds those runs, and `summary.json` is written marked partial

#### Scenario: Some tasks
- **WHEN** an evaluation runs with `--tasks direct`
- **THEN** its summary records that it didn't run every task

## ADDED Requirements

### Requirement: Each side runs on its own model alone
Each run SHALL create its root offered only its side's model, unless its task is offered every allowed model, so that every agent in the run's tree runs on the side's model.

#### Scenario: A luna side
- **WHEN** a side on `openai/gpt-6-luna` runs the `nested` task
- **THEN** every agent in the run's tree runs on `openai/gpt-6-luna`, and none is offered a model to choose

### Requirement: Each allowed model was admitted by an evaluation
A check that `npm test` runs SHALL fail unless every allowed model but the base names an evaluation in `evals/` whose summary isn't partial, ran every task, has that model on side a and the base on side b on the same build, has at least 30 runs that didn't error for every task on each side, and has no task whose pass-rate verdict is `worse`. It SHALL read only committed files.

#### Scenario: A model added without an evaluation
- **WHEN** a model is added to the allowed list without naming an evaluation
- **THEN** `npm test` fails, naming the model

#### Scenario: A model worse on a task
- **WHEN** a model's evaluation has a task whose verdict is `worse` than the base's
- **THEN** `npm test` fails, naming the model and the task

#### Scenario: An evaluation whose runs errored
- **WHEN** a model's evaluation has a task with fewer than 30 runs that didn't error on either side
- **THEN** `npm test` fails, naming the model and the task
