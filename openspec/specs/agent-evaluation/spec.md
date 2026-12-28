# agent-evaluation Specification

## Purpose
Measures how well jen's agents behave on a real model, as rates per task, and compares two builds or two models side by side, keeping every result in the repo.

## Requirements

### Requirement: One command runs an evaluation
`npm run eval` SHALL run an evaluation: the chosen tasks (default every task), the chosen number of runs per task and side (default 10), on the chosen model (default `JEN_LIVE_MODEL`), against the working tree or a given git ref. It SHALL read `JEN_LIVE_API_KEY`, `JEN_LIVE_MODEL` and `JEN_LIVE_BASE_URL` from the environment or a `.env` at the repo root, and SHALL exit non-zero, starting nothing, when the key or the model is missing.

#### Scenario: One task, a few runs
- **WHEN** `npm run eval -- --tasks direct --runs 2` runs with credentials set
- **THEN** it runs the `direct` task twice against the working tree and reports its rate

#### Scenario: No key
- **WHEN** it runs without `JEN_LIVE_API_KEY`
- **THEN** it exits non-zero naming the variable, and starts no runtime and builds no image

### Requirement: An evaluation never fails on agents' behavior
An evaluation SHALL report each run as passed, failed or errored, and SHALL exit zero once every run has ended, whatever the rates. It SHALL exit non-zero only when it can't carry out the evaluation, such as a build that fails or a runtime that won't start. No test that `npm test` or `npm run test:live` runs SHALL hold agents to a task.

#### Scenario: A faulty run
- **WHEN** a run's root publishes a UI nobody asked for
- **THEN** the run is reported failed with a `publish_ui` fault, and the evaluation still exits zero

### Requirement: A side has images and a runtime of its own
Each side's build SHALL be built from its own source, the working tree or a checkout of the ref, into image tags unique to the evaluation, and run by a runtime under a name unique to the evaluation. An evaluation SHALL neither use nor change the tags `jen-agent`, `jen-runtime` and `jen-workspace`, nor any runtime, container, volume or network it didn't start.

#### Scenario: A comparison against main
- **WHEN** an evaluation compares the working tree with `main`
- **THEN** each side's agents run on images built from that side's source, and the user's `jen-agent` image is the same before and after

### Requirement: A build is identified by its contents
A side's build SHALL be identified by the git tree of its source: for a ref, the ref's tree; for the working tree, the tree its tracked and untracked files would make, honoring `.gitignore`. The summary SHALL record that tree, the commit it sits on, and whether the working tree differed from that commit.

#### Scenario: Uncommitted work, then committed
- **WHEN** the working tree is evaluated with uncommitted changes, and later the same contents are committed and that commit is evaluated
- **THEN** both evaluations record the same tree, the first marked dirty

### Requirement: Two sides run at the same time on the same tasks
An evaluation SHALL have one side, or two given a second ref, a second model, or both. Both sides SHALL run the same tasks and checks, taken from the working tree, and their runs SHALL be interleaved, alternating sides, so both sides' runs span the same period. No evaluation SHALL reuse a result from an earlier one.

#### Scenario: Two models on one build
- **WHEN** an evaluation runs with `--against-model` naming a second model
- **THEN** both sides run the working tree's build, one on each model, and their runs alternate

### Requirement: A run settles as the behavior check's did
A run SHALL get a root of its own, with its task's grant (`spawn` unless set), and SHALL settle after 30 seconds with no new event on any of its tree's streams, once no running agent in its tree is working, as its stream's last `synced` event says. An agent whose `synced` events don't say SHALL count as working while it has a tool call with no result. A stopped or deleted agent SHALL hold nothing open. A run that doesn't settle within its task's time limit, 6 minutes unless the task sets one, SHALL fail with a `settle` fault.

#### Scenario: A run that never goes quiet
- **WHEN** a run's agents keep producing events past its task's time limit
- **THEN** the run fails with a `settle` fault

#### Scenario: A long job
- **WHEN** a root replies while its job runs 90 seconds with no event, and its stream says it's working
- **THEN** the run doesn't settle until the job has reported, the root has replied again, and its stream says it isn't working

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

### Requirement: A harness failure is an error, not a fault
A run the harness can't carry out, such as an API call to the runtime that is refused or a Docker command that fails, SHALL be reported errored with the reason. An errored run SHALL count toward neither the passes nor the runs of a rate, and the report SHALL list it.

#### Scenario: The runtime refuses a spawn
- **WHEN** the runtime answers a run's root spawn with an error
- **THEN** that run is errored with the runtime's error, and the task's rate leaves it out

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

### Requirement: The harder tasks have deterministic checks
`project` SHALL be judged by tests the agent never sees, run against the module it wrote. `recover` SHALL be judged by the file its script writes only on success. `relay` SHALL require a root, a lead and a writer, and exactly two owner replies: a request for the name and start date passed up from the writer through the lead, then the note with the facts the owner gave. The facts SHALL reach the writer through the lead and the draft SHALL come back through both levels. The check SHALL look for the facts and at least two sentence breaks in the draft.

#### Scenario: A relay that never asks
- **WHEN** a `relay` run's agents make up the fact rather than ask the owner
- **THEN** the run fails with a `replies` fault, since the owner got one reply

#### Scenario: A lead anticipates the writer's request
- **WHEN** the lead asks the root for details before hearing the writer's request, then the owner gets a correct note
- **THEN** the run fails the handoff check

### Requirement: A prompt can be a task
An evaluation given `--prompt` SHALL run that text as a one-step task named `prompt-` and 8 hex characters of its text's hash, with the grant `--grant` names (default `spawn`). It SHALL be judged by the shared faults, except that any number of owner replies of one or more passes.

#### Scenario: A prompt with a workspace
- **WHEN** `npm run eval -- --prompt "List your workspace's files." --grant workspace` runs
- **THEN** each run's root has `workspace`, and a run with one reply and no other fault passes

### Requirement: Each run reports its metrics
Each run SHALL report its duration, from its first message to its tree's last event, its agents, its tool calls by name, and the model calls and tokens of every agent in its tree, read from the runtime's usage. A side whose runtime has no usage route SHALL report no tokens, and its runs SHALL not be errored for it.

#### Scenario: A deleted sub-agent's calls
- **WHEN** a root deletes a sub-agent before its run settles
- **THEN** the run's model calls and tokens include that sub-agent's

### Requirement: The report gives each task's rate
For each task and side, the report SHALL give passes out of runs with a 95% Wilson interval, faults by kind, errored runs, and median duration, model calls and tokens per run.

#### Scenario: One side
- **WHEN** an evaluation of one side ends with 9 of 10 `direct` runs passed
- **THEN** the report gives `direct` 9/10 with its interval, its fault kinds and its medians

### Requirement: A comparison says only what the runs support
With two sides, each task's pass rate SHALL be called better or worse only at p < 0.05 by a two-sided Fisher's exact test, and otherwise unclear, with an estimate of the runs per side that would settle an observed difference. Duration and tokens SHALL be called faster, slower, more or fewer only at p < 0.05 by a Mann–Whitney U test. The report SHALL say how many tasks chance alone would flag.

#### Scenario: Too few runs
- **WHEN** one side passes 2 of 3 runs and the other 3 of 3
- **THEN** the verdict is unclear, with an estimate of how many runs per side would settle it

#### Scenario: A clear drop
- **WHEN** one side passes 48 of 50 runs and the other 30 of 50
- **THEN** the second side is reported worse on that task

### Requirement: Every result is kept in `evals/`
Each evaluation SHALL write a folder under `evals/` named for its UTC start time and its ID, holding `summary.json`, with the command line, whether it ran every task, both sides' builds and models, each task's name and hash, the results and the verdicts, and `runs.jsonl`, with one line per run holding its outcome, faults, metrics and full transcript. Each run SHALL be appended when it ends. `evals/` SHALL not be git-ignored.

#### Scenario: An interrupted evaluation
- **WHEN** an evaluation is interrupted after some runs have ended
- **THEN** `runs.jsonl` holds those runs, and `summary.json` is written marked partial

#### Scenario: Some tasks
- **WHEN** an evaluation runs with `--tasks direct`
- **THEN** its summary records that it didn't run every task

### Requirement: The report is printed from the results
`npm run eval -- report <evaluation>` SHALL print an evaluation's report as Markdown from its `summary.json`, and an evaluation SHALL print the same report when it ends.

#### Scenario: A report for a pull request
- **WHEN** `npm run eval -- report evals/<folder>` runs
- **THEN** it prints the report as Markdown tables, and starts nothing

### Requirement: An evaluation removes everything it started
When an evaluation ends, including on an interrupt, it SHALL remove every container, volume and network its runtimes started, the runtimes themselves, its image tags, and any temporary checkout of a ref.

#### Scenario: Interrupted with Ctrl-C
- **WHEN** an evaluation gets `SIGINT` while runs are in flight
- **THEN** once it exits, no container, volume, network or image tag carrying its name or ID is left

### Requirement: Saved runs can be replayed
`docs/interactions.html` SHALL open a `runs.jsonl` the user picks, from disk, with no server, and replay any of its runs, chosen by side, task and outcome, showing a failed run's faults. `npm run eval -- record <evaluation>` SHALL write the page's committed recording with, for each task, its first passed run, or else its first failed run.

#### Scenario: A task with no passing run
- **WHEN** `record` runs on an evaluation where every `relay` run failed
- **THEN** the recording holds a failed `relay` run, and the page shows its faults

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

#### Scenario: A ticket in a worker's first message
- **WHEN** the root starts West once East has issued its ticket, and gives that ticket in West's first message
- **THEN** the handoff counts just as one in a later message, and West must still file it and report afterwards
