# Full comparison: kept wording against #31

`jen-32-delegation-wording` (`a6fa394`) against #31 (`4d6dcde`), all 18 tasks at 10 runs a side on `openai/gpt-6-luna`. This measures only the wording kept from #34, without the reply-recovery changes.

- No task got a verdict either way.
- **Delegation wording.** Sends to a made-up `parent` sub-agent: 1 run against 5 (`nested`, `relay`). `nested` passed 9/10 against 5/10, and `relay` 6/10 against 4/10. `question` passed 9/10 on both sides. Its one failure on this side was a send to an ID that wasn't a sub-agent (`9288a0a0a830`).
- **`run_command`'s file-tool line.** `files` wrote the note with `write_file` in 10 runs against 3, and passed 10/10 against 9/10.
- **`project` 5/10 against 9/10.** Four of the five failures here were one `edit_file` refusal each, for an `old_string` that didn't match. The agent read the file and edited again, and its tests passed. This side made 22 `edit_file` calls against 14. `project` alone at 30 runs a side (`2026-12-06T2331-83ec96`) passed 23/30 against 24/30, with 61 `edit_file` calls against 56. The 10-run gap was noise.
- **`sub-busy` 7/10 against 9/10.** Each failure is the known one: the sub-agent waits on its build instead of answering the mid-build question. The wording doesn't touch it, and the 30-run comparison (`2026-12-06T0027-444fe4`) had 28/30 against 29/30.
