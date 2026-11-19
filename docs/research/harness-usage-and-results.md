# Harness usage and results: where each Harness records an Attempt

Research for [#5](https://github.com/chrisparsons83/cph/issues/5), part of the map [#1](https://github.com/chrisparsons83/cph/issues/1). Builds on [harness-launch-controls.md](https://github.com/chrisparsons83/cph/blob/research/harness-launch-controls/docs/research/harness-launch-controls.md) (#3).
Question: where does each Harness record what an Attempt consumed and produced, in a form a script can read after the Attempt ends?

Checked on 2026-11-19 against Claude Code 2.1.328 (transcripts written by 2.1.304 to 2.1.328), dsh 0.2.2-rc.1 and dsh-TUI 0.20.1 on this machine. Evidence base: 113 top-level Claude Code transcripts plus 212 subagent transcripts (89 of the top-level ones from Orca worktrees), and 62 dsh session logs (16 top-level, 46 subagent) across 12 Orca worktrees. Only field names, structure and counts were read. Message content was not.

## Short answer

| | Claude Code | dsh (dsh-tui profile) |
|---|---|---|
| Where | `~/.claude/projects/<encoded cwd>/<sessionId>.jsonl`, plus `<sessionId>/subagents/agent-*.jsonl` | `~/.dsh/sessions/-<encoded cwd>--/<sessionId>/session.v4.jsonl.zstd` (zstd-compressed JSONL). Subagents are separate sessions in the same folder |
| Finding the Attempt's session | Project folder = worktree path with every non-alphanumeric character replaced by `-`. A launcher can pin the ID with `claude --session-id <uuid>` | Folder = `-` + worktree path with `/` replaced by `-` + `--` (dots kept). Interactive `dsh-tui` has no flag to pin the ID. Pick the sessions whose header has `parentSession` unset |
| Tokens | Per API response on `assistant` records: `message.usage` (input, output, cache read, cache write 5m/1h). Session totals per model in a `cost-state` record written on clean exit | Per step on `assistant/message`: `data.usage` = `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `totalTokens` |
| Dollar cost | `cost-state.totalCostUSD` and per-model `costUSD`. This is an API list-price estimate. On a subscription it is notional, but it is a fair cross-Route yardstick | **Not recorded.** DeepSeek's API returns tokens only. Compute tokens × price yourself, using peak or off-peak rates by timestamp |
| Model ID | `message.model` on every assistant record (for example `claude-opus-5-5`), plus `requestedModel` | `request/header` → `data.header.config.{provider, model, reasoningEffort}` |
| Effort | `effort` (and `perTurnEffort`) on every assistant record | `reasoningEffort` in `request/header` and `model/selection` |
| Timestamps | ISO `timestamp` on most records. `system/turn_duration` gives `durationMs` per turn. `cost-state` gives `startTime` and `totalDuration` | Epoch-ms `time` on every event. The `session` header has `createdAt`. `turn/start` and `turn/end` bracket each turn |
| Git branch | `gitBranch` and `cwd` on most records. `pr-link` records give `prNumber`, `prUrl` and `prRepository` | Not recorded. Only `cwd` in the `session` header |
| Human follow-up turns | `user` records with `origin.kind == "human"`, minus local commands such as `/clear`, `/effort` and `/model` | `user/message` with `data.source.kind == "user"`, in the top-level session |
| Mid-Attempt `/model` or `/effort` | `<command-name>/model\|/effort</command-name>` user records with a `local-command-stdout` echo, and a change in `message.model` or `effort` between assistant records | A `model/selection` event, then a `request/header` with `reason: "change"`. A model switch also injects a `[model changed: …]` user message |
| Rate-limit closeness | Not in transcripts. Only *hitting* a limit is logged (`quotaLimits`, `usageLimitNote`). Live percentages exist only in status-line input (`rate_limits.five_hour/seven_day.used_percentage`) | Not applicable (pay per token) |

## Claude Code

### Locating an Attempt's transcript

- Layout: `projects/<project>/<session>.jsonl` is the "conversation transcript: messages, tool calls, and tool results, plus the system prompt, tool definitions, and parameters of the requests Claude Code sent the model". `projects/<project>/<session>/subagents/` holds "subagent transcripts in the same format" (https://code.claude.com/docs/en/claude-directory, transcript file table).
- Project-folder naming, checked against all 74 Orca folders: the session's starting `cwd` with `/` and `.` (any non-alphanumeric character) turned into `-`. For example `/home/chris/orca/workspaces/brackt.com/x` becomes `-home-chris-orca-workspaces-brackt-com-x`. Names are not truncated, even at 97 characters.
- In every one of the 113 files, the filename equals the `sessionId` inside it, and each file holds exactly one session.
- **One worktree can have several transcripts.** 9 of 74 Orca folders hold 2 to 4 top-level sessions. `/clear` starts a new session: in all 25 cases, the `/clear` command record sits at line 4 or 5 of a *new* file. The status-line doc agrees that cost "resets to $0 when `/clear` starts a new session" (https://code.claude.com/docs/en/statusline, Available data). An Attempt = every top-level transcript in its worktree's project folder, plus their `subagents/` files.
- Best for a launcher: `claude --session-id <uuid>` ("Use a specific session ID for the session", `claude --help`). A `SessionEnd` hook also receives `session_id`, `transcript_path`, `cwd` and `reason` (`clear`, `resume`, `logout`, `prompt_input_exit`, `other`) (https://code.claude.com/docs/en/hooks, SessionEnd). Note: its default timeout is 1.5 s.
- `cwd` changed within 20 of 89 Orca sessions and `gitBranch` within 13. Key the Attempt on the project folder or the first record, not on the last value seen.
- **Retention:** `cleanupPeriodDays` defaults to **30**, and the sweep "deletes transcripts without showing a message" (https://code.claude.com/docs/en/settings-reference#cleanupperioddays). This machine's oldest transcript is dated 2026-10-19, exactly 30 days back, and the user settings do not set the key. A collector must copy what it needs within 30 days, or the setting must be raised. Setting it to `0` fails validation.

### Record types (sampled from 20 Orca transcripts)

Top-level record `type`s, most frequent first: `attachment`, `assistant`, `user`, `api-request-blob`, `api-request`, `last-prompt`, `mode`, `session-owner`, `atis-latch`, `ai-title`, `permission-mode`, `file-history-delta`, `system` (subtypes `stop_hook_summary`, `turn_duration`, `away_summary`, `local_command`, `compact_boundary`, `informational`), `tools-used`, `file-history-snapshot`, `pr-link`, `queue-operation`, `api-request-shape`, `cost-state`.

Fields useful to a collector:

- `assistant`: `message.{id, model, usage, stop_reason}`, `requestedModel`, `effort`, `perTurnEffort`, `timestamp`, `gitBranch`, `cwd`, `version`, `entrypoint`, `isSidechain`, `requestId`.
- `message.usage`: `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `cache_creation.{ephemeral_5m_input_tokens, ephemeral_1h_input_tokens}`, `output_tokens_details.thinking_tokens`, `server_tool_use.{web_search_requests, web_fetch_requests}`, `service_tier`, `speed`, `iterations[]`.
- `api-request`: `params.{model, output_config.effort, thinking, max_tokens}` and `querySource` (`repl_main_thread`). Across all transcripts, 10,538 requests split into `effort: medium` (8,290) and `high` (2,248).
- `cost-state`: `totalCostUSD`, `totalAPIDuration`, `totalToolDuration`, `totalDuration`, `startTime`, `totalLinesAdded`, `totalLinesRemoved`, `hasUnknownModelCost`, and `modelUsage.<modelId>.{inputTokens, outputTokens, thinkingTokens, cacheReadInputTokens, cacheCreationInputTokens, cacheCreationEphemeral5mInputTokens, cacheCreationEphemeral1hInputTokens, webSearchRequests, costUSD}`.
- `pr-link`: `prNumber`, `prRepository`, `prUrl`, `timestamp`. It appears in 81 of 113 transcripts and repeats (1 to 288 times per session). Dedupe it. **This links a Claude Code Attempt to its PR directly.**
- `system/turn_duration`: `durationMs` and `messageCount` per turn.

### Summing tokens correctly

- **Assistant records repeat per API response.** Content blocks of one response are written as separate records that share `message.id`. 16,163 of 26,632 assistant records were repeats. Dedupe on `message.id` (keep the last record) before summing `usage`.
- **`cost-state` is the most complete total, but it is not always there.** It is written once, as one of the last three lines, in 106 of 113 transcripts. The 7 without it are sessions still live today or sessions that stopped abruptly (four of them all ended on 2026-11-09 between 17:32 and 18:07). It counts calls that never appear as assistant records: every `cost-state` lists `claude-haiku-5-5` usage (internal side calls such as titles) although no assistant record uses Haiku. In three sessions checked, it also ran 1 to 10% above deduped main + subagent usage for Opus.
- Recommended order: use `cost-state.modelUsage` when present. Otherwise use the sum of deduped `message.usage` over the main and subagent transcripts, and flag the value as a lower bound.
- `totalCostUSD` is "computed client-side at list price … may differ from your actual bill" (statusline doc, `cost.total_cost_usd`). For subscribers, "the session cost figure isn't relevant for billing purposes" (https://code.claude.com/docs/en/costs, `/usage`). Log it as *API-equivalent cost*, not money spent.

### Model ID and the Sonnet ID

- `message.model` holds the resolved full ID. All 26,629 non-synthetic assistant records say `claude-opus-5-5`, with `requestedModel` equal to it. No Sonnet or Haiku session exists on this machine, which matches the map's note that all past work ran on Opus.
- **Sonnet 5.5's ID is `claude-sonnet-5-5`, confirmed.** The models overview table lists Claude API IDs `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-haiku-5-5`, with matching aliases (https://platform.claude.com/docs/en/about-claude/models/overview, "Claude API ID" row). It needs Claude Code ≥ 2.1.284 (https://code.claude.com/docs/en/model-config).
- `<synthetic>` model records (3 seen) are client-made error messages. All three were `error: rate_limit` with `isApiErrorMessage: true`. Exclude them from usage.

### Counting follow-up turns

- `user` records mix human input with tool results, meta and context injections, and notifications. The reliable marker is `origin.kind`. Across all transcripts its values are `human` (585), `task-notification` (204), `peer` (≈33), `coordinator` and `auto-continuation`. Human records also carry `promptSource` (`typed`, `queued`, `suggestion_accepted`) and `turnOrigin: "human"`. `origin.kind == "human"` is present in every version from 2.1.304 to 2.1.328.
- Slash commands are human records too, with the command in a `<command-name>` tag in the content. Count only that tag, never the content. Exclude local commands that do not prompt the model (`/clear`, `/effort`, `/model`, `/exit`, `/login` …). Skill commands such as `/implement` and `/to-spec` are real prompts.
- **Follow-up turns = human prompts − 1**, summed over the Attempt's transcripts. For context, across 89 Orca sessions the median was 3 human prompts and the maximum 28.

### Detecting a mid-Attempt `/model` or `/effort`

- Each command writes two `user` records: one with `<command-name>/effort</command-name>` (plus `<command-args>`), and one with `<local-command-stdout>` such as "Set effort level to high (saved as your default for new sessions)" or "Set model to `Opus 5.5` and saved as your default for new sessions". Seen: 5 `/effort` and 1 `/model` across all transcripts.
- The effect then shows on the next assistant record's `effort` / `message.model` (and on `api-request.params`). Two sessions changed effort mid-session (medium→high, high→medium). None changed model.
- Rule: a Route change happened if the set of `(message.model, effort)` over non-synthetic, non-sidechain assistant records has more than one value. The command records say when and how. Do not treat the Haiku entry in `cost-state.modelUsage` as a model change.
- Note that a new effort level applies to the *next message* the person sends (https://code.claude.com/docs/en/model-config, "When a new effort level starts").
- The stdout text also shows these commands **saved the choice as the user default**. This is the persistence trap described in #3.
- Live alternatives: the `PostModelSwitch` hook fires after any model change, including automatic fallback and resume (https://code.claude.com/docs/en/hooks, PostModelSwitch). Hook input carries `effort.level` on tool and stop events (hooks doc, common input fields).

### Subscription rate-limit closeness

- **Transcripts do not record utilization.** A key scan of all records found only two related fields:
  - `quotaLimits` on the 3 synthetic rate-limit error records: `status: "rejected"`, `rateLimitType` (`five_hour`, `seven_day`), `resetsAt`, `overageStatus` and similar.
  - `usageLimitNote` on meta user records: `wrap_up` when a limit is reached and a grace allowance remains, and `release` when it clears.

  So a script can tell that an Attempt **hit** a limit, but not how close it came.
- The status line receives `rate_limits.five_hour.used_percentage`, `rate_limits.seven_day.used_percentage` and `resets_at`. These are present "only for claude.ai Pro, Max, and Ultra subscribers … only after the first API response", and each window may be absent (https://code.claude.com/docs/en/statusline, "Rate limit usage"). The same input carries `session_id`, `transcript_path`, `model.id`, `effort.level` and `cost.total_cost_usd`.
- A status-line script that appends `(session_id, timestamp, five_hour %, seven_day %)` to a log would give per-Attempt closeness. This machine has no `statusLine` configured (`~/.claude/settings.json` keys checked).
- Caveat: the percentage covers the whole account window, not one Attempt. Parallel Orca Attempts share it, so per-Attempt attribution is only approximate (delta from start to end).
- `/usage` shows plan usage bars interactively (costs doc). OpenTelemetry export has no rate-limit metric (https://code.claude.com/docs/en/monitoring-usage, searched).

## dsh (dsh-tui profile)

### Locating an Attempt's session log

- `~/.dsh/sessions/<workspace>/<sessionId>/session.v4.jsonl.zstd` plus `session.lock`. Read it with `zstdcat`. The `<workspace>` folder is `-` + the cwd with `/`→`-` + `--`, keeping dots: `--home-chris-orca-workspaces-brackt.com-cs2-check--`.
- The first record is `type: "session"` with `id` (equal to the folder name in 62 of 62), `cwd`, `createdAt`, `version`, `agentPreset`, `origin`, `parentSession` and `delegationDepth`. Subagents get their own session folders beside the parent, with `origin: "subagent"`, `delegationDepth: 1` and `parentSession: <parent id>`. One worktree had 32 sessions, 22 of them subagents of one parent.
- An Attempt = the top-level sessions (`parentSession` unset) in the worktree's folder, plus their children.
- Interactive `dsh-tui` has no session-ID flag. `--session-id` and `--resume` exist only on the `dst` automation CLI (`dsh-tui/cli/args.mjs`). `~/.dsh-tui/last-run.json` records only the latest `{backendId, sessionId, cwd, attemptId, pid}`, and it is overwritten each run.
- No retention sweep for dsh sessions was found (not verified in source).

### Event types (all 62 logs)

`tool/call`, `tool/result`, `job/registered`, `job/settled`, `session-log-deepseek/delivery-accepted`, `step/start`, `step/end`, `assistant/message`, `user/message`, `agent/inbox/spliced`, `turn/start`, `turn/end`, `session/title`, `session`, `sandbox/mode`, `approval/policy`, `request/header`, `system/message`, `request/context`, `approval/asked`, `approval/decided`, `subagent/descriptor`, `subagent/catalog`, `command/run`, `command/done`, `todo/write`, `permission/preset`, `model/selection`, `session/title-llm-request`, `web/deepseek-search-llm-request`, `assistant/attempt`, `goal/change`, `session/end-seed`. Every event has `seq`, `time` (epoch ms) and `data`.

- Tokens: `assistant/message.data.usage` = `{inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens}`, one per step (2,920 of 2,922 carry it). `inputTokens` excludes cache reads. One sample shows 3,016 + 196 + 6,784 = 9,996 total. `cacheWriteTokens` was 0 everywhere, because DeepSeek caches automatically. Reasoning tokens are not split out. Sum across the session and its children: child sessions added 6 to 150% on top of the parent in the 6 largest Attempts.
- Model: `request/header.data.header.config` = `{provider, model, reasoningEffort, maxTokens}`, for example `deepseek-official`, `deepseek-flash`, `high`, `256000`. `request/context` also gives `{provider, model, contextWindow}` (1,048,576). `subagent/descriptor` gives the child's `agentModel` and `agentReasoningEffort`.
- Turn outcome: `turn/end.data.reason.kind` ∈ `completed` (137), `aborted` (2, by user), `error` (10, all DeepSeek "Content Exists Risk" refusals). This is useful as a failure signal.
- `command/run.data.name` records skill commands (`implement`, `grill-with-docs`, `to-spec` …). TUI-local commands such as `/model` and `/effort` are not logged there.

### Dollar cost

- Not in the log, and not persisted anywhere by dsh-TUI. `~/.dsh-tui/usage.json` holds only `launches` and `totalMs`, and `session-index.json` only titles and `model`.
- dsh-TUI's own source says: "DeepSeek 官方 API 只返回 token 用量、不返回金额" (DeepSeek's API returns token usage only, not amounts). Its live "session cost estimate (main + subagents)" is computed in RMB from a hard-coded table (`deepseek-flash`: input-miss ¥1.0/¥2.0, input-hit ¥0.02/¥0.04, output ¥4.0/¥8.0 per M, idle/peak) and is shown only, not stored (`dsh-tui/lib/types/deepseekPricing.js`; README "Live state").
- DeepSeek's pricing page gives `deepseek-flash` in USD per M tokens. Off-peak / peak: cache hit $0.003 / $0.006, cache miss $0.15 / $0.30, output $0.60 / $1.20. Peak is 01:00–04:00 and 06:00–10:00 UTC on weekdays, excluding Chinese public holidays. "expense = number of tokens × price" (https://api-docs.deepseek.com/quick_start/pricing, read through a summarizing fetch, so recheck the exact figures before hard-coding them). The UTC windows match dsh-TUI's Beijing-time peak hours.
- So a collector computes cost per `assistant/message` from `usage` × the rate for that event's `time`: `inputTokens` at cache-miss rate, `cacheReadTokens` at hit rate, and `outputTokens` at output rate.
- The DeepSeek balance endpoint (which dsh-TUI's balance row reads) could reconcile spend, but parallel Attempts share one balance. It was not called.

### Counting follow-up turns

- `user/message` records include context injections. `data.source.kind` separates them: `user` (109, the human prompts) versus `time-context`, `agent-instructions`, `runtime-context`, `skill-catalog`, `skill-invocation`, `subagent-settled`, `tool-jobs`, `agent-message` and so on.
- **Follow-up turns = count of `source.kind == "user"` in top-level sessions − 1.** `turn/start` counts are higher, because subagent-settled notices start turns: one session had 7 human prompts and 30 turns.

### Detecting a mid-Attempt `/model` or `/effort`

- Mechanism (source): dsh-TUI's model picker and `/effort` write the route through the agent's durable seam. `seam.select()` appends a `model/selection` event `{provider, model, reasoningEffort}` when the route differs (`dsh-tui/lib/types/dsh-adapter/channel/model-selection.js`; `@deepseek-ai/dsh-agent/lib/index.js` `AgentModel.select`).
- The next request then logs a `request/header` with `reason: "change"`. Reasons are `initial`, `resume`, `change` and `series` (`@deepseek-ai/dsh-agent-loop/lib/index.js` `buildRequest`; validation in `dsh-session/lib/index.js`).
- A model (not effort-only) switch also injects a user message: `[model changed: assistant turns above this point were generated by X; the session continues with Y]` (`dsh-agent` `modelSwitchNotice`).
- Observed: no Attempt on this machine changed route. All 15 `model/selection` events come before the first human message, which is the initial seed. Headers are `initial` (61) and `resume` (1). No model-change notices appeared. The detection rule therefore comes from source, not from an observed case.
- Rule: a Route change happened if any `request/header` has `reason: "change"` with a different `config.model` or `config.reasoningEffort`, or if any `model/selection` after the first human `user/message` differs from the initial header.

### Orca's dsh hooks and dsh-tui

- Orca writes a managed block to the global layer `~/.dsh/cordis.patch.yml`. The block inserts plugin `@deepseek-ai/dsh-hooks-claude-code` with `configPath: ~/.orca/agent-hooks/dsh-hooks.json`, which wires `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse` and `Stop` to `~/.orca/agent-hooks/dsh-hook.sh`. That script POSTs the event to Orca's local hook port (`/hook/dsh`), or spools it to `~/.orca-wsl/agent-hooks/<instance>/spool/pane-*.jsonl` when Orca is unreachable.
- The package is **not installed anywhere on disk**: it is absent from the dsh-tui profile's `node_modules`, from dsh's global `node_modules`, and from a filesystem-wide search. It does exist on npm (`npm view` shows `latest: 0.0.1-rc.5`, `next: 0.2.2-rc.5`).
- The dsh loader logs a failed entry creation and carries on (`@deepseek-ai/cordis-plugin-loader/lib/index.js` ~L92: `this.create(...).catch(error => logger.error(error))`). That fits dsh-tui sessions running normally. dsh-TUI also has a "hooks-not-mounted" message: "DSH hooks (dsh-hooks-claude / dsh-hooks-codex) are not mounted in this leaf" (`i18n.js`). All five spool files are empty.
- **Conclusion (strong inference, not proven by a live session):** Orca's status hooks do not fire for dsh-tui Attempts. Orca can still see the terminal, but not hook-driven agent status (working, waiting, done) for dsh.
- **It does not matter for collecting results.** The hooks carry only lifecycle events (Claude Code hook format) to Orca's UI, not usage. Everything the Router needs is in the session log. The one thing they could give is an end-of-Attempt trigger. The collector can instead run post hoc, or the launcher can wrap the `dsh-tui` process and act when it exits.
- Fixing it (installing the package into the profile) is a separate, optional change, made outside this read-only ticket.

## What a collector should read, per Attempt

1. **Find sessions** by worktree path. Claude Code: `~/.claude/projects/<cwd with non-alnum→->/*.jsonl` (+ `*/subagents/*.jsonl`), or pin with `--session-id`. dsh: `~/.dsh/sessions/-<cwd with /→->--/*/session.v4.jsonl.zstd`, top-level = no `parentSession`.
2. **Route actually used:** the set of `(message.model, effort)`, or `(config.model, config.reasoningEffort)`. More than one value means a mid-Attempt change: flag it and keep the timeline.
3. **Usage:** Claude Code `cost-state.modelUsage` (else the deduped-by-`message.id` sum, marked partial). dsh: the sum of `data.usage` over the session and its children.
4. **Cost:** Claude Code `totalCostUSD` as API-equivalent. dsh: tokens × DeepSeek USD rates by peak/off-peak window of each event's `time`.
5. **Effort spent by the person:** human prompts − 1. Wall time: first to last timestamp, or `cost-state.totalDuration`.
6. **Outcome hooks:** Claude Code `pr-link` (PR number and URL). dsh: `turn/end` error kinds. For both, match the PR by branch from GitHub, since dsh logs no branch.
7. **Do it within 30 days**, before Claude Code's sweep deletes transcripts.

## Sources

- `claude --help` (Claude Code 2.1.328)
- https://code.claude.com/docs/en/claude-directory (transcript files), https://code.claude.com/docs/en/settings-reference#cleanupperioddays, https://code.claude.com/docs/en/statusline, https://code.claude.com/docs/en/costs, https://code.claude.com/docs/en/hooks (SessionEnd, PostModelSwitch, common input), https://code.claude.com/docs/en/model-config, https://code.claude.com/docs/en/monitoring-usage
- https://platform.claude.com/docs/en/about-claude/models/overview (model IDs)
- `~/.claude/projects/*/*.jsonl` and `*/*/subagents/*.jsonl` (structure and counts only), `~/.claude/settings.json` (keys only)
- `~/.dsh/sessions/*/*/session.v4.jsonl.zstd` (structure and counts only), `~/.dsh/cordis.patch.yml`, `~/.dsh-tui/{last-run.json,usage.json,session-index.json,effort.json}`
- `~/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui/{README.md,cli/args.mjs,lib/types/deepseekPricing.js,lib/types/channel/usage.d.ts,lib/types/dsh-adapter/channel/model-selection.js,lib/types/working-activity.d.ts,lib/types/i18n.js}`
- `~/.nvm/versions/node/v24.21.0/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/{dsh-agent,dsh-agent-loop,dsh-session,cordis-plugin-loader}/lib/index.js`
- `~/.orca/agent-hooks/{dsh-hooks.json,dsh-hook.sh}`, `~/.orca-wsl/agent-hooks/*/spool/`
- `npm view @deepseek-ai/dsh-hooks-claude-code` (registry metadata only)
- https://api-docs.deepseek.com/quick_start/pricing
