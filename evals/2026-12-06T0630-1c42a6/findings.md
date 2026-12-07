# Final comparison against #31

All 360 distinct runs completed: 18 tasks, 10 runs per task and side, `--parallel 8`, `openai/gpt-6-luna`. The candidate is `5f5720a` (same executable code as reviewed `a2b1740`); #31 is `4d6dcde`. OpenRouter balance before launch: $9.89514235. The interrupted trial is separate.

The candidate passed 173/180 vs 166/180. No task had a lower pass count, but the report calls every individual pass-rate difference unclear at this sample size. The [30-run targeted trial](../2026-12-06T0027-444fe4/findings.md) is the stronger evidence for the retained wording.

- `question` passed 10/10 vs 8/10; both baseline failures sent before a spawn result. `nested` passed 9/10 vs 6/10; its failures on both sides were upward sends.
- `files` passed 10/10 vs 9/10. All ten candidate notes were written with `write_file`. Baseline run 3 omitted the literal `EOF` and the final Windows-path line.
- `relay` passed 7/10 on both sides. Three candidate runs gave the owner extra replies; baseline had an extra reply, a bad recipient, and an unnecessary list call in separate runs. Duplicate questions remain unresolved.
- `project` passed 7/10 vs 6/10. Both candidate exact-match refusals were recovered; the other failure was a generated parser rejecting `1d , 2h 3m`. The baseline had four exact-match refusals. There is no change to matching.
- `busy`, `sub-busy`, `instruction`, and `delegated-build` passed 10/10 on both sides. The last task's median was 73s vs 44s: the agent ran the slow test command twice in seven candidate runs vs four baseline runs. Both had a median of nine model calls. The report finds neither its time difference nor its token difference conclusive.
