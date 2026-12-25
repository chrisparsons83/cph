# Review runs outside the Attempt

`/implement` used to end by running `/code-review` on its own commit. The review stopped after reporting, so the human had to ask for the fixes, and that message counted as a Follow-up turn. That added noise to Grades on every Tier, whatever the Route. We made review a separate **Review**: a fresh conversation over a done Attempt's branch, on a Route the Router picks from its own rule table. It fixes and commits Defects and the findings that break a documented rule, then pushes and opens the PR. Its findings are recorded as the Attempt's Review result, kept next to the Grade and never blended into it. The Review gets its own Grade.

## Considered Options

- **Only change the skill:** `/implement` applies its own review findings without asking. It's cheap and removes the extra message, but the review would always run on the Attempt's Route and in the author's own context. Rejected: we want to compare models at reviewing, and a reviewer that didn't write the code judges it more independently.

## Consequences

- Once a Review starts, the Attempt's transcript window and commits stop. Later Follow-up turns and Hand commits count against the Review.
- An Attempt can have at most one Review, and only while it is done but not yet Settled.
- A Review also applies the judgement calls it is confident in, in a second commit, and the Review result records how many it applied beside how many it raised.
- The Review result counts Defects apart from the other fixes, because wrong work is evidence about the Attempt's Route and a broken rule is usually evidence of a missing check. Reviews from before this was recorded have no Defect count, which is unknown and not zero.
