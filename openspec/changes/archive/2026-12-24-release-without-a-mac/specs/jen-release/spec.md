# jen-release Specification Delta

## MODIFIED Requirements

### Requirement: The packed package runs before it's published
Before publishing, a release SHALL install the packages it is about to publish into a temporary folder, as npm installs them on an Apple silicon Mac, and run `jen help` from it. That install SHALL hold a complete platform package, its launcher byte for byte the one signed on a Mac. When any of that fails, a release SHALL publish nothing to npm, tag nothing and create no GitHub release.

#### Scenario: A package that doesn't run
- **WHEN** the packed command fails to start from `node_modules`
- **THEN** the release stops before npm, and no tag or GitHub release is made

#### Scenario: A platform package npm wouldn't install on a Mac
- **WHEN** the packed platform package is marked for a system other than macOS on arm64
- **THEN** npm leaves it out of the install, and the release stops before npm

#### Scenario: An incomplete platform package
- **WHEN** the packed platform package lacks one of the machine's files, or its launcher or `docker` command isn't executable
- **THEN** the release stops before npm

#### Scenario: A launcher that changed on the way
- **WHEN** the packed launcher differs from the signed one by a byte
- **THEN** the release stops before npm

### Requirement: A release publishes the machine for Apple silicon
A release SHALL build jen's machine and publish it, with its launcher and the pinned `docker` command for macOS, as a platform package at its version, which npm installs only on macOS on arm64. The launcher SHALL be signed with the virtualization entitlement. The machine's third-party binaries SHALL be checked against their pinned checksums, and a mismatch SHALL fail the release before anything is published.

#### Scenario: The platform package of a release
- **WHEN** `0.2.0` is released
- **THEN** the platform package is on npm at `0.2.0`, holding the machine, the launcher and the `docker` command

#### Scenario: A changed download
- **WHEN** the `docker` command's download doesn't match its pinned checksum
- **THEN** the release fails, and nothing is published

### Requirement: A release installs from npm before it's tagged
Once it has published, a release SHALL install `jen-ai` at its version from npm, globally into a temporary prefix as a user on an Apple silicon Mac does, and run `jen help` from it. It SHALL tag nothing and create no GitHub release until that install holds the platform package at the same version, with the machine's files there and the launcher and the `docker` command executable, and `jen help` runs.

#### Scenario: jen-ai installs without its machine
- **WHEN** npm installs `jen-ai` at the release's version without its platform package
- **THEN** the release installs it again until it comes with the platform package, and tags nothing meanwhile

### Requirement: A tag means a complete release
A release SHALL publish its images, then the platform package, then `jen-ai` once npm installs the platform package at the release's version, and only once the release installs from npm SHALL it tag its commit `v<version>` and create a GitHub release with its notes. A release SHALL wait up to two hours for npm to serve each package it published, and fail when npm doesn't. Running a failed release again SHALL finish it: what's already published from the same commit SHALL be kept, not published again. A version npm already has from a different commit SHALL fail the release. A release SHALL NOT push anything at a version a release of a later commit has tagged.

#### Scenario: npm publishing fails
- **WHEN** a release pushes its images and npm refuses the package
- **THEN** no tag or GitHub release exists for that version, and the next release starts from the last tag

#### Scenario: The platform package fails
- **WHEN** npm refuses the platform package
- **THEN** `jen-ai` isn't published at that version, and no tag or GitHub release is made

#### Scenario: npm serves the platform package late
- **WHEN** npm takes the platform package at once and serves it 54 minutes later
- **THEN** `jen-ai` is published only once npm installs the platform package, so no `npm install -g jen-ai` gets that version without its machine

#### Scenario: npm doesn't serve the platform package
- **WHEN** npm hasn't served the platform package two hours after taking it
- **THEN** the release fails with `jen-ai` unpublished at that version and nothing tagged, and running it again later finishes it

#### Scenario: Running a failed release again
- **WHEN** a release that published to npm but failed to tag is run again
- **THEN** it tags the commit and creates the GitHub release without publishing to npm again

#### Scenario: Running a failed release again after a later one
- **WHEN** a release of commit A fails, a release of a later commit B tags `0.2.6`, and A's release is run again planning `0.2.6`
- **THEN** it fails at its plan, and `0.2.6`'s images stay B's

#### Scenario: Running only a failed release's failed jobs after a later one
- **WHEN** commit A's release plans `0.2.6` and fails before its images, a later commit's release tags `0.2.6`, and A's failed jobs alone are run again
- **THEN** they fail before pushing an image, and `0.2.6`'s images stay the later release's

## ADDED Requirements

### Requirement: A release builds its launcher only when it changed
When the launcher's folder, its tests included, differs from the last release's, or there is no last release, a release SHALL build, test and sign the launcher on a Mac before it pushes any image. Otherwise it SHALL ship the launcher of the last release's platform package, once that package matches npm's integrity hash, and SHALL NOT need a Mac.

#### Scenario: The launcher hasn't changed
- **WHEN** a merge that changes only `src/cli/` is released after `0.2.10`
- **THEN** the release runs without a Mac, and its platform package holds `0.2.10`'s launcher, byte for byte

#### Scenario: A changed launcher that fails its tests
- **WHEN** a merge changes the launcher and its tests fail in the release
- **THEN** the release fails with no image pushed and nothing on npm

#### Scenario: Only the launcher's tests changed
- **WHEN** a release takes a change to the command and one to the launcher's tests alone
- **THEN** it builds and tests the launcher on a Mac

#### Scenario: The last release's package doesn't match
- **WHEN** the last release's platform package doesn't match npm's integrity hash for it
- **THEN** the release fails with no image pushed and nothing on npm
