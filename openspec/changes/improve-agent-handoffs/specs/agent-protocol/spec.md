## MODIFIED Requirements

### Requirement: The agent serves its conversation in pages
`GET /conversation` SHALL answer `200` with `{"items": [{"seq", "item"}, …]}`: the saved items before position `before`, or the latest when `before` is left out, at most `limit` of them, from 1 to 200 and 50 when left out, oldest first. For a call addressing a sub-agent whose name the store knows, the entry SHALL also include `targetName` beside `item`. It SHALL get `400` when `before` or `limit` isn't a whole number in range.

#### Scenario: The latest items
- **WHEN** a client requests `/conversation?limit=2` from an agent whose conversation has five items
- **THEN** it gets items 4 and 5, in that order, each with its position

#### Scenario: Paging back
- **WHEN** a client requests `/conversation?before=4&limit=2`
- **THEN** it gets items 2 and 3

#### Scenario: A message to a named worker
- **WHEN** a page contains only a call to send Writer a message and the agent has checked that Writer is its child
- **THEN** the entry has `targetName` set to `Writer` and the saved call still holds the original arguments

#### Scenario: A bad limit
- **WHEN** a client requests `/conversation?limit=500`
- **THEN** it gets 400
