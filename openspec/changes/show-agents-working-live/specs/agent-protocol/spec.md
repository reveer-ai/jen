## MODIFIED Requirements

### Requirement: The event stream says when it has caught up
Whenever `GET /events` has sent every item saved so far, it SHALL send an event of type `synced` whose `data` is `{"seq": <n>, "working": <bool>}`, where `n` is the position of the last item the stream has sent, or 0 if none, and `working` says whether the agent is working, as `agent-loop` says. While `working` is true, `data` SHALL also hold `"workingFor": <ms>`, the milliseconds since the agent last started working, measured when the event is sent. It SHALL send one when it opens, after any history it resumes, after each later batch of items, and whenever `working` changes. A `synced` SHALL never come between items saved in the same step.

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

#### Scenario: How long it has been working
- **WHEN** a client opens the stream on an agent that started working on a message 30 seconds before
- **THEN** its first `synced` has `working` true and a `workingFor` of about 30000, and a `synced` with `working` false has no `workingFor`
