## MODIFIED Requirements

### Requirement: The agent works while it has work
The agent SHALL run its loop one step at a time while it has work, and stop when it has none. It has work when its most recent model response holds a tool call with no saved result; when its inbox holds a non-empty message; or when its conversation doesn't end with an assistant message. Whether it has work SHALL be read from its store alone.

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
- **WHEN** the agent ended its turn in a note while `a1` works, and the inbox is empty
- **THEN** the loop stops without calling the model, and `a1`'s reply starts it again

#### Scenario: A running job isn't work
- **WHEN** the model ends its turn while `job-1` runs, and the inbox is empty
- **THEN** the loop stops, and `job-1`'s message starts it again

### Requirement: A turn's final text is the agent's reply to its parent
When the agent saves a model response with no tool calls while nothing is outstanding, the turn ends in an answer, and its reply SHALL be the response's assistant text, joined and trimmed. An agent with a parent agent SHALL put the reply in its outbox in the same transaction that saves the response, unless the reply is empty and no reply is owed, when it SHALL send nothing. A root SHALL have no outbox: its reply is the saved assistant message on its event stream.

#### Scenario: A sub-agent replies
- **WHEN** a sub-agent given a task by its parent ends its turn with the text "Herons wait in reeds" and nothing outstanding
- **THEN** its parent receives the message "Herons wait in reeds" from the sub-agent

#### Scenario: Nothing is owed
- **WHEN** a sub-agent woken by a message from `runtime` ends its turn with no text and nothing outstanding
- **THEN** nothing is sent to its parent

#### Scenario: An empty reply is owed
- **WHEN** a sub-agent whose parent sent it "Thanks" ends its turn with no text and nothing outstanding
- **THEN** its parent receives a message with empty text from the sub-agent

#### Scenario: A root replies
- **WHEN** a root ends its turn with the text "Canberra" and nothing outstanding
- **THEN** nothing is posted, and its event stream holds the assistant message "Canberra", not marked as a note

### Requirement: A reply is owed once the parent has messaged the agent
A reply SHALL be owed to the parent once a non-empty message from the parent has been delivered to the agent since the agent's last turn that ended in an answer. A turn that ends in a note SHALL leave the reply owed.

#### Scenario: A message in a wait result
- **WHEN** the agent's parent sends it a message while its turn has ended in a note on `a1`, and once `a1` replies the agent ends its turn with no text and nothing outstanding
- **THEN** its parent receives a message with empty text

#### Scenario: A note leaves the reply owed
- **WHEN** a sub-agent given a task ends its turn with "Running the tests." while `job-1` runs, and later ends its turn with no text once `job-1` has reported
- **THEN** its parent receives nothing for the note, and then a message with empty text

### Requirement: An empty message never wakes the agent
An accepted message with empty text SHALL clear its sender's row like any message. It SHALL NOT cause a model call by itself. It SHALL be delivered with the next delivery of a non-empty message, as a message from its sender with empty text. An empty message still in the inbox when a turn ends in an answer, or accepted while the agent's last turn ended in an answer and it has no outstanding call, SHALL be dropped.

#### Scenario: An empty reply after a thank-you
- **WHEN** a root has ended its turn in an answer and its sub-agent sends it an empty message
- **THEN** the root's model isn't called, and the message is dropped

#### Scenario: An empty reply during a step
- **WHEN** an empty message arrives while the agent runs a tool call, and the model then ends its turn with nothing outstanding
- **THEN** the message is never sent to the model, and the inbox is empty

#### Scenario: An empty reply while others still work
- **WHEN** the agent ended its turn in a note while `a1` and `a2` work, `a1` sends an empty message, and then `a2` replies "done"
- **THEN** no model call is made for `a1`'s message, and the next model call is sent `a1`'s empty message, then `a2`'s reply

### Requirement: A start settles an old batch without running it
When the agent starts with outstanding tool calls, it SHALL run none of them. Taking the calls in the order the model gave them, the first SHALL get `Error: interrupted before its result was saved, so whether it took effect is unknown.`, and each later one SHALL get `Error: not run, because the agent was stopped first. Call it again if it's still wanted.` A `wait` call saved before `wait` was removed SHALL be settled like any other. The next step SHALL then call the model.

#### Scenario: Crash after a saved call with a message waiting
- **WHEN** the agent crashes after saving A's result from a response with calls A, B and C, with a message in its inbox, and starts again
- **THEN** A isn't run again, B gets the interrupted error, C gets the not-run error, and the next model call is sent those results followed by the message

#### Scenario: Crash between two results of one response
- **WHEN** a response holds a tool call, then text, then a second tool call, and the agent crashes after the first call's result is saved
- **THEN** on start the second call gets the interrupted error and the first isn't run again

#### Scenario: Crash before a wait in its batch
- **WHEN** an agent stopped with an open `wait` call, followed by call A, is started on a build without `wait`
- **THEN** the `wait` gets the interrupted error, A gets the not-run error, and the model is called

#### Scenario: Finished steps aren't repeated
- **WHEN** the agent crashes after a `spawn_agent` call's result is saved, and starts again
- **THEN** no second spawn happens

## ADDED Requirements

### Requirement: Jobs and sub-agents are outstanding until they report
A job SHALL be outstanding from when `run_command` starts it until its message is delivered or `stop_command` stops it. A sub-agent SHALL be outstanding while it owes a reply. A message waiting in the inbox SHALL keep its sender outstanding, so a turn that ends before the agent has read it isn't an answer. Whether anything is outstanding SHALL be read from the store alone.

#### Scenario: A job reports
- **WHEN** `job-1`'s message is delivered
- **THEN** `job-1` is no longer outstanding

#### Scenario: A message not yet read
- **WHEN** `job-1`'s message is accepted while the agent runs a step, and the step's response ends the turn
- **THEN** the turn ends in a note, and `job-1`'s message is delivered at the next step

#### Scenario: A sub-agent is deleted
- **WHEN** the agent deletes `a1` while `a1` owes a reply
- **THEN** `a1` is no longer outstanding

### Requirement: A turn that ends with work outstanding is a note
When the agent saves a model response with no tool calls while anything is outstanding, the turn SHALL end in a note. Each assistant message in the response SHALL be saved marked as a note, in the same transaction. A note SHALL put nothing in the outbox, SHALL NOT clear a reply owed to the parent, and SHALL NOT drop empty messages from the inbox. The model SHALL be sent a note's text as any assistant text.

#### Scenario: A sub-agent's note
- **WHEN** a sub-agent ends its turn with "Running the tests." while `job-1` runs
- **THEN** nothing is sent to its parent, and its event stream holds the assistant message marked as a note

#### Scenario: A root's note
- **WHEN** a root ends its turn with "Asked a2 for the draft." while `a2` owes it a reply
- **THEN** its event stream holds the assistant message marked as a note

#### Scenario: The answer after notes
- **WHEN** a sub-agent ended its turn in a note while `job-1` ran, then `job-1` reports and the sub-agent ends its turn with "All tests pass."
- **THEN** its parent receives "All tests pass." and nothing else

### Requirement: A response with no message still ends the turn
When a model response with no tool calls holds no assistant message, such as reasoning alone, the agent SHALL save an assistant message with empty text in its place, so the turn's end, a note or an answer by the same rule as any, is on its event stream, and the model isn't called again for that turn.

#### Scenario: Reasoning alone after a note
- **WHEN** a root ended its turn in a note while `job-1` ran, and the model's response to `job-1`'s message holds no message and no tool call
- **THEN** its event stream holds an assistant message with empty text, not marked as a note, and the model isn't called again until a message arrives

### Requirement: Every delivery ends with what's outstanding
When a step delivers the inbox and anything is outstanding after the delivery, the agent SHALL save, in the same transaction and after the delivered messages, one message from `runtime`: `Still running: <job> (<command>), ….` for the outstanding jobs, then `Still working: <ids>.` for the outstanding sub-agents, leaving out a part that names nothing. It SHALL never enter the inbox, so it SHALL NOT wake the agent. Nothing SHALL be saved when nothing is outstanding.

#### Scenario: One job reports, another runs
- **WHEN** `job-1` and `job-2`, running `npm run lint`, are outstanding, and `job-1`'s message is delivered
- **THEN** the next model call is sent `job-1`'s message, then a message from `runtime`, `Still running: job-2 (npm run lint).`

#### Scenario: A job and a sub-agent
- **WHEN** the owner's message is delivered while `job-1`, running `npm test`, and `a2` are outstanding
- **THEN** the message from `runtime` is `Still running: job-1 (npm test). Still working: a2.`

#### Scenario: Nothing outstanding
- **WHEN** a message is delivered while nothing is outstanding
- **THEN** no message from `runtime` is saved with it

### Requirement: A start reports lost jobs without ending a hold
When the agent starts, each job still outstanding SHALL get its message saying it ended without a result, in the inbox, before the loop runs. Those messages SHALL NOT end a waking start's hold, so they reach the model together with the waking message.

#### Scenario: Started by a message
- **WHEN** an agent stopped while `job-1` ran is started by a message from its parent
- **THEN** its first model call after the start is sent `job-1`'s message and then the parent's message

## REMOVED Requirements

### Requirement: An urgent message cancels the work in flight
**Reason**: Urgent messages are removed. Once commands are jobs, a message waits at most for one model call and the step's quick tool calls.
**Migration**: To stop a job, the agent calls `stop_command` once it reads the message. In an emergency, a parent calls `stop_agent`.

### Requirement: An urgent message skips the rest of a batch
**Reason**: Urgent messages are removed, along with the not-run result they gave.
**Migration**: None. Every call in a batch runs, and a message reaches the model at the next step.

### Requirement: A wait is answered from the inbox
**Reason**: An agent with nothing to do until a job or sub-agent reports ends its turn, in a note, and the report wakes it. `wait` did the same while keeping the turn open, so it's a second mechanism for one case. Removed in build B, which the evaluation kept (see `design.md`, decision 11).
**Migration**: The agent ends its turn. A `wait` saved by an earlier build is settled on start like any outstanding call.

### Requirement: A wait comes after the rest of its batch
**Reason**: `wait` is removed.
**Migration**: None.

### Requirement: A wait's result shows the messages and who still owes a reply
**Reason**: `wait` is removed. Messages are delivered into the conversation, followed by the message from `runtime` naming what's outstanding.
**Migration**: None.

### Requirement: A wait's status line says who still owes a reply
**Reason**: `wait` is removed. The message from `runtime` after each delivery says what's outstanding.
**Migration**: None.

### Requirement: An open wait survives a restart
**Reason**: `wait` is removed.
**Migration**: A `wait` saved by an earlier build is settled on start like any outstanding call.
