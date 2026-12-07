## ADDED Requirements

### Requirement: jen update installs the latest release
`jen update` SHALL update a `jen` installed with `npm install -g` to the version npm's `latest` tag names for `jen-ai`: when the running version isn't that one, it SHALL install it with npm, then run the installed version's `jen update` and exit with its code. `jen help` SHALL list it. A `jen` run from a checkout, or installed any other way, SHALL be refused with how to update it. A failure SHALL exit non-zero with its reason, having installed and stopped nothing.

#### Scenario: Updating with idle roots
- **WHEN** jen 0.3.1 is installed, 0.3.4 is the latest, `home` is running but not working, and the user runs `jen update`
- **THEN** it asks nothing, 0.3.4 is installed, and `home` is running on 0.3.4's images with its earlier conversation

#### Scenario: Run from a checkout
- **WHEN** `jen` runs through `npm link` and the user runs `jen update`
- **THEN** it exits 1 saying to update the checkout with git and rebuild, and changes nothing

#### Scenario: npm can't be reached
- **WHEN** the user runs `jen update` with no network
- **THEN** it exits non-zero with npm's reason, and nothing is installed or stopped

#### Scenario: The live check
- **WHEN** the command's live check installs `jen-ai` 0.0.1 with a root running, and 0.0.2 is the latest in its stand-in registry
- **THEN** `jen update` leaves 0.0.2 installed, and the root running and answering a query

### Requirement: Updating asks before it interrupts a working root
Before installing, when a root is working (in a turn, with messages waiting, or with a sub-agent or command outstanding), `jen update` SHALL name the working roots and the new version, say any command they're running will end, and go on only if the user answers `y`, exiting 1 otherwise. Without a terminal on stdin it SHALL fail instead. With no root working, it SHALL ask nothing.

#### Scenario: A working root
- **WHEN** the user runs `jen update` while `home` is in the middle of a turn, and answers `y`
- **THEN** jen named `home` before installing, and once updated `home` is running on the new version and carries on from its last saved step

#### Scenario: Declining
- **WHEN** the user answers anything but `y` to `jen update`'s question
- **THEN** it exits 1, and the installed version and everything running are as they were

#### Scenario: A working root without a terminal
- **WHEN** `jen update` runs with stdin not a terminal while a root is working
- **THEN** it fails saying why, and nothing is installed or stopped

### Requirement: Updating finishes before it exits
When the running version is the latest, `jen update` SHALL do what any command does to move jen onto its version's images and, on a Mac, its machine. It SHALL then start again each root that was running when it began and isn't now, report one that fails to start and start the rest, and say that jen is up to date, with its version. With nothing to move, it SHALL change nothing.

#### Scenario: Already up to date
- **WHEN** the user runs `jen update` on the latest release with nothing on an old image
- **THEN** jen says it's up to date with that version, pulls nothing and stops nothing

#### Scenario: Installed by hand first
- **WHEN** the user installs the latest release with `npm install -g jen-ai` while `home` is running on the earlier one, then runs `jen update`
- **THEN** it asks nothing, moves jen onto the new images and starts `home` again on them
