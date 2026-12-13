## MODIFIED Requirements

### Requirement: Every relayed message carries its true sender
The runtime SHALL add `Jen-From: <caller>` to every relayed `POST /agents/:id/messages`, where the caller is the agent the token belongs to or `owner`. When the caller is an agent with a name, the runtime SHALL also add `Jen-From-Name` with the name, percent-encoded as UTF-8. A `Jen-From` or `Jen-From-Name` header sent by the caller SHALL NOT reach the agent. The message body SHALL pass through unchanged.

#### Scenario: A forged sender
- **WHEN** an agent posts a message to its child with the header `Jen-From: owner`
- **THEN** the child receives the message from the agent's own ID

#### Scenario: Urgent passes through
- **WHEN** the owner posts `{"text": "stop", "urgent": true}`, a field no agent reads any more, to a running root agent
- **THEN** the agent receives the body unchanged, from `owner`

#### Scenario: A named sender
- **WHEN** a sub-agent named `Release 2.3` posts a message to its parent
- **THEN** the parent receives it with `Jen-From` the sub-agent's ID and `Jen-From-Name` `Release%202.3`

#### Scenario: A forged name
- **WHEN** an agent with no name posts to its child with `Jen-From-Name: owner`
- **THEN** the child receives the message with no `Jen-From-Name`

### Requirement: The runtime requires its configuration
The runtime SHALL read the owner's token from `JEN_OWNER_TOKEN` and the model settings it makes agents' model calls with from `JEN_MODEL`, the default model, `JEN_API_KEY` and the optional `JEN_BASE_URL`. If `JEN_OWNER_TOKEN`, `JEN_MODEL` or `JEN_API_KEY` is missing or empty, or `JEN_MODEL` isn't an allowed model, it SHALL exit non-zero at startup with an error naming the variable, and for `JEN_MODEL` the allowed models, and SHALL start no agents and serve nothing.

#### Scenario: Missing owner token
- **WHEN** the runtime starts without `JEN_OWNER_TOKEN`
- **THEN** it exits non-zero and its error names `JEN_OWNER_TOKEN`

#### Scenario: Missing API key
- **WHEN** the runtime starts without `JEN_API_KEY`
- **THEN** it exits non-zero and its error names `JEN_API_KEY`

#### Scenario: A default that isn't allowed
- **WHEN** the runtime starts with `JEN_MODEL` set to `openai/gpt-6-luna-fast`
- **THEN** it exits non-zero, and its error names `JEN_MODEL` and the allowed models

### Requirement: Spawning starts a child of the caller
`POST /agents` with a body `{"grant": <grant>, "name": <name>}` SHALL create an agent whose parent is the caller, start it, and answer `201` with the agent. An agent the owner spawns is a root agent. An agent SHALL be described as `{"id", "parent", "name", "grant", "model", "state"}`, where `parent` is null for a root agent, `name` is null only for an agent spawned before it had to be named, `model` is the model it runs on, and `state` is `running` or `stopped`. A body that isn't JSON, or whose grant isn't a grant, SHALL get `400`.

#### Scenario: The owner spawns a root agent
- **WHEN** the owner posts `{"grant": {"spawn": true}, "name": "home"}` to `/agents`
- **THEN** it gets `201` with a new agent whose `parent` is null, whose `name` is `home`, whose `model` is `JEN_MODEL` and whose `state` is `running`

#### Scenario: An agent spawns a sub-agent
- **WHEN** a running agent that has `spawn` posts `{"grant": {"spawn": false}, "name": "Writer"}` with its own token
- **THEN** it gets `201` with a new agent whose `parent` is that agent's ID, whose `name` is `Writer` and whose `model` is its parent's

#### Scenario: Passing on the workspace grant
- **WHEN** a running agent that has `spawn` and `workspace` posts `{"grant": {"workspace": true}, "name": "Builder"}`
- **THEN** it gets `201` with a new agent whose grant is `{"spawn": false, "workspace": true}`

### Requirement: The runtime alone decides how an agent runs
The runtime SHALL start every agent from the agent image named by `JEN_AGENT_IMAGE` (default `jen-agent`), with the same fixed settings: its own state volume, the agents' network, the agent's model as `JEN_MODEL`, its tree's offered models as `JEN_MODELS`, the agent's token and the runtime's address. No agent SHALL be given the API key or the model endpoint, in its environment or any other way. It SHALL start every workspace from the image named by `JEN_WORKSPACE_IMAGE` (default `jen-workspace`) with the workspace's fixed settings. Nothing a caller sends, other than the validated grant, name and model and a command's text and timeout, SHALL reach any container's configuration. No agent's port SHALL be published.

#### Scenario: Extra fields are ignored
- **WHEN** a spawn request carries fields besides `grant`, `name`, `model` and the owner's `models`
- **THEN** the agent is started with the same settings as without them

#### Scenario: Extra fields on a command
- **WHEN** a command request carries fields besides `command` and `timeout`
- **THEN** the command runs as it would without them

#### Scenario: No key in an agent
- **WHEN** the runtime starts an agent, with `JEN_BASE_URL` set
- **THEN** the agent's container configuration holds neither the value of `JEN_API_KEY` nor that of `JEN_BASE_URL`

### Requirement: A model call carries only what jen's adapter sends
The runtime SHALL accept a model call only if its body is a JSON object with exactly `model` (a string), `instructions` (a string), `input` and `tools` (arrays, as the next requirement says) and `store` (`false`), with no other field at any level. It SHALL refuse any other with `400` and `{"error"}` naming the first field that doesn't fit, and send nothing to the provider. It SHALL replace `model` with the calling agent's model.

#### Scenario: The adapter's own request
- **WHEN** an agent sends the request the Responses adapter builds for a conversation with messages, tool calls and their results
- **THEN** it's accepted

#### Scenario: An unknown field
- **WHEN** a request carries `previous_response_id`
- **THEN** it gets `400` naming `previous_response_id`, and nothing reaches the provider

#### Scenario: Another model
- **WHEN** an agent running on `openai/gpt-6-luna` sends a request naming `openai/gpt-6.2-sol`
- **THEN** the provider receives the request with `openai/gpt-6-luna` as its model

## ADDED Requirements

### Requirement: A root's name is one the user can type
A root's name SHALL be 1 to 32 characters of lowercase letters, digits and hyphens, starting with a letter. The owner's spawn SHALL get `400` when its name is missing or malformed, and `409` when another of the runtime's roots has that name, creating nothing either way. A name SHALL be fixed for the root's life, and SHALL survive a runtime restart.

#### Scenario: A name already taken
- **WHEN** the owner spawns a root named `home` while another root is named `home`
- **THEN** it gets `409`, and no agent is created

#### Scenario: A malformed name
- **WHEN** the owner spawns a root named `Home`, or without a name
- **THEN** it gets `400`, and no agent is created

#### Scenario: The name survives a restart
- **WHEN** the runtime is replaced after the owner spawned a root named `home`
- **THEN** the new runtime describes that root with `name` `home`, and refuses another root named `home`

#### Scenario: A root from before names
- **WHEN** the runtime reads a root whose volume has no name
- **THEN** it describes that root with `name` null, and that root's missing name blocks no name for a new root


### Requirement: A sub-agent has the name its parent gives
An agent's spawn SHALL carry a `name` of 1 to 64 characters once trimmed of surrounding whitespace, with no character of Unicode's category `C` other than U+200D and the tag characters U+E0020 to U+E007F, no line or paragraph separator, and not only U+200D, tag characters and spaces, which show nothing, and SHALL get `400` otherwise, creating nothing. The runtime SHALL keep the trimmed name, fixed for the agent's life and across a runtime restart. Sub-agents MAY share a name.

#### Scenario: No name
- **WHEN** an agent that has `spawn` posts `{"grant": {"spawn": false}}`
- **THEN** it gets `400`, and no agent is created

#### Scenario: A name that shows nothing
- **WHEN** an agent's spawn names the sub-agent `"\u200d"`, a joiner alone
- **THEN** it gets `400`, and no agent is created

#### Scenario: An empty name
- **WHEN** an agent's spawn names the sub-agent `""` or `"   "`
- **THEN** it gets `400`, and no agent is created

#### Scenario: A line break
- **WHEN** an agent's spawn names the sub-agent `Release\n2.3`
- **THEN** it gets `400`, and no agent is created

#### Scenario: A direction override
- **WHEN** an agent's spawn names the sub-agent with U+202E in it
- **THEN** it gets `400`, and no agent is created

#### Scenario: A lone surrogate
- **WHEN** an agent's spawn names the sub-agent with an unpaired surrogate in it
- **THEN** it gets `400`, and no agent is created

#### Scenario: An emoji
- **WHEN** an agent's spawn names the sub-agent `👩‍💻 Builder`
- **THEN** the sub-agent is created with that name

#### Scenario: Siblings share a name
- **WHEN** an agent spawns two sub-agents both named `Research`
- **THEN** both are created, with different IDs

#### Scenario: A sub-agent from before names
- **WHEN** the runtime reads a sub-agent whose volume has no name
- **THEN** it describes that sub-agent with `name` null

### Requirement: Only allowed models run
jen SHALL keep one list of allowed models, each by its exact ID: `openai/gpt-6-luna`, the base, `openai/gpt-6.1-terra` and `openai/gpt-6.2-sol`, each with one line on when to use it. An agent's spawn MAY carry `model`, which SHALL be one of the models its tree is offered, or get `400` naming the offered models, creating nothing. The owner's spawn SHALL get `400` when it carries `model`, creating nothing.

#### Scenario: A model from the list
- **WHEN** an agent posts `{"grant": {"spawn": false}, "name": "Designer", "model": "openai/gpt-6.2-sol"}`
- **THEN** the sub-agent is created with `model` `openai/gpt-6.2-sol`, and its model calls reach the provider with that model

#### Scenario: A model off the list
- **WHEN** an agent's spawn carries `model` `openai/gpt-6-luna-pro`
- **THEN** it gets `400` naming the offered models, and no agent is created

### Requirement: An agent runs on its chosen model or its parent's
The runtime SHALL keep a chosen model with the agent, fixed for its life and across a runtime restart. An agent's model SHALL be its chosen model, or else its parent's, up to its root, which runs on `JEN_MODEL`. A chosen model that is no longer allowed SHALL count as unchosen.

#### Scenario: Inherited down the tree
- **WHEN** a sub-agent spawned with `openai/gpt-6.1-terra` spawns one of its own without a model
- **THEN** the new agent runs on `openai/gpt-6.1-terra`

#### Scenario: The default moves the unchosen
- **WHEN** the runtime is replaced with a new `JEN_MODEL` after a root spawned one sub-agent without a model and one with `openai/gpt-6.2-sol`
- **THEN** the root and the first sub-agent run on the new default, and the second on `openai/gpt-6.2-sol`

### Requirement: A root's tree is offered the models the owner gives
The owner's spawn MAY carry `models`, a list of allowed models that holds `JEN_MODEL`, kept with the root for its life and across a runtime restart. Any other list, and `models` from an agent, SHALL get `400`, creating nothing. A root's tree SHALL be offered its models that are still allowed, every allowed model when it has none, and only `JEN_MODEL` when its models no longer hold it.

#### Scenario: One model offered
- **WHEN** the owner spawns a root with `models` `["openai/gpt-6-luna"]`, and the root spawns a sub-agent with `model` `openai/gpt-6.2-sol`
- **THEN** the sub-agent's spawn gets `400` naming only `openai/gpt-6-luna`

#### Scenario: Every model offered
- **WHEN** the owner spawns a root without `models`
- **THEN** the root and its sub-agents are offered every allowed model, and given them in `JEN_MODELS`

## REMOVED Requirements

### Requirement: A root agent has a name of its own
**Reason**: A sub-agent now has a name too, so its scenario that a sub-agent can't be named no longer holds.
**Migration**: A root's rule moves unchanged to "A root's name is one the user can type", and a sub-agent's to "A sub-agent has the name its parent gives".
