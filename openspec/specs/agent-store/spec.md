# agent-store Specification

## Purpose
Defines how a jen agent persists its conversation so it outlives the process that ran it: what a fresh start loads, what is saved when a turn completes or fails, and the stable position each saved item gets.

## Requirements

### Requirement: A new store starts with an empty conversation
Opening a store at a location that holds no saved conversation SHALL create it and load an empty conversation.

#### Scenario: First open
- **WHEN** a store is opened in an empty directory
- **THEN** it loads no items

### Requirement: A loaded conversation holds every saved item in order
Loading a store SHALL return every item it has saved, in the order saved, each equal to the item that was saved, including after the store is closed and opened again.

#### Scenario: Reload after reopening
- **WHEN** one turn's items are saved, then a second turn's, and the store is closed and reopened
- **THEN** loading returns the first turn's items followed by the second's, each equal to what was saved

#### Scenario: Every item type survives
- **WHEN** a received message with a sender, an assistant message, a tool call with nested JSON input, and a tool result are saved and the store is reopened
- **THEN** each loads back equal to what was saved

### Requirement: Each saved item has a stable position
The store SHALL give each saved item a position that is greater than every position before it, and never changes or repeats, including after the store is closed and opened again. Reading the items after a position SHALL return every item saved after it, in order, each with its position. Reading after position 0 SHALL return every item. A read MAY be limited to a number of items, and SHALL then return only the first that many.

#### Scenario: Items after a position
- **WHEN** two turns of two items each are saved, and the items after the second item's position are read
- **THEN** the second turn's two items are returned in order, each with its position

#### Scenario: Positions survive reopening
- **WHEN** a turn is saved, the store is closed and reopened, and another turn is saved
- **THEN** the first turn's items keep their positions, and the new items' positions are greater than all of them

#### Scenario: Limited read
- **WHEN** four items are saved, and at most two items after the first item's position are read
- **THEN** the second and third items are returned, in order

#### Scenario: Nothing after the last item
- **WHEN** the items after the last saved item's position are read
- **THEN** no items are returned

### Requirement: Each step is saved on its own
The store SHALL save each model response, each tool result and each delivery of messages as its own transaction, durable once the save returns. A failed save SHALL leave the store as it was before that save.

#### Scenario: Response saved before its tools run
- **WHEN** the model returns a response holding a tool call
- **THEN** the response is in the store before the tool runs

#### Scenario: Failure while saving a step
- **WHEN** saving a model response fails after some of its items were written
- **THEN** loading returns only the items saved before that response

### Requirement: The inbox holds messages until they're delivered
The store SHALL keep an inbox of accepted messages, each with its sender, its text and whether it's marked working, in arrival order, across closing and reopening. Delivering SHALL move every inbox message into the conversation in arrival order in one transaction, so a message is either in the inbox or in the conversation, never both and never neither. A delivery SHALL move empty messages only together with a non-empty one. Until then they SHALL stay in the inbox until a `wait` is answered or they're dropped, and dropping SHALL remove every empty message from the inbox.

#### Scenario: Inbox survives reopening
- **WHEN** a message marked working is saved to the inbox and the store is closed and reopened
- **THEN** the inbox still holds that message with its sender, marked working

#### Scenario: Delivery moves messages
- **WHEN** two messages are in the inbox and the inbox is delivered
- **THEN** the inbox is empty, and the conversation ends with both messages in arrival order

#### Scenario: Delivery takes empty messages along
- **WHEN** an empty message and then a message with text are in the inbox and the inbox is delivered
- **THEN** the inbox is empty, and the conversation ends with the empty message, then the message with text

#### Scenario: Delivery leaves empty messages
- **WHEN** only an empty message is in the inbox and the inbox is delivered
- **THEN** nothing is added to the conversation, and the inbox still holds the empty message

### Requirement: The store keeps the wake ID that ended a hold
The store SHALL save a wake ID in the same transaction as the message that ended its hold, and SHALL report whether it holds a given wake ID, across closing and reopening.

#### Scenario: Wake ID with its message
- **WHEN** a message is saved together with wake ID `w1` and the store is reopened
- **THEN** the store holds both the message and `w1`

### Requirement: The store records whether a reply to the parent is owed
The store SHALL record that a reply is owed in the same transaction that delivers a non-empty message from the agent's parent, by a step or after a `wait`'s result. It SHALL clear the record in the same transaction that saves a response with no tool calls. The record SHALL survive closing and reopening.

#### Scenario: Owed after delivery
- **WHEN** a message from the parent is delivered and the store is reopened
- **THEN** a reply is owed

#### Scenario: Cleared by the reply
- **WHEN** a reply is owed and a response with no tool calls is saved
- **THEN** no reply is owed

### Requirement: The outbox holds replies until the parent has them
The store SHALL keep an outbox of replies for the parent, each with its text and whether it's marked working, in the order saved, across closing and reopening. A response with no tool calls and its reply SHALL be saved in one transaction, the reply marked working when anything is outstanding or the inbox holds a non-empty message. An entry SHALL leave the outbox only when it's deleted.

#### Scenario: Reply saved with its response
- **WHEN** a response with no tool calls is saved with the reply "done" while nothing is outstanding
- **THEN** the conversation ends with the response, and the outbox holds "done", not marked working

#### Scenario: A reply while a job runs
- **WHEN** a response with no tool calls is saved with the reply "Drafting." while `job-1` is outstanding
- **THEN** the outbox holds "Drafting." marked working

#### Scenario: Outbox survives reopening
- **WHEN** two replies are in the outbox and the store is reopened
- **THEN** the outbox holds both in order

#### Scenario: A reply while a message waits
- **WHEN** a response with no tool calls is saved with the reply "Drafted." while a non-empty message waits in the inbox and nothing is outstanding
- **THEN** the outbox holds "Drafted." marked working

#### Scenario: Only an empty message waits
- **WHEN** a response with no tool calls is saved with the reply "Done." while the inbox holds only an empty message and nothing is outstanding
- **THEN** the outbox holds "Done.", not marked working

### Requirement: The store records which sub-agents owe a reply
The store SHALL keep the set of sub-agent IDs that owe the agent a reply, across closing and reopening. A final reply SHALL clear the sender once: on delivery for a non-empty reply, by a step or after a `wait`'s result, or on acceptance for an empty reply, since it may never be delivered. The removal SHALL be in the same transaction. A message marked working SHALL never remove its sender. A sub-agent SHALL be recorded before its message is posted, as unsent, until the store is told that the message arrived. One that already owes a reply SHALL stay recorded as it is, unless that reply waits in the inbox. Then the reply SHALL be marked working in the same transaction, since it came before the message about to be sent, and the debt, now for that message alone, SHALL be unsent. Clearing the unsent SHALL remove those alone.

#### Scenario: A reply clears its sender
- **WHEN** `a1` and `a2` owe a reply and a message from `a1` is delivered
- **THEN** only `a2` owes a reply

#### Scenario: An undelivered reply
- **WHEN** `a1` owes a reply and a message from `a1` is accepted but not yet delivered
- **THEN** `a1` still owes a reply

#### Scenario: An empty reply clears its sender at once
- **WHEN** `a1` owes a reply and an empty message from `a1` is accepted
- **THEN** `a1` doesn't owe a reply

#### Scenario: A working reply keeps its sender
- **WHEN** `a1` owes a reply and a message from `a1` marked working is delivered
- **THEN** `a1` still owes a reply

#### Scenario: An empty reply is delivered after a new task is sent
- **WHEN** an empty final reply from `a1` has cleared its debt and a new message is sent to `a1` before that reply is delivered
- **THEN** delivering the old reply leaves the new debt outstanding

#### Scenario: The record survives reopening
- **WHEN** `a1` owes a reply and the store is reopened
- **THEN** `a1` still owes a reply

#### Scenario: A message that never arrived
- **WHEN** `a1` is recorded and the store is never told that its message arrived, `a2` is recorded and it is told, the store is reopened, and the unsent are cleared
- **THEN** only `a2` owes a reply

#### Scenario: A second message that never arrived
- **WHEN** `a1` owes a reply to a message that arrived, is recorded again for a second one, and the unsent are cleared
- **THEN** `a1` still owes a reply

#### Scenario: A reply that waited as its sender was asked for more
- **WHEN** `a1`'s reply waits in the inbox as `a1` is recorded again, and the inbox is delivered
- **THEN** `a1` still owes a reply, and its next one removes it

### Requirement: The store keeps the latest UI version
The store SHALL keep the latest published UI document and its version number. Publishing a document SHALL save it as the next version, counting from 1, in one transaction, and return its number. The store SHALL return the latest version and document, or nothing when none has been published, including after it is closed and opened again.

#### Scenario: Two publishes and a reopen
- **WHEN** two documents are published and the store is closed and reopened
- **THEN** the latest is the second document, as version 2

### Requirement: Answering a wait delivers the inbox after its result
The store SHALL answer a `wait` call in one transaction: it SHALL save the call's result, then move every inbox message, empty ones included, into the conversation in arrival order, then save the message from `runtime` when a job is still running. A crash SHALL leave either all of that done or none of it.

#### Scenario: Answering a wait
- **WHEN** two messages are in the inbox and a `wait` call is answered from it
- **THEN** the call's result is followed by both messages, in arrival order, and the inbox is empty

#### Scenario: Failure while answering
- **WHEN** answering a `wait` fails partway through
- **THEN** the inbox still holds its messages, and the call has no result

### Requirement: The store records outstanding jobs with their commands
The store SHALL keep the agent's outstanding jobs, each with its ID, its command cut to 80 characters, and the call it holds open when it runs in the foreground, beside the sub-agents that owe a reply, across closing and reopening. Delivering a message from a job SHALL remove it in the same transaction, as for a sub-agent. Answering a held call from its job's message SHALL save the result, remove the message from the inbox and remove the job, in one transaction. Moving a held call to the background SHALL save its result and keep the job outstanding with no call, in one transaction. Stopping a job SHALL save a given result for the call it holds, if any, and remove the job, in one transaction. A job's number SHALL count from 1 for each agent and never be reused.

#### Scenario: A job's message clears it
- **WHEN** `job-1` and `job-2` are outstanding and a message from `job-1` is delivered
- **THEN** only `job-2` is outstanding

#### Scenario: A held call is answered
- **WHEN** `job-1` holds call `c1` and its message is in the inbox, and the call is answered from it
- **THEN** the conversation ends with `c1`'s result holding the message, the inbox is empty, and `job-1` isn't outstanding

#### Scenario: A held call moves to the background
- **WHEN** `job-1` holds call `c1` and the call is moved to the background
- **THEN** the conversation ends with `c1`'s result, and `job-1` is still outstanding, holding no call

#### Scenario: Numbers aren't reused
- **WHEN** `job-1` has reported and the store is reopened, and a new job is started
- **THEN** the new job is `job-2`

#### Scenario: A long command
- **WHEN** a job starts with a command of 200 characters
- **THEN** the store keeps its first 80 characters as the job's command

### Requirement: The store records whether the parent was told the agent is working
The store SHALL record, in the same transaction that queues a reply, whether that reply was marked working, across closing and reopening. Dropping empty messages SHALL, in the same transaction, queue an empty reply not marked working when nothing is outstanding and the last reply was marked working, and say whether it did.

#### Scenario: The last work ends empty
- **WHEN** a reply marked working was queued while `a2` was outstanding, an empty message from `a2` is accepted, and empty messages are dropped
- **THEN** the outbox holds the working reply, then an empty reply not marked working

#### Scenario: Only once
- **WHEN** empty messages are dropped again after that
- **THEN** nothing more is queued
