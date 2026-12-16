## MODIFIED Requirements

### Requirement: A grant is an object of known capabilities
A grant SHALL be a JSON object whose keys are known capabilities, `spawn`, `workspace` and `internet`, each with a boolean value. A key that's missing SHALL mean `false`, so `{"spawn": true}` grants `spawn` alone. A grant with any other key, or a value that isn't a boolean, SHALL get `400`. A grant with `internet` and not `workspace` SHALL get `400`, `internet needs workspace`, whoever asks. The runtime SHALL always describe an agent's grant with all three keys.

#### Scenario: A missing key
- **WHEN** the owner posts `{"grant": {"spawn": true}}` to `/agents`
- **THEN** it gets `201` with an agent whose grant is `{"spawn": true, "workspace": false, "internet": false}`

#### Scenario: An unknown key
- **WHEN** the owner posts `{"grant": {"spawn": true, "network": true}}` to `/agents`
- **THEN** it gets `400` and no agent is created

#### Scenario: Internet without a workspace
- **WHEN** the owner posts `{"grant": {"internet": true}}` to `/agents`
- **THEN** it gets `400` naming `internet needs workspace`, and no agent is created

#### Scenario: An agent saved before workspaces
- **WHEN** the runtime recovers an agent whose stored grant has no `workspace`
- **THEN** the agent's grant reads `{"spawn": <as stored>, "workspace": false, "internet": false}`, and it has no workspace

#### Scenario: An agent saved before internet
- **WHEN** the runtime recovers an agent whose stored grant is `{"spawn": true, "workspace": true}`
- **THEN** the agent's grant reads `{"spawn": true, "workspace": true, "internet": false}`, and its workspace has no internet

### Requirement: A grant never exceeds its parent's
A new agent's grant SHALL be a subset of its parent's, where the owner has every capability. A caller without `spawn` SHALL NOT spawn at all. A request that breaks either rule SHALL get `403` and create nothing.

#### Scenario: A caller without spawn
- **WHEN** an agent whose grant has `spawn` false posts to `/agents`
- **THEN** it gets `403` and no agent is created

#### Scenario: A caller without workspace
- **WHEN** an agent whose grant has `spawn` and not `workspace` posts `{"grant": {"workspace": true}}`
- **THEN** it gets `403` and no agent is created

#### Scenario: A caller without internet
- **WHEN** an agent whose grant has `spawn` and `workspace` and not `internet` posts `{"grant": {"workspace": true, "internet": true}}`
- **THEN** it gets `403` and no agent is created

#### Scenario: A caller passing internet on
- **WHEN** an agent with all three capabilities posts `{"grant": {"workspace": true, "internet": true}}`
- **THEN** it gets `201`, and the child's workspace reaches the internet
