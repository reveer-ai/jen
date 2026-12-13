## MODIFIED Requirements

### Requirement: Every setting is required
The model, the base URL and the key SHALL each be required, with no default endpoint. An empty answer with no current value SHALL be asked again, and settings saved without a base URL SHALL ask only for it, keeping the other settings and the owner token. The model SHALL be one jen allows: any other answer SHALL be asked again, with the allowed models listed.

#### Scenario: No base URL
- **WHEN** the user leaves the base URL empty and none is saved
- **THEN** `jen config` asks for it again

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
When the saved model isn't one jen allows, any command that would start the runtime SHALL exit non-zero without starting it, saying the model isn't one jen allows, naming the allowed models and saying to run `jen config set`. `jen config` SHALL still show it.

#### Scenario: Settings from before the list
- **WHEN** the saved model is `openai/gpt-6-sol` and the runtime isn't running, and the user runs `jen @home hi`
- **THEN** it exits non-zero, saying `openai/gpt-6-sol` isn't allowed, naming the allowed models and `jen config set`, and no runtime is started
