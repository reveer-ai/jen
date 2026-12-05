# Tasks

A bug fix, so there's no design. The mechanism is here, and the reproduction is in the proposal.

## 1. The relays' listen queue

- [x] 1.1 In `src/machine/system/etc/init.d/jen-relay`, add `backlog=4096` to `VSOCK-LISTEN`, for all four relays, with a comment saying why: the launcher opens a vsock connection for each one the Mac accepts, as many at once as a client opens, and the machine resets each that arrives while the queue is full.

## 2. Tests

- [x] 2.1 In `src/cli/machine.live.test.ts`, serve the published port with a Python `ThreadingTCPServer` from `python:3-alpine` whose listen queue holds 4096 and which answers each connection after a second, and open 64 connections to it at once from the Mac. Fail unless all 64 read the answer. busybox's `nc -lk` can't be the server: its own small queue left a burst of 32 waiting on SYN retries past the check's timeout.
- [x] 2.2 By hand on the maintainer's Mac on 2026-12-02: rebuilt the machine with `npm run build:machine`, reran the reproduction's bursts against it, and ran the machine's live check, three times passing. Against the machine built from `main` it failed, with 29 of 64 unanswered. The command's check on the Mac and the boundary check against a machine both passed.

## 3. Record

- [x] 3.1 Add a dated entry to `edda/decisions.md`: the machine's relays listen with the kernel's largest queue, not one matching the launcher's.
- [x] 3.2 In `edda/environment.md`, say the machine's check also sends a burst to the published port and pulls `python:3-alpine`.
