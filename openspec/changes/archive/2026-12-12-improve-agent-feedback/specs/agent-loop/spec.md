## MODIFIED Requirements

### Requirement: A wait's messages follow its result
A `wait` call's result SHALL NOT hold the messages that answer it. When messages answer it, its result SHALL be `Messages arrived. They follow.` while anything is still outstanding after them, and otherwise `Every sub-agent and job you started has reported back. Their messages follow. When your result is ready, end your turn with it as text, without calling a tool.` A `wait` answered at once with nothing outstanding and nothing in the inbox SHALL get `Nothing to wait for: no sub-agent or job is outstanding.` In the transaction that saves the result, every inbox message, empty ones too, SHALL be delivered after it in arrival order, as a step delivers them, followed by the message from `runtime` when anything is still outstanding (see "Every delivery ends with what's outstanding").

#### Scenario: One reply of two
- **WHEN** the agent waits on `a1` and `a2`, and `a1` replies "first"
- **THEN** the call's result is `Messages arrived. They follow.`, followed by `first` from `a1`, then `Still working: a2. If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop a2, which still wakes you when it ends.` from `runtime`

#### Scenario: The last reply
- **WHEN** the agent waits on `a1` only, and `a1` replies "done"
- **THEN** the call's result is `Every sub-agent and job you started has reported back. Their messages follow. When your result is ready, end your turn with it as text, without calling a tool.`, followed by `done` from `a1`, and nothing from `runtime`

#### Scenario: An empty reply
- **WHEN** the agent waits on `a1` only, and `a1` sends an empty message
- **THEN** the call's result says everything started has reported back, followed by a message from `a1` with empty text

#### Scenario: A message from the parent
- **WHEN** the agent waits on `a1`, and its parent sends "stop and report"
- **THEN** the call's result is `Messages arrived. They follow.`, followed by the parent's message and the line from `runtime` naming `a1`

#### Scenario: A job's message
- **WHEN** the agent waits on `job-1` and `job-2`, running `npm run lint`, and `job-1` ends
- **THEN** `job-1`'s message follows the call's result, then `Still running: job-2 (npm run lint).` from `runtime`

#### Scenario: Nothing owed, nothing waiting
- **WHEN** the agent calls `wait` while nothing is outstanding and the inbox is empty
- **THEN** the result is `Nothing to wait for: no sub-agent or job is outstanding.`, and no message follows

### Requirement: A command in the foreground holds its call
A `run_command` call in the foreground SHALL stay open until its job's message arrives, and that message SHALL be its result. When a non-empty message arrives first, from anyone other than the job, the call SHALL be answered at once with a result saying only what happened to it: the command is still running, as its job, now in the background, since a message arrived; and not to run it again. The message itself SHALL NOT be in that result: it SHALL be delivered after it, as any message, followed by the line from `runtime` (see "Every delivery ends with what's outstanding"). The job SHALL then stay outstanding, and its message SHALL be delivered as any message. An empty message SHALL leave the call open.

#### Scenario: The job ends first
- **WHEN** the model calls `run_command` with `sleep 30` in the foreground, and nothing arrives before it ends
- **THEN** the call's result is the job's message, and the job is no longer outstanding

#### Scenario: A message arrives first
- **WHEN** the model calls `run_command` with `sleep 30` in the foreground, and the owner sends "17 times 23?" before it ends
- **THEN** the call's result is `This command is still running, as job-1, now in the background, since a message arrived. Don't run it again.`, followed by the owner's message and then `Still running: job-1 (sleep 30). If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop job-1, which still wakes you when it ends.` from `runtime`

#### Scenario: One of two has ended
- **WHEN** two commands are held, the first has ended, and a message arrives
- **THEN** the first call's result is its job's message, and only the second is moved to the background

#### Scenario: An empty message
- **WHEN** a command is held and an empty message arrives
- **THEN** the call stays open

### Requirement: Every delivery ends with what's outstanding
When a step or a `wait` delivers the inbox and anything is outstanding after the delivery, the agent SHALL save, in the same transaction and after the delivered messages, one message from `runtime`: `Still running: <job> (<command>), ….` for the outstanding jobs, then `Still working: <ids>.` for the outstanding sub-agents, leaving out a part that names nothing. When the delivered messages hold a non-empty one from an agent, not a job or `runtime`, it SHALL go on: `If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop <ids>, which still wakes you when it ends.`, or `which still wake you as each ends.` for more than one. It SHALL never enter the inbox, so it SHALL NOT wake the agent. Nothing SHALL be saved when nothing is outstanding.

#### Scenario: One job reports, another runs
- **WHEN** `job-1` and `job-2`, running `npm run lint`, are outstanding, and `job-1`'s message is delivered
- **THEN** the next model call is sent `job-1`'s message, then a message from `runtime`, `Still running: job-2 (npm run lint).`

#### Scenario: A job and a sub-agent
- **WHEN** the owner's message is delivered while `job-1`, running `npm test`, and `a2` are outstanding
- **THEN** the message from `runtime` is `Still running: job-1 (npm test). Still working: a2. If you can answer a question now, reply with the answer without calling wait. Report the result separately when it's ready: ending your turn doesn't stop job-1, a2, which still wake you as each ends.`

#### Scenario: Nothing outstanding
- **WHEN** a message is delivered while nothing is outstanding
- **THEN** no message from `runtime` is saved with it
