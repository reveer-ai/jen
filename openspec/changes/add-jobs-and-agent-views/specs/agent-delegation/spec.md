## MODIFIED Requirements

### Requirement: Delegation tools follow the grant
The agent SHALL offer `message_sub_agent`, `spawn_agent` (taking a grant), `list_agents`, `stop_agent`, `start_agent`, `delete_agent` and `view_sub_agent` (each taking an ID), only when its grant has `spawn`. It SHALL offer `run_command`, `stop_command`, `read_file`, `write_file` and `edit_file`, the workspace tools, only when its grant has `workspace`, and `publish_ui` as `agent-ui` gives it. An agent with neither SHALL be offered no tools. Each tool other than `message_sub_agent` and `view_sub_agent` SHALL call the matching runtime route with the agent's own token and return the runtime's answer.

#### Scenario: Agent with spawn
- **WHEN** an agent whose grant has `spawn` and not `workspace` calls the model
- **THEN** the model is offered `message_sub_agent`, `spawn_agent`, `list_agents`, `stop_agent`, `start_agent`, `delete_agent` and `view_sub_agent`

#### Scenario: Agent with workspace only
- **WHEN** an agent whose grant has `workspace` and not `spawn` calls the model
- **THEN** the model is offered the workspace tools, and `publish_ui` if it's a root, and no other tool

#### Scenario: Agent with both
- **WHEN** an agent whose grant has `spawn` and `workspace` calls the model
- **THEN** the model is offered the delegation tools and the workspace tools, and `publish_ui` if it's a root

#### Scenario: Agent without spawn
- **WHEN** an agent whose grant has neither `spawn` nor `workspace` calls the model
- **THEN** the model is offered no tools

#### Scenario: Spawning a sub-agent
- **WHEN** the model calls `spawn_agent` with the grant `{"spawn": false}`
- **THEN** the runtime creates a child of the agent with that grant, and the call's result holds the new agent's ID

### Requirement: The agent is told how to work in a tree
The agent SHALL send the model system instructions saying:
- that it's in a tree of agents, who its parent is, and its grant
- that it ends its turn when it has nothing to do, and any message wakes it again
- that a turn ending while a job or sub-agent is outstanding is a note, which reaches no one
- that a turn ending with nothing outstanding is its only reply to its parent, even when asked to send something, and is a finished result or a question only the parent can answer
- that its parent's messages have no sender line, and `runtime` reports on the tree and on what's still outstanding
- that every message costs a model call, so it never acknowledges

#### Scenario: Instructions on every call
- **WHEN** the agent calls the model
- **THEN** the call carries the instructions, and they say whether its parent is the user or the agent that started it

#### Scenario: Notes are explained
- **WHEN** any agent calls the model
- **THEN** its instructions say that a turn ended while work is outstanding reaches no one

### Requirement: An agent with spawn is told how to delegate
The instructions of an agent whose grant has `spawn` SHALL also say:
- to hand work to its own sub-agents with `message_sub_agent` and ask for results as replies
- to end its turn when it can't go on without an answer, which wakes it, and leave delegated work alone meanwhile
- to look at a sub-agent's work with `view_sub_agent` only when it needs to know how the work is going, never as a way of waiting
- to ask its parent first for anything only the parent knows
- to restart a sub-agent the runtime says stopped, or delete it and do without it

#### Scenario: Instructions without spawn
- **WHEN** an agent without `spawn` calls the model
- **THEN** its instructions don't mention `message_sub_agent` or `view_sub_agent`

#### Scenario: No urgency
- **WHEN** an agent with `spawn` calls the model
- **THEN** its instructions don't mention urgent messages or `wait`

### Requirement: An agent messages only its own sub-agents
An agent whose grant has `spawn` SHALL be offered a `message_sub_agent` tool taking `to` and `text`. It SHALL post the message to `to` through the runtime with the agent's own token, and its result SHALL be `delivered. The reply will come to you. End your turn when you have nothing else to do.` once the runtime confirms the message is in the receiver's inbox. Its description SHALL NOT mention the agent's parent.

#### Scenario: A task for a sub-agent
- **WHEN** a root's model calls `message_sub_agent` with `to` set to its sub-agent's ID and the text "write a haiku"
- **THEN** the runtime receives a message for the sub-agent from the root, and the call's result is `delivered. The reply will come to you. End your turn when you have nothing else to do.`

#### Scenario: An urgent send
- **WHEN** the model calls `message_sub_agent` with `urgent` true
- **THEN** the message is posted with `text` alone in its body, and the input schema it was offered has `to` and `text` only

### Requirement: The agent records which sub-agents owe it a reply
A sub-agent SHALL owe its parent a reply from the time the parent sends it a message until a message from it is delivered to the parent, or an empty one is accepted. `message_sub_agent` SHALL record the receiver as owing a reply before it posts the message, and SHALL remove that record if the post fails. A `stop_agent` or `delete_agent` call the runtime confirms SHALL remove the record of the sub-agent it names.

#### Scenario: A send records the debt first
- **WHEN** the model calls `message_sub_agent` to sub-agent `a1`, and `a1`'s reply is accepted before the runtime answers the send
- **THEN** once both are done and the reply is delivered, `a1` doesn't owe a reply

#### Scenario: A failed send owes nothing
- **WHEN** a `message_sub_agent` call to `a1` fails
- **THEN** `a1` doesn't owe a reply

#### Scenario: Deleting a sub-agent clears its debt
- **WHEN** sub-agent `a1` owes a reply and the model deletes it with `delete_agent`
- **THEN** `a1` doesn't owe a reply

#### Scenario: Stopping a sub-agent clears its debt
- **WHEN** sub-agent `a1` owes a reply and the model stops it with `stop_agent`
- **THEN** `a1` doesn't owe a reply

## ADDED Requirements

### Requirement: An agent views a sub-agent's conversation
`view_sub_agent` SHALL take `id` and an optional `before`, a position. It SHALL read the sub-agent's conversation through the runtime, newest last, backwards from `before` or from the end, until its rendering reaches about 8 KB, and return that rendering. It SHALL fail like `message_sub_agent` for anyone but a direct sub-agent.

#### Scenario: The latest work
- **WHEN** the model calls `view_sub_agent` for `a2`, whose conversation is short
- **THEN** the result shows every item of `a2`'s conversation, oldest first

#### Scenario: Paging back
- **WHEN** a result ended at position 41 and the model calls `view_sub_agent` for `a2` with `before` 41
- **THEN** the result shows the items before position 41

#### Scenario: Not a sub-agent
- **WHEN** the model calls `view_sub_agent` with its own parent's ID
- **THEN** nothing is read, and the result starts with `Error:`

### Requirement: The view renders a conversation for a model
The view SHALL render each item as one line, starting with its position in brackets: a message as its sender and text, the parent shown as `parent` and the sub-agent's own text as its ID, with `(note)` after a note's ID. A tool call SHALL be shown as an arrow, its name and its input summarized. Tool results SHALL be left out. Text past 200 characters SHALL be cut. When older items exist, the result SHALL end by saying to call again with `before` set to the first position shown.

#### Scenario: A sub-agent at work
- **WHEN** `a2`'s conversation holds its parent's task, a `run_command` call for `npm test`, its result, a note, and a message from `job-1`
- **THEN** the view shows, one line each with positions, `parent:` and the task, `→ run_command npm test`, `a2 (note):` and the note, and `job-1:` and its message, and no line for the tool result

#### Scenario: Long text
- **WHEN** a message in the conversation is 5,000 characters long
- **THEN** its line holds its first 200 characters and shows that it was cut

#### Scenario: Older items
- **WHEN** the conversation holds more than fits in one view
- **THEN** the result ends by naming the `before` value that shows the items before the first one shown
