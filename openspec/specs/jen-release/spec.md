# jen-release Specification

## Purpose

How jen is versioned and released: what starts a release, how its version and notes are chosen, and what it publishes where, so that users installing `jen-ai` always get a consistent package and images.

## Requirements

### Requirement: A merge that changes what ships releases jen
Every push to `main` SHALL release jen when a commit since the last release changes what ships: `src/` other than `*.test.ts`, `package.json`, `package-lock.json`, `Dockerfile`, `README.md`, `LICENSE` or `NOTICE`. When none does, it SHALL release nothing and say so. A release SHALL run only after the project's checks pass on that commit.

#### Scenario: A change to the command
- **WHEN** a pull request that changes `src/cli/` is merged to `main`
- **THEN** a new version of jen is released

#### Scenario: A change to the docs and specs only
- **WHEN** a pull request that changes only `docs/` and `openspec/` is merged to `main`
- **THEN** no version is released, and the run says nothing ships

#### Scenario: A failing check
- **WHEN** a merge to `main` fails its checks
- **THEN** nothing is released

### Requirement: The version follows the last release and the pull requests' labels
A release's version SHALL be the last release's, from its `v<x.y.z>` tag, with its patch number raised, or its minor or major number when a pull request it releases is labelled `minor` or `major`, taking the largest. With no earlier release, the version SHALL be `0.1.0`.

#### Scenario: No label
- **WHEN** the last release is `0.1.0` and the merged pull request has no label
- **THEN** the release is `0.1.1`

#### Scenario: A minor label
- **WHEN** the last release is `0.1.1` and the merged pull request is labelled `minor`
- **THEN** the release is `0.2.0`

#### Scenario: Several merges in one release
- **WHEN** one release takes two merges, one labelled `minor` and one with no label, after `0.2.0`
- **THEN** the release is `0.3.0`

#### Scenario: The first release
- **WHEN** no `v<x.y.z>` tag exists
- **THEN** the release is `0.1.0`

### Requirement: The release notes are the shipped merges' titles
A release's notes SHALL list, one line each, the subject of every commit since the last release that changes what ships, each linked to its pull request. Commits that change nothing that ships SHALL NOT be listed.

#### Scenario: Notes
- **WHEN** a release takes a merge titled `JEN-30: Show sub-agents in jen list (#40)` and a record-only merge
- **THEN** its notes have one line, for `JEN-30`, linking pull request 40

### Requirement: A release publishes its images for both architectures
A release SHALL publish the agent, runtime, workspace and egress images to `ghcr.io/reveer-ai/jen-agent`, `jen-runtime`, `jen-workspace` and `jen-egress`, tagged with its version, each for `linux/amd64` and `linux/arm64`, before it publishes the package. It SHALL publish nothing to npm unless each of the four can be pulled without signing in. Each image SHALL be labelled with its license, `Apache-2.0`, and the agent, runtime and egress images, which hold jen's code, SHALL carry `LICENSE` and `NOTICE` beside it.

#### Scenario: Images of a release
- **WHEN** `0.1.0` is released
- **THEN** `ghcr.io/reveer-ai/jen-workspace:0.1.0` and `ghcr.io/reveer-ai/jen-egress:0.1.0` can be pulled on an amd64 and on an arm64 machine

#### Scenario: An image that can't be pulled signed out
- **WHEN** a release pushes `jen-egress` and GHCR keeps the package private
- **THEN** the release fails before it publishes to npm, naming the image

#### Scenario: The license in an image
- **WHEN** a user pulls a release's `jen-agent`, `jen-runtime` or `jen-egress` image
- **THEN** `/app/LICENSE` is the Apache License 2.0, `/app/NOTICE` is jen's notice, and the image's `org.opencontainers.image.licenses` label is `Apache-2.0`

### Requirement: The package holds only the command
The package SHALL be published to npm as `jen-ai` at the release's version, with the `jen` command compiled to JavaScript, `README.md`, `LICENSE` and `NOTICE`, and no tests or TypeScript sources. Its only dependency SHALL be the platform package at the same version, as an optional dependency. Its license SHALL be `Apache-2.0`. The repo's own `package.json` SHALL stay private, so `npm publish` from a checkout fails.

#### Scenario: Installing the package
- **WHEN** a user runs `npm install -g jen-ai` with Node 26 on Linux
- **THEN** `jen` is on their path and `jen help` prints the usage, with no other package installed

#### Scenario: Installing on an Apple silicon Mac
- **WHEN** a user runs `npm install -g jen-ai` on an Apple silicon Mac
- **THEN** the platform package is installed with it, at the same version

#### Scenario: Publishing from a checkout
- **WHEN** someone runs `npm publish` in a checkout
- **THEN** npm refuses, since the package is private

#### Scenario: The package's license
- **WHEN** a user runs `npm view jen-ai license`
- **THEN** it prints `Apache-2.0`, and the installed package holds `LICENSE` and `NOTICE`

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

### Requirement: Releases run one at a time
Releases SHALL run one at a time, never cancelling one in progress. When a release is waiting and a newer push arrives, the newer push's release SHALL take the waiting one's place and its merges.

#### Scenario: Two merges during a release
- **WHEN** two pull requests are merged while a release runs
- **THEN** after it, one release takes both merges' changes, or two releases run in turn

### Requirement: A release commits nothing
A release SHALL NOT commit to any branch. The version SHALL exist only in the tag, the published package and the images.

#### Scenario: After a release
- **WHEN** `0.1.1` is released
- **THEN** `main`'s head is still the merge, and the repo's `package.json` is unchanged

### Requirement: npm publishing holds no token
A release SHALL publish to npm through npm's trusted publishing from the repo's release workflow, and the repo SHALL keep no npm token in its secrets.

#### Scenario: The repo's secrets
- **WHEN** someone lists the repo's Actions secrets
- **THEN** none of them is an npm token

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
