## ADDED Requirements

### Requirement: A message from a named agent carries its name
A received message whose sender is an agent with a name SHALL also carry the name in `fromName`, except a notice for a deleted sub-agent, whose name is gone with it. No other message SHALL carry `fromName`.

#### Scenario: A named sub-agent's reply
- **WHEN** an agent receives "done" from its sub-agent `3f9a12bc4d5e`, named `Writer`
- **THEN** the conversation holds `{"type": "message", "role": "user", "from": "3f9a12bc4d5e", "fromName": "Writer", "text": "done"}`
