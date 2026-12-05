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
When an agent's container exits and won't be restarted, the runtime SHALL send its parent, from the agent itself, `My process kept exiting and its restarts ran out, so I've stopped. Message me to start me again.`, starting the parent first if it's stopped. It comes from the agent, as its last word, so the parent stops counting it as outstanding, as a sub-agent's own notice that it gave up on its model does. A root agent's exhausted restarts SHALL send nothing.

#### Scenario: A child keeps crashing
- **WHEN** a sub-agent's process keeps exiting until its restarts run out
- **THEN** its parent receives that notice from the sub-agent's ID, not marked working

#### Scenario: A parent waiting on the child
- **WHEN** a parent waits on its sub-agent `a1` alone, and `a1`'s restarts run out
- **THEN** the parent's `wait` is answered, and `a1` is no longer outstanding

#### Scenario: A root keeps crashing
- **WHEN** a root agent's restarts run out
- **THEN** no message is sent, and the owner sees it as `stopped`

### Requirement: The runtime tells a started agent its sub-agents are stopped
When the runtime starts an agent that has stopped children, for a message or an explicit start, it SHALL send the agent, from each stopped child in turn, `I was stopped, and I'm still stopped. Message me to start me again.`, so the agent stops counting that child as outstanding. When it starts a parent to report a child whose restarts ran out, that child's notice SHALL be the one above, and the parent's other stopped children SHALL each send this one after it. That start SHALL always hold the agent's loop until the first notice arrives, and the runtime SHALL give up on the rest at the first that fails.

#### Scenario: Explicit start with stopped children
- **WHEN** the owner stops a root agent with children `a1` and `a2` and then starts the root
- **THEN** the root is started with `JEN_WAKE`, receives that notice from `a1` and then from `a2` as its only messages, and both stay stopped

#### Scenario: A message wakes an agent whose sub-agent was working
- **WHEN** the owner stops a root while it waits on `a1`, then messages the root
- **THEN** the root receives the owner's message, then `a1`'s notice, its `wait` is answered, and `a1` is no longer outstanding

## ADDED Requirements

### Requirement: Reading a stopped agent's conversation starts it held
When the target of `GET /agents/:id/conversation` is stopped, the runtime SHALL start it, in the same order as every other tree operation, with a new `JEN_WAKE`, so its loop holds until a message arrives, and then relay the request. Its sub-agents SHALL stay stopped. If the start fails, the request SHALL fail as a failed start does.

#### Scenario: A parent reads a stopped sub-agent
- **WHEN** an agent requests the conversation of its stopped sub-agent
- **THEN** it gets the items, and the sub-agent is running with its loop held and no model call made

#### Scenario: A message after the read
- **WHEN** a sub-agent started by a read is then sent a message
- **THEN** its loop runs, and the message reaches its model
