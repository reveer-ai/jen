# Conventions

How work is done on this project. These apply to anyone working on it.

## Planning (Linear)

- **The structure.** The `jen` team is the product. A project is a bounded effort with an end state. A milestone is one deliverable inside a project, and issues are the tasks. Don't create epic-style parent issues unless a milestone holds several separate pieces of work that need grouping. Use a Linear initiative, not a project, for a long-running umbrella.
- **Refinement stays light.** When scoping a project or milestone, say what each deliverable is and stop there. Don't specify behavior, don't list what's out of scope, and don't settle design questions. Design happens inside the tasks, once the person doing the work is deep in the problem.
- **Scope as you go.** Each milestone starts with one issue, "Design and scope <subject>". That issue is done when its decisions are written down and the milestone's remaining issues exist. Put each follow-up issue in the same cycle as its milestone. Start the opening issue from a clean slate: re-check the milestone against what earlier milestones actually delivered, not the assumptions it was written under. Decide only what you need to split the milestone into issues.
- **Wording.** Titles describe the work, not Linear's structure. Write "Design and scope the UI engine", not "...and scope the UI engine milestone". Don't call the work a "proof of concept" or a "skeleton". It's the real thing, designed in depth.
- **Cycles** are one week, starting Monday. Plan conservatively and pull work in if it moves faster.
- **A point is relative effort for the maintainer, not the agents.** Agents write the code, or nearly all of it, so a point sizes what the task asks of the maintainer: deciding, reviewing and checking. Estimates run from 1, the smallest task worth an issue, to 5, the biggest a single task can be; bigger work is split before it starts. Capacity is the average of the last three cycles' delivered points, rechecked when each cycle is planned. When a task closes, the maintainer says whether its estimate held. If it didn't, its estimate in Linear becomes what it took, with a comment giving the original, so cycle totals count real size. A task that outgrew 5 stays at 5, and its remaining work should have been a follow-up issue.
- **Each cycle ends with upkeep.** *Paused from 2026-11-30 until edda takes it over (see [decisions.md](decisions.md), 2026-11-30).* Run the `tend` skill at the end of each cycle. Each pass is tracked by one Linear issue labeled `tend`, outside cycles and milestones, and puts everything it finds in one pull request. Its findings get no Linear issues of their own. Once the maintainer approves a proposal, it lands in the pass's pull request if it needs no design. If it needs one, it gets an issue of its own and goes through the usual workflow. If the pull request holds only fixes to the project record, docs and skills, the agent squash-merges it without review, since those decide nothing. If it holds anything else, such as a new view, a skill change, a code proposal or a question, the whole pull request waits for the maintainer's review.
- **Split by deliverable, and lean toward fewer, larger tasks.** A task is something shippable and reviewable on its own, not a file or an artifact. Every task pays a fixed cost (its OpenSpec change, pull request and reviews), so merge work that runs through the same code or whose only output feeds another task. Keep a task separate when it can run in parallel. A 1-point task rarely stands alone.

## Feature work (OpenSpec)

- **Virtually all feature work goes through an OpenSpec change.** Write the proposal first and align on it with the maintainer before writing anything else. Then write the design, specs and tasks, and only then implement. Name the change for what it builds. Its Linear issue goes in the proposal.
- **The maintainer opens the proposal discussion.** Before drafting, ask for the maintainer's view of the problem and what needs doing. Then discuss it: compare it with your own view, and disagree where you see it differently. Their view goes first to check you're on the same page, not because it wins. Draft the proposal only once you've aligned.
- **A bug fix trims its artifacts, not its review.** Write a spec delta unless a requirement already forbade what the code did; requirements that were silent are the bug. Write a proposal only if the fix had a real alternative to reject. Skip the design and put the mechanism in `tasks.md`. A change with no delta needs `skip_specs: true` in its `.openspec.yaml`.
- **Keep `docs/` current.** A change that alters what a view in `docs/` describes updates that view in the same pull request.
- **The pull request opens as a draft once the design is written.** Commit the proposal and design, push the task's branch and open a draft pull request titled with the Linear issue ID, so the maintainer can review the artifacts with inline comments. Later artifacts and the implementation land on the same pull request.
- **Every apply ends with a commit and push to the pull request**, without asking. Stop and ask instead if implementation paused, a task was narrowed or deferred, a check failed, or a question is still open.
- **A fresh agent reviews each part of a change before the maintainer does.** Run `flo-review` on the proposal before it goes to the maintainer, on the design with its specs and tasks before the draft pull request opens, and on the implementation once it's verified. Nothing is implemented until all of the design has been reviewed. The implementation's handoff is `deliver-change`, which marks the pull request ready for review. Until then it stays a draft. Once the maintainer approves, `deliver-change` archives the change and merges it.

## Design

- **One complete mechanism.** Choose the simplest mechanism that fully solves the problem, and commit to it. Don't stack mechanisms that each cover part of the case. Judge each candidate by what it fails to catch. A safety bound is a fixed constant, not a setting an agent could turn off.
- **Design a feature as it should be, not around what jen lacks.** If the right design depends on something jen doesn't have yet, that becomes its own task, and the design builds on it. Something a later feature might want is different: don't build it, but don't rule it out.
- **No machinery for a case that doesn't exist.** If nothing a mechanism would serve exists yet, a line in the docs covers it until something does. The same goes for guarding something transient: remove it when it's done rather than adding configuration around it.
- **A prompted convention can beat costly enforcement.** When enforcing a rule would take new infrastructure, identities or configuration to keep in sync, state it as a convention instead. Unenforced is acceptable; undetectable isn't, so say how a breach would show.

## Testing

- **Check what users get, from where they get it.** A check of what was built or packed locally proves only that, so what ships is also checked as users get it, as a release is installed from npm before it's tagged (see [environment.md](environment.md#releases)).
- **A stand-in proves only what it models.** A fake engine, runtime, machine, registry or model that tests share says beside it what the real one does that it doesn't, and which check runs the real one. A stand-in that skips a path the code takes, as the fake engine skipped the machine on a Mac, hides every bug on that path, so it takes the path too.
- **Test from the states users leave behind, not only fresh ones.** What outlives a command (the installed packages, the machine, the runtime, the settings) is tested as an update, a checkout or a failed install leaves it, such as another build's machine still running or an optional package missing. The live checks start everything fresh under names of their own, so the unit tests cover these states.
- **What a design rests on is a claim until a test shows it.** When a proposal or design relies on what the code already does, name the test that shows it, or write one. JEN-33's proposal rejected an alternative because every command checked for the machine first, and none did.

## Skills and prompts

- **Say only what's specific to this project, or what a capable model wouldn't do on its own.** Generic advice, such as an API's contract, a list of common failure modes or a severity scale, costs every run tokens and pulls the model toward it.
- **State nothing more certainly than it holds.** Phrase a claim as a check or an outcome ("This pass checks whether…") rather than as a fact that may not hold. Hedging with "may" isn't the fix.

## Git and verification

- **Nothing the project needs is kept only on one machine.** Evidence, results and context belong in the repo and pushed, or in Linear. Local-only storage is for what serves only that machine's user.
- **Every push carries the record.** Commit any pending `edda/` changes with the task's own files.
- **The record doesn't get a pull request of its own.** A change to `edda/` alone stays uncommitted in the checkout until the next task's pull request carries it. `tend`'s pull request is the exception.
- **Pull requests are squash-merged.** The `main` ruleset allows nothing else, and refuses any push to `main` that isn't a merged pull request (see `environment.md`).
- **An outside pull request gets the maintainer's review.** Its CI runs only once the maintainer approves its workflows, after reading what it changes. Agents review it when the maintainer asks.
- **Git history should read the way the work should have happened.** Rewriting a branch's history to fix it is acceptable, and `main`'s can't be rewritten: take a backup ref first and confirm with the maintainer before force-pushing. Linear's history is an audit trail, so never replay statuses on it; add a comment or attachment instead.
- **A change to what a model sees or what a tool call does is evaluated against `main`.** That covers agents' instructions, tool names, descriptions, inputs, results and errors, the loop's delivery of messages and notices, the runtime's refusals, the model adapter and the model route. A change under `src/agent/` or `src/runtime/` is evaluated unless its pull request says why it can't change behavior, and when in doubt it's evaluated. Commit every evaluation run on the branch to `evals/`, kept or not: a discarded attempt is evidence too. A breach shows as such a pull request with neither an `evals/` summary nor that reason.
- **An unexplained failure in a path the change ships is a bug until its cause is found.** Don't write it off as the environment or list it as unchecked.
- **Nothing is done until the check that could prove it wrong has run.** If a live check is still outstanding, say the work is unverified and name what that check could still find. A command handed forward by earlier work is a claim too: run its read-only half and compare before repeating it.
