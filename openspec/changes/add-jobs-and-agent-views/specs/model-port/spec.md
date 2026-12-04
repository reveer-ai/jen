## MODIFIED Requirements

### Requirement: A received message names its sender
A message the agent receives SHALL be a user message carrying `from`: the sender's agent ID, one of the agent's job IDs, `owner` or `runtime`. The agent's own messages SHALL be assistant messages with no `from`.

#### Scenario: Message from a parent
- **WHEN** an agent receives "check the logs" from `owner`
- **THEN** the conversation holds `{"type": "message", "role": "user", "from": "owner", "text": "check the logs"}`

#### Scenario: Message from a job
- **WHEN** an agent's `job-1` ends
- **THEN** the conversation holds a user message whose `from` is `job-1`
