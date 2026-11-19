# How Orca starts an Attempt, and where a Router can choose the Harness

Research for [#2](https://github.com/chrisparsons83/cph/issues/2), part of map [#1](https://github.com/chrisparsons83/cph/issues/1).
Vocabulary follows `GLOSSARY.md` (Ticket, Attempt, Harness, Route, Router).

Researched 2026-11-19 against **Orca 1.4.255**, the installed build (`orca-ide --version`, and `appVersion` in `orca-ide status --json`). Source citations point at the matching tag, `v1.4.255`, of [stablyai/orca](https://github.com/stablyai/orca), which is MIT-licensed. "Guide" means the version-matched skill guide from `orca-ide skills get orca-cli`; "plugin guide" means `orca-ide skills get orca-plugin-authoring`. All reads were read-only. No worktrees, terminals, agents, plugins or settings were created or changed.

## Short answer

- **Creating an Attempt worktree from a GitHub issue is supported in two ways.**
  - In the app, "create from issue" opens the interactive create composer. It pre-fills the name and links the issue.
  - From the CLI, run `orca-ide worktree create --name <n> --issue <number> [--agent <id> --model <id> --effort <level> --prompt <text>]`.
  - In both cases the worktree gets a new branch. You can name it with `--branch` or base it with `--base-branch`.
- **Orca's agent ids are a fixed list, and it includes both Harnesses we need.** `claude` is Claude Code. `dsh` is the DeepSeek Harness, which Orca launches as `dsh-tui .`. You cannot register a new agent id.
- **For `claude`, Orca turns `--model` and `--effort` into Claude Code's own `--model` and `--effort` flags.** `dsh` has no model or effort catalog in Orca. Choosing a DeepSeek model or profile is done on the dsh side, through dsh profiles, or by changing the launch command.
- **A launcher script can choose the Route in three supported ways:**
  1. **Router as the entry point (simplest).** Our script picks the Route, then calls `orca-ide worktree create --issue N --agent claude|dsh [--model --effort] --prompt ...`. This path is fully documented in the CLI and needs no Orca extension.
  2. **An Orca plugin hook, `agent.launch.before`.** It can rewrite the `command` of any agent launch and add `env` to it. That covers launches from the app's new tab, workspace create, the CLI, automations and orchestration. This is the only seam that also catches launches started in the app UI.
  3. **The setting `agentCmdOverrides[<agent>]`.** A per-agent command override that could point `claude` or `dsh` at a wrapper script. It applies to every launch of that agent, globally.
- **Context available to a script:**
  - Every Orca terminal gets `ORCA_WORKTREE_ID`/`ORCA_WORKSPACE_ID` (`<repoId>::<path>`), `ORCA_TERMINAL_HANDLE`, `ORCA_TAB_ID`, `ORCA_PANE_KEY` and `ORCA_CLI_COMMAND`.
  - The plugin hook receives `agent`, `workspaceId`, `workspaceKind`, `terminalId`, `command` and `env`. It does **not** receive the issue number.
  - The script gets the issue number, repo and path by running `orca-ide worktree show --worktree id:$ORCA_WORKTREE_ID --json`, which returns `linkedIssue`, `linkedItems`, `projectId` (`github:owner/repo`), `path` and `branch`.
- **Things that do not fit as the Router:**
  - **Automations** are cron-scheduled. Each has one fixed `--provider`, and its extra args are limited to model and effort.
  - **The repo `issueCommand` template** only renders `{{artifact_url}}`/`{{issue}}` into the composer's startup text. It cannot pick the Harness.
  - **Setup scripts** run in their own Setup terminal. They only receive the paths.

## 1. How a worktree is created (from an issue or a branch)

**From the app.** "Creating a worktree from a GitHub issue or PR opens the interactive workspace composer (not a silent background create) so issue-command automation, SSH targets, and folder workspaces work the same as other create paths. The composer pre-fills the task name and links the issue." Source: `docs/site/content/docs/review/github.mdx` (published at https://www.onorca.dev/docs/review/github). The composer also has an **Agent** selector with "Set as default" (`docs/site/content/docs/model/worktrees.mdx`, https://www.onorca.dev/docs/model/worktrees).

**From the CLI.** `orca-ide worktree create --help`:

```
orca worktree create --name <name> [--repo <selector>|--project <id-or-name> ...] [--agent <id>] [--prompt <text>]
  [--model <id>] [--effort <level>] [--surface chat|terminal] [--setup run|skip|inherit] [--base-branch <ref>]
  [--branch <name>] [--reference <url-or-jira-key>...] [--issue <number>] [--pr <number>] ... [--no-parent] [--activate] [--json]
```

- `--issue <number>` is described as "Linked GitHub issue number". The help also shows the example `orca worktree create --repo name:orca --name cli-test-1 --issue 273`.
- `--reference <url>` is the newer form. It "seed[s] links before setup/agent startup" (guide, "Review and issue references"), and it cannot be combined with `--issue`.
- `--branch` sets the Git branch name without the configured prefix. `--base-branch` sets the ref to start from. If neither is given, the branch name is derived from the workspace name or the linked item (`worktrees.mdx`, "Naming the branch"). In the composer, an issue-only create is named `issue-<n>` (`getWorkspaceSeedName` in `src/renderer/src/lib/new-workspace.ts`).
- `--name` is required.
- Worktrees created from the CLI stay in the background unless you pass `--activate`.

**What a linked issue looks like afterwards.** `orca-ide worktree list --json` returns, for each worktree, `projectId` (for example `github:chrisparsons83/brackt`), `path`, `branch`, `linkedIssue`, `linkedPR`, `linkedItems` (for example `[{"provider":"github","type":"pr","number":18}]`) and `linkedTaskSourceContext`. You can select a worktree by issue with `--worktree issue:<number>` (CLI selector list in `orca-ide --help`).

## 2. How Orca chooses and starts the agent command

**Starting an agent.**
- `worktree create --agent <id>` starts an agent in a new checkout. `agent launch --agent <id> --worktree <sel>` starts one in an existing worktree.
- "They go through Orca's agent launch, the same one the app's new-agent tab uses" (guide, "Starting agents").
- Whether the agent opens as a chat or a terminal follows the user's **Chat | CLI** setting for that agent. `--surface chat|terminal` overrides it for one launch.
- On this machine, `openAgentTabsInChatByDefault` is `false`, so launches open as terminals.

**Agent ids are a closed set.**
- The type `TuiAgent` in `src/shared/agent-launch/catalog/tui-agent.ts` at `v1.4.255` lists every id. The list includes `'claude'` and `'dsh' // DeepSeek Harness (dsh, launched through its dsh-tui terminal profile)`.
- The guide says: "Known ids include `claude`, `codex`, `omp`, `pi`, `grok`, and other installed agents."
- The docs' supported-agents table lists "DeepSeek Harness: Launched through its `dsh-tui` profile; hooks, status, questions, resume" (`docs/site/content/docs/agents/supported.mdx`).

**Launch command per agent.** These come from `src/shared/agent-launch/catalog/tui-agent-config.ts`:
- `claude`: `detectCmd: 'claude'`, `promptInjectionMode: 'argv'`. The prompt goes on the command line.
- `dsh`: `detectCmd: 'dsh-tui'`, `launchCmd: 'dsh-tui .'`, `expectedProcess: 'dsh'`, `promptInjectionMode: 'stdin-after-start'`. The prompt is typed in once the composer is ready.

**How the command line is built.** `resolveAgentStartupPlanInputs` in `src/shared/agent-launch/startup/agent-startup-plan-inputs.ts` builds it from these settings: `agentCmdOverrides[agent]` (replaces the binary), `agentDefaultArgs[agent]`, `agentDefaultEnv[agent]`, permission defaults, and per-launch session options (model and effort).
- Current values on this machine, read from `C:\Users\chris\AppData\Roaming\orca\profiles\local-default\orca-data.json`:
  - `defaultTuiAgent: "claude"`
  - `agentDefaultArgs.claude: "--dangerously-skip-permissions"`
  - `agentCmdOverrides: {}`
- In the UI, these settings are under Settings → Agents → launch arguments (`docs/site/content/docs/model/agents-sessions.mdx`).

**Model and effort.**
- `--model` takes a provider model id. `--effort` takes a reasoning effort and requires `--model`. "They apply to either surface" (`orca-ide agent launch --help`).
- For Claude, the option catalog writes these as `--model <id>` and `--effort <level>` flags (`src/shared/agent-session/options/agent-session-option-catalog-claude-codex.ts`, `claudeEffort`, `names: ['--effort']`).
- The option catalogs exist only for `antigravity`, `claude`, `codebuddy`, `codex`, `gemini`, `cursor`, `grok`, `muse` and `omp` (`agent-session-option-catalog.ts`). **`dsh` has none.** I did not test whether `--model` is refused or ignored for `dsh`.
- dsh selects its model by **profile**: `dsh --profile <name>` boots "a DeepSeek Harness profile", and `dsh-tui` hands remaining args to `dsh --profile dsh-tui` (`dsh --help`, `dsh-tui --help`, run locally).
- So a dsh Route with a non-default profile or model needs a different launch command, using override 2 or 3 above, or a dsh-side default.

## 3. Can a custom launcher script be the command or entry point?

Yes. There are three seams, from least to most coupled to Orca.

### a. Router script as the entry point (the CLI drives Orca)

The script picks the Route, records the Attempt, and then runs one of these:

```
orca-ide worktree create --name issue-<n> --issue <n> --no-parent --agent claude --model <m> --effort <e> --prompt "<brief>" --json
orca-ide worktree create --name issue-<n> --issue <n> --no-parent --agent dsh --prompt "<brief>" --json
```

- The result carries `result.launch.outcome.kind` (`structured`/`terminal`), `outcome.handle`, `receipt.detail` and `prompt.outcome` (guide, "Full Handoffs").
- If the reply is lost, retry with `--retry-launch <operationId>`. Never start a fresh launch instead (guide).
- Escalation fits the same shape. A new Attempt is another `worktree create`, or `agent launch` into the same worktree with a different `--agent/--model/--effort`.
- **Limit:** a worktree started from the app UI's "create from issue" button bypasses this script.

### b. Orca plugin, `agent.launch.before` hook (Orca calls our code on every launch)

The plugin host API reference (plugin guide, `references/host-api.md`, "Hooks"; `resources/plugins/types/orca-host.d.ts`) says:

> `agent.launch.before` (since 1.4.248): Orca is about to start an agent CLI in a terminal, from any launcher (new tab, workspace create, CLI, automation, orchestration). Change `command` or add `env` with `next`, or return `{ deny }` to refuse the launch. Restores of saved sessions are not hooked.
> event `{ agent: string; workspaceId: string | null; workspaceKind: "worktree" | "folder" | null; terminalId?: string; command: string; env: Record<string, string> }`

- **Where it runs.** `src/main/ipc/pty/spawn-agent-launch-plugin-hook.ts` applies it "at the one place every agent terminal starts (window, runtime, CLI, automation, orchestration)". It runs before the spawn reaches its host, so SSH, WSL and daemon terminals are covered too. It skips restores and resumes. Env keys it adds are merged into the spawn env, and added to `WSLENV` on Windows.
- **Plugin shape.**
  - Execution profile `trusted-worker`, with a Node `main` and `contributes.hooks: [{ "event": "agent.launch.before" }]`.
  - Requires `engines.orca >= 1.4.248`. Scaffold one with `orca-ide plugin create <dir> --template hook`.
  - Load it with `orca-ide plugin dev load <dir> --approve <fingerprint>`, then test with `orca-ide plugin dev hook . agent.launch.before --data '<json>'` (plugin guide, `references/recipes.md`; `orca-ide agent-context --json`).
- **Time budget.** Each handler gets 2 s. "a throw, timeout or crash passes unless the entry says `"onError": "deny"`" (host-api.md). The Router decision inside the hook must be quick, or the hook should only rewrite the command to a launcher script that makes the decision itself.
- **What else the worker can do** (host-api.md, Worker methods): `workspace.list` (id, kind, name, path, branch, hostId; **no linked issue**), `agent.launch`, `terminal.create`, `terminal.read`, plus `storage.*`, `secrets.*` and `settings.*`. The events `workspace.created`, `workspace.removed` and `agent.status.changed` are available, and `agent.status.changed` reports `state` and `mainAgent.outcome`. These could feed Attempt logging.
- **Related hooks:** `workspace.create.before` (can change name, branch and base, or deny), `workspace.create.after` (observe only) and `agent.prompt.before` (can rewrite the launch prompt).
- **Current state on this machine:** `pluginSystemEnabled: false` (orca-data.json). It would have to be turned on with `orca-ide plugin system on`.

### c. `agentCmdOverrides` (a per-agent command replacement)

- `agentCmdOverrides[agent]` replaces the agent's binary in every launch plan (`agent-startup-plan-inputs.ts`, `command: settings.agentCmdOverrides?.[agent]`; `tui-agent-launch-command-override.ts`).
- It is global per agent. Every `claude` launch would go through the wrapper, including Planning, automations and orchestration workers.
- `hasExplicitTuiLaunchCommand` makes chat-surface launches skip the structured catalog when an override is set.
- It is set in Settings → Agents. I found no CLI command that sets it.

## 4. Automations and repo hooks (checked; not good Router seams)

- **Automations** (`orca-ide automations create --help`; guide `references/automations.md`):
  - They are scheduled prompts (hourly, daily, weekdays, weekly, cron or RRULE) with one fixed `--provider <agent>`.
  - They run in a new worktree per run (`--repo`) or in an existing workspace.
  - `--extra-agent-args` accepts "only model and effort options, plus Claude's `--add-dir`".
  - `--precheck <command>` runs a shell command before scheduled runs. A non-zero exit skips the run.
  - They do not react to an issue being picked, so they are not a per-Ticket Router. They could poll for issues with a label, but each automation's Harness and model stay fixed.
- **`orca.yaml`** (`docs/site/content/docs/model/orca-yaml.mdx`, https://www.onorca.dev/docs/model/orca-yaml; `src/shared/orca-yaml-hook-types.ts`). The keys are `scripts.setup`, `scripts.archive`, `setupAgentStartupPolicy`, `issueCommand`, `defaultTabs`, `environmentRecipes` and `worktree.sharedDirectories`.
  - **Setup script.** Runs in a separate **Setup** terminal, after the worktree is created. It receives `ORCA_ROOT_PATH`, `ORCA_WORKTREE_PATH` and `ORCA_WORKSPACE_NAME` (`src/main/workspace-hooks/setup-hook-env-vars.ts`), and no issue number. `wait-for-setup` delays agent startup until setup succeeds. Setup could prepare or log, but it cannot change which agent starts.
  - **`issueCommand`** (or a local `.orca/issue-command`). A template for linked GitHub/GitLab items in the **create composer**. It supports `{{artifact_url}}` and legacy `{{issue}}`, and the default is `Complete {{artifact_url}}` (`DEFAULT_ISSUE_COMMAND_TEMPLATE`, `renderIssueCommandTemplate` in `src/renderer/src/lib/new-workspace.ts`).
    - When a create has only a linked issue and no typed prompt, the composer uses the rendered template as the agent's startup prompt (`derived-composer-state.ts`, `linkedOnlyTemplatePrompt`).
    - Another path queues it as a command in a split terminal (`worktree-setup-issue-command-queue.ts`).
    - Either way it is text, not a Harness selector. It also applies only to the composer, not to `worktree create --issue`.
  - **`defaultTabs`.** Extra terminal tabs with optional commands. In the composer, the agent takes the first tab.

## 5. Context Orca can pass to a launcher script

| Context | How a script gets it | Source |
| --- | --- | --- |
| Worktree id (`<repoId>::<path>`) | `$ORCA_WORKTREE_ID` / `$ORCA_WORKSPACE_ID` in every Orca terminal, including agent terminals | Observed in this Claude Code terminal launched by Orca (`env`) |
| Terminal handle, tab, pane | `$ORCA_TERMINAL_HANDLE`, `$ORCA_TAB_ID`, `$ORCA_PANE_KEY`, `$ORCA_AGENT_PANE` | same |
| CLI name | `$ORCA_CLI_COMMAND` (`orca-ide` here) | same |
| Issue number, repo, path, branch | `orca-ide worktree show --worktree id:$ORCA_WORKTREE_ID --json` returns `linkedIssue`, `linkedItems`, `projectId`, `path`, `branch` | `orca-ide worktree list --json` output fields |
| Agent id, workspace id, original command | `agent.launch.before` event fields; the hook can add any `env` keys, such as `ROUTE_ID` or `ATTEMPT_ID` | host-api.md; `spawn-agent-launch-plugin-hook.ts` |
| Model and effort chosen at launch | Visible in the hook's `command` string for `claude` launches (as flags). With path (a), the Router chose them itself. | `agent-startup-plan-inputs.ts` |
| Primary and worktree paths (setup only) | `ORCA_ROOT_PATH`, `ORCA_WORKTREE_PATH`, `ORCA_WORKSPACE_NAME` | `setup-hook-env-vars.ts`; orca-yaml.mdx |
| Attempt outcome signal | Plugin event `agent.status.changed` (`state`, `mainAgent.outcome`); CLI `orca-ide worktree ps --json`, `terminal wait --for tui-idle` | host-api.md events; guide |

## Caveats and unverified points

- Not tested by launching, because this research had to stay read-only:
  - whether `--model`/`--effort` are refused or silently dropped for `--agent dsh`;
  - whether `linkedIssue` is already set by the time `agent.launch.before` fires for a composer create;
  - whether a trusted-worker plugin can run child processes. It is an out-of-process Node worker; the docs call it "trusted" but do not say so explicitly.
- If a hook or override changes `claude` into a dsh command, Orca's status detection may break, because it uses `expectedProcess` per agent id. It is cleaner to keep the agent id matched to the Harness: launch `--agent dsh` for dsh Routes, and only change flags or profiles.
- The source citations are for tag `v1.4.255`. Orca releases often (`v1.4.259` already exists). The plugin hooks are marked "since 1.4.248".
