## MODIFIED Requirements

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

## ADDED Requirements

### Requirement: A release installs from npm before it's tagged
Once it has published, a release SHALL install `jen-ai` at its version from npm, globally into a temporary prefix on a Mac as a user does, and run `jen help` from it. It SHALL tag nothing and create no GitHub release until that install holds the platform package at the same version and `jen help` runs.

#### Scenario: jen-ai installs without its machine
- **WHEN** npm installs `jen-ai` at the release's version without its platform package
- **THEN** the release installs it again until it comes with the platform package, and tags nothing meanwhile
