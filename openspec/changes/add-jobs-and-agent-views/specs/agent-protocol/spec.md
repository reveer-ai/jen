## MODIFIED Requirements

### Requirement: An invalid message is rejected
A `POST /messages` whose body isn't JSON, whose `text` isn't a string, or whose `working` is set and isn't a boolean SHALL get status 400 with a JSON body `{"error": "<message>"}`, and SHALL save nothing. Empty `text` SHALL be accepted: it's an empty reply. A body larger than 1 MiB SHALL get status 413, and the agent SHALL stop reading it once it passes that size. A client still sending when the connection closes may see the connection reset instead of the 413.

#### Scenario: Text isn't a string
- **WHEN** a client posts `{"text": 5}`
- **THEN** it gets 400 and the inbox and conversation are unchanged

#### Scenario: Empty text
- **WHEN** a client posts `{"text": ""}`
- **THEN** it gets 202, and the agent handles it as an empty message

#### Scenario: Working isn't a boolean
- **WHEN** a client posts `{"text": "done", "working": "yes"}`
- **THEN** it gets 400 and the inbox and conversation are unchanged

#### Scenario: Not JSON
- **WHEN** a client posts a body that isn't JSON
- **THEN** it gets 400 and the inbox and conversation are unchanged

#### Scenario: Urgent isn't a boolean
- **WHEN** a client posts `{"text": "stop", "urgent": "yes"}`
- **THEN** it gets 202, since `urgent` is no longer read

#### Scenario: Oversized body
- **WHEN** a client posts a body larger than 1 MiB
- **THEN** it gets 413, the rest isn't read, and the inbox is unchanged

### Requirement: Sending a message puts it in the inbox
`POST /messages` with a JSON body `{"text": "<message>"}` SHALL save the message, with its sender, in the agent's inbox, and answer status 202 once it's saved. `"working": true` SHALL mark it as a reply from an agent still working. Any other field in the body SHALL be ignored. The response SHALL hold no reply: replies arrive later as messages or on the event stream.

#### Scenario: Message to an idle agent
- **WHEN** a client posts `{"text": "hello"}` to an idle agent
- **THEN** it gets 202 once the message is saved, and the agent starts working on it

#### Scenario: Acknowledged means durable
- **WHEN** a client gets 202 for a message and the agent's process is killed straight after
- **THEN** the message is in the store when the agent next starts, and the agent works on it

#### Scenario: A reply from an agent still working
- **WHEN** a sub-agent posts `{"text": "391", "working": true}` to its parent
- **THEN** the parent's inbox holds "391" from the sub-agent, marked working

#### Scenario: An old urgent field
- **WHEN** a client posts `{"text": "stop", "urgent": true}` while the agent runs a tool call
- **THEN** it gets 202, the tool call runs to its end, and the message reaches the model at the next step

### Requirement: Unknown routes are not found
A request with a valid token to any route other than `POST /messages`, `GET /events`, `GET /conversation`, `POST /check`, `GET /page` and `GET /ui` SHALL get status 404 with a JSON error body.

Any request that fails unexpectedly SHALL end with that request, and SHALL NOT stop the agent.

#### Scenario: Unknown path
- **WHEN** a client sends `GET /status` with the token
- **THEN** it gets 404

#### Scenario: A target that looks like a host
- **WHEN** a client sends a request whose target is `//`, with the token
- **THEN** it gets 404, and the agent keeps serving

### Requirement: The event stream says when it has caught up
Whenever `GET /events` has sent every item saved so far, it SHALL send an event of type `synced` whose `data` is `{"seq": <n>, "working": <bool>}`, where `n` is the position of the last item the stream has sent, or 0 if none, and `working` says whether the agent is working, as `agent-loop` says. It SHALL send one when it opens, after any history it resumes, after each later batch of items, and whenever `working` changes. A `synced` SHALL never come between items saved in the same step.

#### Scenario: Opening on history
- **WHEN** a client opens the stream on a conversation of four items, the last the agent's reply
- **THEN** it receives items 1 to 4 and then `synced` with `seq` 4 and `working` false, before anything saved later

#### Scenario: Opening on an empty conversation
- **WHEN** a client opens the stream before any message
- **THEN** it receives `synced` with `seq` 0 and `working` false, and no `item` events

#### Scenario: A step arrives whole
- **WHEN** the agent saves a model response of an assistant message and a tool call while a client watches
- **THEN** the client receives both items and then one `synced`, with no `synced` between them

#### Scenario: Resuming
- **WHEN** a client reopens the stream with `Last-Event-ID: 2` on a conversation of four items
- **THEN** it receives items 3 and 4 and then `synced` with `seq` 4

#### Scenario: A message arrives
- **WHEN** a client watches an agent that has replied, and a message is accepted
- **THEN** the client receives `synced` with the same `seq` and `working` true before any new item

## ADDED Requirements

### Requirement: The runtime's nudge makes the agent check now
Authenticated `POST /check` SHALL answer `202` and start the agent's check on the sub-agents that owe it a reply (`agent-loop`, "The agent finds the sub-agents that owe a reply and can't give it"), or, while a check is under way, one more check once it ends.

#### Scenario: A nudge while waiting
- **WHEN** an agent waiting on `a1` gets `POST /check` after `a1` was stopped
- **THEN** it answers `202`, and its `wait` ends with `a1`'s message that it's stopped, without waiting for the next minute's check

### Requirement: A stopped agent's reader serves only its conversation
An agent started with `JEN_READ_ONLY=1` SHALL serve `GET /conversation` as a running agent does, with the same token, and answer every other route `404`. It SHALL run no loop, post nothing, check nothing and change nothing in its conversation, inbox, outbox or debts. It SHALL end its process once it has served nothing for 10 minutes.

#### Scenario: A message to a reader
- **WHEN** a reader gets `POST /messages`
- **THEN** it answers `404` and its inbox is unchanged

### Requirement: The agent serves its conversation in pages
`GET /conversation` SHALL answer `200` with `{"items": [{"seq", "item"}, …]}`: the saved items before position `before`, or the latest when `before` is left out, at most `limit` of them, from 1 to 200 and 50 when left out, oldest first. It SHALL get `400` when `before` or `limit` isn't a whole number in range.

#### Scenario: The latest items
- **WHEN** a client requests `/conversation?limit=2` from an agent whose conversation has five items
- **THEN** it gets items 4 and 5, in that order, each with its position

#### Scenario: Paging back
- **WHEN** a client requests `/conversation?before=4&limit=2`
- **THEN** it gets items 2 and 3

#### Scenario: A bad limit
- **WHEN** a client requests `/conversation?limit=500`
- **THEN** it gets 400
