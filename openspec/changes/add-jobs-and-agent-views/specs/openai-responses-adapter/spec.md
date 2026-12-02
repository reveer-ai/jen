## MODIFIED Requirements

### Requirement: jen items map to Responses input
The adapter SHALL send user and assistant messages as messages with that role and text, an assistant message marked as a note included, tool calls as function calls with the same call id, name and JSON-encoded input, and tool results as function call outputs with the same call id and output. A received message SHALL be sent as a user message whose text is `From: <sender>`, a blank line, then the message's text. A received message with an empty sender SHALL be sent as a user message holding only its text. An assistant message with empty text, which only marks where a turn ended, SHALL be left out.

#### Scenario: A tool exchange is sent
- **WHEN** the conversation holds a user message, a tool call with id `c1` and input `{"key": "a"}`, and a result for `c1`
- **THEN** the request input is a user message, a function call with call id `c1` and arguments encoding `{"key": "a"}`, and a function call output for `c1`

#### Scenario: A received message is sent
- **WHEN** the conversation holds a user message "hi" from `a1b2c3d4e5f6`
- **THEN** the request input is a user message whose text is `From: a1b2c3d4e5f6`, a blank line, then `hi`

#### Scenario: A message with no sender
- **WHEN** the conversation holds a user message "hi" with an empty sender
- **THEN** the request input is a user message whose text is `hi`

#### Scenario: A note is sent
- **WHEN** the conversation holds an assistant message "Running the tests." marked as a note
- **THEN** the request input is an assistant message whose text is `Running the tests.`, with nothing marking it as a note

#### Scenario: An empty assistant message
- **WHEN** the conversation holds a user message, an assistant message with empty text, and another user message
- **THEN** the request input is the two user messages
