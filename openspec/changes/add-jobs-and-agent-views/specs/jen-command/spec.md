## MODIFIED Requirements

### Requirement: A query shows the root's progress and its reply
`jen @<name> <query>` SHALL send the remaining arguments, joined with spaces, to the root named `<name>` as the owner. While the root works, it SHALL write to stderr one line for each tool call, each message from a sub-agent or job and each error event that follows the query, and nothing saved before it. It SHALL write the root's reply to the query to stdout, and exit 0. When the stream says the root is still working once the reply has arrived, it SHALL say on stderr that the root is still working and may reply again, and how to open it.

#### Scenario: A reply
- **WHEN** the user runs `jen @home Reply with just the word heron.`
- **THEN** stdout is `heron` and a newline, and it exits 0

#### Scenario: Progress
- **WHEN** the root runs a command before replying
- **THEN** stderr has a line naming `run_command` before the reply appears on stdout

#### Scenario: A reply while work runs
- **WHEN** the root replies "Running the tests." while a job runs
- **THEN** stdout is that reply, stderr ends with `@home is still working, and may reply again. To see it, run: jen @home open`, and it exits 0

#### Scenario: A stopped root
- **WHEN** the user sends a query to a root that's stopped
- **THEN** the root is started, and its reply reaches stdout

#### Scenario: History isn't shown
- **WHEN** the user sends a second query to a root that already answered one
- **THEN** nothing from the first query's turn is written

#### Scenario: An unknown root
- **WHEN** the user sends a query to `@work` and no root has that name
- **THEN** it exits non-zero, suggesting `jen new work`, and sends nothing

### Requirement: A reply is only the text of a whole response with no tool call
The reply SHALL be the text of the first model response after the query's message with no tool call, read only once every item saved with it has arrived. When that response has no text, it SHALL write nothing to stdout, say on stderr that the root answered with no text, and exit 0.

#### Scenario: Text before a tool call
- **WHEN** the root's first response after the query has text and then a tool call, and a later response has only text
- **THEN** the reply written is the later response's text

#### Scenario: An empty reply
- **WHEN** the root's first response after the query with no tool call has no text
- **THEN** stdout is empty, stderr says the root answered with no text, and it exits 0
