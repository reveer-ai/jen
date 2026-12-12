## ADDED Requirements

### Requirement: The event stream says how long the agent has been working
While `working` is true, every `synced` event's `data` SHALL also hold `"workingFor": <ms>`, the milliseconds since the agent last started working, measured when the event is sent, so a client can show how long without its clock and the agent's agreeing. A `synced` with `working` false SHALL NOT hold it.

#### Scenario: How long it has been working
- **WHEN** a client opens the stream on an agent that started working on a message 30 seconds before
- **THEN** its first `synced` has `working` true and a `workingFor` of about 30000, and a `synced` with `working` false has no `workingFor`
