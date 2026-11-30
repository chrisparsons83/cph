# A Ticket owns one worktree

A grill writes its decision docs (ADR and glossary drafts) in its own worktree, but Implement used to create a fresh one from the default branch, so those docs either never reached Build or needed a separate PR. Implement on a Ticket whose latest grill session still has its worktree, ending that session if it is still open, now starts the Attempt there, on that branch. ADR 0001 already makes a conversation boundary a record boundary, so the grill, the Attempt and the Review share a worktree and are still recorded separately. The Attempt's base is the handoff commit (the worktree's HEAD at launch), not the branch point with the default branch.

## Considered Options

- **A fresh worktree, with the grill's docs merged first:** keeps one worktree per conversation, but every grill then costs a docs PR before Build can start.
- **A fresh worktree cut from the grill's branch:** carries the docs over, but leaves a second worktree and branch to clean up for no gain.

## Consequences

- The Review scopes from the Attempt's base, so the grill's docs ride the PR and are reviewed by the Planning conversation, not the Review.
- The grill's handoff is always a commit: uncommitted tracked changes refuse the first Implement. The grill leaves prototypes on throwaway `prototype/*` branches, never on the working branch. A later Attempt, such as one after an Escalation, starts on whatever the previous Attempt left, committed or not.
- `attempt.started` lists the commits the branch already held (`handoff`), so they never count as Hand commits, even after the worktree is gone. If git cannot say which commits those are, the Attempt refuses to start rather than record an empty handoff.
- A later Implement Attempt on the same Ticket, such as after an Escalation, reuses the worktree too and starts from the earlier Attempt's commits. The earlier Attempt's commits, and its Review's, stop where the later one starts.
- One branch serves one Ticket: a grill that produces a spec with child Tickets gives those children their own worktrees.
- The grill's branch name becomes the PR head. It must not be renamed after `attempt.started`, which the Review looks the Attempt up by.
- Planning cost stays outside the Ticket's cost and the Attempt's Grade.
- A diagnosis is a Planning session that owns the Ticket's worktree as a grill does, so everything said here of a grill holds for it too (#136). It replaced the Diagnose Build kind, which always took a new worktree.
- A Ticket with no grill or diagnose session, or whose session's worktree is gone, still gets a new worktree.
- Once the Ticket's PR merges, a Refresh ends any open Review of that Attempt, then removes the worktree and its local branch, unless it holds uncommitted changes, commits the PR doesn't have, or something else is in flight in it: an Attempt, a Review of another Attempt, or a Planning or Retro session. Each skip is recorded with a reason naming what is running, and that is shown on the Ticket. Remove anyway still refuses while something is in flight, and its refusal says what. Escalated, abandoned and closed-unmerged Attempts keep it, since the next Attempt starts there.
