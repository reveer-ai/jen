## ADDED Requirements

### Requirement: A published port takes a burst of connections
When the Mac opens up to 64 connections at once to a port a container in the machine publishes on `127.0.0.1`, every one SHALL reach that port, so long as its server queues them. The same SHALL hold for the machine's engine socket. The machine's live check SHALL open 64 connections at once to a published port whose server holds each open for a second, and fail unless every one is answered.

#### Scenario: A burst to a published port
- **WHEN** a client on the Mac opens 64 connections at once to a port published on `127.0.0.1` in the machine, and the server there holds each open for a second
- **THEN** every connection reaches the server and gets its answer

#### Scenario: The live check
- **WHEN** the machine's check runs on an Apple silicon Mac
- **THEN** it passes only if each of a burst of 64 connections to a published port was answered
