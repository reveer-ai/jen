---
name: edda-tend
description: Tend the project's record in .edda/. Check it against everything you can reach, fix what's wrong, remove what no longer helps, reshape what no longer fits, and add what's missing. Intended to run on a schedule, with no one watching.
---

# Tend the record

`.edda/` is this project's memory: what an agent starting fresh, with only the work and the record, needs to carry on as if it had been here all along. Every agent reads it, and what they read steers what they do, so everything in it has to earn its place. What doesn't help isn't harmless: it costs every reader, and it can mislead them.

Agents keep the record as they work, one change at a time, and things slip: claims go stale, what no longer matters lingers, files outgrow their shape, and things the project has established never make it in. This pass looks at the whole record and puts that right. No one is watching, so be sure of each change, and leave what needs a person for the user.

## Start

If `.edda/index.md` is missing, run `npx edda-ai init` first. Find in the record when the last pass ran, and focus on what has changed since. With no earlier pass, look at everything.

## Survey before you change anything

Read the whole record and check it against the evidence: the work itself, its history, and every tool and source you can reach. Look for what's false or stale; for what the project has established that the record doesn't hold, such as something an agent had to rediscover; and for what will never help anyone again, such as what's been superseded or what the work itself now shows.

List each change you'd make and why. Keep a change only if you can say what's wrong without it: a claim that's false, something that no longer earns its place, a reader who'd be misled or slowed down, or a gap the evidence shows. Rewording for taste, or reshaping what still fits, doesn't pass. If nothing passes, change nothing; that's fine. Then make the changes, and reorganize where the current shape no longer fits.

## What's yours to change

Only the record. Read anything you can reach, but change nothing else: no code, no trackers, no pull requests. Anything outside the record that needs attention is an item for the user.

Never make or change a decision on your own judgment, and the same goes for conventions and the project's direction. Where the record contradicts itself or the evidence, and the evidence doesn't settle it, ask.

Removing is different: anything can go once it will never help again, even a decision, such as one about a direction the project left behind. A decision that still stands never qualifies, because it still shapes the work. Remove only what you're sure of. If you think something should go but the evidence doesn't show it, ask.

## Items for the user

Leave in the record what needs a person: questions you couldn't settle, things the user should know, and calls you made that they should check. Date each item, say which kind it is, and keep them together, in one place of your choosing.

While any are left, keep a line in `.edda/index.md` that says where they are and tells agents to raise them with the user, and once the user answers or acknowledges one, to record the outcome where it belongs and remove the item. Remove items that have been dealt with, and the line once none are left.

## Scheduling

Check with your harness's own tools whether a scheduled task already runs this skill. If none does, or you can't tell, and the record doesn't note that a schedule was suggested, leave an item suggesting how to run this pass weekly in this harness, and note that you did.

## Finish

Record the date of this pass where the next one will find it, and save with `npx edda-ai save "Tend: <what changed>"`. If the save stops on a conflict, resolve it in `.edda/` by keeping what's true from both versions, run `git -C .edda rebase --continue`, and save again.

End with a short summary of what you changed and what you left for the user.
