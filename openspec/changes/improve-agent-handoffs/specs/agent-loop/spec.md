## MODIFIED Requirements

### Requirement: A turn's final text is the agent's reply to its parent
When the agent saves a model response with no tool calls, the turn ends. Its reply SHALL be the response's assistant text joined exactly as written, including leading and trailing whitespace. Text containing only whitespace SHALL count as empty. An agent with a parent agent SHALL put the reply in its outbox in the same transaction that saves the response, marked working when anything is outstanding. An empty reply SHALL be sent only when a reply is owed, or when the last reply the parent got was marked working and nothing is outstanding now. A root SHALL have no outbox: its reply is the saved assistant message on its event stream.

#### Scenario: A sub-agent replies
- **WHEN** a sub-agent given a task by its parent ends its turn with the text "Herons wait in reeds" and nothing outstanding
- **THEN** its parent receives the message "Herons wait in reeds" from the sub-agent, not marked working

#### Scenario: A file split across messages
- **WHEN** a sub-agent's final response contains the two strings `"  first\n"` and `"second\n"` and no tool call
- **THEN** the parent receives one reply, `"  first\nsecond\n"`

#### Scenario: A reply while a job runs
- **WHEN** a sub-agent ends its turn with "Running the tests." while `job-1` runs
- **THEN** its parent receives "Running the tests." marked working

#### Scenario: Nothing is owed
- **WHEN** a sub-agent woken by a message from `runtime` ends its turn with no text and nothing outstanding, and its last reply wasn't marked working
- **THEN** nothing is sent to its parent

#### Scenario: An empty reply is owed
- **WHEN** a sub-agent whose parent sent it "Thanks" ends its turn with no text and nothing outstanding
- **THEN** its parent receives a message with empty text from the sub-agent

#### Scenario: Only whitespace
- **WHEN** a sub-agent owes its parent a reply and ends its turn with only spaces, a tab and a newline and nothing outstanding
- **THEN** its parent receives `""`, which settles the debt without waking the parent for the whitespace

#### Scenario: Work ends after a working reply
- **WHEN** a sub-agent replied "Running the tests." marked working, and ends its turn with no text once `job-1` has reported
- **THEN** its parent receives a message with empty text, not marked working

#### Scenario: A root replies
- **WHEN** a root ends its turn with the text "Canberra" and nothing outstanding
- **THEN** nothing is posted, and its event stream holds the assistant message "Canberra"

### Requirement: A wait's messages follow its result
A `wait` call's result SHALL NOT hold the messages that answer it. When messages answer it, its result SHALL be `Messages arrived. They follow.` while anything is still outstanding after them, and otherwise `Every sub-agent and job you started has reported back. Their messages follow. When your result is ready, end your turn with it as text, without calling a tool.` A `wait` answered at once with nothing outstanding and nothing in the inbox SHALL get `Nothing to wait for: no sub-agent or job is outstanding.` In the transaction that saves the result, every inbox message, empty ones too, SHALL be delivered after it in arrival order, as a step delivers them, followed by the message from `runtime` when anything is still outstanding (see "Every delivery ends with what's outstanding").

#### Scenario: One reply of two
- **WHEN** the agent waits on `a1` and `a2`, and `a1` replies "first"
- **THEN** the call's result is `Messages arrived. They follow.`, followed by `first` from `a1`, then `Still working: a2.` from `runtime`

#### Scenario: The last reply
- **WHEN** the agent waits on `a1` only, and `a1` replies "done"
- **THEN** the call's result is `Every sub-agent and job you started has reported back. Their messages follow. When your result is ready, end your turn with it as text, without calling a tool.`, followed by `done` from `a1`, and nothing from `runtime`

#### Scenario: An empty reply
- **WHEN** the agent waits on `a1` only, and `a1` sends an empty message
- **THEN** the call's result says everything started has reported back, followed by a message from `a1` with empty text

#### Scenario: A message from the parent
- **WHEN** the agent waits on `a1`, and its parent sends "stop and report"
- **THEN** the call's result is `Messages arrived. They follow.`, followed by the parent's message and `Still working: a1.` from `runtime`

#### Scenario: A job's message
- **WHEN** the agent waits on `job-1` and `job-2`, running `npm run lint`, and `job-1` ends
- **THEN** `job-1`'s message follows the call's result, then `Still running: job-2 (npm run lint).` from `runtime`

#### Scenario: Nothing owed, nothing waiting
- **WHEN** the agent calls `wait` while nothing is outstanding and the inbox is empty
- **THEN** the result is `Nothing to wait for: no sub-agent or job is outstanding.`, and no message follows

### Requirement: Every delivery ends with what's outstanding
When a step or a `wait` delivers the inbox and anything is outstanding after the delivery, the agent SHALL save, in the same transaction and after the delivered messages, one message from `runtime`: `Still running: <job> (<command>), ….` for the outstanding jobs, then `Still working: <ids>.` for the outstanding sub-agents, leaving out a part that names nothing. Only when a job remains outstanding and the delivery includes a non-empty message from the owner or an agent SHALL it go on: `If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop <ids>, which still wakes you when it ends.`, or `which still wake you as each ends.` for more than one. It SHALL never enter the inbox, so it SHALL NOT wake the agent. Nothing SHALL be saved when nothing is outstanding.

#### Scenario: One job reports, another runs
- **WHEN** `job-1` and `job-2`, running `npm run lint`, are outstanding, and `job-1`'s message is delivered
- **THEN** the next model call is sent `job-1`'s message, then a message from `runtime`, `Still running: job-2 (npm run lint).`

#### Scenario: A job and a sub-agent
- **WHEN** the owner's message is delivered while `job-1`, running `npm test`, and `a2` are outstanding
- **THEN** the message from `runtime` is `Still running: job-1 (npm test). Still working: a2. If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop job-1, a2, which still wake you as each ends.`

#### Scenario: Only a sub-agent is outstanding
- **WHEN** the owner asks the root to get an answer from `a2` while only `a2` is outstanding
- **THEN** the entire message from `runtime` is `Still working: a2.`

#### Scenario: Nothing outstanding
- **WHEN** a message is delivered while nothing is outstanding
- **THEN** no message from `runtime` is saved with it
