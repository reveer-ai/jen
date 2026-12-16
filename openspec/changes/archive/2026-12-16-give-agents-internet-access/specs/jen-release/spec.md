## MODIFIED Requirements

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
