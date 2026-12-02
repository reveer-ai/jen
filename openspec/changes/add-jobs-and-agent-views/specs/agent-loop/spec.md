## MODIFIED Requirements

### Requirement: The agent works while it has work
The agent SHALL run its loop one step at a time while it has work, and stop when it has none. It has work when its most recent model response holds a tool call with no saved result, other than a `wait` the loop can't answer yet; when its inbox holds a non-empty message; or when its conversation doesn't end with an assistant message. Whether it has work SHALL be read from its store alone.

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
A reply SHALL be owed to the parent once a non-empty message from the parent has been delivered to the agent, as a conversation message or in a `wait` result, since the agent's last turn that ended in an answer. A turn that ends in a note SHALL leave the reply owed.

#### Scenario: A message in a wait result
- **WHEN** the agent's parent sends it a message that answers its open `wait`, and the agent's next response ends its turn with no text and nothing outstanding
- **THEN** its parent receives a message with empty text

#### Scenario: A note leaves the reply owed
- **WHEN** a sub-agent given a task ends its turn with "Running the tests." while `job-1` runs, and later ends its turn with no text once `job-1` has reported
- **THEN** its parent receives nothing for the note, and then a message with empty text

### Requirement: An empty message wakes the agent only when its answer is due
An accepted message with empty text SHALL clear its sender's row like any message. It SHALL NOT cause a model call by itself unless the agent's last turn ended in a note and nothing is outstanding: then its answer is due, so the inbox SHALL be delivered and the model called. Otherwise it SHALL be shown in a `wait` result or delivered with the next non-empty message. One still in the inbox when a turn ends in an answer, or accepted after an answer with no outstanding call, SHALL be dropped.

#### Scenario: An empty reply after a thank-you
- **WHEN** a root has ended its turn in an answer and its sub-agent sends it an empty message
- **THEN** the root's model isn't called, and the message is dropped

#### Scenario: An empty reply during a step
- **WHEN** an empty message arrives while the agent runs a tool call, and the model then ends its turn with nothing outstanding
- **THEN** the message is never sent to the model, and the inbox is empty

#### Scenario: An empty reply while others still work
- **WHEN** the agent waits on `a1` and `a2`, and `a1` sends an empty message
- **THEN** the `wait` stays open, and is answered with both messages once `a2` replies

#### Scenario: The last report after a note is empty
- **WHEN** the agent ended its turn in a note while only `a1` worked, and `a1` sends an empty message
- **THEN** the model is called with `a1`'s empty message, and its answer reaches the parent

#### Scenario: An empty reply after a note
- **WHEN** the agent ended its turn in a note while `a1` and `a2` work, `a1` sends an empty message, and then `a2` replies "done"
- **THEN** no model call is made for `a1`'s message, and the next model call is sent `a1`'s empty message, then `a2`'s reply

### Requirement: A wait is answered from the inbox
The loop SHALL answer a `wait` call itself, never running it as a tool. When the `wait` comes up, the loop SHALL answer it at once if the inbox holds a non-empty message or nothing is outstanding, and otherwise SHALL stop with the call open, holding nothing in memory. Each accepted message SHALL start the loop, which SHALL answer an open `wait` under the same rule.

#### Scenario: Waiting on a sub-agent
- **WHEN** the agent calls `wait` while `a1` owes a reply and the inbox is empty
- **THEN** the loop stops with the call open and no model call, and when `a1`'s reply is accepted, the call's result holds the reply and the model is called

#### Scenario: Waiting on a job
- **WHEN** the agent calls `wait` while `job-1` runs and the inbox is empty
- **THEN** the loop stops with the call open, and when `job-1` ends, the call's result holds its message

#### Scenario: Nothing to wait for
- **WHEN** the agent calls `wait` while nothing is outstanding and the inbox is empty
- **THEN** the call is answered at once

#### Scenario: The parent interrupts a wait
- **WHEN** the agent waits on `a1`, and its parent sends it a message
- **THEN** the `wait` is answered with the parent's message

#### Scenario: Urgent message during a wait
- **WHEN** the agent waits on `a1`, and a message arrives whose body still sets `urgent`
- **THEN** the `wait` is answered with the message, as any message

### Requirement: A wait's status line says who still owes a reply
A `wait` result's status line SHALL be `Still working: <ids>.` naming every sub-agent and job still outstanding, or `Every sub-agent and job you started has reported back. End your turn with your result for your parent.` when none is. A `wait` answered at once with nothing outstanding and nothing in the inbox SHALL get only `Nothing to wait for: no sub-agent or job is outstanding.`

#### Scenario: The last reply
- **WHEN** the agent waits on `a1` only, and `a1` replies "done"
- **THEN** the result ends with `Every sub-agent and job you started has reported back. End your turn with your result for your parent.`

#### Scenario: A job still running
- **WHEN** the agent waits on `a1` and `job-1`, and `a1` replies "done"
- **THEN** the result ends with `Still working: job-1.`

#### Scenario: Nothing owed, nothing waiting
- **WHEN** the agent calls `wait` while nothing is outstanding and the inbox is empty
- **THEN** the result is `Nothing to wait for: no sub-agent or job is outstanding.`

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

#### Scenario: An open wait on a lost job
- **WHEN** an agent stopped during a `wait` on `job-1` alone is started again
- **THEN** the `wait` is answered with `job-1`'s message saying it ended without a result

## RENAMED Requirements

- FROM: `### Requirement: An empty message never wakes the agent`
- TO: `### Requirement: An empty message wakes the agent only when its answer is due`

## REMOVED Requirements

### Requirement: An urgent message cancels the work in flight
**Reason**: Urgent messages are removed. Once commands are jobs, a message waits at most for one model call and the step's quick tool calls.
**Migration**: To stop a job, the agent calls `stop_command` once it reads the message. In an emergency, a parent calls `stop_agent`.

### Requirement: An urgent message skips the rest of a batch
**Reason**: Urgent messages are removed, along with the not-run result they gave.
**Migration**: None. Every call in a batch runs, and a message reaches the model at the next step.
