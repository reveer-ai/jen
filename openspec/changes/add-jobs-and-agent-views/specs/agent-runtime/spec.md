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

### Requirement: The runtime tells a parent its child's restarts ran out
When an agent's container exits and won't be restarted, and its parent is running, the runtime SHALL send the parent, from the agent itself, `My process kept exiting and its restarts ran out, so I've stopped. Message me to start me again.` It comes from the agent, as its last word, so the parent stops counting it as outstanding, as a sub-agent's own notice that it gave up on its model does. A stopped parent SHALL NOT be started for it, since it finds the agent stopped when it next starts. A root agent's exhausted restarts SHALL send nothing.

#### Scenario: A child keeps crashing
- **WHEN** a sub-agent's process keeps exiting until its restarts run out
- **THEN** its parent receives that notice from the sub-agent's ID, not marked working

#### Scenario: A parent waiting on the child
- **WHEN** a parent waits on its sub-agent `a1` alone, and `a1`'s restarts run out
- **THEN** the parent's `wait` is answered, and `a1` is no longer outstanding

#### Scenario: A stopped parent
- **WHEN** a sub-agent's restarts run out while its parent is stopped
- **THEN** nothing is sent, and the parent stays stopped

#### Scenario: A root keeps crashing
- **WHEN** a root agent's restarts run out
- **THEN** no message is sent, and the owner sees it as `stopped`

### Requirement: A start with messages holds the agent until they arrive
When the runtime starts an agent to deliver a message, it SHALL give the container a new random `JEN_WAKE`, and relay the waking message. A start with nothing to deliver SHALL set no `JEN_WAKE`. The runtime SHALL send a started agent nothing of its stopped sub-agents: the agent asks about those that owe it a reply as it starts.

#### Scenario: Woken by a message
- **WHEN** a stopped agent with stopped children is sent a message
- **THEN** it is started with `JEN_WAKE`, receives the message alone, and its children stay stopped

#### Scenario: Plain start
- **WHEN** the owner starts a stopped agent, with or without stopped children
- **THEN** it is started without `JEN_WAKE`, and is sent nothing

### Requirement: A message from the runtime has a deadline
The runtime SHALL give up on a message it sends to an agent if the agent hasn't answered within 10 seconds, and treat it as a message that couldn't be sent, so no tree operation waits on an agent that never answers.

#### Scenario: An agent takes a notice and never answers
- **WHEN** a parent accepts the request for its sub-agent's crash notice and never responds
- **THEN** the report still ends, and the next tree operation runs

## ADDED Requirements

### Requirement: Reading a stopped agent's conversation starts it held
When the target of `GET /agents/:id/conversation` is stopped, the runtime SHALL start it, in the same order as every other tree operation, with a new `JEN_WAKE`, so its loop holds until a message arrives, and then relay the request. Its sub-agents SHALL stay stopped. If the start fails, the request SHALL fail as a failed start does.

#### Scenario: A parent reads a stopped sub-agent
- **WHEN** an agent requests the conversation of its stopped sub-agent
- **THEN** it gets the items, and the sub-agent is running with its loop held and no model call made

#### Scenario: A message after the read
- **WHEN** a sub-agent started by a read is then sent a message
- **THEN** its loop runs, and the message reaches its model

## REMOVED Requirements

### Requirement: The runtime tells a started agent its sub-agents are stopped
**Reason**: An agent started again could keep waiting for good on a sub-agent stopped with it, whichever way the runtime sent the notice: from `runtime`, which cleared nothing, or from each child, which a start by a read of the conversation skipped and a failed send lost. An agent now asks about the sub-agents that owe it a reply as it starts.
**Migration**: None. A sub-agent that owes a reply and is stopped or gone says so as the agent starts, or within a minute, or within a minute (`agent-loop`, "The agent finds the sub-agents that owe a reply and can't give it").
