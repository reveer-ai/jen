# Interrupted full comparison

`a2b1740` against #31 (`4d6dcde`), all 18 tasks, 10 runs per side requested, `--parallel 8`. OpenRouter balance before launch: $9.98044902.

The harness server restarted during the evaluation. Its own `summary.json` is marked partial; `runs.jsonl` contains 149 distinct runs out of the planned 360. The candidate passed 74/75, and #31 passed 70/74. Both sides had an extra owner reply in `relay`; #31 also had refused tool calls and a late mid-command answer. Task counts are incomplete, so this is not the final comparison. The replacement run starts from zero and does not pool these results.
