# cph

Moves issues through the agent-skills workflow (Planning → Build → Review → PR) from one page, picking which harness + model runs each piece of work and logging outcomes so that routing can be backtested and improved. Domain vocabulary lives in `GLOSSARY.md`.

## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues (`chrisparsons83/cph`), via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one root `GLOSSARY.md` plus `docs/adr/`. See `docs/agents/domain.md`.
