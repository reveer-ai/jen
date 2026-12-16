# agent-runtime Specification

## Purpose
Defines the jen runtime: the one process that starts, stops, restarts and deletes every jen agent on its Docker engine, keeps the tree of agents and its guarantees, applies grants and bounds, and relays every request to an agent.

## Requirements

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

### Requirement: Every request carries a credential
The runtime SHALL serve its API on port 8080, and every request but `GET /agents/:id/page` SHALL carry `Authorization: Bearer <token>`, where the token is either the owner's token or the current token of a running agent. Any other request SHALL get `401` with `WWW-Authenticate: Bearer`, and its body SHALL NOT be read. The caller is the principal the token belongs to: the owner, or that agent.

#### Scenario: No token
- **WHEN** a request other than for an agent's page arrives without a bearer token
- **THEN** it gets `401` and nothing changes

#### Scenario: A stopped agent's token
- **WHEN** an agent is stopped and a request presents the token it had while running
- **THEN** it gets `401`

### Requirement: A token is checked again when the runtime acts
The runtime SHALL check an agent's token again when it acts on the request, after any wait for the request's body or for other operations. A request whose token is no longer current by then SHALL get `401` and change nothing.

#### Scenario: A caller stopped while its request waits
- **WHEN** a running agent starts a spawn request, and is stopped, or stopped and started, before the request's body finishes arriving
- **THEN** the request gets `401` and no agent is created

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

### Requirement: A spawn body is bounded
A spawn body larger than 16 KiB SHALL get `413` with `Connection: close`, before any capability check, and the runtime SHALL stop reading it once it passes that size, whether its length is declared or it arrives chunked. A client still sending when the connection closes may see the connection reset instead of the `413`.

#### Scenario: An oversized body
- **WHEN** a caller posts a body larger than 16 KiB to `/agents`, declared or chunked
- **THEN** it gets `413` once the body passes 16 KiB, the rest is never read, and no agent is created

### Requirement: A grant never exceeds its parent's
A new agent's grant SHALL be a subset of its parent's, where the owner has every capability. A caller without `spawn` SHALL NOT spawn at all. A request that breaks either rule SHALL get `403` and create nothing.

#### Scenario: A caller without spawn
- **WHEN** an agent whose grant has `spawn` false posts to `/agents`
- **THEN** it gets `403` and no agent is created

#### Scenario: A caller without workspace
- **WHEN** an agent whose grant has `spawn` and not `workspace` posts `{"grant": {"workspace": true}}`
- **THEN** it gets `403` and no agent is created

#### Scenario: A caller without internet
- **WHEN** an agent whose grant has `spawn` and `workspace` and not `internet` posts `{"grant": {"workspace": true, "internet": true}}`
- **THEN** it gets `403` and no agent is created

#### Scenario: A caller passing internet on
- **WHEN** an agent with all three capabilities posts `{"grant": {"workspace": true, "internet": true}}`
- **THEN** it gets `201`, and the child's workspace reaches the internet

### Requirement: The tree is bounded
The runtime SHALL refuse with `403`, creating nothing, a spawn that would put an agent deeper than `JEN_MAX_DEPTH` (default 3, where a root agent is at depth 1) or make the number of agents exceed `JEN_MAX_AGENTS` (default 10). Every agent that hasn't been deleted counts, whether running or stopped.

#### Scenario: Too deep
- **WHEN** an agent at the maximum depth that has `spawn` tries to spawn
- **THEN** it gets `403`

#### Scenario: Stopped agents count
- **WHEN** the runtime holds `JEN_MAX_AGENTS` agents, some of them stopped, and the owner spawns another
- **THEN** it gets `403`

### Requirement: A caller reaches only its descendants
Every route that names an agent SHALL act only on a descendant of the caller, except that `POST /agents/:id/messages` SHALL also reach the caller's parent. The owner is an ancestor of every agent, and no agent is its own descendant. An ID the caller can't reach SHALL get `404`, the same as an ID that doesn't exist.

#### Scenario: A sibling
- **WHEN** an agent names its sibling in any route
- **THEN** it gets `404` and the sibling is unaffected

#### Scenario: Itself
- **WHEN** an agent tries to stop itself
- **THEN** it gets `404`

### Requirement: Listing shows the caller's descendants
`GET /agents` SHALL answer `200` with every descendant of the caller, so the owner sees every agent. `GET /agents/:id` SHALL answer `200` with one descendant.

#### Scenario: An agent lists its subtree
- **WHEN** an agent with a child and a grandchild lists `/agents`
- **THEN** it gets exactly those two agents, and not itself, its parent or its siblings

### Requirement: Stopping stops everything under an agent
`POST /agents/:id/stop` SHALL stop the agent and every one of its descendants, keeping each one's state, and answer `200` with the agent. Stopping an agent that is already stopped SHALL succeed.

#### Scenario: Stopping a parent
- **WHEN** the owner stops a root agent that has a running child
- **THEN** both are stopped, both still appear in the owner's list, and neither's conversation is lost

### Requirement: Starting resumes an agent from its state
`POST /agents/:id/start` SHALL start a stopped agent with its stored conversation, the runtime's current model settings and the current agent image, and answer `200` with the agent. Starting a running agent SHALL change nothing and succeed. Starting SHALL NOT change the state of the agent's descendants, and SHALL work whatever the state of its parent.

#### Scenario: Resumed with its memory
- **WHEN** an agent is told a word, stopped, started, and asked for the word through the relay
- **THEN** its reply on its event stream holds the word

#### Scenario: Starting after a crash the engine gave up on
- **WHEN** an agent's process keeps exiting until its restarts run out, and the owner then starts it
- **THEN** it starts and is `running`

### Requirement: An agent is reachable when spawn or start answers
Spawning and starting SHALL answer only once the agent accepts connections. If it doesn't accept connections within 30 seconds, the call SHALL fail: a spawn removes what it created, as any failed spawn does, and a start removes the container and leaves the agent stopped with its state.

#### Scenario: Relayed to straight after spawning
- **WHEN** the owner spawns an agent and, as soon as it gets `201`, posts a message to it
- **THEN** the message reaches the agent

#### Scenario: An agent that never comes up
- **WHEN** a stopped agent is started and never accepts connections
- **THEN** the start fails after 30 seconds, and the agent is stopped with its state

### Requirement: Deleting removes everything under an agent
`DELETE /agents/:id` SHALL stop and permanently remove the agent and every one of its descendants, including their stored conversations and their workspaces' files, and answer `204`. Repeating a delete that was interrupted SHALL finish it.

#### Scenario: Deleting a parent
- **WHEN** the owner deletes a root agent that has a child
- **THEN** neither appears in any list, neither's state remains, and they no longer count toward `JEN_MAX_AGENTS`

#### Scenario: Deleting an agent with a workspace
- **WHEN** the owner deletes an agent that has a workspace
- **THEN** no workspace container or volume of that agent remains

### Requirement: A crash restarts only the agent that crashed
When an agent's process exits unexpectedly, the runtime's engine SHALL restart it, up to 3 times, keeping its state and its place in the tree. It SHALL be reported as `running` while it restarts. Its descendants SHALL keep running. If its restarts run out, it SHALL be reported as `stopped`, and its descendants SHALL still keep running.

#### Scenario: A parent crashes
- **WHEN** an agent with a running child exits unexpectedly
- **THEN** the agent comes back on its own with its conversation, and the child keeps running throughout

### Requirement: Requests to an agent are relayed
`POST /agents/:id/messages`, `GET /agents/:id/events`, `GET /agents/:id/conversation` and `GET /agents/:id/ui` SHALL be relayed to that agent's `agent-protocol` `/messages`, `/events`, `/conversation` and `/ui`, passing the body, the query and `Last-Event-ID` through and streaming the agent's response back unchanged. The caller SHALL NOT need, or ever receive, the agent's token. If the agent's response breaks off, the caller's response SHALL end too. `GET /agents/:id/ui` SHALL be refused with `403` unless the agent is a root whose grant has `workspace`.

#### Scenario: The owner talks to a root agent
- **WHEN** the owner posts a message to `/agents/:id/messages` for a running root agent
- **THEN** it gets `202` once the message is saved, and `/agents/:id/events` streams the conversation, including the agent's reply

#### Scenario: A stopped agent
- **WHEN** the owner posts a message to a stopped agent
- **THEN** the agent is started and the message relayed to it

#### Scenario: An agent stops while its events stream
- **WHEN** a caller is reading `/agents/:id/events` and the agent stops or crashes
- **THEN** the caller's stream ends, so it can reconnect

#### Scenario: A parent reads a sub-agent's conversation
- **WHEN** an agent requests `/agents/<sub-agent>/conversation?limit=10` with its own token
- **THEN** it gets the sub-agent's latest 10 items

#### Scenario: A sub-agent's UI
- **WHEN** the owner requests `/agents/:id/ui` for a sub-agent
- **THEN** it gets `403`

#### Scenario: The UI of a root without workspace
- **WHEN** the owner requests `/agents/:id/ui` for a root whose grant has no `workspace`
- **THEN** it gets `403`

### Requirement: A relay ends with its caller
When the caller hangs up, the runtime SHALL end the relayed request. If the caller hangs up before the relay reaches the agent, the runtime SHALL open no connection to the agent.

#### Scenario: A caller hangs up before the relay reaches the agent
- **WHEN** a caller requests `/agents/:id/events` and disconnects while the runtime is still looking up the agent
- **THEN** no connection to the agent is opened

### Requirement: The runtime has an image of its own
The runtime SHALL be packaged as an OCI image of its own, separate from the agent image and the workspace image. Run with no command, the engine's socket and the runtime's environment, that image SHALL start the runtime and serve its API on port 8080. It SHALL run as root, so the runtime can use the engine's socket, and SHALL declare no volume. Each image SHALL hold only its own side's code: the agent image SHALL contain none of the runtime, the runtime image none of the agent, and the workspace image none of jen's code.

#### Scenario: The runtime image starts the runtime
- **WHEN** the runtime image is run with no command, the engine's socket and the runtime's environment
- **THEN** it serves the runtime's API on port 8080 from a container with no volume

#### Scenario: The agent image holds no runtime
- **WHEN** the agent image is built
- **THEN** it contains no file from `src/runtime/`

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

### Requirement: An agent's token is renewed each time it starts
Each time an agent starts, the runtime SHALL give it a new random token as `JEN_TOKEN`, along with the runtime's address as `JEN_RUNTIME_URL`. The token SHALL identify that agent to the runtime, and the runtime SHALL use it to relay to the agent. The token from an earlier run SHALL no longer be accepted.

#### Scenario: Old token after a restart through the API
- **WHEN** an agent is stopped and started, and a request presents its token from before the stop
- **THEN** it gets `401`

### Requirement: A failed spawn leaves nothing running
If spawning fails at any step, the runtime SHALL remove whatever the attempt created, including its workspace container and volume, and a container whose creation or start was reported as failed. If that cleanup also fails, the agent SHALL remain as a stopped or running agent in the caller's list, and the error response SHALL include its ID.

#### Scenario: The container fails to start
- **WHEN** a spawn's container is created but fails to start
- **THEN** the caller gets an error, and no container, state or list entry for that agent remains

#### Scenario: The workspace fails to start
- **WHEN** a spawn with `workspace` fails to start the workspace container
- **THEN** the caller gets an error, and no container, volume or list entry for that agent remains

### Requirement: The tree survives a runtime restart
The runtime SHALL keep no state of its own. On startup, before serving, it SHALL recover the tree from its engine, keep every running agent and its workspace running, remove anything a crash left half done, and delete any agent whose parent no longer exists, along with that agent's descendants. It SHALL remove every workspace container whose agent isn't running, and every workspace volume whose agent no longer exists.

#### Scenario: Runtime replaced
- **WHEN** the runtime's container is removed while agents run, and a new runtime starts with the same name
- **THEN** the new runtime lists the same agents with the same parents, grants and states, and relays to them

#### Scenario: Detached agent
- **WHEN** the runtime starts and finds an agent whose parent was deleted
- **THEN** that agent and its descendants are deleted before the runtime serves

#### Scenario: A workspace left behind
- **WHEN** the runtime starts and finds a workspace container whose agent is stopped, and a workspace volume whose agent is gone
- **THEN** both are removed before the runtime serves

### Requirement: One runtime per name
Agents belong to the runtime named by `JEN_RUNTIME_NAME` (default `jen`), and a runtime SHALL see and act on only its own agents. At most one runtime with a given name SHALL run on an engine. A runtime that finds another running runtime with its name SHALL exit non-zero at startup with an error, having changed nothing. A runtime that finds a dead one SHALL take its place.

#### Scenario: A second runtime
- **WHEN** a runtime is running and another starts on the same engine with the same name
- **THEN** the second exits non-zero, and the first keeps serving its agents

#### Scenario: Two names
- **WHEN** two runtimes with different names run on one engine
- **THEN** neither lists, relays to or changes the other's agents

### Requirement: Unknown routes are not found
A request with a valid credential to a route the runtime doesn't serve SHALL get `404`.

#### Scenario: Unknown route
- **WHEN** the owner sends `GET /nothing`
- **THEN** it gets `404`

### Requirement: The owner and the runtime have reserved IDs
The owner's ID SHALL be `owner` and the runtime's `runtime`. No agent SHALL be given either ID. Every route that names `owner` or `runtime` as an agent SHALL get `404`, so no caller can message, inspect or act on either through the API.

#### Scenario: Messaging the runtime
- **WHEN** an agent posts to `/agents/runtime/messages`
- **THEN** it gets `404`

#### Scenario: Messaging the owner through the API
- **WHEN** a root agent posts to `/agents/owner/messages`
- **THEN** it gets `404`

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

### Requirement: An agent can message its parent
`POST /agents/:id/messages` SHALL be open to the caller's parent as well as its descendants. Every other route SHALL still reach only the caller's descendants.

#### Scenario: A child asks its parent
- **WHEN** a sub-agent posts a message to `/agents/<parent>/messages` with its own token
- **THEN** the parent receives it from the sub-agent's ID

#### Scenario: A child can't stop its parent
- **WHEN** a sub-agent posts to `/agents/<parent>/stop`
- **THEN** it gets `404` and the parent keeps running

#### Scenario: A grandchild can't message its grandparent
- **WHEN** an agent posts a message to its parent's parent
- **THEN** it gets `404`

### Requirement: A message to a stopped agent starts it
When the target of `POST /agents/:id/messages` is stopped, the runtime SHALL start it, in the same order as every other tree operation, and then relay the message. If the start fails, the request SHALL fail as a failed start does. Its sub-agents SHALL stay stopped. `GET /agents/:id/events` on a stopped agent SHALL still get `409`.

#### Scenario: A child's question wakes its parent
- **WHEN** a parent is stopped and its running child sends it a message
- **THEN** the parent is started, the message is in its inbox, and the child gets `202`

#### Scenario: Watching doesn't wake
- **WHEN** the owner opens `/agents/:id/events` on a stopped agent
- **THEN** it gets `409` and the agent stays stopped

### Requirement: A start with messages holds the agent until they arrive
When the runtime starts an agent to deliver a message, it SHALL give the container a new random `JEN_WAKE`, and relay the waking message. Before it starts anything, it SHALL read the whole message and refuse one the agent would refuse, as the agent would: `413` over 1 MiB, and `400` for a body that isn't JSON, a `text` that isn't a string or a `working` that isn't true or false, after any refusal of the caller. A message it reads whole SHALL be relayed even if its caller hangs up. A start with nothing to deliver SHALL set no `JEN_WAKE`. The runtime SHALL send a started agent nothing of its stopped sub-agents: the agent asks about those that owe it a reply as it starts.

#### Scenario: Woken by a message
- **WHEN** a stopped agent with stopped children is sent a message
- **THEN** it is started with `JEN_WAKE`, receives the message alone, and its children stay stopped

#### Scenario: A message the agent would refuse
- **WHEN** the owner posts a body that isn't JSON to a stopped agent
- **THEN** it gets `400`, and the agent stays stopped

#### Scenario: Plain start
- **WHEN** the owner starts a stopped agent, with or without stopped children
- **THEN** it is started without `JEN_WAKE`, and is sent nothing

### Requirement: An exit is checked when its turn in the queue comes
The runtime SHALL check an exit in the tree-operation queue, against the tree as it is then, and SHALL report nothing for a container that no longer exists, is no longer exited, or is no longer the agent's current container.

#### Scenario: A stop queued ahead of the exit
- **WHEN** the owner's stop of a parent is queued before its child's exhausted exit is handled
- **THEN** the stop succeeds, nothing is sent, and the parent stays stopped

#### Scenario: A start queued ahead of the exit
- **WHEN** a start of the child is queued before its exhausted exit is handled
- **THEN** the child runs in a new container and nothing is sent

### Requirement: Each agent is told who it is
Each time an agent starts, the runtime SHALL give it `JEN_AGENT_ID` (its ID), `JEN_PARENT` (its parent's ID, or `owner` for a root agent) and `JEN_GRANT` (its grant as JSON, with both keys).

#### Scenario: A sub-agent's identity
- **WHEN** a root agent spawns a child with `{"spawn": false}`
- **THEN** the child's container has `JEN_AGENT_ID` set to the child's ID, `JEN_PARENT` to the root's ID, and `JEN_GRANT` to `{"spawn":false,"workspace":false}`

### Requirement: A grant is an object of known capabilities
A grant SHALL be a JSON object whose keys are known capabilities, `spawn`, `workspace` and `internet`, each with a boolean value. A key that's missing SHALL mean `false`, so `{"spawn": true}` grants `spawn` alone. A grant with any other key, or a value that isn't a boolean, SHALL get `400`. A grant with `internet` and not `workspace` SHALL get `400`, `internet needs workspace`, whoever asks. The runtime SHALL always describe an agent's grant with all three keys.

#### Scenario: A missing key
- **WHEN** the owner posts `{"grant": {"spawn": true}}` to `/agents`
- **THEN** it gets `201` with an agent whose grant is `{"spawn": true, "workspace": false, "internet": false}`

#### Scenario: An unknown key
- **WHEN** the owner posts `{"grant": {"spawn": true, "network": true}}` to `/agents`
- **THEN** it gets `400` and no agent is created

#### Scenario: Internet without a workspace
- **WHEN** the owner posts `{"grant": {"internet": true}}` to `/agents`
- **THEN** it gets `400` naming `internet needs workspace`, and no agent is created

#### Scenario: An agent saved before workspaces
- **WHEN** the runtime recovers an agent whose stored grant has no `workspace`
- **THEN** the agent's grant reads `{"spawn": <as stored>, "workspace": false, "internet": false}`, and it has no workspace

#### Scenario: An agent saved before internet
- **WHEN** the runtime recovers an agent whose stored grant is `{"spawn": true, "workspace": true}`
- **THEN** the agent's grant reads `{"spawn": true, "workspace": true, "internet": false}`, and its workspace has no internet

### Requirement: A workspace's exit is never an agent's
A workspace container exiting, restarting or being removed SHALL NOT be reported to any agent's parent, and SHALL NOT change any agent's state.

#### Scenario: A workspace container dies
- **WHEN** a sub-agent's workspace container exits
- **THEN** the sub-agent's parent receives nothing from `runtime`, and the sub-agent is still `running`

### Requirement: A root agent's page is relayed without a credential
`GET /agents/:id/page` SHALL be relayed to the agent's `/page` without a credential, only when the agent is a running root whose grant has `workspace`. For any other ID, whether a stopped agent, a sub-agent, a root without `workspace` or one that doesn't exist, it SHALL answer one `404`, `no UI for agent <id>`, and start nothing.

#### Scenario: The owner opens a root's page
- **WHEN** a browser requests `/agents/:id/page` for a running root agent with `workspace` and no `Authorization` header
- **THEN** it gets the agent's page

#### Scenario: A sub-agent's page
- **WHEN** a request without a credential asks for a running sub-agent's page
- **THEN** it gets the same `404` as for an ID that doesn't exist

#### Scenario: The page of a root without workspace
- **WHEN** a request without a credential asks for the page of a running root whose grant has no `workspace`
- **THEN** it gets the same `404` as for an ID that doesn't exist

### Requirement: Only an agent calls the model
`POST /model/responses` SHALL be the runtime's only route under `/model`; every other path there SHALL get `404`. Only an agent may call it, and the owner SHALL get `403`. A body over 32 MiB SHALL get `413`. Nothing refused SHALL reach the provider.

#### Scenario: The owner calls the model route
- **WHEN** the owner posts to `/model/responses`
- **THEN** it gets `403` and nothing reaches the provider

#### Scenario: Another provider path
- **WHEN** an agent posts to `/model/files`
- **THEN** it gets `404` and nothing reaches the provider

#### Scenario: An oversized call
- **WHEN** an agent posts a body over 32 MiB to `/model/responses`
- **THEN** it gets `413` and nothing reaches the provider

### Requirement: The runtime makes agents' model calls
The runtime SHALL send an agent's checked call, serialized again, to `<JEN_BASE_URL>/responses` (default `https://api.openai.com/v1/responses`) with `Authorization: Bearer <JEN_API_KEY>`, JSON `Content-Type` and `Accept`, and none of the caller's headers. It SHALL stream back the provider's status, decoded body and headers, less hop-by-hop ones, `content-encoding` and `content-length`. It SHALL abort the call if the caller hangs up, and answer `502` if the provider can't be reached.

#### Scenario: An agent calls the model
- **WHEN** a running agent posts a valid request to `/model/responses` with its own token
- **THEN** the provider receives it with the owner's key, and the agent receives the provider's response

#### Scenario: The agent hangs up
- **WHEN** an agent hangs up while its model call is in flight
- **THEN** the runtime aborts the call to the provider

#### Scenario: Provider errors pass through
- **WHEN** the provider answers `429` with `retry-after`
- **THEN** the agent gets `429` with the same `retry-after` and body

#### Scenario: A compressed response
- **WHEN** the provider answers with a gzipped body
- **THEN** the agent receives the decoded body, with no `content-encoding`

#### Scenario: The provider can't be reached
- **WHEN** the provider's address doesn't answer
- **THEN** the agent gets `502` with `{"error"}`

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

### Requirement: A model call's input is text and its tools are functions
Each element of `input` SHALL be exactly one of `{"role": "user" | "assistant", "content": <string>}`, `{"type": "function_call", "call_id", "name", "arguments"}` with string values, or `{"type": "function_call_output", "call_id", "output"}` with string values. Each element of `tools` SHALL be exactly `{"type": "function", "name": <string>, "description": <string>, "parameters": <object>, "strict": <boolean>}`. Anything else SHALL be refused as the previous requirement says.

#### Scenario: An image by URL
- **WHEN** a request's input holds a message whose content is an array with an `input_image` part
- **THEN** it gets `400` naming that content, and nothing reaches the provider

#### Scenario: A hosted tool
- **WHEN** a request's tools hold `{"type": "web_search"}`
- **THEN** it gets `400` and nothing reaches the provider

### Requirement: Agents' network reaches nothing beyond the runtime and the agents
The runtime SHALL create its network, named for the runtime, as an internal Docker network with IPv6 disabled and an isolated IPv4 gateway, and SHALL join it under the alias `runtime`. Agents SHALL be started on that network only. An agent SHALL reach the runtime and other agents on it, and SHALL NOT reach the internet, any address of the engine's host, or a DNS server outside the network. The runtime SHALL reach the model provider through the network it was started on.

#### Scenario: An agent reaches the runtime
- **WHEN** a process in an agent's container connects to `runtime:8080`
- **THEN** it connects

#### Scenario: An agent can't reach out
- **WHEN** a process in an agent's container connects to a public address, looks up a public name, or connects to a service listening on all of the engine's host's interfaces
- **THEN** each fails

### Requirement: The agent's container is probed on every push
The boundary live check (see `agent-workspace`) SHALL also probe the agent's own container. It SHALL fail if the agent's environment, or any of its processes', holds the runtime's API key or `JEN_BASE_URL`; if the agent can't reach the runtime; or if it reaches a public address, gets a DNS answer for a public name, or reaches a listener on the engine's host network at any address that host has.

#### Scenario: The agent's boundary holds
- **WHEN** the boundary live check runs with Docker
- **THEN** every probe of the agent's container passes, or the check fails naming the one that didn't

### Requirement: The model route is probed on every push
The boundary live check SHALL start a stand-in model provider on Docker's default bridge and give its address to the runtime as `JEN_BASE_URL`, so it needs no model credentials. It SHALL fail if a valid model call from inside the agent's container doesn't reach the stand-in with the runtime's model and key, or if a call with an `input_image` part isn't refused with `400` or reaches the stand-in.

#### Scenario: The proxy holds
- **WHEN** the boundary live check runs with Docker
- **THEN** the valid call reaches the stand-in with the runtime's model and key, and the `input_image` call reaches nothing

### Requirement: The runtime counts each agent's model usage
For every model call it proxies, the runtime SHALL count a call for the calling agent and add the answer's `usage`: input, cached input, output and reasoning tokens, and `cost` when the provider reports one. A call whose answer has no `usage` or doesn't parse SHALL count as a call with no tokens. Counting SHALL change nothing the agent receives. Counts SHALL be kept in memory for every agent since the runtime started, deleted agents included.

#### Scenario: A call with usage
- **WHEN** an agent's model call is answered with `usage` of 120 input tokens, 20 of them cached, and 30 output tokens, 10 of them reasoning
- **THEN** that agent's count gains one call, 120 input, 20 cached, 30 output and 10 reasoning tokens, and the agent receives the answer unchanged

#### Scenario: A failed call
- **WHEN** the provider answers an agent's call with `429` and no `usage`
- **THEN** that agent's count gains one call and no tokens

#### Scenario: A deleted agent
- **WHEN** an agent that made model calls is deleted
- **THEN** its counts are still reported

### Requirement: The owner reads usage
`GET /usage` SHALL answer the owner `200` with `{"agents": [...]}`, one entry for each agent with counts: `id`, `root` (the root it belongs to), `calls`, `inputTokens`, `cachedTokens`, `outputTokens`, `reasoningTokens`, and `cost` only when a provider reported one. An agent SHALL get `403`. Nothing an agent's tools show its model SHALL include usage.

#### Scenario: Usage by root
- **WHEN** a root and its sub-agent have each made model calls, and the owner gets `/usage`
- **THEN** both entries are listed, each with that root's ID as `root`

#### Scenario: An agent asks
- **WHEN** an agent gets `/usage` with its own token
- **THEN** it gets `403`

#### Scenario: Listing is unchanged
- **WHEN** an agent with sub-agents that made model calls lists `/agents`
- **THEN** no entry carries usage

### Requirement: Reading a stopped agent's conversation leaves it stopped
When the target of `GET /agents/:id/conversation` is stopped, the runtime SHALL start a reader for it, in the same order as every other tree operation, and then relay the request. A reader SHALL be the agent's container started with `JEN_READ_ONLY=1`, no `JEN_WAKE`, no credential and no workspace container, and SHALL serve only `GET /conversation`. While it runs, the agent SHALL be listed and described as stopped, its token SHALL authorize nothing at the runtime, and a later read SHALL reuse it. A message or a start SHALL replace it with the agent, as for any stopped agent, and a stop SHALL remove it, as SHALL a stop of an ancestor already stopped. A reader that has served nothing for 10 minutes SHALL end, and the next read SHALL start another. Its sub-agents SHALL stay stopped. If starting it fails, the request SHALL fail as a failed start does.

#### Scenario: A parent reads a stopped sub-agent
- **WHEN** an agent requests the conversation of its stopped sub-agent
- **THEN** it gets the items, no model call is made, and `GET /agents` lists the sub-agent as stopped

#### Scenario: A message after the read
- **WHEN** a sub-agent read while stopped is then sent a message
- **THEN** the reader is replaced by the agent, started with `JEN_WAKE`, and the message reaches its model

### Requirement: The runtime nudges a parent when its sub-agent stops or goes
When an agent stops, is deleted, or exits with no restart left, and its parent is a running agent, the runtime SHALL send `POST /check` to the parent's protocol with the parent's token, outside the order of tree operations, giving up after 10 seconds. A stop or delete of a subtree SHALL nudge only the running parent outside it, and none when that parent is the caller, whose own call clears what it was owed. A read that replaces the container of an agent that exited for good SHALL nudge as that exit does, since the read may come before the runtime sees the exit. Stopping an agent that was already stopped, and a reader's exit, SHALL nudge nothing. A nudge SHALL carry nothing else, and a failed one SHALL be reported to the runtime's log and hold up nothing.

#### Scenario: A child's restarts run out
- **WHEN** a sub-agent's process exits for good while its parent runs
- **THEN** its workspace container is removed, the parent is nudged, and nothing is started

#### Scenario: The owner stops a child
- **WHEN** the owner stops a running sub-agent of a running agent
- **THEN** the agent is nudged once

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
