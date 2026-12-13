# agent-protocol Specification

## Purpose
Defines how clients talk to a jen agent over HTTP: sending it a message, watching its conversation on an event stream and resuming that stream, and the token every request carries. Users, other agents and the UI all use this one protocol.

## Requirements

### Requirement: Every request carries the agent's token
The agent SHALL serve a request only when its `Authorization` header is `Bearer` followed by the agent's token. Any other request SHALL get status 401 with a `WWW-Authenticate: Bearer` header, and SHALL have no effect on the conversation.

#### Scenario: Missing token
- **WHEN** a client sends a message without an `Authorization` header
- **THEN** it gets 401 and the stored conversation is unchanged

#### Scenario: Wrong token
- **WHEN** a client opens the event stream with a bearer token that isn't the agent's
- **THEN** it gets 401 and no events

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

### Requirement: The event stream sends the conversation
`GET /events` SHALL respond with status 200 and a `text/event-stream` body that stays open. Each conversation item SHALL be one event of type `item`. Its `data` SHALL be the item as JSON, and its `id` SHALL be the item's position in the conversation. Without a `Last-Event-ID` header, the stream SHALL begin with the first item.

#### Scenario: New client
- **WHEN** a client opens the stream on a conversation of two turns
- **THEN** it receives every item of both turns in order, each as an `item` event whose `id` is the item's position

#### Scenario: Empty conversation
- **WHEN** a client opens the stream before any message
- **THEN** the stream stays open and sends no `item` events

### Requirement: The event stream resumes after the last event seen
When `GET /events` carries a `Last-Event-ID` header, the stream SHALL begin with the first item after that position, and SHALL send nothing at or before it.

#### Scenario: Reconnect
- **WHEN** a client that received items up to position 2 reopens the stream with `Last-Event-ID: 2` on a conversation of four items
- **THEN** it receives items 3 and 4 and no others

### Requirement: The event stream sends only saved items
Every open stream SHALL receive each item once it's saved, in order, with none missed or repeated. Each model response, tool call result and delivered message SHALL be sent as soon as it's saved, not when its turn ends. A received message SHALL be sent once it's delivered, not when it arrives in the inbox. A turn that fails SHALL keep the items it already sent.

#### Scenario: Live turn
- **WHEN** a stream is open and the model calls a tool and then answers
- **THEN** the stream receives the tool call before the tool runs, its result once the tool finishes, and the answer once it's saved, in order

#### Scenario: Several watchers
- **WHEN** two streams are open and items are saved
- **THEN** each receives every item once

#### Scenario: Failed turn
- **WHEN** a stream is open and a model call fails after a tool call and its result were saved
- **THEN** the stream has received the tool call and its result, and receives no item for the failed call

### Requirement: A watcher that stops reading doesn't grow the agent's memory
When a client stops reading its event stream, the agent SHALL stop sending to that stream once the stream's buffer is full, and SHALL resume where it stopped once the client reads again. What it holds for the stream SHALL stay bounded, however many items are saved meanwhile. Other streams and requests SHALL be served normally.

#### Scenario: Stalled watcher
- **WHEN** a client opens the stream on a long conversation and reads nothing while more turns are saved
- **THEN** the agent's buffer for that stream stays bounded, other watchers and messages are served normally, and once the client reads it receives every item in order, with none missed or repeated

### Requirement: A quiet event stream is kept alive
While a stream has nothing to send, the agent SHALL write an SSE comment line at least every 15 seconds.

#### Scenario: Idle stream
- **WHEN** a stream is open and no turn runs for 15 seconds
- **THEN** the client receives a comment line within that time

### Requirement: Unknown routes are not found
A request with a valid token to any route other than `POST /messages`, `GET /events`, `GET /conversation`, `POST /check`, `GET /page` and `GET /ui` SHALL get status 404 with a JSON error body.

Any request that fails unexpectedly SHALL end with that request, and SHALL NOT stop the agent.

#### Scenario: Unknown path
- **WHEN** a client sends `GET /status` with the token
- **THEN** it gets 404

#### Scenario: A target that looks like a host
- **WHEN** a client sends a request whose target is `//`, with the token
- **THEN** it gets 404, and the agent keeps serving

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

### Requirement: A message during work is accepted
A `POST /messages` that arrives while the agent is working SHALL be saved to the inbox and answered 202, like any other. The agent SHALL NOT refuse a message because it is busy.

#### Scenario: Message during a turn
- **WHEN** a client posts a message while the agent is waiting on a model call
- **THEN** it gets 202, and the message reaches the model on a later model call

### Requirement: Every message carries its sender
The agent SHALL take a message's sender from its `Jen-From` header, which only the runtime sets. A `POST /messages` without a non-empty `Jen-From` SHALL get status 400 and save nothing. The sender SHALL be kept with the message and shown on the event stream once the message is delivered. When `Jen-From-Name` is present, the agent SHALL decode it and keep it with the message as the sender's name, shown on the event stream as `fromName`.

#### Scenario: No sender
- **WHEN** a client with the agent's token posts a message without `Jen-From`
- **THEN** it gets 400 and the inbox is unchanged

#### Scenario: Sender recorded
- **WHEN** a message arrives with `Jen-From: owner`
- **THEN** once delivered it appears on the event stream as a user message whose `from` is `owner`

#### Scenario: Sender's name recorded
- **WHEN** a message arrives with `Jen-From: 3f9a12bc4d5e` and `Jen-From-Name: Release%202.3`
- **THEN** once delivered it appears on the event stream with `from` `3f9a12bc4d5e` and `fromName` `Release 2.3`

### Requirement: Model failures are sent as error events
Each failed model call SHALL be sent to every open event stream as an event of type `error` whose `data` is `{"message": "<error>"}`, with no `id`. Nothing SHALL be saved for it.

#### Scenario: Model unreachable
- **WHEN** a stream is open and a model call fails
- **THEN** the stream receives an `error` event with the failure's message and no `id`, and no item is saved

### Requirement: A root agent that gave up tells every watcher
While a root agent has stopped trying after its model kept failing, every event stream already open, and every one opened later, SHALL receive the agent's failure notice as an `error` event whose `data` is `{"message": "<notice>", "gaveUp": true}`. No other `error` event SHALL carry `gaveUp`. Once the agent accepts a message, which makes it try again, new streams SHALL NOT receive it.

#### Scenario: Owner connects after the failure
- **WHEN** a root agent has given up on its model, and the owner then opens its event stream
- **THEN** after the saved items, the stream receives an `error` event holding the notice, with `gaveUp` true

#### Scenario: Watching as it gives up
- **WHEN** a stream is open while a root agent's model calls fail until it gives up
- **THEN** the stream receives an `error` event for each failed call without `gaveUp`, then the notice with `gaveUp` true

#### Scenario: Messaged again
- **WHEN** the owner messages a root that gave up, and its model calls still fail
- **THEN** a stream opened while it retries receives no notice

#### Scenario: After recovery
- **WHEN** the owner messages the root, and its next model call succeeds
- **THEN** a stream opened afterwards receives no notice

### Requirement: The agent serves its page and its UI
`GET /page` SHALL answer `200` with jen's fixed page as `text/html`, with its Content Security Policy and `Cache-Control: no-store`. `GET /ui` SHALL answer `200` with `{"version": <n>, "document": "<html>"}` as `application/json`: the latest published version, or version 0, the textbox, when none has been published. Both SHALL require the agent's token, as every route does.

#### Scenario: Before any publish
- **WHEN** a client requests `/ui` from an agent that has published nothing
- **THEN** it gets version 0 and the textbox's document

#### Scenario: After a publish
- **WHEN** a client requests `/ui` after the agent published version 2
- **THEN** it gets version 2 and its document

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

### Requirement: The event stream says how long the agent has been working
While `working` is true, every `synced` event's `data` SHALL also hold `"workingFor": <ms>`, the milliseconds since the agent last started working, measured when the event is sent, so a client can show how long without its clock and the agent's agreeing. A `synced` with `working` false SHALL NOT hold it.

#### Scenario: How long it has been working
- **WHEN** a client opens the stream on an agent that started working on a message 30 seconds before
- **THEN** its first `synced` has `working` true and a `workingFor` of about 30000, and a `synced` with `working` false has no `workingFor`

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
