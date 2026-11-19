# cph

A model router for an AI coding workflow: picks which harness + model should handle a piece of coding work, and logs outcomes so routing can be backtested and improved. Domain vocabulary lives in `GLOSSARY.md`.

## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues (`chrisparsons83/cph`), via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one root `GLOSSARY.md` plus `docs/adr/`. See `docs/agents/domain.md`.
