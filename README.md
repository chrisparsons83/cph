# cph

Runs a Project's issues through the agent-skills workflow, from Planning to Build to Review to a
merged PR, from one page. Along the way it picks which Harness and model handles each piece of
work, launches it, and logs the Attempt so routing can be backtested later. Most Tickets take one
Attempt; Escalation and Override are there for the rest.

Vocabulary follows [`GLOSSARY.md`](./GLOSSARY.md).

## Current state

`cph ui [--port N] [--host ADDRESS] [--no-open] [--dev]` serves the page on `127.0.0.1` (port 4747
by default) and opens it in the browser (`$BROWSER` if set; `explorer.exe` under WSL, otherwise
`xdg-open` or `open`). It runs until Ctrl-C. Pass `--host` to also bind a Tailscale address and reach
the page from a phone (see [Phone access over Tailscale](#phone-access-over-tailscale)); `--dev`
serves a checkout's front end through Vite with hot reload. Pick a project (an Orca repo with a
GitHub remote; others are hidden) to see its **Project board**: one group per open Wayfinder map or
spec (newest first), then **Other Tickets** for the rest, every Ticket as one card in workflow
order with a six-step meter showing how far it has come, and a stage rail above that counts and
filters the six stages. Each card has at most one button, for its stage's main
action; where there is more to do, a chevron beside it opens the rest. The six stages are:

- **Planning**: everything not ready for Build, whether it has no triage label, `needs-triage` or
  `needs-info`. **Grill**, with **Triage**, **Diagnose** and **Send to wayfinder** behind the
  chevron;
- **Ready** (`ready-for-agent`), each with its Size/Verifiable score (or unscored), the Router's
  Starting Tier and its open blockers, and **Implement**, with **Implement on…** behind the
  chevron;
- **Implementing**, each with the Attempt in flight: its Tier, Route and how long it had run when
  the board was read, with **Review**, and **Done**, **Escalate**, **Abandon** and **Mark** behind
  the chevron (once it is Interrupted, **Resume** comes first and Review joins the rest);
- **In review**, with **Review** for a done Attempt, or **Mark** for an unmarked one (Review waits
  for it), and **Resume** first where the Attempt or its Review can be Resumed. While a Review is in flight and not Interrupted there is no button, and the card shows the Review's Tier and
  how long it had run. A done Attempt whose PR GitHub can't report has a **PR unknown** chip;
- **PR open**, with **Open PR**, and **Mark** (and **Resume**, for a Review that has ended or is Interrupted) behind the chevron; and
- **Merged**, for seven days after the PR merged, linking to it and showing when it merged, with
  **Score** if the Ticket is Unscored and no button otherwise. **Score** asks for Size and
  Verifiable, pre-filled with whichever the issue has, and writes the `size:*` / `verifiable:*`
  labels; it changes nothing recorded about the Attempt. A
  Refresh first ends any open Review of the merged Attempt (`review.ended`, `via: merged`), then
  removes the Ticket's worktree: Orca closes its tabs and terminals and removes the git worktree,
  cph deletes the local branch and stops any process still running inside it (SIGTERM, then
  SIGKILL; never cph itself), and appends `worktree.removed`. It keeps the worktree when it holds
  uncommitted changes or commits the PR doesn't have, when an Attempt, another Attempt's Review, or
  a Planning session, Retro session or Walkthrough is in flight in it, or when Orca can't remove it, and appends
  `worktree.kept` with the reason. The card, in whatever stage, then shows a **Worktree kept:
  <reason>** chip (not a Needs-you flag) with **Remove anyway**, which asks once, ends each Review,
  Planning session, Retro session and Walkthrough still running there (`via: removed`), and then forces it out.
  It isn't offered while an Attempt is in flight there, since only its Ticket can end that, and the
  server refuses it then too. A later Refresh tries again, so committing or cleaning up the worktree by
  hand, or ending what is in flight, also clears the chip.

A closed issue's worktree is cleaned up the same way, whatever closed it (completed or not planned)
and whatever recorded it: an Attempt, a Review, or a grill, diagnosis, wayfinder or triage session.
A Refresh asks GitHub for those issues' states in one batched read, ends any open Review of their
Attempts (`via: closed`), and removes the worktree unless it holds uncommitted changes, commits on
neither the default branch's remote-tracking ref nor a merged Linked PR's head, something in flight,
or another recorded issue still open (**#N is still open**). A closed issue has no card, so its
kept worktree shows as a short row under the board, linking its Ticket detail, with the reason and
**Remove anyway**.

Wayfinder maps and specs are not Tickets, so each heads a group instead: a link to its issue on
GitHub, its `map`/`spec` badge, its open Planning session and how many of its sub-issues are
closed. In the group, each Ticket under it has its full card and each Wayfinder ticket (a sub-issue
labelled `wayfinder:*` itself; an unlabelled sub-issue of a map is an ordinary Ticket) a slim row
with **Grill**. The group's **Frontier** comes first: Wayfinder tickets and Ready Tickets with every
blocker closed and no Planning session open. The Frontier and then the rest each follow GitHub's
sub-issue order (read for every shown container in one `gh api graphql` call; reorder sub-issues in
GitHub), with any child whose place can't be read last, by number. A child with an open blocker is
dimmed, says `blocked by #n`, and can't be Grilled or Implemented. **All** leaves out Merged Tickets;
select **Merged** on the rail to see them. The rail never counts Wayfinder tickets, and narrowing it
to a stage hides them and every group with no Ticket in that stage.

A card's button opens the same forms as the In flight list and the **Recent** page. Where
Escalate or Review is refused, the action is disabled and the card says why. The board header
counts the Tickets with a **Needs-you** flag: an unmarked Attempt, a grader disagreement, or a
retro candidate. A card carries those chips too. The flags are read over all of the Ticket's
Attempts, not a Report window, and never move a Ticket between stages. A disagreement or retro
candidate chip goes once its line is cleared (see **Report** below).

A card's title opens its **Ticket detail page** (`/projects/<owner>/<repo>/tickets/<number>`),
which holds the Ticket's whole history: every Attempt with its Tier and Route, Grade, end reason,
Blame, elapsed time and cost; each Review with its own Grade, Review result and cost; its PRs; and
the same stage button as its card. Each Attempt in the history keeps its own menu of Done,
Escalate, Abandon, Mark and Review. A merged Ticket that is off the board offers **Score** there
too.
Under each Attempt are the same **Start retro** / **Skip** and Grade ruling lines Needs you shows,
and an ungraded Attempt has its own **Grade** button.
A **Cost** section totals the Ticket over Planning, Attempts and Reviews, listing each Planning
session that is part of it. A sub-issue under a map or spec links to its detail page too. A Ticket
the board no longer shows (a merge more than seven days old) still has its detail, marked **off the
board**. Once a merged Ticket's or closed issue's worktree is gone, its detail says **Worktree removed <when>**; a
kept one shows the same **Worktree kept** chip and **Remove anyway** as its card.

A card also names its open Planning session, the Tier and Grade of each Attempt, and, for a Ticket
that is back from Build, how it came back (escalated, abandoned or PR closed). **Refresh** (the
circular-arrow button) collects the Project's Attempts, Reviews and Planning sessions and nothing of
other Projects, then cleans up the worktrees of that Project's merged Tickets and closed issues (see
**Merged** above). The repo's main worktree is left alone; escalated, abandoned and closed-unmerged
Attempts keep theirs for the next Attempt while their issue is open. Loading or focusing the
page only reads. **Updated** says how long ago any of them
was last observed, so it stays put when a Refresh finds nothing new.

The page also updates by itself while in-flight work progresses, with no Refresh. While `cph ui`
runs, a watcher collects only the in-flight Attempts and Reviews about every 30 seconds (`cph
collect --in-flight` in a child process; `CPH_UI_WATCH_MS` changes the interval, 0 turns it off),
with no worktree cleanup. A Review whose transcript shows its PR (Claude Code's `pr-link` record,
or the Review result lines on dsh) gets its Attempt collected too, so the Ticket moves to **PR
open** within about one interval. While visible, the page asks `GET /api/changes` for a revision
about every 30 seconds and on focus and reconnect, and rereads the board, the Ticket and In flight
only when it moves; a failed check is tried again on the next tick, so a phone that slept or lost
its connection catches up on its own. Noticing merges and cleaning up worktrees is still Refresh's
job. The watcher asks GitHub only about a PR the transcript shows that the Attempt's newest snapshot
doesn't carry yet (one `gh pr view`), and never looks a PR up by branch; a Refresh and `cph
collect` read every non-Settled Attempt's PR in one batched query.

**PR readiness.** A card whose linked PR might be open carries one chip saying whether it can be
merged now, and why not; the Ticket detail page shows the verdict with every reason. The first of
these that applies wins:

- **Merged on GitHub** or **Closed on GitHub**: GitHub says so but cph hasn't collected it yet, so
  Refresh. Only for a PR a Refresh collects, that of an Attempt that isn't Settled: any other PR
  that is merged or closed, a Linked PR included, shows nothing.
- **Blocked**: CI failed, conflicts, changes requested, unresolved review threads or a draft. Else,
  with nothing waiting either, GitHub itself blocks the merge or the branch is behind its base.
- **Waiting**: CI is running, GitHub is still working out conflicts, or an Attempt or Review of the
  Ticket is in flight and not Finished.
- **Ready to merge**: none of the above. No checks counts as passing.

It reads **PR status unknown** when GitHub couldn't be asked or didn't answer for that PR in full.
Only the newest 100 review threads are read: a PR with more, and nothing else in the way, reads **Over
100 review threads** rather than ready. It is worked out on each read, never stored, and never moves
the Ticket stage. A board read makes at most one extra `gh`
call for all its cards' PRs (a Linked PR from its own repo), and none when no PR might be open. The
answer is kept for 60 seconds, or `CPH_GITHUB_CACHE_MS` if that is shorter, and a Refresh always
rereads it. Nothing polls for it: the page shows what its latest board read found. `GET /api/board`
and `GET /api/ticket` give it as `prReadiness`, with the facts it was judged from.

**GitHub use.** Every `gh` call cph makes goes through one gateway, which counts them (in
`$CPH_HOME/github.json`, shared by `cph ui` and its watcher) and backs off when GitHub says to stop.
The header shows cph's calls this hour beside GitHub's remaining GraphQL budget (read at most once a
minute with the free `rateLimit` query); the gap is the agents' share. On a rate limit, primary or
secondary, cph makes no `gh` call until GitHub's reset time (a short wait when it names none): reads
answer from the cache or the event log, writes fail with "GitHub rate limit, back at HH:MM", and the
page shows a banner. `cph ui` also keeps what it read from GitHub for the board and the Ticket
detail page (open issues, closed issues, sub-issue order, each Ticket's issue content) for
`CPH_GITHUB_CACHE_MS` (default 300000; 0 turns it off). A Refresh always rereads GitHub, and cph's own
writes (a Score, a launch that writes labels, Remove anyway, a New idea) drop what they change.

A card whose Attempt or Review is in flight and **Finished** carries a **Finished** chip (not a
Needs-you flag), as does the Attempt in the In flight list and the Attempt or Review in the Ticket
detail's history. Finished is read from the transcript each time, never recorded, and changes no
stage: an Attempt is Finished while its last assistant message ends with the line `Implement
result: committed`, written after the human's last message, and its branch has a commit since its
base that isn't a Handoff commit; a Review is Finished while its final message holds the `Review
result:` lines. A Follow-up turn clears it until the Harness writes the line again. Ending it, or
starting its Review, is still up to you.

One in flight whose Harness is gone carries an **Interrupted** chip in the same places. It is read from
the running processes each time and never recorded.

Attempts still in flight are listed above every page, so they can be ended from wherever you are;
on a narrow screen they fold away behind their count. **Recent** (`/recent`) is a page of its own,
reached from the nav bar beside **Board** and **Report**: every ended Attempt that isn't Settled,
plus Settled ones from the last week, newest first.

### Ticket stages

A **container** (labelled `spec` or `wayfinder:map`, or with open sub-issues) is never a Ticket.
Nor is anything `wayfinder:*` or nested under it ever past Planning. `ready-for-human` and
`wontfix` issues are left off unless they have an Attempt in flight. Otherwise the first match
wins, reading the newest Attempt by start time:

1. any Attempt is in flight: **Implementing**;
2. any Review is in flight and the newest Attempt's PR is not open: **In review**;
3. done, with no Review and the PR neither merged nor closed: **In review**;
4. done, PR open: **PR open**;
5. done, PR merged in the last seven days: **Merged** (older: off the board). Removing its
   worktree never moves it;
6. escalated, abandoned, or PR closed unmerged: **Ready** if still `ready-for-agent`, else
   **Planning**;
7. ended with no end reason: **In review** until marked, or **Merged** if its PR merged in the
   last seven days;
8. no Attempt: **Ready** if `ready-for-agent` with no triage label, else **Planning**.

A done Attempt whose PR GitHub can't report stays **In review**. A closed issue is shown only while
an Attempt is in flight or for the seven days after its merge. Labels in rule 6 are read as in
rule 8.

Each in-flight Attempt has **Done**, **Escalate** and **Abandon** buttons, which take over from
`cph done`, `cph escalate` and `cph abandon` (the terminal end menu stays). Done asks nothing and
writes `attempt.ended` (reason `done`, `via: page`) at once. Abandon asks only the optional Blame,
then writes `attempt.ended` with `via: page`. Escalate offers
the next rung or any higher Tier and an optional note, and goes the same path as `cph escalate`:
the next Attempt is started in the project's Orca repo (`--repo id:<orca repo> --activate`)
before this one is ended as escalated, `via: page`. Where escalating is refused (the top Tier, an
Off-Ladder Route) the page shows why instead. **Review** works on an in-flight Attempt too, and
ends it as done (see below). Every listed Attempt has a **Mark** button: a form
that starts from the recorded end and appends `attempt.annotated` with only the fields changed
(end reason, Blame, note), as `cph mark` does. An Attempt ended by closing the tab
and still without an end reason is highlighted, with its mark form already open.

**Report** (`/report`) shows the same report model as `cph report`, read from `GET
/api/report?days=N` (7 days by default; the window dropdown changes it): Needs you, the Tier table
with Off-Ladder rows below a divider, the Grader, Planning, Retros and Walkthroughs lines, and a Tickets list. Each
Ticket shows its score, the Tiers its Attempts went through with each Grade, its cost as one total
and broken down into Planning, Attempts and Reviews, and the winning Attempt's Attempt-only cost;
clicking a Tier filters the list to the Tickets that went through it. A **Map cost** table below the
Tickets lists each Wayfinder map with a Planning session in the window, over all its Planning
sessions. The **~7d quota** heading explains the Quota estimate and that a dash means no quota
figure could be made, and the report says so outright when it could make none.

**Needs you** shows one card per Attempt, with a link to its Ticket detail and one line for each
thing it needs:

- **Unmarked**: **Mark** opens its mark form on **Recent**.
- **No Review**: **Review** opens the Review form in place, with the Router's pick and an Override
  Tier.
- **Grader disagreement**: Grade v1 with the signals it was worked out from, beside the grader's
  Grade and reason. **Grade v1 right** or **Grader right** records a Grade ruling
  (`grade.ruled`, naming the verdict's grader run) and clears the line. A ruling never changes a
  Grade; a new verdict that still disagrees brings the line back.
- **Retro candidate**: **Start retro** starts a Retro session; **Skip** (`retro.skipped`) clears it
  with no reason asked. The line is cleared for good by a Skip, or once a Retro session has started.
  After **Start retro** the page reads again over the next 30 seconds to catch that start, and
  **Skip** stays open meanwhile.

Disagreement and retro lines stay listed until cleared, whatever the window.

A last row counts the ungraded Attempts: **Grade all** runs `cph grade` as its own process, shows
**Grading N…**, and reads the page again when it ends. One grading run goes at a time.

Each Attempt has a **Review** action, enabled when the Attempt is in flight or ended as done, its
PR is neither merged nor closed, and it has no Review yet; otherwise it is disabled and the reason
is shown. Launching a Review on an in-flight Attempt ends it as done (`attempt.ended` with
`via: review`) once Orca has opened the tab, with no check on whether its Harness is still working;
the form says so. It opens a
view with the Router's Review pick (from `reviewRules`, by the Ticket's current labels) and a Tier
dropdown for an Override. Launching writes a pending launch marked as a Review, keyed by the
Attempt's worktree (`review:<path>`, so it never collides with an Attempt's key), and
calls `orca-ide agent launch --agent <claude|dsh> --worktree path:<worktree> --surface terminal
--prompt "/review N" --focus`: a new tab in the Attempt's existing worktree, never a new one.

A Ready card's **Implement** button launches at once on the Router's Starting Tier when the Ticket
has both Size and Verifiable, the same launch the form sends with no Override. **Implement on…**,
behind the chevron, opens a launch view showing the Router's pick, with a Tier dropdown for an
Override and an Off-Ladder option that takes a harness, model and effort. On an Unscored Ticket,
**Implement** itself opens that view (there is no **Implement on…**), and asks there for the
missing Size or Verifiable; values entered are recorded with source `flag` and written back to the
issue as `size:*` / `verifiable:*` labels (created in the repo if it lacks them), and a score left
blank launches unscored on the default Tier.
Launching goes through the launch planner, which asks Orca to create the worktree in that
project's repo (`--repo id:<orca repo> --activate`), or, after a grill or a diagnosis, to open a
tab in that session's worktree.

**New idea**, on the board's toolbar, opens the New idea page
(`/projects/<owner>/<repo>/tickets/new`): the Project to file it in (the page's own by default), a
title, an optional description, and images or video, picked or pasted. It starts no Planning session and logs no event. The server writes the
attachments to a temp dir, creates the `needs-triage` label if the repo lacks it, runs
`gh issue create --repo <repo> --title … --body … --label needs-triage --attach <file>…` (`gh`
appends the attachments after the description), then deletes the temp files. Attaching needs
`gh` 2.99 or newer. The page refuses images over 10 MB and videos over 100 MB, and the server
reads at most 150 MB in one request, base64 included. The page then goes to the chosen Project's
board with **Created #N**. If an attachment fails to upload after an earlier one made it, the issue still
exists, and the notice names the files it lacks; if the first one fails, no issue is created and
the page keeps what was written.

The **Planning** buttons start Planning sessions on the fixed Planning Route (`planning` in the
config), with no launch view: there is nothing to route.

A Planning card, and a Planning Ticket's detail page, carry the **Grill** button, with the other
three actions behind its chevron. **Triage** (`/triage N`) creates no worktree: it opens a terminal in the project's main
worktree with `orca-ide agent launch --worktree path:<main worktree> --surface terminal --focus`.
**Grill** creates a worktree linked to the issue (`--issue N --name grill-N`) and starts
`/grill-with-docs N`; it is recorded as a `grill` session. **Diagnose** does the same with
`--name diagnose-N` and `/diagnose-to-ticket N`, recorded as a `diagnose` session; that skill is
installed outside this repo, and ends with the issue labelled `ready-for-agent` with a score, or
`needs-info`. **Send to wayfinder** creates a worktree
linked to the issue (`--issue N --name wayfinder-N`) and starts `/wayfinder` with a prompt telling
it to chart a new map from #N, with #N itself becoming the map (labelled `wayfinder:map`, its
triage labels gone, its body rewritten to the map template with the original text under Notes),
never a bare `/wayfinder N`, which the skill reads as working through an existing map. It is
recorded as a `wayfinder` session; cph itself changes no labels and no issue body. **Triage queue** on the board's toolbar opens `/triage` for the whole queue.
**Grill**, on each open Wayfinder ticket's row under its map on the board, is the wayfinder skill's own grill: it creates a worktree for the ticket
with `--issue <ticket>` and the prompt `/wayfinder <map> <ticket>`.

Every launch that creates a worktree (Grill, Diagnose, Send to wayfinder, a wayfinder Grill,
Implement in a new worktree and Retro) is refused with `<owner/repo> has no commits yet: push a
first commit, then retry.` while the Project's main worktree has no commit, before any pending
launch is written or Orca is called: Orca has no base to cut the worktree from. Triage still runs.

The pending launch is keyed `owner/repo#<issue>` for a session about one issue (a Ticket or a
Wayfinder ticket) and `worktree:<path>` otherwise (Orca's WSL UNC paths are read as their
`/home/...` spelling). At most one Planning session per Ticket: while one is open the Planning
button is disabled and names the session's kind, and while one is open or its launch still waits for
its tab any second Planning action for that Ticket is refused.

When the Router picks a Tier that doesn't spend Claude quota (Flash-high on dsh-tui) and the
launch would run it (no carried Claude Tier or Claude Override), the launch view and `cph start`
(before it launches) also show 7d Headroom and the time to its reset (from the newest quota sample),
plus a hint to consider a Claude Tier when Headroom is above `headroom.hintAbovePct` and the reset
is within `headroom.hintWithinHours`. Quota left at a reset is wasted, so that is when a Claude
Attempt costs least. `GET /api/pick` carries it as `headroom` (null otherwise).

Every page's header shows the Claude quota: a meter, `% left` and the time to reset for the 7d
window, the same Headroom the status bar shows (`~` marks an estimate), reread every minute. The
5h window shows only at 10% Headroom or less. A tick on each meter marks Pace, the share of the
window still to run: a window turns amber when its Headroom is more than 10 points under Pace,
is highlighted when more than 10 points over (the tooltip suggests a Claude Tier when the launch
hint above would fire), and turns red under 10% Headroom. A 7d window whose reset passed since the
last sample says so instead of claiming a full window, and a newest sample over 15 minutes old adds
`as of … ago`. With no window to show the readout is hidden. `GET /api/quota` serves it
(`{ readout: null }` then).

The page talks to a small JSON API on the same server: `GET /api/projects`,
`GET /api/board?repo=owner/repo` (every Ticket with its stage, plus the containers; collects
nothing), `POST /api/board/refresh` (`{ repo }`: collects that Project, then answers with the
board), `GET /api/ticket?repo=&issue=` (one Ticket's whole Attempt, Review and PR history, with
`onBoard` and a null `stage` when the board no longer shows it, and the `map` a Wayfinder ticket
sits under; a map or spec answers 404),
`GET /api/in-flight`, `GET /api/recent`, `GET /api/quota`,
`GET /api/changes` (`{ revision }`: moves with every new event and whenever work starts or stops
being Finished; asks `gh` nothing),
`GET /api/pick?repo=&issue=[&size=s|m|l][&verifiable=yes|no]`, `POST /api/launch`,
`GET /api/review-pick?attempt=<id>`, `POST /api/review` (`{ attempt, tier? }`),
`POST /api/planning` (`{ button: grill|grill-issue|triage|diagnose|wayfinder, repo, issue?, map? }`),
`POST /api/score` (`{ repo, issue, size: S|M|L, verifiable }`: writes the issue's score labels),
`POST /api/idea` (`{ repo, title, description?, attachments?: [{ name, data }] }`, `data` in
base64),
`POST /api/end` (`{ attempt, reason: done|abandoned, blame? }`),
`POST /api/escalate` (`{ attempt, to?, note? }`),
`POST /api/mark` (`{ attempt, endReason?, blame?, note? }`),
`POST /api/retro` and `POST /api/retro/skip` (`{ attempt }`),
`POST /api/ruling` (`{ attempt, run, right: v1|grader }`),
`POST /api/grade` (`{ attempt? }`: starts the run and answers at once) and
`GET /api/grading` (`{ running, failed }`). The in-flight list
carries each Attempt's `escalation` (`{ refused, tiers }`), and both lists carry `needsMark` and
`finished`, as do the board's cards and the Ticket's Attempts and Reviews. Requests
whose `Host` isn't loopback or the address named with `--host` are refused, and a POST must be
`application/json` with no foreign `Origin`.

Routed launches start through one launch planner. `cph start N` (`--kind implement`, the only Build
kind) reads the Ticket's labels, picks the starting Tier (or takes `--tier` / an Off-Ladder `--route`), writes
a pending-launch record into the store, then calls
`orca-ide worktree create --no-parent --name <kind>-N --issue N --agent <claude|dsh> --prompt <skill command>`.
The page path adds `--repo id:<repoId> --activate`. `--no-parent` makes each Attempt a top-level worktree,
not a child of the worktree that ran the launch. The prompt is `/implement N`.

A launch is refused, before it writes a pending-launch record, writes any label or calls Orca, when
the Ticket already has an Attempt in flight (including an Interrupted one: Resume it or end it
first), a Review in flight on one of its Attempts (end it first), or a launch for the Ticket still
waiting for its tab under any key — an Attempt, a Planning session about the issue, a Review of one
of its Attempts, or a Resume of one of its Attempts or Reviews. A waiting record over five minutes
old is stranded and does not refuse a launch. Escalate skips only the in-flight Attempt check, and
only for the Attempt it escalates, so it is still refused while another launch for the Ticket
waits, and a refused escalation leaves its Attempt open. Implement while a grill or diagnosis is
open and already started is still allowed. The page API answers 400 with the message and `cph
start` prints it and exits non-zero.

Implement on a Ticket whose latest `grill` or `diagnose` session still has its worktree creates
none (see `docs/adr/0003-a-ticket-owns-one-worktree.md`). Such a session still open there is ended
when the Attempt starts (`session.ended` with `via: attempt`). It writes the pending launch keyed
`attempt:<path>` and calls `orca-ide agent launch --agent <claude|dsh> --worktree path:<worktree>
--surface terminal --prompt "/implement N" --focus`, so the Attempt starts on that session's branch.
Uncommitted tracked changes there refuse the first Implement (untracked files don't), as does a
launch already waiting for its tab; a later Attempt, such as an Escalation, starts on whatever the
previous one left. `attempt.started` then records `base.sha` as the worktree's HEAD at launch,
plus `handoff`: the SHA and subject of each commit the branch already held. Those are never the
Attempt's Hand commits (one found only by its subject, such as after a rebase, marks the split
uncertain). If git cannot say which commits the branch already held, the Attempt refuses to start
rather than record an empty handoff. A later Implement for the Ticket reuses the worktree too, and
the earlier Attempt's commits, and its Review's, stop at that later `base.sha`.

The wrapper comes in two entry points, `cph-claude` and `cph-dsh`; each stands in for the Orca
agent of the same name and routes **only** launches cph set up. It finds the pending-launch
record through the worktree's Orca info, launches that pinned Route with no further routing,
deletes the record, and appends `attempt.started` with its `kind`. The planned Route decides
the Harness, not the Orca agent that went through: a `dsh-tui` Route launched through Orca's
`claude` agent still starts `dsh-tui`, and a Claude Tier through the `dsh` agent still starts
Claude Code. Every other launch — Orca's own "create from issue", anything started by hand, and
non-interactive calls — passes straight through to the real binary and is not logged.

Every interactive launch, routed or passed through, runs in its own transient systemd scope
(`systemd-run --user --scope`, with `OOMPolicy=continue` where systemd accepts it) capped at
`CPH_AGENT_MEMORY_MAX` (default `6G`, `off` to disable). Scopes share a `cph.slice` capped at
`CPH_SLICE_MEMORY_MAX` in total (default `12G`). A command the Harness starts stays inside the
session's scope and counts against the session cap, unless it starts its own scope as
`scripts/capped` does; that scope sits beside it in the same slice, bounded by the slice total
rather than by the session cap. When a cap is hit the kernel kills one process. If that process
was in a session's scope, the Harness normally survives to see a failed command, though the
kernel can pick the Harness itself. Where systemd is too old to accept `OOMPolicy` on a scope
(before 253), it stops the whole scope instead, Harness included. A `scripts/capped` scope keeps
systemd's default policy (normally `stop`), so a run over its cap fails as a whole. Where
systemd --user is unavailable (macOS, no user bus) the wrapper prints one warning and launches
directly. A Harness killed by a signal exits `128+signal` (137 for an OOM kill). Non-interactive
calls are never capped.

In a worktree with a waiting Review record, the wrapper appends `review.started` instead (the
Attempt it reviews, its Route and Tier, the Router's pick, whether it was an Override, and the
branch HEAD), runs that Route the same way, and appends `review.ended` when the Harness exits
(`via: exit`) or the tab closes (`via: sighup`); a Refresh appends it once the Attempt's PR merged
(`via: merged`), and the first end counts. A Review has no end menu and is not an Attempt. As it
ends by `exit` or `sighup`, the wrapper collects the Attempt it reviewed, so the PR the Review
opened shows on the board without a Refresh.
If the Attempt it reviews is still in flight (the tab started before the launch had ended it), the
wrapper ends it as done (`via: review`) before `review.started`.

For a waiting Planning record, the wrapper appends `session.started` (kind `grill`, `triage`, `diagnose` or `wayfinder`,
project, issue or null, worktree, launch, Route, prompt hash and Headroom at start), runs the
Planning Route, and appends `session.ended` with `via: exit` when the Harness exits (then collects
the session) or `via: sighup` when the tab closes. A grill or diagnosis an Attempt has already
ended (`via: attempt`) still records its own end then, and the first one counts. There is no end menu, and
a Planning session is never an Attempt: it is never graded and never counts toward a Ticket or a Tier.

**Start retro** first collects the Attempt's Project, then creates a fresh worktree from its default
branch (`orca-ide worktree create --repo id:<repoId> --activate --no-parent --name
retro-N-<time> --json`, linked to no issue), writes a pending launch of kind `retro` keyed
`worktree:<path>`, and starts this prompt in it on the Planning Route. While that record waits for
its tab, a second Start retro for the Attempt is refused; after five minutes it is taken to be
stranded, and the next Start retro replaces it:

```
/retro <owner/repo#N>, Attempt <id>
Why: environment Blame (mine|inferred). Grader: "<reason>". My Blame note: "<note>"
Attempt transcripts: <paths>
Review transcripts: <paths>
```

The Grader and note parts appear only when there is one, and the Review line only when the Attempt
had a Review. The wrapper appends `retro.started` (the Attempt, project, issue, worktree, launch,
Route, prompt hash and Headroom at start) and `retro.ended`, as for a Planning session, and
collects it into `retro.observed`. A Retro session is not a Planning session, is never graded and is
never part of a Ticket or Map cost.

**PRs** (`/prs`, in the nav with the count of PRs that need review) lists every **Outside PR**: each
open PR in any of Orca's Projects with a GitHub remote that I did not write. They are read with one
GitHub search (`gh api graphql`, `is:pr is:open archived:false -author:@me repo:… repo:…`, one
rate-limit point, at most 40 PRs; the page says when there were more), through the GitHub cache
(`CPH_GITHUB_CACHE_MS`), so the nav's count costs nothing extra. The page's Refresh reads it again,
and so does the first read after a Walkthrough ends, so a review just posted moves its row. Each read
works the rows out afresh, and none of it is stored:

- **Needs review**: I have no counting review, the PR's head commit differs from the one my newest
  counting review was on, or my review is requested now. Requested PRs first, then the oldest update.
- **Waiting on author**: my newest counting review is on the current head and nothing is requested,
  approvals included.
- **Drafts and bots**: draft PRs and bot authors, folded, whatever their review state.

A **counting review** is one I submitted that approves, requests changes, or comments with a summary;
a thread reply or a lone line comment (an empty-bodied `COMMENTED` review) and an unsubmitted
`PENDING` one don't count. Each row shows the Project, number and title (linking to GitHub), the
author, additions and deletions, the CI rollup, when it was last updated and my last counting
verdict, with **requested**, **fork** (a cross-repository PR), **draft review** (I have a `PENDING`
review on it) and **Reviewing** (a Walkthrough is open or waiting for its tab) chips. There is no
per-PR detail page.

**Review** (**Review again** once I have a counting review) starts a **Walkthrough**: `/review-pr
<number>` on the fixed Planning Route, in a fresh worktree of the PR's Project linked to the PR
(`orca-ide worktree create … --name walkthrough-N-<time> --pr N`). A same-repo PR's branch is
fetched into the main worktree first, and the worktree is cut from it (`--base-branch
origin/<head branch> --setup run`). A fork PR's worktree is cut from the default branch with setup
skipped (`--setup skip`): the repo's setup hooks must never run a stranger's code with my secrets, so
the skill makes its own throwaway checkout of the PR. A pending launch of kind `walkthrough`, keyed
`worktree:<path>`, is written before the tab opens. While a Walkthrough of the PR is open or waiting
for its tab, Review is disabled and the server refuses a second one; a record waiting over five
minutes is taken to be stranded and cleared, as Retro's is.

The wrapper appends `walkthrough.started` (project, PR number, the PR's head commit at launch,
worktree, launch, Route with Harness version, prompt hash and Headroom at start) and
`walkthrough.ended` (`via: exit` or `sighup`, with the exit code), then collects it into
`walkthrough.observed` by the same transcript rules as a Planning or Retro session; the sweep
collects any not yet Settled. A Walkthrough is not a Review, a Planning session or an Attempt, is
never graded and is never part of any Ticket or Map cost.

Walkthrough worktrees are cleaned up by their PR. Once a new Walkthrough's worktree exists, the PR's
earlier Walkthrough worktrees are removed (`trigger: superseded`). A Refresh of the PRs page, or of
that Project's board, asks GitHub for the state of every PR with a Walkthrough worktree (one batched
read per Project) and removes those whose PR merged or closed, with their local branch. Either keeps
a worktree that has uncommitted changes, commits on neither the PR's head nor the default branch's
remote-tracking ref, or a Walkthrough (or anything else) still open in it, and appends
`worktree.kept` with the reason; `worktree.removed` and `worktree.kept` name the `pr` and no issue.
Kept Walkthrough worktrees are listed on the PRs page with the reason and **Remove anyway**, which
asks once, ends any Walkthrough open there (`via: removed`) and forces the worktree out. A Refresh
never ends an open Walkthrough.

For Claude Code that means `--model <pinned id> --effort <level> --session-id <uuid>` plus
Orca's arguments. For a dsh Route the wrapper writes `~/.dsh-tui/model.json` and
`~/.dsh-tui/effort.json` with the planned Route (dsh-tui's saved choices outrank its config),
drops Orca's Claude-only arguments, and starts `dsh-tui . -- <skill command>`.

`cph start` flags:

- `--size s|m|l` and `--verifiable yes|no` beat the issue's labels and are recorded with
  source `flag`;
- `--tier <name>` runs the named Ladder Tier and logs the tag `override`, while the
  Router's pick is still recorded next to it;
- `--route <harness>:<model>:<effort>` runs an Off-Ladder Route, logging `tier: null` and the
  tag `off-ladder`;
- `--note <text>` is logged on the Attempt.

When a Harness exits non-zero, the wrapper **Resumes** it in the same tab with no click: it reopens the
record's own conversation on the same Route, under the same memory cap (`claude … --resume <session
id>`, or `dsh-tui . --resume=<session id>` after writing the saved choices again), and sends one fixed
message saying the Harness stopped and to continue. This goes for Attempts, Reviews, Planning
sessions, Retro sessions and Walkthroughs, and no end is recorded. The conversation is the newest of the
record's own, never a neighbour's, such as that of an Attempt whose tab is still open while its Review runs. For Claude Code
that is the one pinned at launch or any a `/clear` led to from it; for dsh-tui, which links none, it is any opened in the
worktree since the record started, or for a Triage, which shares the main worktree, the one opened with its prompt. It gives up after 3 automatic Resumes in one tab, or when
the Harness dies again within a minute of the last (`CPH_RESUME_MIN_MS`, default 60000), and the end
menu or recorded end follows as usual. It never resumes by itself after exit code 0 or a closed tab, when the work is
Finished, was already ended elsewhere (Remove anyway included), has lost its worktree, or saved no conversation.

Each Resume appends `attempt.resumed`, `review.resumed`, `session.resumed`, `retro.resumed` or
`walkthrough.resumed`: the record's ID, the `conversation`, the `trigger` (`automatic` or `asked`) and
the wrapper's `process`. It reopens a record that had ended, and the first end after it is the one that counts. cph's
message is never a Follow-up turn, so it changes neither the Grade nor Finished, and usage and
commits from before and after land on the one record.

For an Attempt or a Review whose tab is gone, the page has a **Resume** button (`POST /api/resume`), on the
card and on the Ticket detail page. It is offered when an in-flight one is **Interrupted** (its Harness is
gone, such as after a restart), when a closed tab ended the Attempt with no reason, or when the
Review has ended; not once the PR merged or closed, later work started in the worktree, the
worktree is gone, or the Attempt is marked. It writes a pending launch of kind `resume`, keyed `resume:<path>`,
and opens a tab in the existing worktree, where the wrapper checks everything again. It is refused, with the
reason, while a Resume or launch is waiting for its tab there (a record over five minutes old is stranded
and cleared), or when no conversation was saved: it never starts a fresh one instead. Finished work
is reopened with no message.

Each `*.started` and `*.resumed` event records the wrapper's `process` (pid, start time and boot ID), so a pid
reused after a restart isn't mistaken for it. A record counts as running while that process is alive or any
Harness has its working directory in the worktree, and also when `/proc` can't be read.

When Claude exits, a one-key end menu asks `End of Attempt: [Enter] done  [r]esume  [e]scalate  [a]bandon`.
`r`, shown when there is a conversation to go back to, Resumes it after any exit code, records no end
and starts a fresh count of 3.
Enter (or `d`) records done at once with no more questions. Abandon asks only the optional Blame
question (any other key skips). Either way it appends `attempt.ended`. Escalating asks
only for an optional note (Enter skips), then starts the next Attempt one Tier up with the same
kind; at the top Tier it is refused with a message. If the next Attempt can't be started, the
Attempt stays open, so `cph escalate` can try again. Closing the tab records the end with no reason.
From a worktree's shell:

- `cph done` and `cph abandon [--blame route|spec|environment]` end that worktree's Attempt
  (the end menu is then skipped);
- `cph escalate [--to <tier>] [--note <text>]` ends it as escalated and starts the next Attempt
  on the next Tier up, or on the named higher one. The note is logged and added to the next
  Attempt's prompt. Escalating an Off-Ladder Attempt is refused;
- `cph mark <id> [--reason …] [--blame …] [--note …]` appends a
  correction (`attempt.annotated`) afterwards.

A spec gap is not an Escalation: after an Attempt is abandoned with Blame = spec, the next launch
of the same kind for that Ticket (page or `cph start`) starts on the same Tier, not the Router's
pick. An Override still wins.

After the end menu, the wrapper collects the Attempt. For Claude Code it reads every transcript
in the worktree's project folder (and subagent files); for dsh it reads every top-level session
under `$DSH_HOME/sessions` whose `cwd` is the worktree, plus the subagent sessions attached to
it through `parentSession`. Both use the window from the Attempt's start up to the next Attempt
on the same path. The sessions are copied into `blobs/`, and an `attempt.observed` snapshot
holds turn counts, hourly tokens per model, notional cost and Route drift. A dsh session is
stored as its decompressed JSONL rather than the zstd file, so its tool calls and results stay
readable. The snapshot also splits the Attempt branch's commits into Harness commits and
Hand commits. A commit is a Harness commit when its SHA is in the output of one of the Harness's
`git commit` calls, or its committer date falls while one of its commit-making git calls (`commit`,
`merge`, `pull`, `rebase`, `cherry-pick`, `revert` or `am`) was running, so a quiet commit and a
merge the Harness ran both count. Failing those, one whose subject is in a `git commit` call's output
or command, such as after a rewrite or a call moved to the background, is a Harness commit too, but
marks the split uncertain. Any other commit is a Hand commit. The snapshot also records
the linked PR's URL, number, state, `mergedAt` and merge SHA. The PR comes from Claude's
`pr-link` record, or from `gh pr list --head <branch> --state all` otherwise, and its state is
refreshed on every sweep, so a done Attempt whose PR is merged or closed becomes Settled.
Once an Attempt has a Review, everything on the branch from the Review's start belongs to the
Review: the Attempt's window and commit range end at `review.started` (its recorded `head`), and a
`review.observed` snapshot covers the Review's own window, from its start until the next Attempt
or Review in that worktree. Its commits are split into Harness and Hand commits against its own
transcripts. Where the Review's `head` (or a later Attempt's `base.sha`) is in the PR's commit list,
the list is split there by position, which needs no worktree; otherwise git in the worktree says which
side each commit is on.

For an Attempt and a Review alike, when the commits can't be placed on their side of that boundary,
or none can be listed (no PR and no worktree, or GitHub didn't answer), the commits of the last
snapshot whose split was certain are used again, so that split is not replaced by a worse one. Each
is classified afresh where its date and message are still to hand, unless that could only be a guess. An
empty split that collector version 6 or older recorded doesn't displace an earlier one with commits.
With no certain snapshot, a commit the worktree doesn't have marks the split uncertain, as does a
Review start with no recorded `head`.

A Review's Grade
follows the Attempt rule (Hand commits, or more than 2 Follow-up turns, make it assisted; no
transcript or an uncertain split means no Grade) and is worked out at projection time, apart from
the Attempt's Grade.
Planning sessions are collected by the same transcript rules, from their start until the next
Attempt, Review or session in that worktree, but only from the Claude session the wrapper pinned
(Triage shares the main worktree with sessions started there by hand; after a `/clear` the new
session is not counted, unless the record was Resumed, when every session cleared from its own is), into `session.observed` snapshots: turns, tokens,
notional cost and quota, with no commits, PR or Route drift. A session is Settled, and no longer
collected, once it has ended and been collected since.
A Review's snapshot also holds its **Review result**, from the line that reads exactly
`Review result: fixed <N>, judgement calls <M>` in the Review's earliest top-level assistant message
that has one (within that message the last such line wins; subagents and text outside the Review's
window don't count). A `Judgement calls applied: <K>` line directly before it gives how many of the
`<M>` were applied, and a `Defects fixed: <D>` line directly before that one how many of the `<N>`
were Defects. Each is `null` without its line, and so are the Defects when `<D>` is more than `<N>`.
With no `Review result:` line the snapshot's `reviewResult` is `null`; nothing is guessed.
For a Claude Attempt the snapshot also holds its `quota`, worked out from `quota.jsonl`: for the 5h
and 7d windows, `startPct` (the newest sample before the Attempt started whose window hadn't yet
reset, else the first inside its window), `endPct` (the last sample up to a minute after its last activity), the window's
`resetsAt` and `rolledOver` (the window reset during the Attempt, so the two don't subtract);
`overlappingSessions[]`, the other `session_id`s that reported quota in that window and so spent
the same quota; and `rateLimitHits[]`. A hit is read from the transcript (Claude Code's synthetic
API-error message with `error: "rate_limit"`, or one that says the limit was reached), with the
window it names (`fiveHour`, `sevenDay` or null); when the transcript has none, a sample at 99% or more stands in, once per window
reset. A dsh Attempt has `quota: null`, and with no samples both windows are null.
`cph collect` sweeps every Attempt that isn't Settled, and its Review (`--all` re-collects those
too), and lists open Attempts with no activity for 3 days. `cph collect --in-flight` is the `cph ui`
watcher's pass: only in-flight Attempts and Reviews, plus the Attempt of a Review that shows its PR,
logging and skipping any one that fails. `cph setup` raises Claude Code's
`cleanupPeriodDays` to 365 (never lowering it), so a missed sweep can't lose a transcript.

`cph report [--json] [--days N]` collects first, then lists Attempts ended with no reason, mostly
closed tabs (with their `cph mark` command), and done Attempts that aren't Settled and have no
Review yet, then a Tier table in Ladder order for the last 7
days, with Grade v1 (failed when escalated or abandoned; assisted after a Hand commit or more
than 2 Follow-up turns; clean otherwise) and Off-Ladder Routes below a divider. Once Reviews
exist, two more tables follow: Review results by the Attempt's Tier (Attempts with a Review, how
many gave a Review result, and the average findings fixed, judgement calls and judgement calls
applied over those, then the average Defects and the share with at least one, both over only the
Reviews with a known Defect count, which the share names, and `–` when there are none), and
Review Grades by the Review's Tier (clean, assisted, failed, ungraded and Overrides, then the same
~7d quota, DeepSeek $ and ~notional $ columns as the Attempt Tier table). Like the Tier table, the
first counts Attempts started in the window; the second counts Reviews started in it. `--json`
prints the same report model, and the text ends by pointing at the Report view in `cph ui`. The Tier table's **~7d quota** column gives the Quota points
of the 7-day quota that row's Attempts used, and every other 7d quota figure in the report and on a
Ticket's page works the same way. Each Attempt, Review or session counts its **Quota estimate**: its
notional cost times the 7d rate (see [Quota](#quota)) around its last activity. Where none can be made
(no notional cost, no rate, or work from before session cost was sampled) it counts the measured
figure instead (`endPct - startPct`; a window that rolled over is skipped), which other sessions spending
the same quota can overstate. Estimates are computed when the report runs and never stored.
`sevenDayMeasured` in the JSON says how many Attempts the figure covers.

The Tier table splits a Tier into one row per resolved model ID (the model its transcripts
recorded, by most tokens, not the alias the Route pinned) and shows the other two cost parts
beside quota, never blended: **DeepSeek $** and **~notional $**. DeepSeek dollars are priced at
report time from `src/pricing.ts`, a versioned table of per-model peak and off-peak rates, so a
corrected table re-prices old Attempts; `priceTable` in the JSON gives its version and check date. Each hourly token bucket is
priced at the rate for its UTC hour: peak is Monday to Friday 01:00-04:00 and 06:00-10:00, and
Chinese public holidays are priced as peak, which can overstate. Cache writes count as missed
input; a DeepSeek model the table lacks is listed as unpriced tokens rather than guessed at.
Notional dollars (Claude Code's own estimate, explained by the info icon beside the column
heading) are never added to dollars. A Ticket cost table follows: each Ticket with an Attempt in
the window, named by the title its newest Attempt recorded. Its cost is counted over all its parts,
whenever each ran: Planning (the Planning sessions keyed to that Ticket: grill, diagnose or triage), Attempts
and Reviews. One total is shown beside those three parts and the winning (newest done, preferring a
merged PR) Attempt's Attempt-only cost. A `wayfinder`-kind session is never Ticket cost, and neither
is the grader. A Map cost table follows: one row per Wayfinder map with a Planning session in the
window, over all its Planning sessions, those keyed to the map or to one of its Wayfinder tickets. A
`wayfinder` session counts as Map cost only when its issue is a map or sits under one; otherwise it
stays in the Planning line. Map cost is never split across Tickets and never part of a Ticket cost.

`cph grade [<id>]` collects first, then gives a Grader verdict to every Attempt (or just the one
named) that was escalated or abandoned, or done with its PR merged, and has no verdict at the
current prompt version. It runs
`claude -p --json-schema` once per Attempt on the grader Route (Sonnet, an Off-Ladder Route in the
config), from the store directory with no tools and no saved session, feeding it the Ticket's spec,
the facts a transcript can't show (end reason, PR state, Hand commits) and the Attempt's
transcripts, condensed and cut in the middle past 150k characters. Each verdict is written as it lands
as a `grader.verdict` (grade, blame of route/spec/environment/none, a one-line reason, confidence,
`promptVersion`, and `transcriptSha256`: the SHA-256 of the graded transcripts' hashes, one per
line), then one `grader.run` holds the batch's route, Attempts, tokens, notional cost and quota.
The run is written even when every call failed. `claude -p` runs no status line, so a quota window
stays null unless another session sampled it during the run. A failed call is listed and makes the
command exit 1; the verdicts already written stay.

The report uses the verdicts beside Grade v1, never over it. Effective Blame is mine, else the
grader's (marked inferred; its `none` is no Blame). Needs you adds, whenever the Attempts started,
grader disagreements with no Grade ruling (both Grades, what Grade v1 was worked out from and the
grader's reason) and retro candidates with no Retro session or Skip (environment Blame, with their
transcript paths), plus the count of Attempts `cph grade` could still grade. Only verdicts at the current prompt version count: after a bump, older verdicts are
stale until the Attempts are graded again. A Grader line after the Tier table gives the agreement
rate (over Attempts with both a Grade v1 and a current verdict), the window's grader runs, ~7d quota and notional spend, which
never count toward a Tier row or a Ticket's cost, and the DeepSeek price table's version. A Planning line follows it: the Planning
sessions started in the window, by kind, with their tokens, ~7d quota and notional cost, and a Retros
line gives the same for the Retro sessions, and a Walkthroughs line for the Walkthroughs.

Planning a Route that needs `dsh-tui`
(such as S + Verifiable) works: Orca is asked for the dsh agent and never a model, and the
wrapper runs it with the planned Route.

### Phone access over Tailscale

Loopback is the default, so the page is not reachable from another machine. To use it from a
phone on the same tailnet, pass the machine's Tailscale IP or MagicDNS name:

```sh
cph ui --host 100.101.102.103      # or my-laptop.tailnet.ts.net
```

The server binds that address and loopback on the same port, and nothing else. It prints both
URLs and opens the loopback one, since this machine's own browser can't always reach its tailnet
address (under WSL's mirrored networking, Windows only reaches WSL through `localhost`).

Give the exact name the phone will open: only that one is allowed, so starting with the `100.x` IP and opening the
MagicDNS name (or the other way round) is refused. A name binds the first address it resolves to;
if the phone can't connect, pass the IP instead. Nothing checks that a name is a tailnet one, so a
name that resolves to a LAN address opens the page to the LAN. `0.0.0.0`, `::` and any
address this machine cannot bind are refused with an error, so the page is never served on every
interface. The `Host` allowlist stays narrow: loopback names plus exactly the address given to
`--host`, so a DNS-rebinding page is still refused. POSTs keep their `application/json` and
matching-`Origin` checks.

There is no app-level login. **The tailnet is the boundary: any device on it can read every
Project and perform every action** — launch, end, escalate, mark and review — with the same
authority as you, bounded only by the tailnet's own access control. See
[ADR 0002](./docs/adr/0002-phone-access-over-tailscale.md).

## Quota

Claude Code's status line is where the subscription quota is visible, so `cph statusline` is its
status-line command. Set it in `~/.claude/settings.json`:

```json
{ "statusLine": { "type": "command", "command": "cph statusline" } }
```

It reads the session JSON on stdin, appends `{timestamp, sessionId, fiveHour, sevenDay,
sessionCostUSD}` to `quota.jsonl` (each window's `usedPct` and `resetsAt`, and the session's notional
`cost.total_cost_usd` when the input gives one; a line is skipped when neither the quota nor the cost
changed since the last one) and prints a short line such as `5h ~67.4% · 7d ~31.8%`, where the `~`
marks an estimated fraction and a bare whole number is Anthropic's own reading. It always exits 0.
`rate_limits` only appears for Claude.ai subscriptions, after the first response; without it
nothing is recorded and the line is the model's name. A Claude Attempt's `attempt.started` carries
`headroomAtStart` from the newest sample: each window's `usedPct` (Headroom is `100 - usedPct`)
and `resetsAt`, with a window whose reset has passed left out; a dsh Attempt's is null.

Anthropic reports usage only in whole points, so the fractions are estimated. For each window a rate
(points per notional dollar) is fitted from the samples: a tick is a rise of the reading within one
reset, and the rate is the points from the first tick to the last over what every session spent between
them (a session whose cost drops starts a new baseline). A window instance needs 3 ticks; until then
the previous instance's rate is used, and with neither there is none. The status line then shows each
window's latest reading plus the spend since its tick times the rate, held below the next whole point
and never past 100%; with no rate it shows whole numbers. Spend outside Claude Code, such as claude.ai
chat, pulls ticks forward and inflates the rate.

## Install

Node 24 and pnpm are required.

```sh
pnpm install
pnpm build
pnpm link --global
```

This puts `cph`, `cph-claude` and `cph-dsh` on `PATH`.

A running `cph ui` updates itself after a pull: when the checkout's HEAD moves to a new commit,
it runs `pnpm install --frozen-lockfile` (only if `pnpm-lock.yaml` changed) and `pnpm build`,
then restarts its server on the same port and host, and open pages reload. If the install or
build fails, the old server keeps running, the error is printed in the terminal and the page
shows a one-line banner until a later commit builds. `cph ui --dev`, and a checkout on a
detached HEAD, don't update themselves.

Point Orca at both wrappers (Settings → Agents → launch command, or `agentCmdOverrides.claude`
and `agentCmdOverrides.dsh`):

```json
{
  "agentCmdOverrides": {
    "claude": "/path/to/global/bin/cph-claude",
    "dsh": "/path/to/global/bin/cph-dsh"
  }
}
```

Each wrapper never runs itself: it finds the real `claude` or `dsh-tui` on `PATH`, skipping any
candidate that resolves to that wrapper.

## Config

The hand-edited config lives at [`config/cph.json`](./config/cph.json). One `version` number
covers the Ladder, the Size × Verifiable rule table, the Review rule table (`reviewRules`, the
same keys, naming any Ladder Tier), the Planning Route, the grader Route and
the Headroom thresholds; every Attempt records it as `ladderVersion`. Model IDs are pinned, never aliases.

Bump `version` whenever the Ladder or the rule table changes, so old Attempts stay tied to the
rules they ran under. `cph config` prints the effective config.

## Store

Everything is written to `$CPH_HOME`:

- `events.jsonl` — append-only events;
- `quota.jsonl` — quota samples;
- `blobs/` — content-addressed, zstd-compressed spec and prompt text;
- `pending/` — pending-launch records waiting for their Orca worktree;
- `github.json` — cph's `gh` calls this hour, GitHub's last known budget and any rate-limit block.

`$CPH_HOME` defaults to `$XDG_DATA_HOME/cph`, then `~/.local/share/cph`. Nothing is written
into project repos. `cph paths` prints the resolved locations.

A crash can leave a damaged line in `events.jsonl`. It needs no repair by hand: cph skips it, warns
until the next event is written, and marks it with a `store.damaged` event. Damage anywhere else
still stops cph, with the line number.

### Backup

Make the store a git repo with a private GitHub remote, then run `cph backup` when you want a
backup:

```sh
cd "$(cph paths --json | jq -r .home)"
git init -b main && git remote add origin git@github.com:<you>/cph-store.git
cph backup
cph setup   # once: raise Claude Code's transcript retention to a year
```

`cph backup` first deletes every blob whose hash appears in no event and no waiting pending
launch (blobs written in the last hour are kept, since their event may not have landed yet), then
commits everything in the store and pushes it (setting the upstream on the first push). It stops
with a clear error if the store isn't a git repo or has no remote. Nothing else in cph ever
commits.

## Tests

```sh
pnpm test        # builds, then runs the CLI suite and the front-end tests
pnpm typecheck
```

CI (`.github/workflows/check.yml`) runs `pnpm typecheck` and `pnpm test` on every PR and every push
to `main`.

Both test suites run through `scripts/capped 3G -- <cmd…>`, which puts the run in a 3G scope inside
`cph.slice` (or warns and runs it directly without systemd), with a 15-second per-test timeout. The
page tests register happy-dom through `web/test/helpers/page.ts`, which keeps a failing assert on a
DOM node short: unpatched, Node prints and diffs the whole document, which can grow by gigabytes.

The front end (`web/`, Vite + React with TanStack Router and Query) builds into `dist/web`,
which `cph ui` serves. For front-end work, `pnpm dev` runs `cph ui --dev` from source: Vite serves
`web/` through the same server on port 4747, so saved changes hot-reload without a build, and
`tsx watch` restarts the server when `src/` changes. Open <http://127.0.0.1:4747/> after starting
it. `cph ui --dev` on its own (from a cph checkout) serves the same page but leaves server changes
to a restart. Styles come from `web/src/styles.css`: Tailwind v4 with a small CSS-variable token
set, and the reusable shadcn/ui components live in `web/src/components/ui`, including the small
native dropdown menu used for every row action; add more with `pnpm dlx shadcn@latest add <name>`
from `web/`.

The outer seam is the CLI as a separate process: tests get a temporary `CPH_HOME` and `HOME`,
stub `orca-ide`/`claude`/`dsh-tui`/`gh`/`git` programs on `PATH` that record argv and env,
fixture folders through `CLAUDE_CONFIG_DIR`/`DSH_HOME`, and a pseudo-terminal (`node-pty`) for
TTY runs. A dsh test reads the preference files under the temporary home and checks the prompt
on the `dsh-tui` stub. Collection tests write real-shaped session logs: plain JSONL for Claude
Code and multi-frame zstd for dsh.

The page's JSON API is tested over HTTP against a running `cph ui`, with the same temporary
store and stubs (plus a stub `orca-ide repo list` and `gh issue list`). The front end has one test
file per page under `web/test/`, plus `app.test.tsx` for the header and app-wide behaviour, sharing
fixtures and page helpers in `web/test/helpers/` (the tests build the page and render it against a
stub API in happy-dom). A palette test reads `web/src/styles.css` and checks both themes' colour
tokens for contrast and palette hue.
