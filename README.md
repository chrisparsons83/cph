# cph

A model router for an AI coding workflow. It picks which Harness and model should handle a
piece of coding work, launches it, and logs the Attempt so routing can be backtested later.

Vocabulary follows [`GLOSSARY.md`](./GLOSSARY.md).

## Current state

This is the first slice: the **routed Claude launch** from Orca. When Orca starts Build from a
linked issue, `cph-claude` picks the starting Tier, starts Claude Code with its pinned model,
effort and session ID, and appends `attempt.started` to the event store. Launches with no
linked issue, and non-interactive calls, pass straight through to the real `claude`.

When Claude exits, a one-key end menu asks done / abandon, then the optional "route again?"
and Blame questions (any other key skips), and appends `attempt.ended`. Closing the tab records
the end with no reason. From a worktree's shell:

- `cph done` and `cph abandon [--blame route|spec|environment]` end that worktree's Attempt
  (the end menu is then skipped);
- `cph mark <id> [--reason …] [--route-again yes|no] [--blame …] [--note …]` appends a
  correction (`attempt.annotated`) afterwards.

After the end menu, the wrapper collects the Attempt: it reads every Claude transcript in the
worktree's project folder (and subagent files) from the Attempt's start up to the next Attempt
on the same path, copies them into `blobs/`, and appends an `attempt.observed` snapshot with
turn counts, hourly tokens per model, notional cost and Route drift. `cph collect` sweeps every
Attempt that isn't Settled (`--all` re-collects those too) and lists open Attempts with no
activity for 3 days. Raise Claude Code's `cleanupPeriodDays` (e.g. to 365) so a missed sweep
can't lose a transcript.

`cph report [--json] [--days N]` collects first, then lists Attempts ended with no reason, mostly
closed tabs (with their `cph mark` command), then a Tier table in Ladder order for the last 7
days, with Grade v1 (clean / assisted / failed) and Off-Ladder Routes below a divider. `--json`
prints the same report model.

Still to come: the countdown and Override menu, Escalation, the dsh wrapper, `cph start`,
commit, PR and quota collection, grading, and costs in the report. Until the dsh wrapper lands, a Route that needs `dsh-tui`
(such as S + Verifiable) refuses with a clear error rather than running unlogged.

## Install

Node 24 and pnpm are required.

```sh
pnpm install
pnpm build
pnpm link --global
```

This puts `cph` and `cph-claude` on `PATH`.

Point Orca at the wrapper (Settings → Agents → launch command, or `agentCmdOverrides.claude`):

```json
{
  "agentCmdOverrides": {
    "claude": "/path/to/global/bin/cph-claude"
  }
}
```

The wrapper never runs itself: it finds the real `claude` on `PATH`, skipping any candidate
that resolves to `cph-claude`.

## Config

The hand-edited config lives at [`config/cph.json`](./config/cph.json). One `version` number
covers the Ladder, the Size × Verifiable rule table, the grader Route and the Headroom
thresholds; every Attempt records it as `ladderVersion`. Model IDs are pinned, never aliases.

Bump `version` whenever the Ladder or the rule table changes, so old Attempts stay tied to the
rules they ran under. `cph config` prints the effective config.

## Store

Everything is written to `$CPH_HOME`:

- `events.jsonl` — append-only events;
- `quota.jsonl` — quota samples;
- `blobs/` — content-addressed, zstd-compressed spec and prompt text.

`$CPH_HOME` defaults to `$XDG_DATA_HOME/cph`, then `~/.local/share/cph`. Nothing is written
into project repos. `cph paths` prints the resolved locations.

## Tests

```sh
pnpm test        # builds, then runs the CLI suite
pnpm typecheck
```

The outer seam is the CLI as a separate process: tests get a temporary `CPH_HOME`, stub
`orca-ide`/`claude`/`gh`/`git` programs on `PATH` that record argv and env, fixture folders
through `CLAUDE_CONFIG_DIR`/`DSH_HOME`, and a pseudo-terminal (`node-pty`) for TTY runs.
