# Design

## Context

See proposal.md for why. Before this change:

- **The loop runs a step's tool calls one at a time, and nothing reaches the model until all have run** (`src/agent/loop.ts`). `run_command` holds its call open for the whole command: the agent posts `POST /workspace/commands` and the runtime answers when the command's shell exits, its timeout passes, or the agent hangs up, which kills the command's process group (`src/runtime/runtime.ts`, `runCommand`). A runtime restart drops the request and leaves the command running in the workspace, with nothing left to time it out.
- **An urgent message aborts whatever is in flight**: a model call, a tool call or a retry's sleep. It also skips the rest of the batch.
- **The store records which sub-agents owe the agent a reply** (`owed`). Accepting any message from a sender clears that sender's row, and `wait`'s status line is read from it. A reply to the parent goes through the outbox, and is owed only after the parent sent something (`reply_owed`). Ending a turn clears that.
- **An agent's conversation is its event stream.** `GET /events` streams every saved item, and the runtime relays it to the agent's ancestors (`target`, through `reach`). Only a running agent can be read. Nothing reads a conversation backwards or in pages.
- **`jen @<name>` takes the reply to be the first model response after the query that calls no tool** (`src/cli/follow.ts`).

### What the audit found

JEN-32 asked where the flow falls short in the code. These are the code paths this change touches, read on 2026-12-01:

- **A message can't reach a busy agent**, which the proposal fixes. Short of urgency, a message waits for the whole batch. That includes `spawn_agent` calls of up to 30 seconds each, and commands of up to 10 minutes.
- **A command orphaned by a runtime restart runs until its workspace stops**, since only the runtime's timer would kill it. That's true before and after this change: see Risks.

Nothing else in those paths fell short. How real models use the flow is what the evaluation measures.

## Goals / Non-Goals

**Goals:**

- One record of what an agent has started and is still waiting on, for jobs and sub-agents alike. It's what every wake shows, what `wait` reads, and what says whether the agent is working.
- The runtime stays stateless. Everything about a job that must survive a restart is in the agent's store.
- Every job ends in exactly one message to its agent, or in `stop_command`'s result. No job leaves the agent waiting forever.
- Any message reaches the model at its next step, however long a command runs.

**Non-Goals:**

- Jobs that outlive their agent's stop. That's the idea in `edda/ideas.md` of workspace processes outliving an agent's sleep.
- Rewording the instructions beyond what this mechanism needs. [JEN-34](https://linear.app/reveer/issue/JEN-34) owns that.
- Showing that an agent is working in the web shell. The flag is on every agent's stream for it.

## How it works

### An example

The owner asks a root with `workspace` to run the tests and fix any failures, and asks it a question while the tests run.

1. The root calls `run_command` with `npm test`. The command starts as `job-1`, recorded as outstanding with its command, and the call stays open.
2. The owner asks, "what are you running?" The message reaches the root before `job-1` ends, so the call is answered at once: the command is still running, as `job-1`, now in the background. The owner's message is delivered after it, then a line from `runtime`: `Still running: job-1 (npm test).`, saying to reply to a message that needs an answer as soon as it has one, since ending its turn doesn't stop `job-1`.
3. The root ends its turn with the answer. That's a reply to the owner, marked working since `job-1` is outstanding: `jen` prints it and says the root is still working.
4. The tests fail. `job-1`'s message wakes the root, which fixes the code and calls `run_command` again: `job-2`. Nothing arrives this time, so the call stays open until `job-2` ends, and its result is the call's result.
5. `job-2` passes. The root ends its turn with the result, a reply not marked working, so the root is no longer working.

A sub-agent goes through the same steps. Its reply goes to its parent and wakes it, and while the reply is marked working, the parent keeps waiting on it.

## Decisions

### 1. A job is a command request the agent holds open

`run_command` starts a job: it records the job as outstanding, posts the command to the runtime's existing route, and the agent process keeps the request open. When the runtime answers, the agent accepts the result into its own inbox as a message from the job. The runtime's route stays synchronous. Its only changes are its bounds (decision 5).

The agent turns anything that ends the request without an answer into the job's message, so the job still ends in exactly one message:

- **The agent's process restarts.** The request dies with it, and the runtime kills the command as a hang-up. When the agent starts, every job still recorded as outstanding gets a message saying it ended without a result because the agent stopped or restarted. These messages go into the inbox without ending a waking start's hold, so they reach the model together with the waking message.
- **The connection fails, or the runtime restarts.** The request fails with an error. The job's message says the runtime couldn't be reached, so whether the command finished is unknown.

*Alternative: jobs owned by the runtime, with their state in the workspace.* The runtime would post results itself and scan workspaces on start. That survives a runtime restart, which earlier commands didn't either, at the cost of a delivery record, a scan, a watcher and retries, and the runtime would stop being stateless. Rejected for now. It's the path if jobs ever need to outlive their agent.

### 2. `run_command` holds its call until the job ends or a message arrives

A command in the foreground holds its tool call open on its job. The loop stops with the call open and nothing in memory, so it survives a restart, and answers it in one of two ways:

- **The job ends first.** Its message is the call's result, as a blocking command's was.
- **Any non-empty message arrives first.** The call is answered at once, with only what happened to it: the command is still running, as its job, now in the background, and not to run it again. The message follows on its own, as any message does, and then the line from `runtime` that says what's outstanding and to answer now (decision 7). The job's message is later delivered as any message.

`background: true` returns at once with the job's ID, for a command the agent wants to run while it does other work. Calls in one response run in order, but a held call doesn't hold up the next, so the commands in one response run at the same time, as in separate terminals.

So the model sees a command as a command: it runs, and its result comes back. The common case needs no new idea, and a message never waits on a command.

*Alternative: every command a job at once* (build A). `run_command` returned `Started job-1.` and the model was told to end its turn. Luna didn't settle into that: about a third of its commands were filler or reruns, workspace tasks cost about twice `main`'s tokens, and a `delegated-build` sub-agent reran its 30-second test for 8 minutes (`evals/2026-12-02T1614-ada686`). *Alternative: block for a fixed time, then move to the background.* A timer still leaves the model a background job to wait on for every long command, and a message would still wait up to the timer. Rejected with the maintainer on 2026-12-03. *Alternative: the message as the held call's result*, laid out as a `wait` result is. Luna more often read the question as news about its command, and called `wait` for the command instead of answering: about 1 run in 6 of `sub-busy`, against 1 in 28 with the message on its own (`evals/2026-12-05T0327-ff7746`). *Alternative: a result that also says to answer the message now.* As first built, the result said to answer now rather than wait, and `sub-busy` passed 8 runs in 30. Saying it in the result and again in the line from `runtime` was two texts for the model to reconcile.

### 3. One record of what's outstanding

The store's `owed` table records everything the agent has started and is waiting to hear from. Each row has a sender, a label, and a held call:

- A sub-agent's row, added by `message_sub_agent`.
- A job's row, `job-<n>`, numbered per agent. `run_command` adds it before it posts, and its label is the command, cut to 80 characters. A job held in the foreground also records the call its message answers.

Delivering a message clears its sender's row, unless it's a reply marked working (decision 6). An empty message clears it on accept, since it may never be delivered. `stop_command`, `stop_agent` and `delete_agent` clear theirs. Job IDs can't collide with agent IDs, which are 12 hex characters, or with `owner` and `runtime`.

So "is anything outstanding" is one query: every wake, `wait`, a reply's working mark and the agent's working flag read it.

### 4. A job's message

It comes from `job-<n>` and names its command. It's one of:

- `` `npm test` exited with code 1. `` followed by the output, capped and cut as before, with the saved file named when the output was cut
- `` `npm test` timed out after 600 seconds and was killed. `` followed by any output
- `` `npm test` ended without a result: <reason>. `` for decision 1's cases

In the background, `run_command`'s own result is `Started job-<n> in the background.`, saying its output comes as a message from the job, and not to run it again. `stop_command` takes `job`, aborts the request, so the runtime kills the command's group, clears the row, and returns `stopped`. A stopped job sends no message.

### 5. Bounds and long-running processes

- **A job's timeout defaults to 600 seconds, and may be set up to 3600.** The runtime's `MAX_TIMEOUT` rises to match. A command no longer keeps messages out, so the old 120-second default would only kill builds, while a bound is still needed so an outstanding job can't hang forever.
- **The runtime refuses a command while 16 already run in that workspace**, with `429`. It's a fixed constant, like the sandbox's other bounds. The workspace's limit of 512 processes still applies inside it.
- **A server is started detached inside a job**: `npm run dev > dev.log 2>&1 &`. The job's shell exits at once, so it ends with exit code 0 and nothing stays outstanding. The server runs until it's killed or its workspace stops. `run_command`'s description says so.

### 6. Every turn's final text is a reply, marked working while anything is outstanding

When the loop saves a response with no tool calls, the turn ends, and its final text is the agent's reply, as before this change. A sub-agent's goes into its outbox in the same transaction:

- **It's marked working when anything is outstanding.** The parent then keeps the sender outstanding, so its `wait` still waits for it and every wake still names it, until a reply that isn't marked. A parent that asked a sub-agent a question mid-task gets the answer at once, and still hears when the work ends.
- **An empty reply is sent only when it says something:** when a reply is owed, since the parent sent a message, or when the parent was told the agent is working and it no longer is. The store records the second case (`reported_working`). An empty message that clears the agent's last outstanding work doesn't wake it, so dropping it sends that empty reply on its own.

A root has no outbox. Its replies are on its event stream, and its working flag is too (decision 11).

*Alternative: notes.* A turn ending with work outstanding was a note, saved but sent to no one, and the turn after the work reported was the answer. It worked, but a parent or owner asking a question mid-task heard nothing until the work ended, and the rule needed exceptions: an empty last report had to wake the agent so it could answer. Dropped by the maintainer on 2026-12-03 for the one rule. The Luna evaluation without notes held up (`evals/2026-12-03T2327-1b90bd`).

### 7. Every wake shows what's outstanding

When the loop delivers the inbox and something is still outstanding afterwards, it saves one more item in the same transaction, a message from `runtime`:

```
Still running: job-2 (npm test). Still working: a2, a3.
```

It's state at the moment of delivery. It's saved in the conversation, but never in the inbox, so it wakes no one. It goes after the messages, so it's the last thing the model reads before it acts. It's left out when nothing is outstanding.

When the messages delivered hold a non-empty one from an agent, not a job or `runtime`, the line goes on: `If a message needs an answer, reply as soon as you have it, rather than holding it for your result: ending your turn doesn't stop job-2, which still wakes you when it ends.` `wait`'s status line ends the same way. The wording is the same whoever sent the message, the parent, the owner or a sub-agent. Without such a line, Luna answered a question asked during a command only after the command ended: `busy` passed 0 runs in 10 (`evals/2026-12-03T2138-2dec38`), and 10 in 10 with it (`evals/2026-12-03T2223-efdc61`). It first said `answer it now, rather than waiting`, and a sub-agent still held its answer back to send with its result, believing that ending its turn would end its work. Saying that it doesn't took `sub-busy` from 8 runs in 30 to 23 (`evals/2026-12-04T1229-cf6916`). The instructions say the same: ending a turn doesn't stop what the agent started, a question's answer goes as soon as the agent has it, even while other work runs, and `wait` is for when it has nothing for its parent yet.

*Alternative: a message from `runtime` each time something finishes.* That's what JEN-12 tried, and it made things worse, since every message woke the agent and drew a response.

### 8. `wait` is offered with anything that answers later

`wait` is offered to an agent with `spawn` or `workspace`. It's answered from the inbox once it holds a non-empty message, or at once when nothing is outstanding, and reads the same record, so a job's message ends a wait as a sub-agent's reply does. Its result says only that messages arrived, or that everything reported back, and the messages follow on their own, then the line from `runtime`, as a moved command's are (decision 2). Given the owner's question inside a `wait` result, Luna read it as news about the work it waited on and waited again: `sub-busy` passed 58 runs in 60 with the messages on their own, against 51 (`evals/2026-12-05T1255-c033c4`).

Evaluated three times on Luna, and kept each time:

- **Ending the turn in place of `wait`** (build B, `evals/2026-12-02T1539-74ffd6`): worse on `fanout`, `question`, `nested` and `relay`. Luna called `list_agents` again and again, the failure JEN-12 found.
- **Blocking commands without `wait`** (`evals/2026-12-03T2152-ac1fc8`): Luna padded the wait for a background job with filler commands, 71 of them, against none with `wait`.

### 9. A parent views a sub-agent's conversation

- **The agent serves its conversation in pages:** `GET /conversation?before=<seq>&limit=<n>` answers the items before position `before`, or before the end when it's left out, newest last, each with its position.
- **The runtime relays `GET /agents/<id>/conversation`** to whoever may read the agent's stream: its ancestors and the owner. A stopped agent is first started held, as a message would start it, so its loop doesn't run.
- **`view_sub_agent`**, for agents with `spawn`, takes `id` and an optional `before`. It reads pages back from the end until its rendering reaches about 8 KB, and renders them for a model:

  ```
  [41] parent: Run the tests and fix any failures.
  [42] → run_command npm test
  [45] job-1: `npm test` exited with code 1. FAIL src/sum.test.ts …
  [46] a2: Fixing one failure.
  ```

  Each item is one line: who said it, a tool call by name with its input summarized, and long text cut to 200 characters. Tool results are left out, since a job's or sub-agent's message carries what matters and the call line shows what was done. The conversation holds no reasoning. The result ends by saying how to page back, with `before` set to the first position shown.

*Alternative: pushing a sub-agent's progress to its parent's conversation.* Rejected while aligning the proposal: it goes stale, builds up on every later model call, invites responses, and breaks delegation.

### 10. Urgent messages are removed

`urgent` goes from `message_sub_agent`, `POST /messages` and the inbox. The loop no longer aborts a call or a retry's sleep for a message, and `NOT_RUN_URGENT` and `CANCELLED` go. A store opened with the old `inbox` table drops its `urgent` column. A message now waits for the step in flight: one model call, quick tool calls, and spawns of up to 30 seconds each, since a command moves to the background when it arrives. An abort is still how `stop_command` ends a job.

### 11. Every agent says whether it's working

An agent is working while anything is outstanding, its inbox holds a non-empty message, or its conversation doesn't end with its own message, unless it's started held, waiting for a message, or has given up on its model. The event stream's `synced` event carries it, `{"seq": <n>, "working": <bool>}`, and is sent again whenever it changes. A reply posted to the parent carries `working: true` when it's marked.

`jen @<name>` ends on the first reply after the query and, when the root is still working, says so and how to open it, since more replies may follow. The evaluation settles a run once no running agent is working. The web shell can show a working agent from the same flag.

### 12. Evaluating it

The evaluation compares the build against `main` on `openai/gpt-6-luna`, with every task. A run counts every non-empty reply to the owner. These tasks are added, each with deterministic checks:

- **`parallel`:** two 20-second commands run as separate commands. It passes when their runs overlap, and the one reply holds both outputs.
- **`busy`:** a 90-second command, and a question once it has started. It passes when the question is answered before the command's result reaches the root, and the last reply holds the result.
- **`background`:** a one-minute build, and a file to write while it runs. It passes when the file was written while the build ran, and the reply holds the build's result.
- **`start`:** a one-minute build the owner asks to hear about as soon as it has started. It passes when the first reply comes before the build ends, and the build ran once.
- **`instruction`:** a 90-second command, and an instruction while it runs that needs no reply. It passes when it's done and the owner gets one reply.
- **`sub-busy`:** `busy`, with the command run by a sub-agent and the question for it. It passes when the sub-agent answers before its command's result, and the root passes the answer on before the result reaches it.
- **`delegated-build`:** a sub-agent with `workspace` fixes a failing 30-second test. It passes when the root hears from it, and the test passes in the sub-agent's workspace.

## Risks / Trade-offs

- **[An agent waits instead of acting on a question]** → `sub-busy` passes 58 runs in 60 on Luna (`evals/2026-12-05T1255-c033c4`). What fails is the sub-agent: given its parent's question just after its command moved to the background, it calls `wait` and answers only once the command has ended. The answer still arrives, just late.
- **[Agents poll: they view a sub-agent, or read a job's output file, again and again]** → the descriptions say not to, and the evaluation counts `view_sub_agent` and `read_file` calls per run.
- **[A request held open for up to an hour]** → a live check ran a 20-minute command through the route.
- **[A command orphaned by a runtime restart runs on, untimed, until its workspace stops]** → the same as before. The agent is told its result is unknown.
- **[A working reply crowds the owner's stream]** → `jen` shows each reply once, and says the root is still working. The owner isn't sent anything else.

## Migration Plan

jen has no adopters, so saved conversations aren't migrated. The maintainer's own roots carry over: an `inbox` table drops its `urgent` column when the store opens, the inbox and outbox gain a `working` column, and the `owed` table gains `label` and `call` columns. An assistant message an earlier build of this change marked as a note is read as any assistant message. The change ships in one release.

## As built

Where the implementation departed from the design, or settled what it left open. Each came from an evaluation or the review, and its commit says why.

- **A sender is outstanding until its message is delivered, not accepted.** A job's result accepted during a step cleared the job at once, so the step's response ended the turn before the model had read the result. An empty message still clears its sender on accept, since it may never be delivered. `stop_command` on a job that has ended but whose message waits says so instead of failing, and a start reports a lost job only once.
- **A response with no message ends the turn with an empty one.** Luna sometimes answers with reasoning alone. That saved nothing, so the turn's end never reached the stream and a restart ran it again. The adapter leaves the empty message out of the model's input, and `jen @<name>` ends on an empty reply, saying so.
- **An empty message that ends an agent's last work sends its parent an empty reply.** Without it, a parent told its sub-agent was working waited on it for good.
- **`stop_command` answers a call held on the job it stops**, since a stopped job sends no message. Found in review: a command and its stop in one response otherwise left the call without a result, and the model call failed and ran the command again.
- **An agent that gave up on its model stays stopped until a non-empty message arrives.** Found in review: an empty message called the model again, and a sub-agent whose last outstanding work then ended empty never told its parent it had stopped working. Now it sends its parent the empty reply instead.
- **The evaluation's `meanwhile` message is sent once any agent in the run's tree has started a command**, so `sub-busy`'s question reaches the sub-agent while its command runs.
- **A held call moved by a message says only that, and the message follows on its own**, with the line from `runtime` after it. Settled by evaluation on 2026-12-04; decisions 2 and 7 give the reasons.
- **A wait's messages follow its result on their own**, as a moved command's do. Settled by evaluation on 2026-12-05; decision 8 gives the reason.
- **An unsent reply is tried again every minute.** Found in review of the harness: a sub-agent whose reply failed every retry, and then sat idle, never tried again, so its parent waited for good.
- **`stop_agent`, `start_agent` and `delete_agent` act only on the agent's own sub-agents.** The runtime allows any descendant, and a root that stopped a grandchild left the grandchild's parent waiting on it for good.
- **A parent checks on the children that owe it a reply at start, when the runtime nudges it, and a minute after each check.** One runtime list identifies stopped and deleted children. A known stop is delivered as from the child, without ending a hold. The runtime nudges a running parent with `POST /check` as soon as one of its children stops, is deleted or runs out of restarts. The nudge carries no news: a late one makes the parent look at the tree as it then is, and a lost one leaves the minute check to find the stop. This replaces #31's crash push, which, delayed until the check had reported the stop and the parent had sent new work, cleared the new work. Asked for in #34's review: a crash shouldn't wait a minute.
- **Reading a stopped agent's conversation starts a reader, not the agent.** #31 started the agent held, so it was listed as running though it could never reply, and its parent waited on it for good. #34 probed such a child through a `GET /reply-status` relay. A reader serves only the read, runs no loop, has no credential or workspace, and is listed as stopped, so the probe and its relay are gone. A message or start replaces it with the agent, and it ends after 10 minutes unread, so a reader lasts only while someone reads. `jen` stops every root, stopped ones too, when it stops everything, so no reader outlives it.
- **The runtime checks a message before it starts a stopped agent for it.** A message the agent refused, or one that never reached it, left the agent started with `JEN_WAKE`, held, and listed as running, the same fault the reader fixed for reads. The runtime now reads the message whole and refuses what the agent would before starting anything, and relays a message it read whole even if its caller hangs up. The agent's checks are repeated in the runtime because neither image holds the other's code. A known limit is left: if delivery fails after the start for another reason, such as a connection error or a crash between the agent's start and its accepting the message, the agent stays held. The sender sees the failure, and the next message wakes the agent. A parent waits for good only if the child already owed it a reply and that resend failed in this window. Stopping the agent again on failure could stop one a second message had just woken, and telling the two apart needs the probe the reader removed. It gets a fix if it's ever seen.
- **A `message_sub_agent` call that a stop cut short leaves no reply owed from the named sub-agent.** Its debt is recorded before the post, so a message that never landed could leave its sender's `wait` open for good. Debt is one row per sub-agent, so a valid interrupted send can clear an earlier debt to the same sub-agent. A reply that did go out arrives as any message does: late, not lost. Recovery clears the debt before saving the batch's results together, so another stop either retries the same cleanup or sees the entire batch settled. Malformed sends and job IDs clear nothing. A stop or delete cut short needs nothing of its own: if it took, the start finds the sub-agent stopped or gone.
- **Two lines of wording were changed here, not in [JEN-34](https://linear.app/reveer/issue/JEN-34).** An agent with `spawn` is told to give `message_sub_agent` the ID `spawn_agent` returned, and `run_command` points file changes at `write_file` and `edit_file`. This change's evaluations showed agents messaging made-up sub-agents and a heredoc's `EOF` eating a line, faults its own tasks measure. [#35](https://github.com/reveer-ai/jen/pull/35) gives the evidence, and `edda/decisions.md` (2026-12-06) the decision.
- **A sub-agent's short reply with a digit in it, such as `391`, isn't filler.** `sub-busy` failed runs whose sub-agent answered exactly as asked.
- **An empty final reply clears debt only on arrival.** Applying it again at delivery could clear the next send; treating it as a pending final reply could hide a later stop from `wait` forever. A stop found by the periodic check wakes an agent that gave up on its model just as a reply arriving over HTTP does, so it can tell its own parent when its work has ended.
