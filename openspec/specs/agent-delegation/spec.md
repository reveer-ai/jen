# agent-delegation Specification

## Purpose
Defines the tools a jen agent uses to work with other agents through the runtime: spawning, messaging, listing, stopping, starting and deleting sub-agents, what the agent knows of itself and its parent, and how its tools follow its grant.

## Requirements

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

### Requirement: A runtime refusal is a tool error
When the runtime refuses a delegation call, the tool SHALL fail with the runtime's status and error message, so the model sees a result starting with `Error:`, except where a tool's requirement gives the error.

#### Scenario: Unreachable target
- **WHEN** the model calls `stop_agent` with the ID of an agent that isn't its descendant
- **THEN** the call's result starts with `Error:` and holds the status `404`

### Requirement: The agent is told how to work in a tree
The agent SHALL send the model system instructions saying:
- that it's in a tree of agents, who its parent is, and its grant
- that it works in turns, and a turn ending without a tool call is its reply, the only way to answer its parent, even when asked to send something; and that ending its turn doesn't stop what it started, which wakes it when it reports
- to end its turn when it has a complete result, the answer to a question its parent asked, as soon as it has it, even while other work runs, or a question only its parent can answer; to call `wait` only when it has nothing for its parent yet and can't go on until what it started reports, when it's offered `wait`; to say so when more is coming from work still running; and to end its turn with an empty reply when the messages that woke it need nothing
- that its parent's messages have no sender line, a job's message comes from the job, and `runtime` says what's still outstanding
- when it has a workspace, that each agent's workspace is private, to pass file contents in messages and to carry on with other work while a job runs in the background
- that every message costs a model call, so it never acknowledges

#### Scenario: Instructions on every call
- **WHEN** the agent calls the model
- **THEN** the call carries the instructions, and they say whether its parent is the user or the agent that started it

#### Scenario: Waiting is explained
- **WHEN** an agent with `workspace` and not `spawn` calls the model
- **THEN** its instructions say to call `wait` for a command it started when it can't go on and has nothing to report, and to carry on with other work while a job runs in the background

#### Scenario: Moving a file
- **WHEN** a worker with a workspace calls the model
- **THEN** its instructions say each workspace is private and to pass file contents in messages

#### Scenario: No notes
- **WHEN** any agent calls the model
- **THEN** its instructions don't mention notes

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

### Requirement: An agent delegates and converses in both directions
With Docker running and model credentials configured, a live check SHALL have the owner ask a root agent for work that it delegates to a sub-agent, the sub-agent ask the root a question and get an answer, and the result reach the owner on the root's event stream. A reply SHALL be read as the text of a model response with no tool call anywhere in it, once the stream has been quiet for a moment. Without credentials or Docker it SHALL behave as the existing live checks do.

#### Scenario: Delegated work with a question
- **WHEN** the owner messages a root agent with work that needs a sub-agent and a question back
- **THEN** the root spawns a sub-agent, the sub-agent asks the root a question in its reply, the root answers it with `message_sub_agent`, the sub-agent replies with its result, and the root replies to the owner with the result

### Requirement: An agent messages only its own sub-agents
An agent whose grant has `spawn` SHALL be offered a `message_sub_agent` tool taking `to` and `text`. It SHALL post the message to `to` through the runtime with the agent's own token, and its result SHALL be `Delivered. Call wait now to receive the reply, unless you have independent work to do. The reply may be a question for you to pass on.` once the runtime confirms the message is in the receiver's inbox. Its description SHALL NOT mention the agent's parent.

#### Scenario: A task for a sub-agent
- **WHEN** a root's model calls `message_sub_agent` with `to` set to its sub-agent's ID and the text "write a haiku"
- **THEN** the runtime receives a message for the sub-agent from the root, and the call's result is `Delivered. Call wait now to receive the reply, unless you have independent work to do. The reply may be a question for you to pass on.`

#### Scenario: An urgent send
- **WHEN** the model calls `message_sub_agent` with `urgent` true
- **THEN** the message is posted with `text` alone in its body, and the input schema it was offered has `to` and `text` only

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

### Requirement: The agent records which sub-agents owe it a reply
A sub-agent SHALL owe its parent a reply from the time the parent sends it a message until a message from it not marked working is delivered to the parent, or an empty one not marked working is accepted. `message_sub_agent` SHALL record the receiver as owing a reply before posting, and SHALL undo only the debt it added if the post fails. A `stop_agent` or `delete_agent` call the runtime confirms SHALL remove the record of the sub-agent it names.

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

### Requirement: Stopping, starting and deleting act only on the agent's own sub-agents
Before it calls the runtime, each of `stop_agent`, `start_agent` and `delete_agent` SHALL look its ID up through the runtime and go on only if that agent's parent is this agent. One that fails the check, or whose lookup the runtime answers `404`, SHALL call nothing else and fail with the same no-sub-agent error as `message_sub_agent`, except as "A name in place of an ID points to the ID" says. The runtime lets an agent act on any descendant, but only a sub-agent's parent waits on it, so stopping a grandchild would leave its parent waiting for good.

#### Scenario: Stopping a grandchild
- **WHEN** a root's model calls `stop_agent` with the ID of its sub-agent's sub-agent
- **THEN** nothing is stopped, and the call's result is the no-sub-agent error

#### Scenario: Stopping a sub-agent
- **WHEN** a root's model calls `stop_agent` with its sub-agent's ID
- **THEN** the runtime stops the sub-agent, and the call's result is the runtime's answer

### Requirement: An agent views a sub-agent's conversation
`view_sub_agent` SHALL take `id` and an optional `before`, a position. It SHALL use one `GET /agents` per view to verify that the target is a direct sub-agent and to find the names of that sub-agent's own children. It SHALL fail like `message_sub_agent` for anyone but a direct sub-agent. It SHALL read the sub-agent's conversation through the runtime, newest last, backwards from `before` or from the end, until its rendering reaches about 8 KB, and return that rendering.

#### Scenario: The latest work
- **WHEN** the model calls `view_sub_agent` for `a2`, whose conversation is short
- **THEN** the result shows every item of `a2`'s conversation that the view renders, oldest first

#### Scenario: Paging back
- **WHEN** a result ended at position 41 and the model calls `view_sub_agent` for `a2` with `before` 41
- **THEN** the result shows the items before position 41 that the view renders

#### Scenario: Not a sub-agent
- **WHEN** the model calls `view_sub_agent` with its own parent's ID
- **THEN** no conversation is read, and the result starts with `Error:`

#### Scenario: A grandchild appears in the list
- **WHEN** the viewer asks to view a grandchild listed under its own sub-agent
- **THEN** the tool refuses without reading the grandchild's conversation

### Requirement: The view renders a conversation for a model
The view SHALL render one line per shown item, starting with its position in brackets. A message SHALL show its sender and text: `parent` for the viewer, the viewed sub-agent's ID for its own text, and a name for its children's messages. A job's message SHALL show its job ID and text, including when saved as a foreground call's result. The view SHALL omit other tool results and messages from `runtime`. A tool call SHALL show an arrow, its name and a summary of its input. Calls addressing a child of the viewed agent SHALL show the child's name in place of its address. For an unknown name the view SHALL use `sub-agent`. Text past 200 characters SHALL be cut. When older items exist, the result SHALL end by saying to call again with `before` set to the first position included in the page.

#### Scenario: A sub-agent at work
- **WHEN** `a2`'s conversation holds its parent's task, a `run_command` call for `npm test`, a result saying the job started in the background, its own reply, and a message from `job-1`
- **THEN** the view shows, one line each with positions, `parent:` and the task, `→ run_command npm test`, `a2:` and the reply, and `job-1:` and its message, and no line for the tool result

#### Scenario: A foreground command has finished
- **WHEN** `job-1`'s message answered the command's call directly and only the result falls on the page
- **THEN** the view shows the result once with `job-1:` and the job's message

#### Scenario: Old results
- **WHEN** an older conversation holds a command result without a job ID
- **THEN** the view omits that result

#### Scenario: Two grandchildren
- **WHEN** the agent being viewed sent "Write it." to Writer, viewed Editor's work and stopped Editor, and both children are still listed
- **THEN** the calls identify Writer, Editor and Editor in order, even across pages and even when Editor is stopped
- **AND** the sender labels, call summaries and runtime notices reveal neither grandchild's address

#### Scenario: A name is missing
- **WHEN** the viewer has no name for a call's target or a grandchild that sent a message
- **THEN** the view labels it `sub-agent`

#### Scenario: A child has been deleted
- **WHEN** the viewer opens the conversation again after Writer has been deleted
- **THEN** earlier calls to Writer, including the delete call, and messages from Writer use `sub-agent` as the label

#### Scenario: An address in a malformed call
- **WHEN** the model puts an address in `agent_id` instead of `to` or passes it as a bare string to `stop_agent`
- **THEN** neither call summary reveals the address

#### Scenario: Long text
- **WHEN** a message in the conversation is 5,000 characters long
- **THEN** its line holds its first 200 characters and shows that it was cut

#### Scenario: Older items
- **WHEN** the conversation holds more than fits in one view
- **THEN** the result ends by naming the `before` value that shows the items before the first position included

### Requirement: A parent names each sub-agent for what it's for
`spawn_agent` SHALL require a `name`, described as a short name for what the sub-agent is for, which the user sees, and not an address. Its description SHALL say to name the sub-agent for what it's for.

#### Scenario: No name
- **WHEN** the model calls `spawn_agent` without a name
- **THEN** the call fails with an error naming `name`, and no agent is created

### Requirement: Models are shown only when there's a choice
When the agent's tree is offered more than one model, `spawn_agent` SHALL require `model`, limited to the offered models' IDs, and the agent's instructions SHALL say which model it runs on and, when it has `spawn`, to choose each sub-agent's model for its work. When its tree is offered one model, nothing the agent shows its model SHALL mention a model: no `model` field, no model in a result, and none in the instructions.

#### Scenario: One model offered
- **WHEN** an agent with `spawn` whose tree is offered only `openai/gpt-6-luna` calls the model, then calls `list_agents`
- **THEN** `spawn_agent` has no `model` field, the instructions name no model, and the listed sub-agents carry no model

#### Scenario: Choosing a model
- **WHEN** the model calls `spawn_agent` with `model` `openai/gpt-6.2-sol`
- **THEN** the runtime creates the sub-agent on that model, and the result gives it

#### Scenario: No model when there's a choice
- **WHEN** an agent whose tree is offered luna, terra and sol calls `spawn_agent` without a model
- **THEN** the call fails with an error naming `model` and the offered IDs, and no agent is created

### Requirement: The choice comes with guidance
When there's a choice, `model`'s description SHALL name the agent's own model and list each offered model with its `use`. The results of `spawn_agent`, `stop_agent`, `start_agent` and `list_agents` SHALL give each agent's model.

#### Scenario: Three models offered
- **WHEN** an agent with `spawn` running on `openai/gpt-6-luna`, whose tree is offered luna, terra and sol, calls the model
- **THEN** `spawn_agent`'s `model` takes exactly those three IDs, its description lists each with its use and names `openai/gpt-6-luna` as the agent's own, and the instructions say the agent runs on `openai/gpt-6-luna` and to choose each sub-agent's model for its work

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

### Requirement: Workspace guidance goes with the delegation fields
An agent with both `spawn` and `workspace` SHALL see on `spawn_agent`'s `grant.workspace` that the sub-agent needs a workspace for commands and files, and on `message_sub_agent`'s `text` to put commands in backticks or a code block. An agent without `workspace` SHALL see neither hint.

#### Scenario: Passing on a command
- **WHEN** an agent that can grant a workspace sends a task with a command in backticks
- **THEN** the receiving agent gets the text exactly as the sender supplied it, including the backticks
