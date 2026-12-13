## MODIFIED Requirements

### Requirement: Settings are asked for and kept by the command
`jen config set` SHALL ask for the model, the base URL and the model key, with the key not echoed. An empty answer SHALL keep the current value, except as "Every setting is required" says. It SHALL keep them, with an owner token it makes up once, in a Docker volume labelled as jen's, replaced whole on each save, and SHALL write nothing of jen's outside Docker. The key SHALL never appear on a command line. Without a terminal on stdin, `jen config set` SHALL fail.

#### Scenario: First settings
- **WHEN** the user runs `jen config set` and answers each question
- **THEN** a volume labelled `jen.runtime=jen` holds the answers and an owner token, and nothing of jen's is written in the user's home folder

#### Scenario: Keeping a value
- **WHEN** the user runs `jen config set` again and leaves the key empty
- **THEN** the key is unchanged, and so is the owner token

#### Scenario: No terminal
- **WHEN** `jen config set` runs with stdin from a pipe
- **THEN** it exits non-zero, and the settings are unchanged

### Requirement: Each agent's line ends with its latest action
A running agent's line SHALL end with its latest action, from before the view opened if it has none since: a tool call as `→`, its name and its input in a few words; a message it received as `←`, its sender and its text, the owner shown as `you` and a sender with a name by its name; its own text, dimmed; or an error as `!` and its message, yellow, or red for a root's notice that it gave up. Tool results and messages from the runtime SHALL NOT show.

#### Scenario: A tool call
- **WHEN** `@home` runs `npm test` while the view is open
- **THEN** `@home`'s line ends with `→ run_command npm test`

#### Scenario: A sub-agent's reply
- **WHEN** a sub-agent of `@home` replies to it and `@home` goes on working
- **THEN** the sub-agent's line shows `○` and its reply dimmed, and `@home`'s line shows `←`, the sub-agent's name and the reply, until `@home`'s next action

#### Scenario: A failed model call
- **WHEN** a sub-agent's model call fails and it retries
- **THEN** its line shows `!` and the error in yellow until its next action

### Requirement: Every setting is required
The model, the base URL and the key SHALL each be required, with no default endpoint. An empty answer with no current value SHALL be asked again, and settings saved without a base URL SHALL ask only for it, keeping the other settings and the owner token. The model SHALL be one jen allows: any other answer SHALL be asked again, with the allowed models listed.

#### Scenario: No base URL
- **WHEN** the user leaves the base URL empty and none is saved
- **THEN** `jen config` asks for it again

#### Scenario: Keeping a saved model jen doesn't allow
- **WHEN** the saved model is `openai/gpt-6-sol` and the user leaves the model empty in `jen config set`
- **THEN** it lists the allowed models and asks for the model again

#### Scenario: A model jen doesn't allow
- **WHEN** the user answers the model with `openai/gpt-6-luna-fast`
- **THEN** `jen config set` lists the allowed models and asks for the model again, and saves nothing until it gets one of them

### Requirement: Each agent's line shows its state, name and working time
The view SHALL show each agent as one line, indented two spaces for each level under its root, with a blank line between roots. The line SHALL start with a cyan spinner while the agent works, `○` while it's idle and `·` while it's stopped, then its name: `@<name>` for a root, dimmed when it's stopped, and for a sub-agent its name as given, or its ID when it has none. When a sub-agent runs on a model other than its root's, that model, without its provider, SHALL follow the name, dimmed. While the agent works, how long it has been working SHALL follow, dimmed. A stopped root SHALL show nothing under it, and stopped sub-agents SHALL NOT show.

#### Scenario: Opening on an agent already working
- **WHEN** the user opens `jen` while `@home` has been working for a minute
- **THEN** `@home`'s line shows a spinner and says it has been working for about a minute

#### Scenario: A stopped root
- **WHEN** `@archive` is stopped
- **THEN** its line is `·` and its name dimmed, with nothing after it or under it

#### Scenario: A named sub-agent on another model
- **WHEN** `@home`, on `openai/gpt-6-luna`, has a sub-agent named `Release 2.3` on `openai/gpt-6.2-sol`
- **THEN** the sub-agent's line shows `Release 2.3`, with no `@`, then `gpt-6.2-sol` dimmed

#### Scenario: A sub-agent from before names
- **WHEN** a sub-agent has no name
- **THEN** its line shows its ID

## ADDED Requirements

### Requirement: A saved model jen doesn't allow is named
When the saved model isn't one jen allows, any command that would start or replace the runtime SHALL exit non-zero before it stops a root or touches the runtime, saying the model isn't one jen allows, naming the allowed models and saying to run `jen config set`. `jen config` SHALL still show it.

#### Scenario: Settings from before the list
- **WHEN** the saved model is `openai/gpt-6-sol` and the runtime isn't running, and the user runs `jen @home hi`
- **THEN** it exits non-zero, saying `openai/gpt-6-sol` isn't allowed, naming the allowed models and `jen config set`, and no runtime is started

#### Scenario: An upgrade with a saved model jen doesn't allow
- **WHEN** the saved model is `openai/gpt-6-sol`, a root is running on an older runtime image, and the user runs `jen @home hi`
- **THEN** it exits non-zero with the same message, and the root and the old runtime are still running
