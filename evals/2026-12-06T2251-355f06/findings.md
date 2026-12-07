# Full comparison: reader and nudge against the wording branch

`jen-32-reply-recovery` (`9a7b1e8`) against `jen-32-delegation-wording` (`a6fa394`), all 18 tasks at 10 runs a side on `openai/gpt-6-luna`. Both sides carry the same wording, so the difference is #34's recovery fixes with the reader and the nudge. Commits `a42e59c` and `aef6473` came after this run. They change only how the runtime relays a message to a stopped agent and how long a reader lasts, and no task takes either path.

- No task got a verdict, and no run on this side failed for a reason the change touches. No run had a sub-agent reported stopped or gone.
- **`project` 6/10 against 9/10.** All four failures were one `edit_file` refusal each, an `old_string` that didn't match, which the agent recovered from. The tools are the same on both sides, and `project` alone at 30 runs a side on the same wording passed 23/30 against 24/30 (`2026-12-06T2331-83ec96`, on `jen-32-delegation-wording`).
- **The other failures on this side:**
  - `relay` 6/10 and `question` 9/10 failed on an extra ask reaching the owner, as on both sides before.
  - `parallel` 9/10 ran its two commands one after the other.
  - `sub-busy` 8/10 had the known wait on the build, plus one send to an ID that wasn't a sub-agent.
  - Each also happens on the other side in earlier comparisons.
