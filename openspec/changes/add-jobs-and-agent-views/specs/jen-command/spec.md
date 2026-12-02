## MODIFIED Requirements

### Requirement: A query shows the root's progress and its reply
`jen @<name> <query>` SHALL send the remaining arguments, joined with spaces, to the root named `<name>` as the owner. While the root works, it SHALL write to stderr one line for each tool call, each note, each message from a sub-agent or job and each error event that follows the query, and nothing saved before it. It SHALL write the root's reply to the query to stdout, and exit 0.

#### Scenario: A reply
- **WHEN** the user runs `jen @home Reply with just the word heron.`
- **THEN** stdout is `heron` and a newline, and it exits 0

#### Scenario: Progress
- **WHEN** the root runs a command before replying
- **THEN** stderr has a line naming `run_command` before the reply appears on stdout

#### Scenario: A note
- **WHEN** the root ends a turn with "Running the tests." while a job runs, and answers once the job reports
- **THEN** stderr has a line with "Running the tests.", and stdout holds only the answer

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
The reply SHALL be the text of the first model response after the query's message with no tool call that isn't a note, read only once every item saved with it has arrived. When that response has no text, it SHALL write nothing to stdout, say on stderr that the root answered with no text, and exit 0.

#### Scenario: Text before a tool call
- **WHEN** the root's first response after the query has text and then a tool call, and a later response has only text
- **THEN** the reply written is the later response's text

#### Scenario: Notes before the answer
- **WHEN** the root ends two turns in notes and then a third in an answer
- **THEN** the reply written is the third turn's text

#### Scenario: An empty answer
- **WHEN** the root ends a turn in a note, and then in an answer with no text
- **THEN** stdout is empty, stderr says the root answered with no text, and it exits 0
