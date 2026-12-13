## MODIFIED Requirements

### Requirement: An agent with spawn is told how to delegate
The instructions of an agent whose grant has `spawn` SHALL also say:
- to start a sub-agent with `spawn_agent`, give its returned ID and the task to `message_sub_agent`, and ask for results as replies
- to call `wait` when it can't go on, and leave delegated work alone meanwhile
- to look at a sub-agent's work with `view_sub_agent` only when it needs to know how the work is going, never as a way of waiting
- to ask its parent first for anything only the parent knows
- to restart a sub-agent that says it has stopped, if it still needs its work, or delete it and do without it
- to call a sub-agent by its name in anything it writes, and use its ID only in tool calls
- that a sub-agent's messages start with `From: <ID> (<name>)`

#### Scenario: Instructions without spawn
- **WHEN** an agent without `spawn` calls the model
- **THEN** its instructions don't mention `message_sub_agent` or `view_sub_agent`, and mention `wait` only if it has `workspace`

#### Scenario: No urgency
- **WHEN** an agent with `spawn` calls the model
- **THEN** its instructions don't mention urgent messages

#### Scenario: Sub-agents by name
- **WHEN** an agent with `spawn` calls the model
- **THEN** its instructions say to call sub-agents by name in what it writes, and to use their IDs only in tool calls

### Requirement: A send to anyone but a direct sub-agent fails
Before it records a debt or posts, `message_sub_agent` SHALL check that `to` is its own sub-agent. A failed check SHALL post nothing and record no debt. It, and a post the runtime answers `404`, SHALL fail with `Error: you have no sub-agent <to>. Use an ID from spawn_agent or list_agents. To reply, end your turn with text.`, except as "A name in place of an ID points to the ID" says.

#### Scenario: A send to the parent
- **WHEN** a sub-agent's model tries to send to its parent's ID
- **THEN** nothing is posted and the model receives the no-sub-agent error

#### Scenario: A send to a grandchild
- **WHEN** a root's model tries to send to its sub-agent's sub-agent
- **THEN** nothing is posted, the grandchild doesn't owe a reply, and the model receives the no-sub-agent error

#### Scenario: A send to a made-up name for the parent
- **WHEN** a root's model tries to send to `[user]`
- **THEN** nothing is posted and the model receives the no-sub-agent error

#### Scenario: A sub-agent deleted before the post
- **WHEN** the lookup finds the sub-agent and the runtime answers the post `404`
- **THEN** the failed send adds no debt and the model receives the no-sub-agent error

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

### Requirement: A name in place of an ID points to the ID
When a tool that takes a sub-agent's ID (`message_sub_agent`, `stop_agent`, `start_agent`, `delete_agent` or `view_sub_agent`) is given one of its sub-agents' names, or a sub-agent's ID followed by its name in brackets, it SHALL fail in place of its usual error with one that gives the ID, or every ID that name belongs to, and says to address the sub-agent by its ID. It SHALL act on nothing and record no debt.

#### Scenario: A send to a sub-agent's name
- **WHEN** the model sends to `Writer`, the name of its sub-agent `3f9a12bc4d5e`
- **THEN** nothing is posted, no debt is recorded, and the error says `Writer` is the name of `3f9a12bc4d5e` and to address it by its ID

#### Scenario: A name two sub-agents share
- **WHEN** the model sends to `Research`, the name of two of its sub-agents
- **THEN** nothing is posted, and the error gives both IDs

#### Scenario: The sender line copied whole
- **WHEN** the model calls `stop_agent` with `3f9a12bc4d5e (Writer)`
- **THEN** nothing is stopped, and the error gives `3f9a12bc4d5e` alone

#### Scenario: Neither a name nor an ID
- **WHEN** the model sends to `[user]`
- **THEN** the error is the tool's usual one
