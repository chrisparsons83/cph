# cph

Moves coding work through Planning and Build, picks which coding harness and model does each piece, and records how that choice turned out so the picking can improve over time.

## Language

### Work

**Phase**:
One part of the workflow, either Planning or Build. A Route is chosen when a Phase starts, never partway through one.
_Avoid_: Stage, step

**Planning**:
The Phase that turns a problem into Tickets: grilling, diagnosis, spec writing, ticket writing and triage. A Planning session is not a Ticket.
_Avoid_: Design phase, spec phase

**Planning session**:
One conversation in the Planning Phase, such as a grilling, a diagnosis, a triage or a wayfinder session. It runs on a fixed Route and is recorded for its usage, but it is never graded and is not an Attempt. An open grill or diagnosis ends when an Attempt starts in its worktree. Any open Planning session ends when the human removes its worktree with Remove anyway.
_Avoid_: Planning attempt, grill run

**Build**:
The Phase that turns one Ticket into a PR, through one or more Attempts.
_Avoid_: Implementation phase, execution

**Project**:
One of Orca's repos with a GitHub remote, whose issues are the Tickets and Wayfinder maps worked on from the page.
_Avoid_: Repo (when meaning the Project), workspace

**Wayfinder map**:
An issue that maps a larger problem out into Tickets and is worked through Planning, not Build. It is not itself a Ticket. Written as a `wayfinder:map` label.
_Avoid_: Epic, roadmap, parent issue

**Wayfinder ticket**:
A child issue of a Wayfinder map labelled `wayfinder:*`, which holds one decision to resolve. It is worked by a Grill, a Planning session, and never by Build, so it is not a Ticket despite the name. A child of a map without that label is a Ticket.
_Avoid_: Map child, sub-issue

**Ticket**:
One PR's worth of coding work with a spec, usually produced by Planning. A small problem sent straight to Build is also a Ticket.
_Avoid_: Task, job, issue (when meaning the work itself)

**Spec**:
An issue that states a feature's problem, solution and decisions, whose open sub-issues are its Tickets. It is a container on the Project board, never a Ticket itself.
_Avoid_: Design doc, RFC

**Project board**:
The Project page's single view of its open work: each Wayfinder map and Spec as a group of its children, then the Tickets with neither, each Ticket shown as one card at its Ticket stage. Merged Tickets show only when asked for. Below them, a short row for each closed issue whose worktree a Refresh kept, since it has no card.
_Avoid_: Kanban, pipeline, dashboard, Maps page

**Frontier**:
The children of a Wayfinder map or Spec that can be started now: open, with every blocker closed and no Planning session open, and for a Ticket, Ready.
_Avoid_: Next up, unblocked list

**Ticket detail page**:
The page for one Ticket at `/projects/:owner/:repo/tickets/:number`, holding its issue's description and comments,
its whole Attempt, Review and PR history, and every action form, whether or not the Project board still shows it.
_Avoid_: Ticket page, issue page

**Linked PR**:
A PR that GitHub links to a Ticket's issue as one that closes it, whether or not an Attempt opened it. It is shown on the Ticket's card and Ticket detail page but never moves its Ticket stage.
_Avoid_: Attached PR, related PR

**PR readiness**:
Whether the open PR on a Ticket's card can be merged now: ready to merge, waiting, blocked or unknown, with the reasons. It is worked out from GitHub and from any Attempt or Review still working on the Ticket, never stored, and never moves the Ticket stage.
_Avoid_: Ready (that is a Ticket stage), mergeable, PR status

**New idea page**:
The page at `/projects/:owner/:repo/tickets/new` where the human writes up an idea, with any images or video, as a new issue labelled `needs-triage`. It starts no Planning session; the issue joins the Project board in Planning.
_Avoid_: New issue form, idea dialog

**Ticket stage**:
One position a Ticket has reached on the Project board: Planning, Ready, Implementing, In review, PR open or Merged. It is read from the Ticket's labels and its Attempts, Review and PR, never stored.
_Avoid_: Stage (bare), column, lane, status

**Size**:
A Ticket's rough scope: S is one area and a change you can describe in a sentence, M is a few files across one or two areas, L crosses several areas or touches shared interfaces. Written as a `size:*` label and one of the Router's two inputs.
_Avoid_: Complexity, difficulty

**Verifiable**:
Whether existing tests, types or checks would fail if the Ticket's change were wrong. A test the Ticket itself asks for doesn't count. Written as a `verifiable:*` label and one of the Router's two inputs.
_Avoid_: Testable, checked

**Attempt**:
One run of one Route against a Ticket, in the Ticket's worktree: the one its grill or diagnosis left, when there was one. A Ticket has one or more Attempts.
_Avoid_: Run, session, try

**Handoff commit**:
A commit already on the branch when an Attempt starts in a reused worktree, such as the grill's decision docs. It is handed to the Attempt rather than made by it, so it is neither a Harness commit nor a Hand commit.
_Avoid_: Base commit, carried commit

**Review**:
One run of a Route, in a fresh conversation, over the branch of one Attempt that ended as done. It fixes Defects and the findings that break a documented rule, applies the judgement calls it is confident in, commits both to the branch, and reports the rest to the human. A Review is not an Attempt and not a Planning session. Launching a Review on an Attempt that is In flight ends that Attempt as done. Once that Attempt's PR merges, or its issue closes, a Refresh ends the Review too, and removing its worktree with Remove anyway ends it as well.
_Avoid_: Code review step, review attempt

**Prototype branch**:
A throwaway `prototype/*` branch where a grill leaves a prototype. It is never the Ticket's working branch.
_Avoid_: Spike branch, scratch branch

**In flight**:
Said of an Attempt that has started and not yet ended.
_Avoid_: Running, active

**Finished**:
Said of an In flight Attempt or Review whose Harness has said its work is complete, waiting on the human to Review or end it. It is read from the transcript, never recorded, and a Follow-up turn clears it until the Harness says so again.
_Avoid_: Done (that is an end reason), idle

**Resume**:
Carrying on an Attempt, Review or session in its own conversation after its Harness stopped. It stays the same record on the same Route, reopened if it was recorded as ended, and is never a new Attempt. cph does it by itself when a Harness crashes; the human can ask for it on an Attempt or a Review.
_Avoid_: Restart, retry, recover, relaunch

**Interrupted**:
Said of an In flight Attempt or Review whose Harness is gone without anyone ending it, such as after the machine restarted. It is read from the running processes, never recorded, and a Resume clears it.
_Avoid_: Crashed, stale, orphaned

**Launch planner**:
The one path a routed launch starts through: it works out the Route and the skill-command
prompt, writes a pending-launch record, and asks Orca for a new worktree, or for a tab in an
existing one. It does not choose the Route; the Router does.
_Avoid_: Dispatcher, launcher

**Outside PR**:
An open PR in a Project that the human did not write. It is not a Ticket and is not a Linked PR. It is worked by Walkthroughs, never by Build.
_Avoid_: External PR, others' PR, PR to review

**Walkthrough**:
One conversation that reviews an Outside PR, goes through its findings with the human one by one, and posts the approved ones to GitHub as a review. It runs on the fixed Planning Route and is recorded for its usage, but it is not a Review, not a Planning session, is never graded and is never part of a Ticket cost.
_Avoid_: PR review, review session

**Pending launch**:
A record the launch planner writes just before Orca creates the worktree, or just before Orca
opens a tab in an existing one (a Review, or an Attempt after a grill or diagnosis). Its presence is the only
reason the wrapper routes a launch; the wrapper deletes it as it starts the Attempt or Review.
_Avoid_: Launch request, queued launch

### Routing

**Harness**:
The agent program an Attempt runs in, such as Claude Code or the DeepSeek harness. A Harness can only use the models it is allowed to use.
_Avoid_: Agent, tool, client

**Route**:
A Harness paired with a model and its settings (such as effort level), chosen for an Attempt.
_Avoid_: Model (when the Harness matters too), config

**Tier**:
A named Route with a fixed place in the escalation order.
_Avoid_: Level, rank

**Ladder**:
The ordered set of Tiers an Attempt can escalate through. Cheap Routes whose strength is unproven sit lowest, so they get a fair chance; the order is not a claim about strength.
_Avoid_: Active set, chain

**Escalation**:
Ending an Attempt the Route couldn't finish, so that a new Attempt on a higher Tier takes the Ticket. The human decides when to escalate. A spec gap is not an Escalation: the spec gets fixed, and the next Attempt stays on the same Tier.
_Avoid_: Retry, upgrade, fallback

**Route drift**:
A change of model or settings partway through an Attempt, which breaks the rule that one Attempt runs one Route.
_Avoid_: Model switch

**Resolved model**:
The model ID an Attempt's transcripts recorded for its tokens, often a dated snapshot, as against the alias its Route pinned.
_Avoid_: Actual model, real model

**Headroom**:
The Claude subscription quota left before the next reset. Quota left over at a reset is wasted, so a Claude Attempt costs little when Headroom is high and a lot when it is low.
_Avoid_: Budget, allowance

**Quota point**:
One percent of a Claude quota window, the 5-hour or the 7-day. Anthropic reports usage only in whole Quota points.
_Avoid_: Percent (bare), quota unit

**Pace**:
The Headroom a quota window would have now if its quota were spent evenly across it: the share of the window's time still to run. Headroom above Pace will partly go unused at the reset; Headroom below it runs out early at that rate.
_Avoid_: Target, burn rate

**Router**:
The part that picks the Route for a Ticket's first Attempt, and for a Review. Each has its own rule table.
_Avoid_: Classifier, dispatcher

**Rule table**:
A hand-written map from a Ticket's Size and Verifiable values to a Tier. One rule table gives the Starting Tier; another gives the Tier a Review runs on.
_Avoid_: Matrix, scoring table

**Starting Tier**:
The Tier the Router picks for a Ticket's first Attempt, before any Override.
_Avoid_: Default tier, initial tier

**Unscored**:
A Ticket missing Size or Verifiable, so the rule table's default Starting Tier is used and the Attempt is tagged `unscored`.
_Avoid_: Unlabelled, unknown

**Override**:
The human choosing a first Attempt's Route instead of the Router. The Router's own pick is still recorded next to what ran.
_Avoid_: Manual route, force

**Off-Ladder Route**:
A Route that is not one of the Ladder's Tiers, run only by Override. Its Attempts are kept apart from Tier results.
_Avoid_: Custom route, experimental tier

### Outcomes

**Grade**:
The verdict on one Attempt or one Review, judged by how much of the human it took: clean, assisted, or failed. Computed from recorded signals, never stored as fact. Review Grades are kept apart from Attempt Grades.
_Avoid_: Success, score, result

**Review result**:
What a Review found in one Attempt's work: how many findings it fixed, how many of those were Defects, how many judgement calls it raised (applied and left together), and how many of those it applied. It sits beside the Attempt's Grade and is never blended into it.
_Avoid_: Review grade, review score

**Defect**:
A finding a Review fixed because the Attempt's work was wrong or incomplete: a missed or misbuilt requirement, a bug, or a CI failure the change caused. Breaking a documented rule alone is not a Defect; a finding that is both is one Defect.
_Avoid_: Bug (when meaning the finding), error, violation

**Follow-up turn**:
A message the human sends to an Attempt after the first one that asks for real work, not just a routine command. The message cph sends on a Resume is not one.
_Avoid_: Retry, correction

**Harness commit**:
A commit on an Attempt's branch that the Attempt's or Review's own Harness made, including a merge it ran.
_Avoid_: Agent commit, AI commit

**Hand commit**:
A commit made during an Attempt or a Review that its own Harness did not make. One made by the human, or by a different conversation, is a Hand commit even when an agent wrote it.
_Avoid_: Manual fix, human commit

**Blame**:
The human's optional judgement of why they had to step into an Attempt: the Route, the spec, or the environment. The environment is everything the Attempt runs inside other than the Route and the spec: skills, tooling, the repo and the machine.
_Avoid_: Fault, cause

**Settled**:
An Attempt whose outcome can no longer change: it has ended, and it was escalated or abandoned, or it was done and its PR was merged or closed. Nothing more is collected about it.
_Avoid_: Closed, final, complete

**Ticket cost**:
What one Ticket took, over every Attempt, every Review and every Planning session about that Ticket, shown as one total and broken down by those three parts. The grader's spend is never part of it.
_Avoid_: Build cost, Attempt cost (when meaning the whole Ticket)

**Quota estimate**:
A fractional count of the Quota points something used, worked out from its notional cost and a rate fitted to when whole points ticked over. It is computed, never stored, and shown in place of the whole-point figure when one can be made.
_Avoid_: Precise quota, interpolated quota

**Map cost**:
What charting and working one Wayfinder map took: every Planning session about the map or one of its Wayfinder tickets. It is never split across the Tickets the map leads to, and never part of a Ticket cost.
_Avoid_: Wayfinder cost, planning overhead

**Winning Attempt**:
The newest Attempt of a Ticket that ended as done, preferring one whose PR merged. A report shows its Attempt-only cost beside the Ticket's parts.
_Avoid_: Successful attempt, final attempt

**Grader verdict**:
An LLM's judgement of one Attempt, read from its transcript: a Grade, a Blame and a one-line reason. It sits next to the Grade and the human's Blame and never replaces either.
_Avoid_: Auto-grade, review

**Grader disagreement**:
An Attempt whose Grade v1 and Grader verdict differ, listed in Needs you until the human gives a Grade ruling on that verdict.
_Avoid_: Dispute, conflict

**Grade ruling**:
The human's call on a Grader disagreement, either Grade v1 right or Grader right. It is kept as evidence for revising Grade v1 and never changes the Grade. It belongs to the verdict it judged, so a new verdict that still disagrees needs a new ruling.
_Avoid_: Override (that means choosing a Route), regrade

**Effective Blame**:
The Blame a report uses for an Attempt: the human's when they gave one, else the Grader verdict's, marked as inferred. A Grader verdict that blames nobody gives no Blame.
_Avoid_: Final blame, merged blame

**Retro candidate**:
An Attempt whose Effective Blame is the environment, listed in the report as worth a retro on the skills, tooling, repo or machine. It stays listed until a Retro session starts for it or the human skips it.
_Avoid_: Environment failure, infra issue

**Retro session**:
One conversation that reviews a Retro candidate's transcripts to improve the environment. It runs on the fixed Planning Route and is recorded for its usage, but it is not a Planning session, is never graded, and is never part of a Ticket cost.
_Avoid_: Retro attempt, retrospective (when meaning the recorded session)
