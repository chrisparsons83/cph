# Model Router

Picks which coding harness and model should do a piece of coding work, and records how that choice turned out so the picking can improve over time.

## Language

### Work

**Phase**:
One stage of the workflow, either Planning or Build. A Route is chosen when a Phase starts, never partway through one.
_Avoid_: Stage, step

**Planning**:
The Phase that turns a problem into Tickets: grilling, spec writing and ticket writing, held in one conversation. A Planning session is not a Ticket.
_Avoid_: Design phase, spec phase

**Build**:
The Phase that turns one Ticket into a PR, through one or more Attempts.
_Avoid_: Implementation phase, execution

**Ticket**:
One PR's worth of coding work with a spec, usually produced by Planning. A small problem sent straight to Build is also a Ticket.
_Avoid_: Task, job, issue (when meaning the work itself)

**Attempt**:
One run of one Route against a Ticket, in its own worktree. A Ticket has one or more Attempts.
_Avoid_: Run, session, try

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

**Router**:
The part that picks the Route for a Ticket's first Attempt.
_Avoid_: Classifier, dispatcher
