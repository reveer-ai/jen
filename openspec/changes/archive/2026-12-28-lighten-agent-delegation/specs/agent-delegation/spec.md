# agent-delegation Delta

## RENAMED Requirements

- FROM: `### Requirement: Stopping, starting and deleting act only on the agent's own sub-agents`
- TO: `### Requirement: Stopping and deleting act only on the agent's own sub-agents`

## ADDED Requirements

### Requirement: The agent is told whom it works for and when to reply
The agent SHALL send the model system instructions saying, once each and in no more words than it takes:
- that it's an agent, and whether it works for the user or for the agent that started it, its parent
- that messages wake it, that the text it ends its turn with is its reply and the only thing of its own that the one it works for sees, and so to end its turn when it has what they need: the result, the answer to something they asked while it works, or a question only they can answer
- when it's offered `wait`, that what it started keeps running after its turn ends and wakes it when it reports, and to call `wait` when it has nothing for them until then
- that a message from anyone else starts with its sender

They SHALL leave out what a tool, a field, a result or a message says where the model meets it, such as the agent's grant, how a job reports, or that files travel in messages.

#### Scenario: Instructions on every call
- **WHEN** the agent calls the model
- **THEN** the call carries the instructions, and they say whether it works for the user or for the agent that started it

#### Scenario: Waiting is explained
- **WHEN** an agent with `workspace` and not `spawn` calls the model
- **THEN** its instructions say that what it started wakes it when it reports, and to call `wait` when it has nothing for its parent until then

#### Scenario: An agent that can start nothing
- **WHEN** an agent with neither `spawn` nor `workspace` calls the model
- **THEN** its instructions don't mention `wait` or anything it started

### Requirement: Starting a sub-agent sends its first message
`spawn_agent` SHALL take every field `message_sub_agent` takes other than `to`, required and described as they are there, and SHALL fail on one it can't use before it creates anything. Once the runtime has created the sub-agent, it SHALL send it that message as `message_sub_agent` does, through the same code, with the same record of what's owed. Its result SHALL be the new sub-agent, then `Delivered. Call wait now to receive the reply, unless you have independent work to do. If the reply is a question for you to pass on, end your turn with it.`. Its description SHALL say that the message is the sub-agent's task with everything it needs to know, since it sees nothing of the agent's conversation, and that its reply comes back as a message. When the sub-agent was created and sending the message failed, the call SHALL fail with `Error: <id> started, but its message may not have reached it: <error>`, and the sub-agent SHALL owe nothing. It says "may", since a send can fail after the message arrived.

#### Scenario: Started on its task
- **WHEN** the model calls `spawn_agent` with the name `Writer`, the text "Write a haiku." and the grant `{"spawn": false}`
- **THEN** the runtime creates `Writer`, then receives a message for it with that text, `Writer` owes a reply, and the call's result gives `Writer`'s ID and says the message was delivered

#### Scenario: No message
- **WHEN** the model calls `spawn_agent` without `text`
- **THEN** the call fails with an error naming `text`, and no agent is created

#### Scenario: The message doesn't arrive
- **WHEN** the runtime creates `a1` and refuses the message to it
- **THEN** the call's error holds `a1`'s ID and the runtime's message, and `a1` owes nothing

#### Scenario: A stop between the two
- **WHEN** the agent stops after the runtime created `a1` and before its message arrived, starts again, and calls `wait`
- **THEN** the call gets the interrupted error, `a1` owes nothing, and the `wait` is answered `Nothing to wait for: no sub-agent or job is outstanding.`

#### Scenario: A field added to a message
- **WHEN** `message_sub_agent` takes a new field
- **THEN** `spawn_agent` takes it too, with the same description, without being changed itself

### Requirement: The model sees only its own sub-agents, and what each is doing
The only agent IDs the agent SHALL show its model are its sub-agents'. `spawn_agent`, `stop_agent` and `list_agents` SHALL each show a sub-agent by its ID, name, grant and state, with no parent, and `list_agents` SHALL list only the agent's own sub-agents. The state SHALL say what the sub-agent is doing, not whether its container is up: `stopped`, `working` while it owes the agent a reply, or `idle` once it doesn't. `list_agents`'s description SHALL say so. The agent's instructions SHALL name neither its own ID nor its parent's.

#### Scenario: Spawn result
- **WHEN** the model calls `spawn_agent` and the runtime answers with the new agent's ID, parent, name, grant and state
- **THEN** the call's result holds the ID, name, grant and the state `working`, and not the parent

#### Scenario: Stop result
- **WHEN** the model calls `stop_agent` and the runtime answers with the agent's ID, parent, name, grant and state
- **THEN** the call's result holds the ID, name, grant and the state `stopped`, and not the parent

#### Scenario: Only direct sub-agents are listed
- **WHEN** the agent has sub-agent `a1`, which has sub-agent `b1`, and the model calls `list_agents`
- **THEN** the result lists `a1` with its name, grant and state, and neither `b1` nor any parent field

#### Scenario: A sub-agent that has replied
- **WHEN** `a1`'s reply has been delivered, its container still runs, and the model calls `list_agents`
- **THEN** `a1`'s state is `idle`

#### Scenario: Sub-agents the conversation doesn't mention
- **WHEN** the agent has a sub-agent that nothing in its conversation names, and its model calls `list_agents`
- **THEN** the result lists that sub-agent as any other

#### Scenario: Instructions hold no IDs
- **WHEN** the agent calls the model
- **THEN** its instructions hold neither its own ID nor its parent's

## MODIFIED Requirements

### Requirement: Delegation tools follow the grant
The agent SHALL offer `message_sub_agent`, `spawn_agent`, `list_agents`, `stop_agent`, `delete_agent` and `view_sub_agent` only when its grant has `spawn`. `spawn_agent` SHALL take a name, a first message (see "Starting a sub-agent sends its first message"), a grant and, when its tree is offered more than one model, a model. Its `grant` SHALL offer `spawn`, and `workspace` and `internet` each only when the agent has it, since an agent can't give more than it has. Each SHALL say what it lets the sub-agent do, and `internet` that it needs `workspace`. There SHALL be no tool to start a stopped sub-agent, since a message starts it. The agent SHALL offer `run_command`, `stop_command`, `read_file`, `write_file` and `edit_file`, the workspace tools, only when its grant has `workspace`, `wait` when its grant has either, and `publish_ui` as `agent-ui` gives it. An agent with neither SHALL be offered no tools. `list_agents`, `stop_agent` and `delete_agent` SHALL call the matching runtime route with the agent's own token and return the runtime's answer, as "The model sees only its own sub-agents, and what each is doing" shows it.

#### Scenario: Agent with spawn
- **WHEN** an agent whose grant has `spawn` and not `workspace` calls the model
- **THEN** the model is offered `message_sub_agent`, `spawn_agent`, `list_agents`, `stop_agent`, `delete_agent`, `view_sub_agent` and `wait`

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
- **WHEN** the model calls `spawn_agent` with the name `Writer`, the text "Write a haiku." and the grant `{"spawn": false}`
- **THEN** the runtime creates a child of the agent named `Writer` with that grant, and the call's result holds the new agent's ID

#### Scenario: Passing internet on
- **WHEN** an agent with all three capabilities calls `spawn_agent` with the grant `{"spawn": false, "workspace": true, "internet": true}`
- **THEN** the runtime creates a child with that grant, whose workspace reaches the internet

#### Scenario: Internet is offered in the grant
- **WHEN** an agent with all three capabilities calls the model
- **THEN** `spawn_agent`'s `grant` offers `spawn`, `workspace` and `internet`, and `internet`'s description says it needs `workspace`

#### Scenario: Only what the agent has is offered
- **WHEN** an agent with `spawn` alone calls the model
- **THEN** `spawn_agent`'s `grant` offers `spawn` alone

### Requirement: A runtime refusal is a tool error
When the runtime refuses a delegation call, the tool SHALL fail with the runtime's status and error message, so the model sees a result starting with `Error:`, except where a tool's requirement gives the error.

#### Scenario: Unreachable target
- **WHEN** the model calls `stop_agent` on its sub-agent, which is deleted once the call has checked that it's its own
- **THEN** the call's result starts with `Error:` and holds the status `404`

### Requirement: An agent with spawn is told how to delegate
The instructions of an agent whose grant has `spawn` SHALL also say:
- that it may have sub-agents that its conversation doesn't mention, which `list_agents` shows
- that a sub-agent is an agent like it, with its own conversation and workspace, which knows only what it's told
- that every message wakes a sub-agent and gets a reply, so to send one only for its work, never to acknowledge or to say it's waiting
- to leave a sub-agent's work to it while it works, and to see how that's going in its conversation, with `view_sub_agent`, instead of asking it
- to call a sub-agent by its name, since its ID is only for tools
- last but for the choice of models, to ask the one it works for before handing work out, by ending its turn with the question, when the work needs something only they can tell it

#### Scenario: Instructions without spawn
- **WHEN** an agent without `spawn` calls the model
- **THEN** its instructions don't mention `message_sub_agent` or `view_sub_agent`, and mention `wait` only if it has `workspace`

#### Scenario: No urgency
- **WHEN** an agent with `spawn` calls the model
- **THEN** its instructions don't mention urgent messages

#### Scenario: Sub-agents by name
- **WHEN** an agent with `spawn` calls the model
- **THEN** its instructions say to refer to sub-agents by name, and that IDs are only for its tools

### Requirement: An agent messages only its own sub-agents
An agent whose grant has `spawn` SHALL be offered a `message_sub_agent` tool taking `to` and `text`. It SHALL post the message to `to` through the runtime with the agent's own token, and its result SHALL be `Delivered. Call wait now to receive the reply, unless you have independent work to do. If the reply is a question for you to pass on, end your turn with it.` once the runtime confirms the message is in the receiver's inbox. Its description SHALL NOT mention the agent's parent.

#### Scenario: A task for a sub-agent
- **WHEN** a root's model calls `message_sub_agent` with `to` set to its sub-agent's ID and the text "write a haiku"
- **THEN** the runtime receives a message for the sub-agent from the root, and the call's result is `Delivered. Call wait now to receive the reply, unless you have independent work to do. If the reply is a question for you to pass on, end your turn with it.`

#### Scenario: An urgent send
- **WHEN** the model calls `message_sub_agent` with `urgent` true
- **THEN** the message is posted with `text` alone in its body, and the input schema it was offered has `to` and `text` only

### Requirement: A send to anyone but a direct sub-agent fails
Before it records a debt or posts, `message_sub_agent` SHALL check in one `GET /agents` that `to` is the ID of its own sub-agent. A failed check SHALL post nothing, record no debt, and fail with `Error: you have no sub-agent with the ID "<to>". Your sub-agents: <ID> (<name>), …. To reply, end your turn with text.`, or `You have no sub-agents.` in place of the list. Whatever the model gave instead of an ID, such as a sub-agent's name or an ID with its name after it, the error SHALL be the same: the ID it needs is in it.

#### Scenario: A send to the parent
- **WHEN** a sub-agent's model tries to send to its parent's ID
- **THEN** nothing is posted and the model receives the no-sub-agent error

#### Scenario: A send to a grandchild
- **WHEN** a root's model tries to send to its sub-agent's sub-agent
- **THEN** nothing is posted, the grandchild doesn't owe a reply, and the model receives the no-sub-agent error

#### Scenario: A send to a made-up name for the parent
- **WHEN** a root's model tries to send to `[user]`
- **THEN** nothing is posted and the model receives the no-sub-agent error

#### Scenario: A send to a sub-agent's name
- **WHEN** the model sends to `Writer`, the name of its sub-agent `3f9a12bc4d5e`
- **THEN** nothing is posted, no debt is recorded, and the error lists `3f9a12bc4d5e (Writer)`

#### Scenario: A sub-agent deleted before the post
- **WHEN** the check finds the sub-agent and the runtime answers the post `404`
- **THEN** the call fails with the runtime's refusal, and the send adds no debt

### Requirement: The agent records which sub-agents owe it a reply
A sub-agent SHALL owe its parent a reply from the time the parent sends it a message until a message from it not marked working is delivered to the parent, or an empty one not marked working is accepted. Before it posts a message, the agent SHALL record that the receiver will owe a reply, as unsent, and SHALL mark it sent once the runtime confirms the message. An unsent debt SHALL be cleared when the post fails and when the agent starts, so a sub-agent never owes a reply to a message that didn't reach it. A debt the sub-agent already had for a message that did reach it SHALL stay. A reply that was already waiting in the agent's inbox when it posts came before the message, so it SHALL NOT end the new debt. A `stop_agent` or `delete_agent` call the runtime confirms SHALL remove the record of the sub-agent it names.

#### Scenario: A send records the debt first
- **WHEN** the model calls `message_sub_agent` to sub-agent `a1`, and `a1`'s reply is accepted before the runtime answers the send
- **THEN** once both are done and the reply is delivered, `a1` doesn't owe a reply

#### Scenario: A failed send owes nothing
- **WHEN** `a1` owes no reply and posting a message to it fails
- **THEN** `a1` still owes no reply

#### Scenario: A failed follow-up leaves earlier work outstanding
- **WHEN** `a1` already owes a reply and posting a follow-up message fails
- **THEN** `a1` still owes the earlier reply

#### Scenario: Deleting a sub-agent clears its debt
- **WHEN** sub-agent `a1` owes a reply and the model deletes it with `delete_agent`
- **THEN** `a1` doesn't owe a reply

#### Scenario: Stopping a sub-agent clears its debt
- **WHEN** sub-agent `a1` owes a reply and the model stops it with `stop_agent`
- **THEN** `a1` doesn't owe a reply

#### Scenario: A second message cut short
- **WHEN** `a1` owes a reply to a first message, and the agent stops while a second one to `a1` is on its way
- **THEN** once the agent starts again, `a1` still owes the reply to the first

#### Scenario: A reply that was already waiting
- **WHEN** `a1`'s reply "Drafted." waits in the inbox as the model sends `a1` "Add a title."
- **THEN** "Drafted." is delivered, `a1` still owes a reply, and its next one ends the debt

### Requirement: Stopping and deleting act only on the agent's own sub-agents
Before it calls the runtime, `stop_agent` and `delete_agent` SHALL each make the same check as `message_sub_agent`, that the ID is one of the agent's own sub-agents', and one that fails it SHALL call nothing else and fail with the same error. The runtime lets an agent act on any descendant, but only a sub-agent's parent waits on it, so stopping a grandchild would leave its parent waiting for good.

#### Scenario: Stopping a grandchild
- **WHEN** a root's model calls `stop_agent` with the ID of its sub-agent's sub-agent
- **THEN** nothing is stopped, and the call's result is the no-sub-agent error

#### Scenario: Stopping a sub-agent
- **WHEN** a root's model calls `stop_agent` with its sub-agent's ID
- **THEN** the runtime stops the sub-agent, and the call's result is the runtime's answer

### Requirement: A parent names each sub-agent for what it's for
`spawn_agent` SHALL require a `name`, described as a short name for what the sub-agent is for, which the user sees, and not an address.

#### Scenario: No name
- **WHEN** the model calls `spawn_agent` without a name
- **THEN** the call fails with an error naming `name`, and no agent is created

### Requirement: The choice comes with guidance
When there's a choice, `model`'s description SHALL name the agent's own model and list each offered model with its `use`. The results of `spawn_agent`, `stop_agent` and `list_agents` SHALL give each agent's model.

#### Scenario: Three models offered
- **WHEN** an agent with `spawn` running on `openai/gpt-6-luna`, whose tree is offered luna, terra and sol, calls the model
- **THEN** `spawn_agent`'s `model` takes exactly those three IDs, its description lists each with its use and names `openai/gpt-6-luna` as the agent's own, and the instructions say the agent runs on `openai/gpt-6-luna` and to choose each sub-agent's model for its work

### Requirement: Workspace guidance goes with the delegation fields
An agent with both `spawn` and `workspace` SHALL see on `spawn_agent`'s `grant.workspace` that the sub-agent needs a workspace to run commands or work with files, and for `internet` when the agent can give that. On the `text` of both `message_sub_agent` and `spawn_agent` it SHALL see to give a file's contents exactly, whitespace and final newline included, and to put each command in backticks or a code block, so that nothing around it is run with it. An agent without `workspace` SHALL see none of these.

#### Scenario: Passing on a command
- **WHEN** an agent that can grant a workspace sends a task with a command in backticks
- **THEN** the receiving agent gets the text exactly as the sender supplied it, including the backticks

## REMOVED Requirements

### Requirement: The agent is told how to work in a tree
**Reason**: Most of what it had the instructions say is on a tool, a field or a message, where the model meets it, or the model does it unasked.
**Migration**: None. "The agent is told whom it works for and when to reply" replaces it.

### Requirement: The model sees no agent ID it can't message
**Reason**: It gave the model the runtime's state, which says that the container is up, and so called a sub-agent that had replied `running`. It also covered `start_agent`, which is gone.
**Migration**: None. "The model sees only its own sub-agents, and what each is doing" replaces it.

### Requirement: A name in place of an ID points to the ID
**Reason**: One error now covers every wrong ID. It lists the agent's sub-agents with their IDs, so the one the model meant is in it, whatever it wrote instead.
**Migration**: None. "A send to anyone but a direct sub-agent fails" gives the error.
