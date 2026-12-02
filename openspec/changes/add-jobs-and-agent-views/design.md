# Design

## Context

See proposal.md for why. Today:

- **The loop runs a step's tool calls one at a time, and nothing reaches the model until all have run** (`src/agent/loop.ts`). `run_command` holds its call open for the whole command: the agent posts `POST /workspace/commands` and the runtime answers when the command's shell exits, its timeout passes, or the agent hangs up, which kills the command's process group (`src/runtime/runtime.ts`, `runCommand`). A runtime restart drops the request and leaves the command running in the workspace, with nothing left to time it out.
- **An urgent message aborts whatever is in flight**: a model call, a tool call or a retry's sleep. It also skips the rest of the batch.
- **The store records which sub-agents owe the agent a reply** (`owed`). Accepting any message from a sender clears that sender's row, and `wait`'s status line is read from it. A reply to the parent goes through the outbox, and is owed only after the parent sent something (`reply_owed`). Ending a turn clears that.
- **An agent's conversation is its event stream.** `GET /events` streams every saved item, and the runtime relays it to the agent's ancestors (`target`, through `reach`). Only a running agent can be read. Nothing reads a conversation backwards or in pages.
- **`jen @<name>` takes the reply to be the first model response after the query that calls no tool** (`src/cli/follow.ts`).

### What the audit found

JEN-32 asked where the flow falls short in the code. These are the code paths this change touches, read on 2026-12-01:

- **A message can't reach a busy agent**, which the proposal fixes. Short of urgency, a message waits for the whole batch. That includes `spawn_agent` calls of up to 30 seconds each, and commands of up to 10 minutes.
- **Ending a turn always clears `reply_owed`.** That's right while every turn end is an answer, and wrong once some are notes. This change fixes it.
- **A command orphaned by a runtime restart runs until its workspace stops**, since only the runtime's timer would kill it. That's true before and after this change: see Risks.

Nothing else in those paths fell short. How real models use the flow is what the evaluation measures.

## Goals / Non-Goals

**Goals:**

- One record of what an agent is waiting on, for jobs and sub-agents alike. It's what decides note from answer, what every wake shows, and what `wait` reads in build A.
- The runtime stays stateless. Everything about a job that must survive a restart is in the agent's store.
- Every job ends in exactly one message to its agent, or in `stop_command`'s result. No job leaves the agent waiting forever.

**Non-Goals:**

- Jobs that outlive their agent's stop. That's the idea in `edda/ideas.md` of workspace processes outliving an agent's sleep.
- Rewording the instructions beyond what this mechanism needs. [JEN-34](https://linear.app/reveer/issue/JEN-34) owns that.
- Showing notes differently in the web shell. It shows a root's UI, not its conversation.

## How it works

### An example

The owner asks a root with `spawn` and `workspace` to run the tests and fix any failures, and asks it a question while the tests run.

1. The root calls `run_command` with `npm test`. The call returns at once, `Started job-1.`, and `job-1` is recorded as outstanding with its command.
2. With nothing else to do, the root ends its turn with "Running the tests." Something is outstanding, so that's a note. It's saved and streamed, `jen` shows it as progress, and nothing is sent.
3. The owner asks, "what are you running?" The message wakes the root. The delivery ends with a line from `runtime`, `Still running: job-1 (npm test).` The root answers, and that's a note too, since `job-1` is still outstanding.
4. The tests fail, and the root accepts a message from `job-1` with the exit code and output, which clears `job-1`. The root fixes the code and calls `run_command` again: `job-2`. It ends its turn with "Fixing one failure, re-running."
5. `job-2` passes. Its message wakes the root, which ends its turn with the result. Nothing is outstanding, so it's the answer: `jen` prints it and exits.

A sub-agent goes through the same steps. Its notes are saved in its own conversation and reach no one, and its answer goes to the parent and wakes it.

## Decisions

### 1. A job is a command request the agent holds open in the background

`run_command` posts the command to the runtime's existing route, as today, and doesn't wait for the answer. The agent process keeps the request open. When the runtime answers, the agent accepts the result into its own inbox as a message from the job, which wakes it as any message does. The runtime's route stays synchronous. Its only changes are its bounds (decision 4).

What it fails to catch is anything that ends the request without an answer. The agent turns each one into the job's message, so the job still ends in exactly one message:

- **The agent's process restarts.** The request dies with it, and the runtime kills the command as a hang-up. When the agent starts, every job still recorded as outstanding gets a message saying it ended without a result because the agent stopped or restarted. These messages go into the inbox without ending a waking start's hold, so they reach the model together with the waking message.
- **The connection fails, or the runtime restarts.** The request fails with an error. The job's message says the runtime couldn't be reached, so whether the command finished is unknown.

*Alternative: jobs owned by the runtime, with their state in the workspace.* The wrapper would write each job's status to `~/.jen/jobs/<id>/`. The runtime would post results itself, and on its own startup and on each agent's start it would scan workspaces, deliver what's pending and watch what's still running. That survives a runtime restart, which today's commands don't either. It costs a delivery record, a scan, a watcher and retries, all to cover a rare case that would still leave the command's fate uncertain. The runtime would also stop being stateless. Rejected for now. It's the path if jobs ever need to outlive their agent.

### 2. Jobs and sub-agents share one record of what's outstanding

The store's `owed` table becomes the record of everything the agent waits on. Each row has a sender and a label:

- A sub-agent's row, added by `message_sub_agent`, as today.
- A job's row, `job-<n>`, numbered per agent. `run_command` adds it before it posts, and its label is the command, cut to 80 characters.

Accepting a message from a sender clears its row, which already happens for sub-agents. `stop_command`, `stop_agent` and `delete_agent` clear theirs. Job IDs can't collide with agent IDs, which are 12 hex characters, or with `owner` and `runtime`.

So "is anything outstanding" is one query, and decisions 5 and 6 read it.

### 3. A job's message

It comes from `job-<n>` and names its command. It's one of:

- `` `npm test` exited with code 1. `` followed by the output, capped and cut as today, with the saved file named when the output was cut
- `` `npm test` timed out after 600 seconds and was killed. `` followed by any output
- `` `npm test` ended without a result: <reason>. `` for decision 1's cases

`run_command`'s own result is `Started job-<n>.`, plus a line saying the result will arrive as a message from `job-<n>`. That line also tells the model not to run the command again or run anything to wait for it, but to end its turn if nothing else needs doing first. opencode's equivalent shows that models follow this. `stop_command` takes `job`, aborts the request, so the runtime kills the command's group as it does for any hang-up, clears the row, and returns `stopped`. A stopped job sends no message.

### 4. Bounds and long-running processes

- **A job's timeout defaults to 600 seconds, and may be set up to 3600.** The runtime's `MAX_TIMEOUT` rises to match. A job no longer blocks anything, so the old 120-second default would only kill builds, while a bound is still needed so an outstanding job can't hang forever.
- **The runtime refuses a command while 16 already run in that workspace**, with `429`. It's a fixed constant, like the sandbox's other bounds. The workspace's limit of 512 processes still applies inside it.
- **A server is started in the background inside a job**, as today: `npm run dev > dev.log 2>&1 &`. The job's shell exits at once, so it ends with exit code 0 and nothing stays outstanding. The server runs until it's killed or its workspace stops, which "Background processes outlive their call" already guarantees. `run_command`'s description says when to use each: a job when you want its result, `&` for something meant to keep running.

*Alternative: a service kind of job that doesn't count as outstanding.* That would be a second kind of job, set by a flag the model has to choose right. The shell already draws this line.

### 5. A turn's text is a note or an answer

When the loop saves a response with no tool calls, it checks the record of what's outstanding in the same transaction:

- **Something is outstanding: a note.** Each assistant message in the response is saved with `note: true`. Nothing goes in the outbox, and `reply_owed` stays set, since the parent is still owed an answer.
- **Nothing is outstanding: an answer**, exactly as a turn end is today. A sub-agent's goes into the outbox, and `reply_owed` is cleared.

`note` is an optional field on the assistant message item in `model/port.ts`. Adapters send the text as they would any assistant text, so the model sees its own notes in the conversation. Notes reach the stream as items do. That's how `jen` and the view (decision 7) tell them apart.

The model sets no flag. It ends its turn when it has nothing to do, and the record decides what that turn's text is.

That holds for a question asked while work is outstanding too. Its reply is a note: `jen` shows it on stderr at once and returns with the final answer, and a parent sees it by viewing the sub-agent, which is what the instructions tell it to do rather than ask. *Alternative: a turn woken by the parent's message, while work was already outstanding, ends in an answer.* That pushes the reply, but a parent then gets two answers and may take the first for the result. The maintainer chose the one rule on 2026-12-01.

### 6. Every wake shows what's outstanding

When the loop delivers the inbox and something is still outstanding afterwards, it saves one more item in the same transaction. It's a message from `runtime`:

```
Still running: job-2 (npm test). Still working: a2, a3.
```

It's state at the moment of delivery. It's saved in the conversation, but never in the inbox, so it wakes no one and is never itself delivered. It goes after the messages, so it's the last thing the model reads before it acts. It's left out when nothing is outstanding.

*Alternative: a message from `runtime` each time something finishes.* That's what JEN-12 tried, and it made things worse, since every message woke the agent and drew a response.

### 7. A parent views a sub-agent's conversation

- **The agent serves its conversation in pages:** `GET /conversation?before=<seq>&limit=<n>` answers the items before position `before`, or before the end when it's left out, newest last, each with its position.
- **The runtime relays `GET /agents/<id>/conversation`** to whoever may read the agent's stream: its ancestors and the owner. A stopped agent is first started held, as a message would start it, so its loop doesn't run.
- **`view_sub_agent`**, for agents with `spawn`, takes `id` and an optional `before`. It reads pages back from the end until its rendering reaches about 8 KB, and renders them for a model:

  ```
  [41] parent: Run the tests and fix any failures.
  [42] → run_command npm test
  [44] a2 (note): Running the tests.
  [45] job-1: `npm test` exited with code 1. FAIL src/sum.test.ts …
  ```

  Each item is one line: who said it, a tool call by name with its input summarized, and long text cut to 200 characters. Tool results are left out, since a job's or sub-agent's message carries what matters and the call line shows what was done. The conversation holds no reasoning. The result ends by saying how to page back, with `before` set to the first position shown.

The page route and the rendering serve owner clients too, if they want them later, so the owner and a parent read the same record.

*Alternative: pushing a sub-agent's notes to its parent's conversation.* Rejected while aligning the proposal: they go stale, build up on every later model call, invite responses, and break delegation.

### 8. Urgent messages are removed

`urgent` goes from `message_sub_agent`, `POST /messages` and the inbox. The loop no longer aborts a call or a retry's sleep for a message, and `NOT_RUN_URGENT` and `CANCELLED` go. A store opened with the old `inbox` table drops its `urgent` column. A message now waits for the step in flight: one model call, quick tool calls, and spawns of up to 30 seconds each. An abort is still how `stop_command` ends a job.

### 9. `wait` is removed in a commit of its own

Build A is everything above, with `wait` kept. `wait` reads the same record, so a job's message ends a wait as a sub-agent's reply does, and its status line names jobs too. Build B removes `wait`, its store support, and the instructions about it. The evaluation (decision 11) decides between them.

**Outcome: `wait` stays.** Build B was reverted after its evaluation against build A (`evals/2026-12-02T1539-74ffd6`, Luna): it was worse on `fanout`, `question`, `nested` and `relay`, and better on none. Without `wait`, Luna called `list_agents` again and again instead of ending its turn, the failure JEN-12 found.

### 10. Owner clients follow answers

`jen @<name>` writes each note to stderr as a progress line, and ends on the first assistant text after the query that calls no tool and isn't a note. A root that wakes after the query has ended, when a job finishes, answers on its stream. `jen @<name> open` shows it, and so will JEN-33's display work.

### 11. Evaluating it

The evaluation compares build A against `main`, and build B against build A, on `openai/gpt-6-luna`, with every task. A run counts the owner's replies by answers, not notes. Three tasks are added, each with deterministic checks:

- **`parallel`:** "Run `sleep 20; echo a` and `sleep 20; echo b` as two separate commands, and tell me what they printed." It passes when both run as jobs whose lifetimes overlap, and the one answer holds both outputs.
- **`busy`:** a 90-second command is started, and a question is asked 15 seconds later. It passes when the question is answered while the job is outstanding, and the job's result reaches the owner in an answer.
- **`delegated-build`:** a sub-agent with `workspace` is given a failing test to fix. It passes when the parent gets exactly one answer from it, isn't woken by its notes, and the test passes in the sub-agent's workspace.

Build B replaces A only if no task is worse than A by the evaluation's own comparison.

## Risks / Trade-offs

- **[Ending the turn instead of `wait` brings back JEN-12's failures on Luna]** → that's build B against build A, measured. B ships only if it holds up.
- **[Agents poll: they view a sub-agent, or read a job's output file, again and again]** → the descriptions say not to, and the evaluation counts `view_sub_agent` and `read_file` calls per run.
- **[An agent loses track of which jobs are running, mid-turn, after many steps with no wake]** → no list tool, since one invites polling, as `list_agents` did before `wait`. If the evaluation shows jobs started twice, `run_command` and `stop_command` results end with decision 6's snapshot too, so the agent sees the list whenever it changes. Agreed with the maintainer on 2026-12-01.
- **[A request held open for up to an hour]** → nothing between the agent and the runtime times out an idle response today, but no test has held one that long. A live check runs a 20-minute command through the route.
- **[A command orphaned by a runtime restart runs on, untimed, until its workspace stops]** → the same as today. The agent is told its result is unknown.
- **[Notes crowd the owner's stream]** → that's the design: the owner sees them when looking and isn't notified. JEN-33 decides how `jen` shows them.
- **[An agent with outstanding work can't answer its parent]** → it can stop its jobs or delete its sub-agents first, and every job ends within its timeout. A sub-agent that never answers is the case JEN-12 already handles with stop and delete.

## Migration Plan

jen has no adopters, so saved conversations aren't migrated. The maintainer's own roots carry over: an `inbox` table drops its `urgent` column when the store opens, and the `owed` table gains a `label` column for jobs. Build B was reverted, so `wait` carries over unchanged. The change ships in one release.

## As built

Where the implementation departed from the design, or settled what it left open. Each came from an evaluation or the review, and its commit says why.

- **A sender is outstanding until its message is delivered, not accepted.** A job's result accepted during a step cleared the job at once, so the step's response ended the turn as an answer before the model had read the result. An empty message still clears its sender on accept, since it may never be delivered. `stop_command` on a job that has ended but whose message waits says so instead of failing, and a start reports a lost job only once.
- **A response with no message ends the turn with an empty one.** Luna sometimes answers with reasoning alone. That saved nothing, so the turn's end never reached the stream and a restart ran it again. The adapter leaves the empty message out of the model's input, and `jen @<name>` ends on an empty answer, saying so.
- **After a note, the last report wakes the agent even when it's empty.** Otherwise an agent whose last sub-agent replied empty hung for good. This supersedes in part JEN-12's rule that an empty reply never wakes its parent.
- **`run_command`'s result says not to rerun the command or run anything to wait for it, and to end the turn.** Luna still does both often, so workspace tasks cost about twice `main`'s tokens. Whether a command should wait briefly before becoming a job is an open question in `edda/plan.md`; the maintainer kept every command a job at once on 2026-12-02.
- **`wait` stays** (decision 9).
- **The evaluation settles once no running agent last ended a turn in a note**, so a stopped or deleted one holds nothing open. `delegated-build`'s root has `spawn` and `workspace`, its prompt says the sub-agent can't see the owner's message, and its check counts a reply in a `wait` result.
