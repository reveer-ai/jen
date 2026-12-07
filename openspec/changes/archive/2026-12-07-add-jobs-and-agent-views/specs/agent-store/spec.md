## MODIFIED Requirements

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

### Requirement: The outbox holds replies until the parent has them
The store SHALL keep an outbox of replies for the parent, each with its text and whether it's marked working, in the order saved, across closing and reopening. A response with no tool calls and its reply SHALL be saved in one transaction, the reply marked working when anything is outstanding. An entry SHALL leave the outbox only when it's deleted.

#### Scenario: Reply saved with its response
- **WHEN** a response with no tool calls is saved with the reply "done" while nothing is outstanding
- **THEN** the conversation ends with the response, and the outbox holds "done", not marked working

#### Scenario: A reply while a job runs
- **WHEN** a response with no tool calls is saved with the reply "Drafting." while `job-1` is outstanding
- **THEN** the outbox holds "Drafting." marked working

#### Scenario: Outbox survives reopening
- **WHEN** two replies are in the outbox and the store is reopened
- **THEN** the outbox holds both in order

### Requirement: The store records which sub-agents owe a reply
The store SHALL keep the set of sub-agent IDs that owe the agent a reply, across closing and reopening. A final reply SHALL clear the sender once: on delivery for a non-empty reply, by a step or after a `wait`'s result, or on acceptance for an empty reply, since it may never be delivered. The removal SHALL be in the same transaction. A message marked working SHALL never remove its sender.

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

### Requirement: The store records whether a reply to the parent is owed
The store SHALL record that a reply is owed in the same transaction that delivers a non-empty message from the agent's parent, by a step or after a `wait`'s result. It SHALL clear the record in the same transaction that saves a response with no tool calls. The record SHALL survive closing and reopening.

#### Scenario: Owed after delivery
- **WHEN** a message from the parent is delivered and the store is reopened
- **THEN** a reply is owed

#### Scenario: Cleared by the reply
- **WHEN** a reply is owed and a response with no tool calls is saved
- **THEN** no reply is owed

## ADDED Requirements

### Requirement: Answering a wait delivers the inbox after its result
The store SHALL answer a `wait` call in one transaction: it SHALL save the call's result, then move every inbox message, empty ones included, into the conversation in arrival order, then save the message from `runtime` when anything is still outstanding. A crash SHALL leave either all of that done or none of it.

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

## REMOVED Requirements

### Requirement: The inbox can be delivered as a wait's result
**Reason**: A `wait`'s result no longer holds its messages; they follow it in the conversation.
**Migration**: See "Answering a wait delivers the inbox after its result".
