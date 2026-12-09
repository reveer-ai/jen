## ADDED Requirements

### Requirement: A missing machine is named, not waited on
When `jen`'s files for the machine are missing, every command that reaches the engine SHALL fail at once, having neither waited on nor stopped a machine that's running, which another `jen` may have started. An installed `jen` SHALL name the platform package and how to reinstall it.

#### Scenario: Installed without the platform package, over a running machine
- **WHEN** npm installed `jen-ai` without its platform package, a machine an earlier `jen` started is running, and the user runs `jen list`
- **THEN** it exits non-zero at once naming the platform package and `npm install -g jen-ai`, and the machine keeps running
