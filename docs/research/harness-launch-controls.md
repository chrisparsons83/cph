# Harness launch controls: model and effort for Claude Code and dsh

Research for [#3](https://github.com/chrisparsons83/cph/issues/3), part of the map [#1](https://github.com/chrisparsons83/cph/issues/1).
Question: what model and effort controls can a launcher set when it starts each Harness for an Attempt, and can it fix them for the whole session?

Checked on 2026-11-19 against Claude Code 2.1.328, dsh 0.2.2-rc.1 and dsh-TUI 0.20.1 as installed on this machine.

## Short answer

| | Claude Code | dsh (dsh-TUI profile) | dsh (`headless` profile) |
|---|---|---|---|
| Pick the model at launch | `--model haiku\|sonnet\|opus` or a pinned ID such as `claude-opus-5-5` | `--patch` overlay that sets `provider` + `model` on the `dsh-tui` entry | `--patch` overlay on `agent-default-model` |
| Set effort at launch | `--effort low\|medium\|high\|xhigh\|max` | `--patch` overlay setting `effort` (but saved prefs win, see below) | `--patch` overlay setting `reasoningEffort` |
| Effort values | `low`, `medium`, `high`, `xhigh`, `max` (default `medium` on the 5.5 models) | `off`, `low`, `high`, `max` (dsh default `high`; dsh-TUI ships `max`) | same as left |
| Fixed for the whole session? | It is the starting value. The person can still change it with `/model` or `/effort` | Same, and it can be overridden by saved preferences before the session even starts | Yes: one prompt, no in-session controls |
| Exact model in logs | Transcript records `"model":"claude-opus-5-5"` and `"effort":"medium"` per message | Session log `request/header` records `provider`, `model`, `reasoningEffort` | Same as left |

## Claude Code

### Choosing Haiku, Sonnet or Opus

- `--model <model>`: "Model for the current session. Use an alias for the latest model (e.g. 'fable', 'opus', or 'sonnet') or a model's full name." (`claude --help`, v2.1.328)
- Aliases on the Anthropic API (which subscription accounts use): `opus` is Opus 5.5, `sonnet` is Sonnet 5.5, `haiku` is Haiku 5.5. `best` is the same as `opus`. `opusplan` uses Opus in plan mode and Sonnet otherwise. "Aliases update over time, so pin a full model ID if you need a fixed version." Full names such as `claude-opus-5-5` pin a version. Source: https://code.claude.com/docs/en/model-config ("Model aliases", "Pinning model versions").
- Pinned IDs for the three candidates: `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`. The Opus ID shows up in this machine's transcripts. The doc names the Haiku ID: "Its model ID is `claude-haiku-5-5` ... `claude --model claude-haiku-5-5`" (model-config, "Haiku 5.5 context window and pricing"). The Sonnet ID follows the same pattern, but it was not seen in a transcript and should be checked once.
- Alias history matters for a log: `haiku` moved to Haiku 5.5 at v2.1.293, `sonnet` to Sonnet 5.5 at v2.1.284, `opus` to Opus 5.5 at v2.1.280 (model-config, "Version history"). An alias logged without the Claude Code version is therefore ambiguous.
- Model precedence, highest first: in-session `/model`, then `--model`, then `ANTHROPIC_MODEL`, then the `model` settings key, then `ANTHROPIC_DEFAULT_MODEL` (model-config, "Setting the model"). This user's `~/.claude/settings.json` has `"model": "opus"`, so a launcher's `--model` overrides it for that session without changing it.
- Persistence: "`--model` and `ANTHROPIC_MODEL` apply only to the session you launch with them." A plain `/model` in the session (or Enter in the picker) **writes `model` to user settings**, which changes the default for later launches. Picker + `s` changes only the session. Resumed sessions keep their saved model unless `--model` is passed (model-config, "Persistence").
- Subscription: a web-search snippet of the model-config page says Pro, Max, Ultra, Team, Enterprise and API accounts all default to Opus 5.5. I did not see that sentence in the page text I fetched directly, so treat it as unconfirmed. In the parts I read, the only subscription restrictions apply to 1M-context variants of older models (Opus 4.6 / Sonnet 4.6), which need usage credits on some plans. Fable usage "can bill to usage credits instead of plan limits". Nothing restricted Haiku, Sonnet or Opus 5.5 on a subscription.
- `ANTHROPIC_DEFAULT_OPUS_MODEL` / `_SONNET_` / `_HAIKU_` remap what each alias resolves to (model-config, "Environment variables"). A launcher does not need these if it passes pinned IDs.

### Effort and thinking

- `--effort <level>`: "Effort level for the current session (low, medium, high, xhigh, max)" (`claude --help`).
- Opus 5.5, Sonnet 5.5 and Haiku 5.5 all support `low`/`medium`/`high`/`xhigh`/`max`, and **all three default to `medium`** (model-config, "Effort levels" table). A level a model does not support falls back to the highest supported level at or below it.
- Effort resolution, first match wins (model-config):
  1. `CLAUDE_CODE_EFFORT_LEVEL` env var
  2. a level picked in the session with `/effort`, the `/model` picker, or the SDK
  3. `--effort` at launch
  4. the saved per-model level in `modelSettings`, then the `effortLevel` setting
  5. the model default
- So `CLAUDE_CODE_EFFORT_LEVEL` beats both `--effort` and in-session `/effort`. It is the one control that really fixes effort for the whole session. `--effort` sets the starting value, and `/effort` can change it.
- `effortLevel` in settings accepts `low`..`xhigh` but not `max`. "`max` applies only to the current session unless set through `CLAUDE_CODE_EFFORT_LEVEL`." `/effort` + Enter saves the level as the default (persisting it), and `s` applies it to the session only. This user's settings have `"effortLevel": "medium"`.
- `ultrathink` in a prompt raises reasoning for that turn only and does not change the session setting. `CLAUDE_CODE_DISABLE_ULTRATHINK=1` turns this off.
- Thinking "can't be turned off on Opus 5.5, Sonnet 5.5, Haiku 5.5, or Fable models. Lower the effort level to reduce thinking instead." `MAX_THINKING_TOKENS` and `alwaysThinkingEnabled` matter only for older models. **Effort is the only reasoning knob for the candidate Claude Routes.**
- `--settings <file-or-json>` can also inject `model`/`effortLevel` for one launch (`claude --help`), but `--model`/`--effort` are simpler and rank above settings.

### What the session records

- The transcript `~/.claude/projects/<project>/<session>.jsonl` records `"model":"claude-opus-5-5"` (the resolved, pinned ID even when launched via the `opus` alias) and `"effort":"medium"` on assistant messages. Checked on this session's transcript.
- `/status` and the status line show the current model (model-config, "Checking your current model").

### Launcher recipe (Claude Code)

```bash
# Route = Claude Code + Sonnet 5.5 + low effort, fixed for the session
CLAUDE_CODE_EFFORT_LEVEL=low claude --model claude-sonnet-5-5
# or, allowing the person to adjust mid-session
claude --model claude-sonnet-5-5 --effort low
```

## dsh

### Which profile

- dsh boots a named profile under `$DSH_HOME/profiles` (`dsh --help`). On this machine there are three: `dsh-tui`, `web`, and `headless`. There is **no `tui` profile**: `dsh tui --help` fails with `profile "tui" does not exist`.
- `dsh-tui` is the interactive terminal UI. It is a **third-party community plugin**, `@deepseek-harness-tui/dsh-tui` 0.20.1, author "chimney", repo `github.com/ccch1mneyyy/dsh-TUI` (`~/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui/package.json`). It is not a `@deepseek-ai` package. This is what Orca already runs today: `~/.dsh-tui/last-run.json` shows `backendId: dsh` with `cwd` in an `~/orca/workspaces/...` worktree.
- `headless` "Answer[s] one task and exit[s]" (`dsh headless --help`). It is one-shot, with no interactive steering.
- `web` serves a browser UI on a local port (`dsh web --help`). That does not fit a terminal-per-worktree Orca Attempt.
- **For an interactive Orca Attempt, `dsh-tui` is the fit.** `headless` suits only a fully unattended Attempt.

### Choosing DeepSeek 4.1 Flash

- dsh's model ID is `deepseek-flash`, labelled "DeepSeek-V4.1-Flash". The other built-in is `deepseek-v4-pro` (`@deepseek-ai/dsh-llm-deepseek/lib/index.js`, `DEFAULT_MODELS`).
- Flash is already the default everywhere: `agent-default-model` is `provider: deepseek-official, model: deepseek-flash` in both the `dsh-tui` and `headless` composed configs (`dsh --profile <p> --dump-default-config`). dsh-TUI's own fallback is the same: `DEFAULT_MODEL_ROUTE = { provider: 'deepseek-official', model: 'deepseek-flash' }` (`dsh-tui/lib/types/modelRoute.js`).
- DeepSeek's API docs: "Use `deepseek-flash` as the model name". The pricing table maps `deepseek-flash` to version **DeepSeek-V4.1-Flash-1017**. The legacy names `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` are still accepted and served by the same model (https://api-docs.deepseek.com/quick_start/pricing). The docs do not say whether `deepseek-flash` is pinned or floating, so treat it like an alias: log the date, and the version string where possible.

### Reasoning controls (DeepSeek API)

- dsh talks to DeepSeek's **Anthropic-format** endpoint: `PUBLIC_BASE_URL = "https://api.deepseek.com/anthropic"` (`dsh-llm-deepseek/lib/types/config.d.ts`).
- DeepSeek docs: thinking is on by default, with default effort `high`. Effort values are `low`, `high`, `max`. In Anthropic format, `output_config.effort` takes `low`/`high`/`max`, and thinking is turned off with `thinking.type: disabled`. Aliases map onto these: `minimal`→low, `medium`→high, `xhigh`→high, `ultra`→max. Sources: https://api-docs.deepseek.com/guides/thinking_mode and https://api-docs.deepseek.com/guides/anthropic_api ("`budget_tokens` is ignored", "`output_config`: Only `effort` is supported").
- So **DeepSeek Flash has four real reasoning levels: off, low, high, max**. `medium` and `xhigh` are not separate levels.
- dsh's mapping (`dsh-llm-deepseek/lib/index.js` ~L1720): `effort = request reasoningEffort ?? config reasoningEffort ?? (thinking disabled ? "off" : "high")`, sent as `thinking: {type: off ? "disabled" : "enabled"}` plus `output_config: {effort}` unless off. Allowed values: `off`, `low`, `high`, `max`. The `llm-deepseek` config also has `thinking: enabled|disabled`. When it is `disabled`, only `off` is allowed.

### Launch-time controls in dsh

- No `--model`/`--effort` flags exist on `dsh`, `dsh headless` or the interactive `dsh-tui` launcher. dsh-TUI's `--provider`/`--model` flags exist only on its separate `dst` automation CLI (`dsh-tui/cli/args.mjs`).
- The launcher's lever is `--patch <path>`: an "extra patch-list overlay applied after the profile layer (repeatable)" (`dsh --help`). It is forwarded by the `dsh-tui` launcher too (dsh-TUI README, "Leading DSH options such as `--dump-config` and `--patch <path>` are forwarded"). Verified with a dump only (no session started):

  ```yaml
  # route.yml
  - id: agent-default-model
    config: { provider: deepseek-official, model: deepseek-flash, reasoningEffort: low }
  - id: llm-deepseek
    config: { reasoningEffort: low }
  ```
  `dsh --profile headless --patch route.yml --dump-config` shows both entries `patched by .../route.yml` with `reasoningEffort: low`.
- For `dsh-tui`, the relevant entry is `id: dsh-tui` with config keys `provider`, `model`, `effort`, `effortDefault` (schema from `dsh --profile dsh-tui --dump-config-schema`). Its shipped defaults are `provider: deepseek-official`, `effort: max`. dsh-TUI also patches `llm-deepseek` to `thinking: enabled, reasoningEffort: max` (`--dump-default-config`).

### Saved preferences in dsh-TUI can beat the launcher

This is the main trap for a Router that launches dsh-TUI.

- **Model**: `resolveModelRoute(configured, pref, defaults)` returns the persisted `/model` choice (`~/.dsh-tui/model.json`) whole if one exists. Only then does it use a complete `provider`+`model` from cordis config (which a `--patch` sets), then the defaults (`dsh-tui/lib/types/modelRoute.js`). Today there is no `model.json`, so a patched route would win. But one `/model` pick in any session would silently override every later launcher choice.
- **Effort**: `resolveEffortDefault(settingsDefault, configured, persisted)` returns `settingsDefault ?? persisted ?? configured`. That is: the `/settings` "default reasoning effort" (`settings.yaml dsh-tui.effortDefault`), then `~/.dsh-tui/effort.json` (written by every `/effort`), then the cordis `effort` that a `--patch` sets (`dsh-tui/lib/types/effortPrefs.js`). On this machine `~/.dsh-tui/effort.json` is `{"effort":"high"}`. **A launcher that patches `effort: low` would still run at `high`.**
- `/model` and `/effort` change the next request in the same session (dsh-TUI README). Resuming keeps the session's recorded effort.
- So "fixed for the whole session" is not available in dsh-TUI by config alone. Options to evaluate: patch `effortDefault` instead of `effort` (not verified that a cordis-level `effortDefault` outranks `effort.json`), or run each Attempt with its own `HOME`/data dir so the saved prefs are empty. dsh-TUI's `DATA_DIR = join(homeDir(), '.dsh-tui')`, and `homeDir()` was not traced.
- The `headless` profile has none of these preference files: the patched `agent-default-model`/`llm-deepseek` config is what runs.

### What the session records

- dsh session logs (`~/.dsh/sessions/<workspace>/<id>/session.v4.jsonl.zstd`) contain `request/header` events carrying `"provider":"deepseek-official"`, `"model":"deepseek-flash"`, `"reasoningEffort":"high"`. Checked on the most recent Orca session. dsh-TUI's own comment calls this header "the route a resume continues on" (`modelRoute.js`, `recordedModelRoute`).

## Side findings

- Orca's dsh hook patch lives in the global layer `~/.dsh/cordis.patch.yml`, which inserts `@deepseek-ai/dsh-hooks-claude-code`. Composing the `dsh-tui` profile reports `Cannot find package '@deepseek-ai/dsh-hooks-claude-code' imported from .../dsh-tui/cordis.yml`. That suggests Orca's status hooks may not load in dsh-TUI Attempts.
- dsh-TUI can also drive Claude Code (`dsh-tui --backend claude`) and Codex. Using it as a front end for the Claude subscription would break the map's rule that the subscription is only used through Claude Code. Avoid this.
- Running `dsh headless --help` created `~/.dsh/profiles/headless` from the shipped template (an empty user patch layer). `dsh web --help` rewrote `profiles/web/cordis.yml` with the same empty content. No settings changed.

## Sources

- `claude --help` (Claude Code 2.1.328)
- https://code.claude.com/docs/en/model-config
- `~/.claude/projects/-home-chris-Projects-cph/*.jsonl`, `~/.claude/settings.json`
- `dsh --help`, `dsh headless --help`, `dsh web --help`, `dsh --profile {dsh-tui,headless} --dump-default-config | --dump-config-schema | --dump-config` (dsh 0.2.2-rc.1)
- `~/.nvm/versions/node/v24.21.0/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/{index.js,types/config.d.ts}`
- `~/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui/{package.json,README.md,cli/args.mjs,lib/types/modelRoute.js,lib/types/effortPrefs.js,lib/types/modelPrefs.js}`
- `~/.dsh-tui/{effort.json,last-run.json}`, `~/.dsh/sessions/*/*/session.v4.jsonl.zstd`
- https://api-docs.deepseek.com/guides/thinking_mode, https://api-docs.deepseek.com/guides/anthropic_api, https://api-docs.deepseek.com/quick_start/pricing
