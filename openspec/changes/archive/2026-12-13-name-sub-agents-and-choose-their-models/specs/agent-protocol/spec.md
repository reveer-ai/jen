## MODIFIED Requirements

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
