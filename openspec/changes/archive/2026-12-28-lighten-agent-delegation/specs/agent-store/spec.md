# agent-store Delta

## MODIFIED Requirements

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

### Requirement: Answering a wait delivers the inbox after its result
The store SHALL answer a `wait` call in one transaction: it SHALL save the call's result, then move every inbox message, empty ones included, into the conversation in arrival order, then save the message from `runtime` when a job is still running. A crash SHALL leave either all of that done or none of it.

#### Scenario: Answering a wait
- **WHEN** two messages are in the inbox and a `wait` call is answered from it
- **THEN** the call's result is followed by both messages, in arrival order, and the inbox is empty

#### Scenario: Failure while answering
- **WHEN** answering a `wait` fails partway through
- **THEN** the inbox still holds its messages, and the call has no result
