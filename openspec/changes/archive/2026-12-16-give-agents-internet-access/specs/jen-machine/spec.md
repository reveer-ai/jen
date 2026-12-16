## ADDED Requirements

### Requirement: A container in the machine can be given a TUN device
jen's machine SHALL load the `tun` kernel module at boot, so that the machine's engine can give a container the device `/dev/net/tun`, as a granted workspace's helper needs.

#### Scenario: A granted workspace on a Mac
- **WHEN** a root with `internet` runs in jen's machine and a command in its workspace runs `curl -sf https://example.com`
- **THEN** the helper starts with `/dev/net/tun`, and the fetch succeeds
