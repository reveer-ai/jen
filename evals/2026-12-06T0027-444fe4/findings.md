# Targeted wording comparison

`8b818ec` vs #31 (`4d6dcde`), 30 runs per task per side on `openai/gpt-6-luna`, `--parallel 8`. OpenRouter credit before the run: $10.36458171. All 420 runs completed. This tests the wording together, before the reply-recovery changes.

| Decision | Candidate vs #31 | What the transcripts show |
|---|---|---|
| Keep the returned-ID delegation guidance | `question` 30/30 vs 20/30 | No sends before a spawn result, versus 11 (10 `question`, one `nested`). Upward sends: 4 vs 7. Other wrong IDs after spawn: 0 vs 2. No ID aliases. The candidate also asked the owner for names first in all 30 `question` runs; this comparison doesn't isolate individual sentences. |
| Drop the extra instruction to wait for a delegated question | `relay` 21/30 vs 21/30 | Nine extra asks reached the owner on each side, across 8 vs 7 runs. In candidate run 2 the middle agent asked ahead of the writer and then passed on the writer's ask. A rule about asking first did not prevent this. |
| Keep `run_command`'s file-tool guidance | `files` 30/30 vs 24/30 | `write_file` wrote the release note 27 vs 7 times. The six incorrect baseline notes had five missing literal `EOF` lines, two missing path backslashes, and one extra `EOF` (overlapping counts). The quotes in the checker diagnostic are JSON-escaped. Run 29 explicitly removed the required `EOF`. |
| Drop the shorter-match and recovery wording | `project` 26/30 vs 23/30; unclear | 3 vs 6 exact-match refusals in 3 vs 5 runs; all eight eventually passed the task's file checks. The candidate made 71 vs 59 edits and 232 vs 212 model calls. This does not establish a recovery benefit. Keep exact matching and #31's description and error. |
| No new `wait` or long-command rule | `sub-busy` 28/30 vs 29/30; `delegated-build` 30/30 on both | In candidate `sub-busy` 22 and 23 and baseline 21 the child waited on the build instead of answering the mid-build question. The root always forwarded that question, correctly, before waiting; both sides used 308 calls. Losing either answer to save a turn would defeat the task. |

The candidate passed 192/210 against 172/210. Only `question` and `files` had a better verdict in the per-task report. The full comparison tests the retained wording with the recovery changes.
