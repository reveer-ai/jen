## MODIFIED Requirements

### Requirement: The agent knows who it is
The agent SHALL read its own ID from `JEN_AGENT_ID`, its parent's ID from `JEN_PARENT`, its grant, as JSON, from `JEN_GRANT`, its model from `JEN_MODEL` and the models its tree is offered, as a JSON array of `{"id", "use"}`, from `JEN_MODELS`. If any of them is missing, empty, or in the grant's or the models' case not valid, it SHALL exit non-zero at startup with an error naming the variable, and SHALL serve nothing.

#### Scenario: Missing parent
- **WHEN** the agent starts without `JEN_PARENT`
- **THEN** it exits non-zero and its error names `JEN_PARENT`

#### Scenario: Malformed grant
- **WHEN** the agent starts with `JEN_GRANT` set to text that isn't a grant
- **THEN** it exits non-zero and its error names `JEN_GRANT`

#### Scenario: Malformed models
- **WHEN** the agent starts with `JEN_MODELS` set to text that isn't an array of models
- **THEN** it exits non-zero and its error names `JEN_MODELS`

### Requirement: Delegation tools follow the grant
The agent SHALL offer `message_sub_agent`, `spawn_agent` (taking a name, a grant and, when its tree is offered more than one model, a model), `list_agents`, `stop_agent`, `start_agent`, `delete_agent` and `view_sub_agent` (each taking an ID) only when its grant has `spawn`. It SHALL offer `run_command`, `stop_command`, `read_file`, `write_file` and `edit_file`, the workspace tools, only when its grant has `workspace`, `wait` when its grant has either, and `publish_ui` as `agent-ui` gives it. An agent with neither SHALL be offered no tools. Each tool other than `message_sub_agent`, `view_sub_agent` and `wait` SHALL call the matching runtime route with the agent's own token and return the runtime's answer.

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

### Requirement: The model sees no agent ID it can't message
The only agent IDs the agent SHALL show its model are its sub-agents'. `spawn_agent` SHALL return the new agent's ID, name, grant and state, with no parent, and so SHALL `stop_agent` and `start_agent` for the agent they name. `list_agents` SHALL list only the agent's own sub-agents, each with its ID, name, grant and state, with no parent. The agent's instructions SHALL name neither its own ID nor its parent's.

#### Scenario: Spawn result
- **WHEN** the model calls `spawn_agent` and the runtime answers with the new agent's ID, parent, name, grant and state
- **THEN** the call's result holds the ID, name, grant and state, and not the parent

#### Scenario: Stop and start results
- **WHEN** the model calls `stop_agent` or `start_agent` and the runtime answers with the agent's ID, parent, name, grant and state
- **THEN** the call's result holds the ID, name, grant and state, and not the parent

#### Scenario: Only direct sub-agents are listed
- **WHEN** the agent has sub-agent `a1`, which has sub-agent `b1`, and the model calls `list_agents`
- **THEN** the result lists `a1` with its name, grant and state, and neither `b1` nor any parent field

#### Scenario: Instructions hold no IDs
- **WHEN** the agent calls the model
- **THEN** its instructions hold neither its own ID nor its parent's

## ADDED Requirements

### Requirement: A parent names each sub-agent for what it's for
`spawn_agent` SHALL require a `name`, described as a short name for what the sub-agent is for, which the user sees, and not an address. Its description SHALL say to name the sub-agent for what it's for.

#### Scenario: No name
- **WHEN** the model calls `spawn_agent` without a name
- **THEN** the call fails with an error naming `name`, and no agent is created

### Requirement: Models are shown only when there's a choice
When the agent's tree is offered more than one model, `spawn_agent` SHALL take an optional `model`, limited to the offered models' IDs, and the agent's instructions SHALL say which model it runs on. When its tree is offered one model, nothing the agent shows its model SHALL mention a model: no `model` field, no model in a result, and none in the instructions.

#### Scenario: One model offered
- **WHEN** an agent with `spawn` whose tree is offered only `openai/gpt-6-luna` calls the model, then calls `list_agents`
- **THEN** `spawn_agent` has no `model` field, the instructions name no model, and the listed sub-agents carry no model

#### Scenario: Choosing a model
- **WHEN** the model calls `spawn_agent` with `model` `openai/gpt-6.2-sol`
- **THEN** the runtime creates the sub-agent on that model, and the result gives it

### Requirement: The choice comes with guidance
When there's a choice, `model`'s description SHALL say the sub-agent runs on the agent's own model unless it's set, name that model, and list each offered model with its `use`. The results of `spawn_agent`, `stop_agent`, `start_agent` and `list_agents` SHALL give each agent's model.

#### Scenario: Three models offered
- **WHEN** an agent with `spawn` running on `openai/gpt-6-luna`, whose tree is offered luna, terra and sol, calls the model
- **THEN** `spawn_agent`'s `model` takes exactly those three IDs, its description lists each with its use and says the default is `openai/gpt-6-luna`, and the instructions say the agent runs on `openai/gpt-6-luna`
