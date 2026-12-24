## MODIFIED Requirements

### Requirement: Conversations are a flat list of items
A conversation SHALL be an ordered list of items, each one of: a message (role `user` or `assistant`, with text, and for a received user message the sender in `from`), a tool call (an id, a tool name and a JSON input), or a tool result (the id of the call it answers and text output). A saved call addressing a sub-agent SHALL carry `targetName` when the conversation gives its name. A result that is a foreground job's message SHALL carry the job ID in `job`. Readers SHALL accept earlier items without either field. Neither field changes the model's tool arguments or output.

#### Scenario: A tool exchange as items
- **WHEN** the owner asks a question, the model calls a tool, and then answers
- **THEN** the conversation is four items: a user message from `owner`, a tool call, a tool result whose call id matches the tool call's id, and an assistant message

#### Scenario: A message to a named worker
- **WHEN** the model addresses a `message_sub_agent` call to the ID it got from spawning Writer
- **THEN** the saved call has `targetName` set to `Writer` and its `input` still holds the ID

#### Scenario: A foreground command ends
- **WHEN** `job-3` finishes while the call `c1` is held open for it
- **THEN** the result holds `callId` of `c1`, `job` of `job-3` and the job's message as its output

#### Scenario: Another message interrupts the command
- **WHEN** a message from the parent moves the command into the background
- **THEN** the result announcing the move has no `job` field and the job's message arrives separately
