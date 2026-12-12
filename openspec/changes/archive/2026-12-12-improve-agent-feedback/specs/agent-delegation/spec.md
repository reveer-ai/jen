## MODIFIED Requirements

### Requirement: An agent messages only its own sub-agents
An agent whose grant has `spawn` SHALL be offered a `message_sub_agent` tool taking `to` and `text`. It SHALL post the message to `to` through the runtime with the agent's own token, and its result SHALL be `Delivered. Call wait now to receive the reply, unless you have independent work to do. The reply may be a question for you to pass on.` once the runtime confirms the message is in the receiver's inbox. Its description SHALL NOT mention the agent's parent.

#### Scenario: A task for a sub-agent
- **WHEN** a root's model calls `message_sub_agent` with `to` set to its sub-agent's ID and the text "write a haiku"
- **THEN** the runtime receives a message for the sub-agent from the root, and the call's result is `Delivered. Call wait now to receive the reply, unless you have independent work to do. The reply may be a question for you to pass on.`

#### Scenario: An urgent send
- **WHEN** the model calls `message_sub_agent` with `urgent` true
- **THEN** the message is posted with `text` alone in its body, and the input schema it was offered has `to` and `text` only
