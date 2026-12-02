## MODIFIED Requirements

### Requirement: The inbox holds messages until they're delivered
The store SHALL keep an inbox of accepted messages, each with its sender and text, in arrival order, across closing and reopening. Delivering SHALL move every inbox message into the conversation in arrival order in one transaction, so a message is either in the inbox or in the conversation, never both and never neither. A delivery SHALL move empty messages only together with a non-empty one. Until then they SHALL stay in the inbox until they're dropped, and dropping SHALL remove every empty message from the inbox.

#### Scenario: Inbox survives reopening
- **WHEN** a message is saved to the inbox and the store is closed and reopened
- **THEN** the inbox still holds that message with its sender

#### Scenario: Delivery moves messages
- **WHEN** two messages are in the inbox and the inbox is delivered
- **THEN** the inbox is empty, and the conversation ends with both messages in arrival order

#### Scenario: Delivery takes empty messages along
- **WHEN** an empty message and then a message with text are in the inbox and the inbox is delivered
- **THEN** the inbox is empty, and the conversation ends with the empty message, then the message with text

#### Scenario: Delivery leaves empty messages
- **WHEN** only an empty message is in the inbox and the inbox is delivered
- **THEN** nothing is added to the conversation, and the inbox still holds the empty message

### Requirement: The store records whether a reply to the parent is owed
The store SHALL record that a reply is owed in the same transaction that delivers a non-empty message from the agent's parent into the conversation. It SHALL clear the record in the same transaction that saves a turn's end as an answer, and keep it when the turn ends in a note. The record SHALL survive closing and reopening.

#### Scenario: Owed after delivery
- **WHEN** a message from the parent is delivered and the store is reopened
- **THEN** a reply is owed

#### Scenario: Cleared by the reply
- **WHEN** a reply is owed and a turn's end is saved as an answer
- **THEN** no reply is owed

#### Scenario: Kept by a note
- **WHEN** a reply is owed and a turn's end is saved as a note
- **THEN** a reply is still owed

### Requirement: The outbox holds replies until the parent has them
The store SHALL keep an outbox of replies for the parent, in the order saved, across closing and reopening. A turn's end saved as an answer and its reply SHALL be saved in one transaction. An entry SHALL leave the outbox only when it's deleted.

#### Scenario: Reply saved with its response
- **WHEN** a turn's end is saved as an answer with the reply "done"
- **THEN** the conversation ends with the response, and the outbox holds "done"

#### Scenario: Outbox survives reopening
- **WHEN** two replies are in the outbox and the store is reopened
- **THEN** the outbox holds both in order

### Requirement: The store records which sub-agents owe a reply
The store SHALL keep the set of sub-agent IDs that owe the agent a reply, across closing and reopening. Delivering a message SHALL remove its sender from the set in the same transaction. Accepting an empty message SHALL remove its sender in the same transaction that saves the message, since an empty message may never be delivered. A non-empty message SHALL keep its sender in the set until it's delivered.

#### Scenario: A reply clears its sender
- **WHEN** `a1` and `a2` owe a reply and a message from `a1` is delivered
- **THEN** only `a2` owes a reply

#### Scenario: An undelivered reply
- **WHEN** `a1` owes a reply and a message from `a1` is accepted but not yet delivered
- **THEN** `a1` still owes a reply

#### Scenario: An empty reply clears its sender at once
- **WHEN** `a1` owes a reply and an empty message from `a1` is accepted
- **THEN** `a1` doesn't owe a reply

#### Scenario: The record survives reopening
- **WHEN** `a1` owes a reply and the store is reopened
- **THEN** `a1` still owes a reply

## ADDED Requirements

### Requirement: The store records outstanding jobs with their commands
The store SHALL keep the agent's outstanding jobs, each with its ID and its command, cut to 80 characters, beside the sub-agents that owe a reply, across closing and reopening. Delivering a message from a job SHALL remove it in the same transaction, as for a sub-agent. A job's number SHALL count from 1 for each agent and never be reused.

#### Scenario: A job's message clears it
- **WHEN** `job-1` and `job-2` are outstanding and a message from `job-1` is delivered
- **THEN** only `job-2` is outstanding

#### Scenario: Numbers aren't reused
- **WHEN** `job-1` has reported and the store is reopened, and a new job is started
- **THEN** the new job is `job-2`

#### Scenario: A long command
- **WHEN** a job starts with a command of 200 characters
- **THEN** the store keeps its first 80 characters as the job's command

## REMOVED Requirements

### Requirement: The inbox can be delivered as a wait's result
**Reason**: `wait` is removed from the loop (see `agent-loop`).
**Migration**: None. Messages are delivered into the conversation.
