## MODIFIED Requirements

### Requirement: The agent works while it has work
The agent SHALL run its loop one step at a time while it has work, and stop when it has none. It has work when its most recent model response holds a tool call with no saved result, other than a `wait` or a held command the loop can't answer yet; when its inbox holds a non-empty message; or when its conversation doesn't end with an assistant message. Whether it has work SHALL be read from its store alone.

#### Scenario: Turn ends when the inbox is empty
- **WHEN** the model answers without calling a tool and the inbox is empty
- **THEN** the loop stops after that model call

#### Scenario: Turn continues for a waiting message
- **WHEN** the model answers without calling a tool while a message waits in the inbox
- **THEN** the message is delivered and the model is called again

#### Scenario: Idle agent gets a message
- **WHEN** the loop isn't running and a message is accepted
- **THEN** the loop starts and the message reaches the model

#### Scenario: An open wait isn't work
- **WHEN** the conversation's last item is a `wait` call with no result, a sub-agent or job is outstanding, and the inbox is empty
- **THEN** the loop stops without calling the model

#### Scenario: A held command isn't work
- **WHEN** the model calls `run_command` with `sleep 30` in the foreground, and the inbox is empty
- **THEN** the loop stops with the call open, and the job's message starts it again

### Requirement: A step settles calls, delivers messages, then calls the model
Each step SHALL first settle the outstanding tool calls of the most recent model response, running them in order and saving each result before the next call starts, except that a command held in the foreground SHALL NOT hold up the calls after it; then answer each held call it can; then move every inbox message into the conversation in arrival order, in one transaction, when one of them isn't empty; then call the model with the whole conversation and save its response as soon as it returns.

#### Scenario: Plain message between two tool calls
- **WHEN** the model's response holds tool calls A and B, and a plain message arrives while A runs
- **THEN** A and B both run, and the next model call is sent A's result, B's result, then the message

#### Scenario: Message never splits a call from its result
- **WHEN** a message arrives while a tool call runs
- **THEN** in the saved conversation the call's result directly follows the response that made the call, and the message comes after every result of that response

#### Scenario: Two commands in one response
- **WHEN** the model's response holds two `run_command` calls in the foreground
- **THEN** both commands run at the same time, and the model is called once both have answered

### Requirement: An agent that gives up tells its parent
When an agent stops its loop after its model kept failing, an agent with a parent agent SHALL put `My model is failing, so I've stopped working. Error: <error>. Message me to try again.` in its outbox, marked working when a job or sub-agent it started is outstanding, since that one's reply, empty or not, ends the agent's work or starts it again. A root SHALL instead show that notice on its own event stream.

#### Scenario: Sub-agent gives up
- **WHEN** a sub-agent's model fails on every retry
- **THEN** its parent receives the notice as a message from the sub-agent's ID, holding the provider's error

#### Scenario: An empty message after giving up
- **WHEN** a sub-agent gave up while `a2` was outstanding, so its notice was marked working, and `a2` then sends an empty message
- **THEN** its model isn't called, and its parent receives a message with empty text, not marked working

#### Scenario: Gives up with a job running
- **WHEN** a sub-agent's model fails on every retry while `job-1` runs
- **THEN** its parent receives the notice marked working

### Requirement: A turn's final text is the agent's reply to its parent
When the agent saves a model response with no tool calls, the turn ends, and its reply SHALL be the response's assistant text, joined and trimmed. An agent with a parent agent SHALL put the reply in its outbox in the same transaction that saves the response, marked working when anything is outstanding. An empty reply SHALL be sent only when a reply is owed, or when the last reply the parent got was marked working and nothing is outstanding now. A root SHALL have no outbox: its reply is the saved assistant message on its event stream.

#### Scenario: A sub-agent replies
- **WHEN** a sub-agent given a task by its parent ends its turn with the text "Herons wait in reeds" and nothing outstanding
- **THEN** its parent receives the message "Herons wait in reeds" from the sub-agent, not marked working

#### Scenario: A reply while a job runs
- **WHEN** a sub-agent ends its turn with "Running the tests." while `job-1` runs
- **THEN** its parent receives "Running the tests." marked working

#### Scenario: Nothing is owed
- **WHEN** a sub-agent woken by a message from `runtime` ends its turn with no text and nothing outstanding, and its last reply wasn't marked working
- **THEN** nothing is sent to its parent

#### Scenario: An empty reply is owed
- **WHEN** a sub-agent whose parent sent it "Thanks" ends its turn with no text and nothing outstanding
- **THEN** its parent receives a message with empty text from the sub-agent

#### Scenario: Work ends after a working reply
- **WHEN** a sub-agent replied "Running the tests." marked working, and ends its turn with no text once `job-1` has reported
- **THEN** its parent receives a message with empty text, not marked working

#### Scenario: A root replies
- **WHEN** a root ends its turn with the text "Canberra" and nothing outstanding
- **THEN** nothing is posted, and its event stream holds the assistant message "Canberra"

### Requirement: An empty message never wakes the agent
An accepted message with empty text SHALL NOT cause a model call by itself. One not marked working SHALL clear its sender's row when it's accepted, since it may never be delivered. It SHALL be delivered after a `wait`'s result, or together with the next non-empty message. One still in the inbox when the agent saves a response with no tool calls, or accepted while the agent's conversation ends with an assistant message and has no outstanding call, or after it gave up on its model, SHALL be dropped. When dropping it leaves nothing outstanding, and the last reply the parent got was marked working, the agent SHALL send its parent an empty reply not marked working.

#### Scenario: An empty reply after a thank-you
- **WHEN** a root has ended its turn and its sub-agent sends it an empty message
- **THEN** the root's model isn't called, and the message is dropped

#### Scenario: An empty reply during a step
- **WHEN** an empty message arrives while the agent runs a tool call, and the model then ends its turn
- **THEN** the message is never sent to the model, and the inbox is empty

#### Scenario: An empty reply while others still work
- **WHEN** the agent waits on `a1` and `a2`, and `a1` sends an empty message
- **THEN** the `wait` stays open until `a2` replies, and both messages follow its result

#### Scenario: The last work ends empty
- **WHEN** a sub-agent replied "Here's the draft." marked working while only `a2` worked, and `a2` then sends an empty message
- **THEN** the sub-agent's model isn't called, and its parent receives a message with empty text, not marked working

### Requirement: Replies are posted from the outbox
After every save, and on start before the loop runs, the agent SHALL post its outbox entries to its parent in order, through the runtime, deleting each one once the runtime answers `202`. A failed post SHALL be retried after 1, 5 and 25 seconds. If every retry fails, the entry SHALL stay in the outbox, the agent's event stream SHALL show a notice that its reply wasn't sent, and each later save and each start SHALL try again, as SHALL a timer a minute later, and a minute after each try that fails the same way, since an agent that has ended its turn may never save again. A post the runtime answers `404` SHALL delete the entry.

#### Scenario: A post fails once
- **WHEN** the first post of a reply fails and its retry succeeds
- **THEN** the parent receives the reply once, and the outbox is empty

#### Scenario: Crash before the post
- **WHEN** the agent crashes after saving a reply to its outbox and before posting it, and starts again
- **THEN** it posts the reply before its loop runs

#### Scenario: The parent is down
- **WHEN** every post of a reply fails
- **THEN** the reply stays in the outbox, the event stream shows the notice, and the next save posts it

#### Scenario: An idle agent's unsent reply
- **WHEN** every post of a sub-agent's final reply fails, the sub-agent then makes no save, and the runtime accepts posts again
- **THEN** the parent receives the reply within a minute, and the outbox is empty

#### Scenario: The parent was deleted
- **WHEN** the runtime answers a post with `404`
- **THEN** the entry is deleted and not posted again

### Requirement: A wait is answered from the inbox
The loop SHALL answer a `wait` call itself, never running it as a tool. When the `wait` comes up, the loop SHALL answer it at once if the inbox holds a non-empty message or nothing is outstanding, and otherwise SHALL stop with the call open, holding nothing in memory. Each accepted message SHALL start the loop, which SHALL answer an open `wait` under the same rule.

#### Scenario: Waiting on a sub-agent
- **WHEN** the agent calls `wait` while `a1` owes a reply and the inbox is empty
- **THEN** the loop stops with the call open and no model call, and when `a1`'s reply is accepted, the call is answered, the reply follows its result, and the model is called

#### Scenario: Waiting on a job
- **WHEN** the agent calls `wait` while `job-1` runs and the inbox is empty
- **THEN** the loop stops with the call open, and when `job-1` ends, the call is answered and the job's message follows its result

#### Scenario: Nothing to wait for
- **WHEN** the agent calls `wait` while nothing is outstanding and the inbox is empty
- **THEN** the call is answered at once

#### Scenario: A working reply
- **WHEN** the agent waits on `a1` only, and `a1` replies "391, still building" marked working
- **THEN** the `wait` is answered and the reply follows its result, `a1` is still outstanding, and a second `wait` stays open until `a1` replies unmarked

#### Scenario: The parent interrupts a wait
- **WHEN** the agent waits on `a1`, and its parent sends it a message
- **THEN** the `wait` is answered, and the parent's message follows its result

#### Scenario: Urgent message during a wait
- **WHEN** the agent waits on `a1`, and a message arrives whose body still sets `urgent`
- **THEN** the `wait` is answered, and the message follows its result, as any message

### Requirement: An open wait survives a restart
When the agent starts and its only outstanding calls are a `wait` and commands held in the foreground, the calls SHALL stay open, and be answered as any open `wait` or held command is.

#### Scenario: Restart during a wait
- **WHEN** the agent stops with an open `wait` while `a1` owes a reply, starts again, and then accepts `a1`'s reply
- **THEN** no model call is made before the reply, and the reply follows the `wait`'s result

#### Scenario: Restart during a held command
- **WHEN** the agent stops while its `run_command` call is held on `job-1`, and starts again
- **THEN** the call's result is `job-1`'s message saying it ended without a result

### Requirement: A start settles an old batch without running it
When the agent starts with outstanding tool calls, other than a lone `wait`, it SHALL run none of them. Taking the calls in the order the loop runs them, the first SHALL get `Error: interrupted before its result was saved, so whether it took effect is unknown.`, and each later one, a `wait` included, SHALL get `Error: not run, because the agent was stopped first. Call it again if it's still wanted.` The agent SHALL save those results together. Before saving them, if the first call is a `message_sub_agent` with a sub-agent ID and non-empty text, the agent SHALL stop counting only that sub-agent as owing a reply, since the message may never have landed. A reply that does come is delivered as any message is. The next step SHALL then call the model.

#### Scenario: Crash after a saved call with a message waiting
- **WHEN** the agent crashes after saving A's result from a response with calls A, B and C, with a message in its inbox, and starts again
- **THEN** A isn't run again, B gets the interrupted error, C gets the not-run error, and the next model call is sent those results followed by the message

#### Scenario: Crash between two results of one response
- **WHEN** a response holds a tool call, then text, then a second tool call, and the agent crashes after the first call's result is saved
- **THEN** on start the second call gets the interrupted error and the first isn't run again

#### Scenario: Crash before a wait in its batch
- **WHEN** the agent crashes while running A from a response with calls A and `wait`, and starts again
- **THEN** A gets the interrupted error, the `wait` gets the not-run error, and the model is called

#### Scenario: Finished steps aren't repeated
- **WHEN** the agent crashes after a `spawn_agent` call's result is saved, and starts again
- **THEN** no second spawn happens

#### Scenario: Crash while a message to a sub-agent is on its way
- **WHEN** the agent stops while its `message_sub_agent` call to `a1` is under way, before the message reaches `a1`, starts again, and calls `wait`
- **THEN** the call gets the interrupted error, `a1` owes nothing, and the `wait` is answered `Nothing to wait for: no sub-agent or job is outstanding.`

#### Scenario: Another crash while recovering a batch of sends
- **WHEN** `a1`'s send was interrupted, `a2`'s send was later in the same batch, and the agent crashes again while settling the batch
- **THEN** the next start leaves `a1`'s send interrupted and `a2`'s send not run; only `a1`'s reply debt is cleared

#### Scenario: An interrupted send could not have recorded a reply debt
- **WHEN** the agent starts with an interrupted `message_sub_agent` whose input is malformed or names a job
- **THEN** the call gets the interrupted error and the send's recovery clears nothing; jobs are settled as usual

## ADDED Requirements

### Requirement: A wait's messages follow its result
A `wait` call's result SHALL NOT hold the messages that answer it. When messages answer it, its result SHALL be `Messages arrived. They follow.` while anything is still outstanding after them, and otherwise `Every sub-agent and job you started has reported back, in the messages that follow. Once you've read them, end your turn with your result for your parent.` A `wait` answered at once with nothing outstanding and nothing in the inbox SHALL get `Nothing to wait for: no sub-agent or job is outstanding.` In the transaction that saves the result, every inbox message, empty ones too, SHALL be delivered after it in arrival order, as a step delivers them, followed by the message from `runtime` when anything is still outstanding (see "Every delivery ends with what's outstanding").

#### Scenario: One reply of two
- **WHEN** the agent waits on `a1` and `a2`, and `a1` replies "first"
- **THEN** the call's result is `Messages arrived. They follow.`, followed by `first` from `a1`, then `Still working: a2. If a message needs an answer, reply as soon as you have it, rather than holding it for your result: ending your turn doesn't stop a2, which still wakes you when it ends.` from `runtime`

#### Scenario: The last reply
- **WHEN** the agent waits on `a1` only, and `a1` replies "done"
- **THEN** the call's result is `Every sub-agent and job you started has reported back, in the messages that follow. Once you've read them, end your turn with your result for your parent.`, followed by `done` from `a1`, and nothing from `runtime`

#### Scenario: An empty reply
- **WHEN** the agent waits on `a1` only, and `a1` sends an empty message
- **THEN** the call's result says everything started has reported back, followed by a message from `a1` with empty text

#### Scenario: A message from the parent
- **WHEN** the agent waits on `a1`, and its parent sends "stop and report"
- **THEN** the call's result is `Messages arrived. They follow.`, followed by the parent's message and the line from `runtime` naming `a1`

#### Scenario: A job's message
- **WHEN** the agent waits on `job-1` and `job-2`, running `npm run lint`, and `job-1` ends
- **THEN** `job-1`'s message follows the call's result, then `Still running: job-2 (npm run lint).` from `runtime`

#### Scenario: Nothing owed, nothing waiting
- **WHEN** the agent calls `wait` while nothing is outstanding and the inbox is empty
- **THEN** the result is `Nothing to wait for: no sub-agent or job is outstanding.`, and no message follows

### Requirement: A command in the foreground holds its call
A `run_command` call in the foreground SHALL stay open until its job's message arrives, and that message SHALL be its result. When a non-empty message arrives first, from anyone other than the job, the call SHALL be answered at once with a result saying only what happened to it: the command is still running, as its job, now in the background, since a message arrived; and not to run it again. The message itself SHALL NOT be in that result: it SHALL be delivered after it, as any message, followed by the line from `runtime` (see "Every delivery ends with what's outstanding"). The job SHALL then stay outstanding, and its message SHALL be delivered as any message. An empty message SHALL leave the call open.

#### Scenario: The job ends first
- **WHEN** the model calls `run_command` with `sleep 30` in the foreground, and nothing arrives before it ends
- **THEN** the call's result is the job's message, and the job is no longer outstanding

#### Scenario: A message arrives first
- **WHEN** the model calls `run_command` with `sleep 30` in the foreground, and the owner sends "17 times 23?" before it ends
- **THEN** the call's result is `This command is still running, as job-1, now in the background, since a message arrived. Don't run it again.`, followed by the owner's message and then `Still running: job-1 (sleep 30). If a message needs an answer, reply as soon as you have it, rather than holding it for your result: ending your turn doesn't stop job-1, which still wakes you when it ends.` from `runtime`

#### Scenario: One of two has ended
- **WHEN** two commands are held, the first has ended, and a message arrives
- **THEN** the first call's result is its job's message, and only the second is moved to the background

#### Scenario: An empty message
- **WHEN** a command is held and an empty message arrives
- **THEN** the call stays open

### Requirement: Jobs and sub-agents are outstanding until they report
A job SHALL be outstanding from when `run_command` starts it until its message is delivered or answers its held call, or `stop_command` stops it. A sub-agent SHALL be outstanding from when it's sent a message until a message from it not marked working is delivered, or an empty one not marked working is accepted. A message waiting in the inbox SHALL keep its sender outstanding. Whether anything is outstanding SHALL be read from the store alone.

#### Scenario: A job reports
- **WHEN** `job-1`'s message is delivered
- **THEN** `job-1` is no longer outstanding

#### Scenario: A message not yet read
- **WHEN** `job-1`'s message is accepted while the agent runs a step, and the step's response ends the turn
- **THEN** the reply is marked working, and `job-1`'s message is delivered at the next step

#### Scenario: A working reply
- **WHEN** a message from `a1` marked working is delivered
- **THEN** `a1` is still outstanding

#### Scenario: A sub-agent is deleted
- **WHEN** the agent deletes `a1` while `a1` owes a reply
- **THEN** `a1` is no longer outstanding

### Requirement: A response with no message still ends the turn
When a model response with no tool calls holds no assistant message, such as reasoning alone, the agent SHALL save an assistant message with empty text in its place, so the turn's end is on its event stream, and the model isn't called again for that turn.

#### Scenario: Reasoning alone
- **WHEN** a root's model responds to a job's message with no message and no tool call
- **THEN** its event stream holds an assistant message with empty text, and the model isn't called again until a message arrives

### Requirement: Every delivery ends with what's outstanding
When a step or a `wait` delivers the inbox and anything is outstanding after the delivery, the agent SHALL save, in the same transaction and after the delivered messages, one message from `runtime`: `Still running: <job> (<command>), ….` for the outstanding jobs, then `Still working: <ids>.` for the outstanding sub-agents, leaving out a part that names nothing. When the delivered messages hold a non-empty one from an agent, not a job or `runtime`, it SHALL go on: `If a message needs an answer, reply as soon as you have it, rather than holding it for your result: ending your turn doesn't stop <ids>, which still wakes you when it ends.`, or `which still wake you as each ends.` for more than one. It SHALL never enter the inbox, so it SHALL NOT wake the agent. Nothing SHALL be saved when nothing is outstanding.

#### Scenario: One job reports, another runs
- **WHEN** `job-1` and `job-2`, running `npm run lint`, are outstanding, and `job-1`'s message is delivered
- **THEN** the next model call is sent `job-1`'s message, then a message from `runtime`, `Still running: job-2 (npm run lint).`

#### Scenario: A job and a sub-agent
- **WHEN** the owner's message is delivered while `job-1`, running `npm test`, and `a2` are outstanding
- **THEN** the message from `runtime` is `Still running: job-1 (npm test). Still working: a2. If a message needs an answer, reply as soon as you have it, rather than holding it for your result: ending your turn doesn't stop job-1, a2, which still wake you as each ends.`

#### Scenario: Nothing outstanding
- **WHEN** a message is delivered while nothing is outstanding
- **THEN** no message from `runtime` is saved with it

### Requirement: A start reports lost jobs without ending a hold
When the agent starts, each job still outstanding SHALL get its message saying it ended without a result, in the inbox, before the loop runs, unless its message already waits there. Those messages SHALL NOT end a waking start's hold, so they reach the model together with the waking message.

#### Scenario: Started by a message
- **WHEN** an agent stopped while `job-1` ran in the background is started by a message from its parent
- **THEN** its first model call after the start is sent `job-1`'s message and then the parent's message

#### Scenario: An open wait on a lost job
- **WHEN** an agent stopped during a `wait` on `job-1` alone is started again
- **THEN** the `wait` is answered, and `job-1`'s message saying it ended without a result follows its result

### Requirement: The agent says whether it's working
The agent SHALL be working while anything is outstanding, its inbox holds a non-empty message, or its conversation is non-empty and doesn't end with an assistant message, unless its start is held until a message arrives or it gave up on its model and no non-empty message has arrived since.

#### Scenario: A job running after the reply
- **WHEN** a root replies while `job-1` runs
- **THEN** it's working until `job-1`'s message is delivered and it replies again

#### Scenario: A new agent
- **WHEN** an agent has an empty conversation and an empty inbox
- **THEN** it isn't working

#### Scenario: Gave up
- **WHEN** a root's model fails on every retry
- **THEN** it isn't working, until a non-empty message arrives

#### Scenario: Started held
- **WHEN** an agent stopped while `job-1` ran is started held
- **THEN** it isn't working, until a message arrives

### Requirement: The agent finds the sub-agents that owe a reply and can't give it
On start, on the runtime's nudge, and a minute after each check ends, the agent SHALL check the sub-agents that owe it a reply, with one runtime list under one minute's deadline. A nudge during a check SHALL be followed by one more check once it ends. It SHALL report a child that is stopped or deleted. The report comes from that child, wakes a stalled agent, and leaves a held agent held.

The agent SHALL enqueue reports immediately unless a model request is in flight. In that case it SHALL enqueue reports after saving the response or after the request fails, before the next model request. If more than one lookup succeeds during the request, only the latest result applies. A report SHALL be skipped if the child no longer owes a reply, a non-empty final reply from it awaits delivery, or a `message_sub_agent`, `start_agent`, `stop_agent` or `delete_agent` call on it was pending at lookup start or saved since: the first two can start it, and the last two end its debt themselves. An inconclusive lookup SHALL NOT produce a report.

#### Scenario: A stopped child was read before the check
- **WHEN** a child that owes a reply is stopped, the nudge is lost, and its parent reads its conversation before the next check
- **THEN** the next check reports the child stopped, and reading it started no model call

#### Scenario: Nudged when a child stops
- **WHEN** the owner stops `a1` while its running parent waits on it
- **THEN** the parent's `wait` ends with `a1`'s message at once, not at the next minute's check

#### Scenario: Stopped with its sub-agent
- **WHEN** the owner stops a root while it waits on `a1`, then messages the root
- **THEN** the root's `wait` is answered with the owner's message and `a1`'s, and `a1` is no longer outstanding

#### Scenario: A delete cut short after it took
- **WHEN** the agent stops while its `delete_agent` call on `a1`, which owes a reply, is under way, after the runtime deleted `a1`, starts again, and calls `wait`
- **THEN** the `wait` is answered with `a1`'s message that it was deleted, and `a1` is no longer outstanding

#### Scenario: A call that can wake a child overlaps a lookup
- **WHEN** a `message_sub_agent` or `start_agent` call to `a1` is pending when a lookup starts or is saved before its results are enqueued
- **THEN** that check does not report `a1` stopped or gone, and can still report other sub-agents
- **AND** a later lookup that finds `a1` stopped after the call has settled can report it and end its debt

#### Scenario: The agent's own stop overlaps a lookup
- **WHEN** the agent's `stop_agent` call on `a1` has stopped it, and a check looks before the call returns
- **THEN** the agent is told of the stop only by the call's result, not by a message from `a1`

#### Scenario: A model response follows a lookup
- **WHEN** a lookup finds `a1` and `a2` stopped while a model request is in flight, and the response calls `message_sub_agent` for `a1`
- **THEN** no report is enqueued before the response is saved
- **AND** `a2`'s report reaches the next model request in the same turn, and `a1` stays outstanding

#### Scenario: The model fails after a lookup
- **WHEN** a lookup finds a child stopped while a model request is in flight, and the request fails
- **THEN** the report reaches the model retry

#### Scenario: A working reply waits
- **WHEN** a reply from `a1` marked working waits in the inbox as the agent starts and finds `a1` stopped
- **THEN** `a1`'s stopped message is saved after it, and `a1` is no longer outstanding once both are delivered

#### Scenario: The runtime can't answer
- **WHEN** the agent starts while the runtime can't answer
- **THEN** it asks again a minute after the failed lookup ends, if any sub-agents still owe it

## REMOVED Requirements

### Requirement: An urgent message cancels the work in flight
**Reason**: Urgent messages are removed. A command moves to the background when a message arrives, so a message waits at most for one model call and the step's quick tool calls.
**Migration**: To stop a job, the agent calls `stop_command` once it reads the message. In an emergency, a parent calls `stop_agent`.

### Requirement: An urgent message skips the rest of a batch
**Reason**: Urgent messages are removed, along with the not-run result they gave.
**Migration**: None. Every call in a batch runs, and a message reaches the model at the next step.

### Requirement: A wait's result shows the messages and who still owes a reply
**Reason**: A wait's result no longer holds its messages: they follow it, as any delivery, so a message reaches the model as a message however it arrives. Given the owner's question inside a `wait` result, Luna read it as news about the work it waited on and waited again; `sub-busy` passed 58 runs in 60 with the messages on their own, against 51 (`evals/2026-12-05T1255-c033c4`).
**Migration**: See "A wait's messages follow its result".

### Requirement: A wait's status line says who still owes a reply
**Reason**: What's still outstanding after a wait is the message from `runtime` that follows its messages, as after any delivery.
**Migration**: See "A wait's messages follow its result" and "Every delivery ends with what's outstanding".
