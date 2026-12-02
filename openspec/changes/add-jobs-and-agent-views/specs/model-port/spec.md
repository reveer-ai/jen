## MODIFIED Requirements

### Requirement: Conversations are a flat list of items
A conversation SHALL be an ordered list of items, each one of: a message (role `user` or `assistant`, with text, and for a received user message the sender in `from`), a tool call (an id, a tool name and a JSON input), or a tool result (the id of the call it answers, and text output). An assistant message MAY be marked as a note, which a model SHALL treat as any assistant message.

#### Scenario: A tool exchange as items
- **WHEN** the owner asks a question, the model calls a tool, and then answers
- **THEN** the conversation is four items: a user message from `owner`, a tool call, a tool result whose call id matches the tool call's id, and an assistant message

#### Scenario: A note as an item
- **WHEN** an agent ends a turn in a note saying "Running the tests."
- **THEN** the conversation holds `{"type": "message", "role": "assistant", "text": "Running the tests.", "note": true}`

### Requirement: A received message names its sender
A message the agent receives SHALL be a user message carrying `from`: the sender's agent ID, one of the agent's job IDs, `owner` or `runtime`. The agent's own messages SHALL be assistant messages with no `from`.

#### Scenario: Message from a parent
- **WHEN** an agent receives "check the logs" from `owner`
- **THEN** the conversation holds `{"type": "message", "role": "user", "from": "owner", "text": "check the logs"}`

#### Scenario: Message from a job
- **WHEN** an agent's `job-1` ends
- **THEN** the conversation holds a user message whose `from` is `job-1`
