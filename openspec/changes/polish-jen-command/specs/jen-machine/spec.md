## MODIFIED Requirements

### Requirement: An upgrade restarts the machine on the new version
When the running machine booted a different version's system or launcher than the installed package holds, the next command that needs the engine SHALL stop every agent through the runtime that's running, pulling no image and replacing no runtime, then stop the machine and start it on the installed version's system and launcher, keeping its data. It SHALL say each step once, in order: that it's updating the machine, how many roots it stopped when it stopped any, that the machine is starting, and then any images it pulls.

#### Scenario: Upgrading jen
- **WHEN** the user upgrades `jen-ai` from 0.2.0 to 0.2.1 with `home` running and runs `jen list`
- **THEN** the machine runs 0.2.1's system, `home` is stopped with its conversation kept, and it starts again on 0.2.1's images at its next message

#### Scenario: What an upgrade says
- **WHEN** the user upgrades `jen-ai` with `home` running and runs `jen list`
- **THEN** stderr says, in this order and once each, that jen's machine is updating, that 1 root agent was stopped, that the machine is starting, and that images are being pulled, and the runtime was started only after the machine restarted

#### Scenario: An upgrade that changes only the launcher
- **WHEN** the user upgrades `jen-ai` to a version whose machine has the same system and a new launcher, with the machine running, and runs `jen list`
- **THEN** the machine is stopped and started again by the new launcher, keeping its data
