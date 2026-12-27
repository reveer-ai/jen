# agent-loop Delta

## RENAMED Requirements

- FROM: `### Requirement: Every delivery ends with what's outstanding`
- TO: `### Requirement: Every delivery ends with the jobs still running`

## MODIFIED Requirements

### Requirement: A turn's final text is the agent's reply to its parent
When the agent saves a model response with no tool calls, the turn ends. Its reply SHALL be the response's assistant text joined exactly as written, including leading and trailing whitespace. Text containing only whitespace SHALL count as empty. An agent with a parent agent SHALL put the reply in its outbox in the same transaction that saves the response, marked working when anything is outstanding or a non-empty message waits in its inbox, since the reply can't answer that one. An empty reply SHALL be sent only when a reply is owed, or when the last reply the parent got was marked working and nothing is outstanding now. A root SHALL have no outbox: its reply is the saved assistant message on its event stream.

#### Scenario: A sub-agent replies
- **WHEN** a sub-agent given a task by its parent ends its turn with the text "Herons wait in reeds" and nothing outstanding
- **THEN** its parent receives the message "Herons wait in reeds" from the sub-agent, not marked working

#### Scenario: A file split across messages
- **WHEN** a sub-agent's final response contains the two strings `"  first\n"` and `"second\n"` and no tool call
- **THEN** the parent receives one reply, `"  first\nsecond\n"`

#### Scenario: A reply while a job runs
- **WHEN** a sub-agent ends its turn with "Running the tests." while `job-1` runs
- **THEN** its parent receives "Running the tests." marked working

#### Scenario: Nothing is owed
- **WHEN** a sub-agent woken by a message from `runtime` ends its turn with no text and nothing outstanding, and its last reply wasn't marked working
- **THEN** nothing is sent to its parent

#### Scenario: An empty reply is owed
- **WHEN** a sub-agent whose parent sent it "Thanks" ends its turn with no text and nothing outstanding
- **THEN** its parent receives a message with empty text from the sub-agent

#### Scenario: Only whitespace
- **WHEN** a sub-agent owes its parent a reply and ends its turn with only spaces, a tab and a newline and nothing outstanding
- **THEN** its parent receives `""`, which settles the debt without waking the parent for the whitespace

#### Scenario: Work ends after a working reply
- **WHEN** a sub-agent replied "Running the tests." marked working, and ends its turn with no text once `job-1` has reported
- **THEN** its parent receives a message with empty text, not marked working

#### Scenario: A root replies
- **WHEN** a root ends its turn with the text "Canberra" and nothing outstanding
- **THEN** nothing is posted, and its event stream holds the assistant message "Canberra"

#### Scenario: A message the reply doesn't answer
- **WHEN** a sub-agent's parent sends "Add a title." while the sub-agent's model writes its last response, "Drafted."
- **THEN** its parent receives "Drafted." marked working, and the reply to "Add a title." comes after it, not marked working

### Requirement: A start settles an old batch without running it
When the agent starts with outstanding tool calls, other than a lone `wait`, it SHALL run none of them. Taking the calls in the order the loop runs them, the first SHALL get `Error: interrupted before its result was saved, so whether it took effect is unknown.`, and each later one, a `wait` included, SHALL get `Error: not run, because the agent was stopped first. Call it again if it's still wanted.` The agent SHALL save those results together. On every start the agent SHALL also clear each unsent debt (see `agent-store`), since a message that was still on its way may never have landed. Which debts those are SHALL be read from the store, not worked out from the conversation. A reply that does come is delivered as any message is. The next step SHALL then call the model.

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

#### Scenario: Crash while a second message is on its way
- **WHEN** `a1` owes a reply to an earlier message, and the agent stops while another `message_sub_agent` call to `a1` is under way, and starts again
- **THEN** the call gets the interrupted error, and `a1` still owes the reply to the earlier message

### Requirement: A wait's messages follow its result
A `wait` call's result SHALL NOT hold the messages that answer it. When messages answer it, its result SHALL be `Messages arrived. They follow.` while anything is still outstanding after them, and otherwise `Every sub-agent and job you started has reported back. Their messages follow.` A `wait` answered at once with nothing outstanding and nothing in the inbox SHALL get `Nothing to wait for: no sub-agent or job is outstanding.` In the transaction that saves the result, every inbox message, empty ones too, SHALL be delivered after it in arrival order, as a step delivers them, followed by the message from `runtime` when a job is still running (see "Every delivery ends with the jobs still running").

#### Scenario: One reply of two
- **WHEN** the agent waits on `a1` and `a2`, and `a1` replies "first"
- **THEN** the call's result is `Messages arrived. They follow.`, followed by `first` from `a1`, and nothing from `runtime`

#### Scenario: The last reply
- **WHEN** the agent waits on `a1` only, and `a1` replies "done"
- **THEN** the call's result is `Every sub-agent and job you started has reported back. Their messages follow.`, followed by `done` from `a1`, and nothing from `runtime`

#### Scenario: An empty reply
- **WHEN** the agent waits on `a1` only, and `a1` sends an empty message
- **THEN** the call's result says everything started has reported back, followed by a message from `a1` with empty text

#### Scenario: A message from the parent
- **WHEN** the agent waits on `a1`, and its parent sends "stop and report"
- **THEN** the call's result is `Messages arrived. They follow.`, followed by the parent's message, and nothing from `runtime`

#### Scenario: A job's message
- **WHEN** the agent waits on `job-1` and `job-2`, running `npm run lint`, and `job-1` ends
- **THEN** `job-1`'s message follows the call's result, then `Still running: job-2 (npm run lint).` from `runtime`

#### Scenario: Nothing owed, nothing waiting
- **WHEN** the agent calls `wait` while nothing is outstanding and the inbox is empty
- **THEN** the result is `Nothing to wait for: no sub-agent or job is outstanding.`, and no message follows

### Requirement: A command in the foreground holds its call
A `run_command` call in the foreground SHALL stay open until its job's message arrives, and that message SHALL be its result. When a non-empty message arrives first, from anyone other than the job, the call SHALL be answered at once with a result saying only what happened to it: the command is still running, as its job, now in the background, since a message arrived; and not to run it again. The message itself SHALL NOT be in that result: it SHALL be delivered after it, as any message, followed by the line from `runtime` (see "Every delivery ends with the jobs still running"). The job SHALL then stay outstanding, and its message SHALL be delivered as any message. An empty message SHALL leave the call open.

#### Scenario: The job ends first
- **WHEN** the model calls `run_command` with `sleep 30` in the foreground, and nothing arrives before it ends
- **THEN** the call's result is the job's message, and the job is no longer outstanding

#### Scenario: A message arrives first
- **WHEN** the model calls `run_command` with `sleep 30` in the foreground, and the owner sends "17 times 23?" before it ends
- **THEN** the call's result is `This command is still running, as job-1, now in the background, since a message arrived. Don't run it again.`, followed by the owner's message and then `Still running: job-1 (sleep 30). If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop job-1, which still wakes you when it ends.` from `runtime`

#### Scenario: One of two has ended
- **WHEN** two commands are held, the first has ended, and a message arrives
- **THEN** the first call's result is its job's message, and only the second is moved to the background

#### Scenario: An empty message
- **WHEN** a command is held and an empty message arrives
- **THEN** the call stays open

### Requirement: Jobs and sub-agents are outstanding until they report
A job SHALL be outstanding from when `run_command` starts it until its message is delivered or answers its held call, or `stop_command` stops it. A sub-agent SHALL be outstanding from when it's sent a message until a message from it not marked working is delivered, or an empty one not marked working is accepted. A message waiting in the inbox SHALL keep its sender outstanding, and one that was already waiting when the agent sent its sender another SHALL NOT end what's owed for that one. Whether anything is outstanding SHALL be read from the store alone.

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

#### Scenario: Two replies for two messages
- **WHEN** `a1`'s reply to a first message waits in the inbox as the agent sends it a second, and the agent then calls `wait` twice
- **THEN** the first `wait` is answered with the first reply, and the second stays open until `a1` replies again

### Requirement: Every delivery ends with the jobs still running
When a step or a `wait` delivers the inbox and a job is still running after the delivery, the agent SHALL save, in the same transaction and after the delivered messages, one message from `runtime`: `Still running: <job> (<command>), ….` Only when the delivery includes a non-empty message from the owner or an agent SHALL it go on: `If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop <ids>, which still wakes you when it ends.`, or `which still wake you as each ends.` for more than one, where the IDs are those of everything outstanding, sub-agents included. It SHALL never enter the inbox, so it SHALL NOT wake the agent. Nothing SHALL be saved when no job is running: sub-agents still at work aren't named, since the model has the messages it sent them.

#### Scenario: One job reports, another runs
- **WHEN** `job-1` and `job-2`, running `npm run lint`, are outstanding, and `job-1`'s message is delivered
- **THEN** the next model call is sent `job-1`'s message, then a message from `runtime`, `Still running: job-2 (npm run lint).`

#### Scenario: A job and a sub-agent
- **WHEN** the owner's message is delivered while `job-1`, running `npm test`, and `a2` are outstanding
- **THEN** the message from `runtime` is `Still running: job-1 (npm test). If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop job-1, a2, which still wake you as each ends.`

#### Scenario: Only a sub-agent is outstanding
- **WHEN** the owner's message is delivered while only `a2` is outstanding
- **THEN** no message from `runtime` is saved with it

#### Scenario: Nothing outstanding
- **WHEN** a message is delivered while nothing is outstanding
- **THEN** no message from `runtime` is saved with it

### Requirement: The agent finds the sub-agents that owe a reply and can't give it
On start, on the runtime's nudge, and a minute after each check ends, the agent SHALL check the sub-agents that owe it a reply, with one runtime list under one minute's deadline. A nudge during a check SHALL be followed by one more check once it ends. It SHALL report a child that is stopped or deleted. The report comes from that child, wakes a stalled agent, and leaves a held agent held.

The agent SHALL enqueue reports immediately unless a model request is in flight. In that case it SHALL enqueue reports after saving the response or after the request fails, before the next model request. If more than one lookup succeeds during the request, only the latest result applies. A report SHALL be skipped if the child no longer owes a reply, a non-empty final reply from it awaits delivery, or a `message_sub_agent`, `stop_agent` or `delete_agent` call on it was pending at lookup start or saved since: the first can start it, and the others end its debt themselves. An inconclusive lookup SHALL NOT produce a report.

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
- **WHEN** a `message_sub_agent` call to `a1` is pending when a lookup starts or is saved before its results are enqueued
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
