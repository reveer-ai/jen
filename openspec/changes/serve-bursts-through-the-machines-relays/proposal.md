# Proposal

[JEN-36](https://linear.app/reveer/issue/JEN-36): serve a burst of connections to a port published in jen's machine.

## Why

On an Apple silicon Mac, a burst of connections to a port published on `127.0.0.1` in jen's machine loses some of them. The launcher accepts each connection on the Mac and opens a vsock connection for it to the machine's port relay, `socat VSOCK-LISTEN:2376,fork,reuseaddr` in `src/machine/system/etc/init.d/jen-relay`. socat's listen queue defaults to 5, and the machine's kernel resets a vsock connection that arrives while the queue is full, so the launcher closes the Mac's connection unanswered. The engine relay (vsock 2375) has the same queue. Found during [JEN-32](https://linear.app/reveer/issue/JEN-32), whose live check lost 5 of 16 requests. Reproduced on 2026-12-02 against a container holding each connection for 3 s: of bursts of 4, 8, 16, 32 and 64, 0, 2, 6, 16 and 42 closed unanswered. CI runs on Linux with no relay, so it never saw this.

## What Changes

- **Each of the machine's relays listens with a backlog of 4096**, the machine's `net.core.somaxconn`, which caps it. With it, on 2026-12-02, bursts of 32, 64 and 128 to a server that queues them were all answered, 128 five times running, and so were 128 requests at once to the engine socket.
- **`jen-machine` gains a requirement** that every connection in a burst of 64 to a published port reaches it. The requirements were silent on it. The machine's live check opens 64 at once to a port whose server holds each for a second, and fails unless all are answered. Against `main`'s machine it fails, with 29 of 64 unanswered.

Beyond about 150 at once, the Mac now refuses some connections before they reach the launcher, whose own listen queue is 64 and which accepts on its main queue. That's the Mac's side, apart from this fix.

*Alternatives, each rejected:*
- *A backlog of 64, matching the launcher's own `listen` on the Mac.* The launcher's queue doesn't bound the machine's: it accepts as fast as it can and opens a vsock connection for each, so a larger burst still arrives in the machine at once.
- *The launcher retrying a vsock connection the machine resets.* A second mechanism for what the queue's size fixes, and a burst would wait on its retries.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `jen-machine`: a new requirement that a published port takes a burst of connections, checked by the machine's live check.

## Impact

- **Code:** `src/machine/system/etc/init.d/jen-relay`.
- **Tests:** the machine's live check in `src/cli/machine.live.test.ts`, which now also pulls `python:3-alpine` from Docker Hub for a server that queues a whole burst.
- **Record:** `edda/decisions.md` and `edda/environment.md`.
