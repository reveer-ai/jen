## MODIFIED Requirements

### Requirement: Requests to an agent are relayed
`POST /agents/:id/messages`, `GET /agents/:id/events`, `GET /agents/:id/conversation` and `GET /agents/:id/ui` SHALL be relayed to that agent's `agent-protocol` `/messages`, `/events`, `/conversation` and `/ui`, passing the body, the query and `Last-Event-ID` through and streaming the agent's response back unchanged. The caller SHALL NOT need, or ever receive, the agent's token. If the agent's response breaks off, the caller's response SHALL end too. `GET /agents/:id/ui` SHALL be refused with `403` unless the agent is a root whose grant has `workspace`.

#### Scenario: The owner talks to a root agent
- **WHEN** the owner posts a message to `/agents/:id/messages` for a running root agent
- **THEN** it gets `202` once the message is saved, and `/agents/:id/events` streams the conversation, including the agent's reply

#### Scenario: A stopped agent
- **WHEN** the owner posts a message to a stopped agent
- **THEN** the agent is started and the message relayed to it

#### Scenario: An agent stops while its events stream
- **WHEN** a caller is reading `/agents/:id/events` and the agent stops or crashes
- **THEN** the caller's stream ends, so it can reconnect

#### Scenario: A parent reads a sub-agent's conversation
- **WHEN** an agent requests `/agents/<sub-agent>/conversation?limit=10` with its own token
- **THEN** it gets the sub-agent's latest 10 items

#### Scenario: A sub-agent's UI
- **WHEN** the owner requests `/agents/:id/ui` for a sub-agent
- **THEN** it gets `403`

#### Scenario: The UI of a root without workspace
- **WHEN** the owner requests `/agents/:id/ui` for a root whose grant has no `workspace`
- **THEN** it gets `403`

### Requirement: Every relayed message carries its true sender
The runtime SHALL add `Jen-From: <caller>` to every relayed `POST /agents/:id/messages`, where the caller is the agent the token belongs to or `owner`. A `Jen-From` header sent by the caller SHALL NOT reach the agent. The message body SHALL pass through unchanged.

#### Scenario: A forged sender
- **WHEN** an agent posts a message to its child with the header `Jen-From: owner`
- **THEN** the child receives the message from the agent's own ID

#### Scenario: Urgent passes through
- **WHEN** the owner posts `{"text": "stop", "urgent": true}`, a field no agent reads any more, to a running root agent
- **THEN** the agent receives the body unchanged, from `owner`

### Requirement: A start with messages holds the agent until they arrive
When the runtime starts an agent to deliver a message, it SHALL give the container a new random `JEN_WAKE`, and relay the waking message. Before it starts anything, it SHALL read the whole message and refuse one the agent would refuse, as the agent would: `413` over 1 MiB, and `400` for a body that isn't JSON, a `text` that isn't a string or a `working` that isn't true or false, after any refusal of the caller. A message it reads whole SHALL be relayed even if its caller hangs up. A start with nothing to deliver SHALL set no `JEN_WAKE`. The runtime SHALL send a started agent nothing of its stopped sub-agents: the agent asks about those that owe it a reply as it starts.

#### Scenario: Woken by a message
- **WHEN** a stopped agent with stopped children is sent a message
- **THEN** it is started with `JEN_WAKE`, receives the message alone, and its children stay stopped

#### Scenario: A message the agent would refuse
- **WHEN** the owner posts a body that isn't JSON to a stopped agent
- **THEN** it gets `400`, and the agent stays stopped

#### Scenario: Plain start
- **WHEN** the owner starts a stopped agent, with or without stopped children
- **THEN** it is started without `JEN_WAKE`, and is sent nothing

## ADDED Requirements

### Requirement: Reading a stopped agent's conversation leaves it stopped
When the target of `GET /agents/:id/conversation` is stopped, the runtime SHALL start a reader for it, in the same order as every other tree operation, and then relay the request. A reader SHALL be the agent's container started with `JEN_READ_ONLY=1`, no `JEN_WAKE`, no credential and no workspace container, and SHALL serve only `GET /conversation`. While it runs, the agent SHALL be listed and described as stopped, its token SHALL authorize nothing at the runtime, and a later read SHALL reuse it. A message or a start SHALL replace it with the agent, as for any stopped agent, and a stop SHALL remove it, as SHALL a stop of an ancestor already stopped. A reader that has served nothing for 10 minutes SHALL end, and the next read SHALL start another. Its sub-agents SHALL stay stopped. If starting it fails, the request SHALL fail as a failed start does.

#### Scenario: A parent reads a stopped sub-agent
- **WHEN** an agent requests the conversation of its stopped sub-agent
- **THEN** it gets the items, no model call is made, and `GET /agents` lists the sub-agent as stopped

#### Scenario: A message after the read
- **WHEN** a sub-agent read while stopped is then sent a message
- **THEN** the reader is replaced by the agent, started with `JEN_WAKE`, and the message reaches its model

### Requirement: The runtime nudges a parent when its sub-agent stops or goes
When an agent stops, is deleted, or exits with no restart left, and its parent is a running agent, the runtime SHALL send `POST /check` to the parent's protocol with the parent's token, outside the order of tree operations, giving up after 10 seconds. A stop or delete of a subtree SHALL nudge only the running parent outside it, and none when that parent is the caller, whose own call clears what it was owed. A read that replaces the container of an agent that exited for good SHALL nudge as that exit does, since the read may come before the runtime sees the exit. Stopping an agent that was already stopped, and a reader's exit, SHALL nudge nothing. A nudge SHALL carry nothing else, and a failed one SHALL be reported to the runtime's log and hold up nothing.

#### Scenario: A child's restarts run out
- **WHEN** a sub-agent's process exits for good while its parent runs
- **THEN** its workspace container is removed, the parent is nudged, and nothing is started

#### Scenario: The owner stops a child
- **WHEN** the owner stops a running sub-agent of a running agent
- **THEN** the agent is nudged once

## REMOVED Requirements

### Requirement: The runtime tells a started agent its sub-agents are stopped
**Reason**: An agent started again could keep waiting for good on a sub-agent stopped with it, whichever way the runtime sent the notice: from `runtime`, which cleared nothing, or from each child, which a start by a read of the conversation skipped and a failed send lost. An agent now asks about the sub-agents that owe it a reply as it starts.
**Migration**: None. The parent finds a sub-agent that owes a reply and is stopped or gone at startup or by polling (`agent-loop`, "The agent finds the sub-agents that owe a reply and can't give it").

### Requirement: The runtime tells a parent its child's restarts ran out
**Reason**: A message about the stop, delayed until the parent had heard of the stop from its own check and sent new work, settled that new work. The runtime now nudges the parent to check, which carries no news of its own.
**Migration**: None. The runtime still removes the exhausted agent's workspace container and keeps its files, and nudges its running parent (see "The runtime nudges a parent when its sub-agent stops or goes").

### Requirement: A message from the runtime has a deadline
**Reason**: The runtime no longer sends notices on an agent's behalf.
**Migration**: None.
