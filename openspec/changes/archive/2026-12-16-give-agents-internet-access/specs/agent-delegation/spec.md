## MODIFIED Requirements

### Requirement: Delegation tools follow the grant
The agent SHALL offer `message_sub_agent`, `spawn_agent` (taking a name, a grant of `spawn`, `workspace` and `internet` and, when its tree is offered more than one model, a model), `list_agents`, `stop_agent`, `start_agent`, `delete_agent` and `view_sub_agent` (each taking an ID) only when its grant has `spawn`. `spawn_agent`'s description SHALL say that with `internet`, which needs `workspace`, the sub-agent's commands can reach the internet. It SHALL offer `run_command`, `stop_command`, `read_file`, `write_file` and `edit_file`, the workspace tools, only when its grant has `workspace`, `wait` when its grant has either, and `publish_ui` as `agent-ui` gives it. An agent with neither SHALL be offered no tools. Each tool other than `message_sub_agent`, `view_sub_agent` and `wait` SHALL call the matching runtime route with the agent's own token and return the runtime's answer.

#### Scenario: Agent with spawn
- **WHEN** an agent whose grant has `spawn` and not `workspace` calls the model
- **THEN** the model is offered `message_sub_agent`, `spawn_agent`, `list_agents`, `stop_agent`, `start_agent`, `delete_agent`, `view_sub_agent` and `wait`

#### Scenario: Agent with workspace only
- **WHEN** an agent whose grant has `workspace` and not `spawn` calls the model
- **THEN** the model is offered the workspace tools and `wait`, and `publish_ui` if it's a root, and no other tool

#### Scenario: Agent with both
- **WHEN** an agent whose grant has `spawn` and `workspace` calls the model
- **THEN** the model is offered the delegation tools and the workspace tools, and `publish_ui` if it's a root

#### Scenario: Agent without spawn
- **WHEN** an agent whose grant has neither `spawn` nor `workspace` calls the model
- **THEN** the model is offered no tools

#### Scenario: Spawning a sub-agent
- **WHEN** the model calls `spawn_agent` with the name `Writer` and the grant `{"spawn": false}`
- **THEN** the runtime creates a child of the agent named `Writer` with that grant, and the call's result holds the new agent's ID

#### Scenario: Passing internet on
- **WHEN** an agent with all three capabilities calls `spawn_agent` with the grant `{"spawn": false, "workspace": true, "internet": true}`
- **THEN** the runtime creates a child with that grant, whose workspace reaches the internet

#### Scenario: Internet is offered in the grant
- **WHEN** an agent with `spawn` calls the model
- **THEN** `spawn_agent`'s `grant` has an `internet` property, and its description says `internet` needs `workspace`
