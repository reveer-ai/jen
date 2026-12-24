## MODIFIED Requirements

### Requirement: An agent views a sub-agent's conversation
`view_sub_agent` SHALL take `id` and an optional `before`, a position. It SHALL read the sub-agent's conversation through the runtime, newest last, backwards from `before` or from the end, until its rendering reaches about 8 KB, and return that rendering. It SHALL fail like `message_sub_agent` for anyone but a direct sub-agent.

#### Scenario: The latest work
- **WHEN** the model calls `view_sub_agent` for `a2`, whose conversation is short
- **THEN** the result shows every item of `a2`'s conversation that the view renders, oldest first

#### Scenario: Paging back
- **WHEN** a result ended at position 41 and the model calls `view_sub_agent` for `a2` with `before` 41
- **THEN** the result shows the items before position 41 that the view renders

#### Scenario: Not a sub-agent
- **WHEN** the model calls `view_sub_agent` with its own parent's ID
- **THEN** nothing is read, and the result starts with `Error:`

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
- **WHEN** the agent being viewed sent "Write it." to Writer, viewed Editor's work, stopped and started Editor and deleted Writer
- **THEN** the calls identify Writer, Editor, Editor, Editor and Writer in order, even when the agents were created on an earlier page
- **AND** the sender labels, call summaries and runtime notices reveal neither grandchild's address

#### Scenario: A name is missing
- **WHEN** the viewer has no name for a call's target or a grandchild that sent a message
- **THEN** the view labels it `sub-agent`

#### Scenario: An address in a malformed call
- **WHEN** the model puts an address in `agent_id` instead of `to` or passes it as a bare string to `stop_agent`
- **THEN** neither call summary reveals the address

#### Scenario: Long text
- **WHEN** a message in the conversation is 5,000 characters long
- **THEN** its line holds its first 200 characters and shows that it was cut

#### Scenario: Older items
- **WHEN** the conversation holds more than fits in one view
- **THEN** the result ends by naming the `before` value that shows the items before the first position included

## ADDED Requirements

### Requirement: Workspace guidance goes with the delegation fields
An agent with both `spawn` and `workspace` SHALL see on `spawn_agent`'s `grant.workspace` that the sub-agent needs a workspace for commands and files, and on `message_sub_agent`'s `text` to put commands in backticks or a code block. An agent without `workspace` SHALL see neither hint.

#### Scenario: Passing on a command
- **WHEN** an agent that can grant a workspace sends a task with a command in backticks
- **THEN** the receiving agent gets the text exactly as the sender supplied it, including the backticks
