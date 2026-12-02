## MODIFIED Requirements

### Requirement: An invalid message is rejected
A `POST /messages` whose body isn't JSON or whose `text` isn't a string SHALL get status 400 with a JSON body `{"error": "<message>"}`, and SHALL save nothing. Empty `text` SHALL be accepted: it's an empty reply. A body larger than 1 MiB SHALL get status 413, and the agent SHALL stop reading it once it passes that size. A client still sending when the connection closes may see the connection reset instead of the 413.

#### Scenario: Text isn't a string
- **WHEN** a client posts `{"text": 5}`
- **THEN** it gets 400 and the inbox and conversation are unchanged

#### Scenario: Empty text
- **WHEN** a client posts `{"text": ""}`
- **THEN** it gets 202, and the agent handles it as an empty message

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
`POST /messages` with a JSON body `{"text": "<message>"}` SHALL save the message, with its sender, in the agent's inbox, and answer status 202 once it's saved. Any other field in the body SHALL be ignored. The response SHALL hold no reply: replies arrive later as messages or on the event stream.

#### Scenario: Message to an idle agent
- **WHEN** a client posts `{"text": "hello"}` to an idle agent
- **THEN** it gets 202 once the message is saved, and the agent starts working on it

#### Scenario: Acknowledged means durable
- **WHEN** a client gets 202 for a message and the agent's process is killed straight after
- **THEN** the message is in the store when the agent next starts, and the agent works on it

#### Scenario: An old urgent field
- **WHEN** a client posts `{"text": "stop", "urgent": true}` while the agent runs a tool call
- **THEN** it gets 202, the tool call runs to its end, and the message reaches the model at the next step

### Requirement: Unknown routes are not found
A request with a valid token to any route other than `POST /messages`, `GET /events`, `GET /conversation`, `GET /page` and `GET /ui` SHALL get status 404 with a JSON error body.

Any request that fails unexpectedly SHALL end with that request, and SHALL NOT stop the agent.

#### Scenario: Unknown path
- **WHEN** a client sends `GET /status` with the token
- **THEN** it gets 404

#### Scenario: A target that looks like a host
- **WHEN** a client sends a request whose target is `//`, with the token
- **THEN** it gets 404, and the agent keeps serving

## ADDED Requirements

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

#### Scenario: A note
- **WHEN** the conversation holds an assistant message saved as a note
- **THEN** its item in the answer is marked as a note
