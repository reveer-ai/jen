---
name: flo-review
description: Have a fresh agent review your work before the user sees it, then apply what holds up and hand it over. Use it before you hand the user finished work such as a change's design or implementation. Also use it before implementing a design that hasn't been fully reviewed, and when the user asks for a review of their own work.
---

# Review

flo manages this file. `flo init` replaces it, so edits here are lost. To change how this project reviews or hands off work, say so in the project's own instructions, which this skill follows.

Before you hand the user something finished, an agent that didn't write it should try to find what's wrong with it. Then you fix what holds up and hand it over. What matters most is a change's design and its implementation. A design here is whatever says what a change is for and how it will be built: a proposal, a design doc, specs, tasks, or whatever else the project uses. A mistake in how the problem is framed, or in the approach, costs the most, because everything after it is built on it.

## 1. Get a review

Get a review whenever you're about to hand over finished work. When a design is handed over in parts, such as a proposal and later a design doc, review each part as you hand it over, and treat what the user already approved as settled. Before you start implementing, make sure all of the design has been reviewed, including parts that never went to the user on their own, such as specs or tasks. When the user asks you to review a design or other work, their own included, do the same.

Start a reviewer: a subagent with a fresh context, on a model capable enough for the work. The more complex the work and the project, the more capable the model should be. A fast, everyday model can review a small change well, while an intricate one needs the most capable model you have. Your own model is fine. What matters most is the fresh context.

Give it what the work was meant to do in its original form: the user's request, and the issue, design and specs themselves if they exist, not your summary of them. For a design, also gather the design itself and what's already settled, such as parts the user approved and the decisions or specs the design builds on. Look wherever the project keeps them, and that includes this conversation. If you can't find what the work is for, or the design refers to parts you can't find, tell the user what you found and ask whether that's everything before you start the reviewer. If no one can answer, review what you have and say so in the handoff. For an implementation, point the reviewer to the changes and to how the project checks its work. Leave out your reasoning and any case for why the work is right, so it judges the work rather than what was meant.

Its job is to find out whether the work is right, and whether it's the best way to do what it's for. For a design, it first reads the parts of the project the design touches. Then, in order of weight, it judges whether the design addresses the right problem and understands it correctly. It judges whether the approach is the best solution: the most elegant, simple and robust of the realistic alternatives, where doing less counts as one. And it judges whether the rest of the design follows from that approach, covers it, and adds nothing it doesn't need. What the user has already approved is settled, and it raises a conflict with it as a question. For an implementation, it judges whether the work does what it was meant to in the best way, holds up when things fail, breaks nothing that worked, and has tests that would fail without it. Where the approach came from a design the user approved, it judges how well the code carries it out.

It changes nothing, and every finding must be shown, not suspected. In code, it runs the project's checks and reproduces each problem. It reports where each one is and how to show it, along with any check it couldn't run. In a design, it points to the passage and to what that passage contradicts or leaves out: the request, the code, or another part of the design. When it believes there's a better approach, it says what that approach is and why it's better, because a bare "consider this instead" isn't a finding. Where it disagrees with something the user decided, it asks instead of proposing a fix.

If you can't start a reviewer capable enough for the work, never skip the review silently. Open the handoff by saying the work wasn't reviewed, or that a less capable model than the work called for reviewed it, and which.

## 2. Apply what holds up

Treat each finding as a claim to check, not an order. Fix what holds up. Decline only what you can show is wrong, and mention it in a few words in the handoff. If a finding would change something the user decided, such as an approach they approved, leave it and ask the user. If the work is the user's own, bring them the findings that hold up, and change their work only if they ask you to.

If your fixes changed more than wording, start a fresh reviewer with the same material and the earlier findings. It verifies each one, then reviews what changed since, without reopening what was settled. Stop when a review finds nothing new, or after three rounds, and hand off whatever is still open.

## 3. Hand off

If the project says how to hand off work, do that. Otherwise, end with a report as short as it can be while still telling the user what was done, what was and wasn't verified, and what needs their decision. The review gets a line: what it caught, and anything you declined.

The review goes in the handoff only, never into the project's files.
