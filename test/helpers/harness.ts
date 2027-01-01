import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';

import pty from 'node-pty';

import { ALLOCATE_RUNAWAY } from './memory.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const CLI_PATH = join(REPO_ROOT, 'dist', 'cli.js');
export const WRAPPER_PATH = join(REPO_ROOT, 'dist', 'wrapper-claude.js');
export const WRAPPER_DSH_PATH = join(REPO_ROOT, 'dist', 'wrapper-dsh.js');

const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

export interface StubCall {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The stub's `/proc/self/cgroup`, or null where there is none. */
  cgroup: string | null;
}

export interface ProcessResult {
  code: number | null;
  signal: number | string | null;
  output: string;
}

export interface TestEnv {
  root: string;
  home: string;
  bin: string;
  realBin: string;
  cphHome: string;
  pendingDir: string;
  worktree: string;
  claudeConfig: string;
  dshHome: string;
  fixtures: string;
  profileDir: string;
  mainSha: string;
  env(): NodeJS.ProcessEnv;
  runWrapper(options?: RunOptions): Promise<ProcessResult>;
  startWrapper(options?: RunOptions): PtySession;
  runCli(args: string[], options?: RunOptions): Promise<ProcessResult>;
  /** Runs `cph start` for issue 42 (by default) through the real CLI and stub Orca. */
  planLaunch(options?: PlanOptions): Promise<void>;
  /** The pending-launch records currently waiting in the store. */
  readPendingLaunches(): Array<Record<string, unknown>>;
  logs(name: string): StubCall[];
  /** How many times the stub \`gh\` was asked about an issue. */
  issueCalls(): number;
  events(): Array<Record<string, unknown>>;
  /** Appends a raw line to the event log, as an earlier `cph` run would have. */
  appendEvent(event: Record<string, unknown>): void;
  /** Appends a sample to `quota.jsonl`, as `cph statusline` would have. */
  appendQuotaSample(sample: QuotaSampleFixture): void;
  readBlob(hash: string): string;
  setWorktree(patch: Record<string, unknown>): void;
  /** Puts a \`systemd-run\` on PATH that fails, as on a machine with no user bus. */
  breakSystemdRun(): void;
  setIssue(patch: Record<string, unknown>): void;
  /** What the stub \`orca-ide repo list --json\` returns as \`result.repos\`. */
  setRepos(repos: Array<Record<string, unknown>>): void;
  /** What the stub \`orca-ide worktree list --json\` returns as \`result.worktrees\`; \`worktree rm\` drops the row it removes. */
  setWorktrees(worktrees: Array<Record<string, unknown>>): void;
  /** What the stub \`gh issue list\` returns. An issue's \`subIssues\` (numbers, in order) is what \`gh api graphql\` gives as its sub-issue order. */
  setIssues(issues: Array<Record<string, unknown>>): void;
  /** What the stub \`gh api graphql\` returns for the closed issues a board read asks about; \`state\` defaults to CLOSED. */
  setClosedIssues(issues: Array<Record<string, unknown>>): void;
  /** What the stub \`gh pr list\` and \`gh pr view\` return. */
  setPrs(prs: Array<Record<string, unknown>>): void;
  /**
   * What the stub \`gh api graphql\` PR readiness read answers, as GraphQL's PR nodes keyed by
   * \`owner/repo#number\`; a PR left out is one GitHub doesn't find. \`'fails'\` makes the read exit non-zero.
   */
  setPrFacts(prs: Record<string, Record<string, unknown>> | 'fails'): void;
  /** What the stub \`gh api graphql\` search for Outside PRs answers: its PR nodes, with \`me\` as the viewer. */
  setOutsidePrs(nodes: Array<Record<string, unknown>>): void;
  /** Makes the stub `gh` fail every call but the `rateLimit` read with this message, or work again with null. */
  setGhRateLimited(message: string | null): void;
  /** What the stub `gh`'s `rateLimit` query answers; `'fails'` makes it exit non-zero. */
  setRateLimit(budget: { limit: number; remaining: number; resetAt: string } | 'fails'): void;
  /** The state cph keeps of its own `gh` calls, or null before it has written any. */
  githubState(): Record<string, unknown> | null;
  /** Every call the stub `gh` was asked, the `rateLimit` reads left out. */
  ghCalls(): StubCall[];
  /** What the stub \`claude -p\` answers: the first response whose \`match\` is in the prompt (or has none). */
  setClaudePrint(responses: ClaudePrintResponse[]): void;
  /** Every \`claude -p\` call, with the prompt it was given on stdin. */
  claudePrintCalls(): Array<{ argv: string[]; cwd: string; stdin: string }>;
  /** Starts \`cph ui\` on a free port and resolves once it is listening. */
  startUi(options?: RunOptions): Promise<UiServer>;
  /**
   * A git checkout of cph holding a copy of this one's \`dist/\`, on branch \`main\`, for a
   * \`cph ui\` that watches its own checkout. The stub \`pnpm\` builds nothing.
   */
  createCphCheckout(): CphCheckout;
  /** Makes the stub \`pnpm\` fail with this message, or succeed again with null. */
  failPnpm(message: string | null): void;
  /** Holds the stub \`pnpm build\` until this file exists, or stops holding with null. */
  holdPnpmBuild(release: string | null): void;
  cleanup(): void;
}

/** A quota sample as a test writes it: each window is `[usedPct, resetsAt]`. */
export interface QuotaSampleFixture {
  at: string;
  session?: string;
  /** The session's notional cost so far; left out, as samples from before it was recorded are. */
  cost?: number;
  fiveHour?: [number, string] | null;
  sevenDay?: [number, string] | null;
}

/** One canned \`claude -p\` answer: its JSON stdout, or a failure exit. */
export interface ClaudePrintResponse {
  match?: string;
  output?: Record<string, unknown>;
  exit?: number;
  stderr?: string;
  /** Answer only once this file exists, so a test can watch a call in progress. */
  holdUntil?: string;
}

export interface UiServer {
  /** The page's URL as \`cph ui\` printed it, ending in \`/\`. */
  url: string;
  output(): string;
  getJson(path: string): Promise<{ status: number; body: unknown }>;
  postJson(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
  /** Sends `cph ui` a signal (SIGTERM unless named) and resolves once it has exited. */
  stop(signal?: NodeJS.Signals): Promise<void>;
}

export interface CphCheckout {
  root: string;
  /** Its \`dist/cli.js\`, to run as \`cph\`. */
  cli: string;
  /** Commits a change to \`file\` (\`pnpm-lock.yaml\` changes the lockfile) and returns the new HEAD. */
  commit(file?: string): string;
  /** Runs git in the checkout and returns its trimmed output. */
  git(args: string[]): string;
}

export interface PlanOptions {
  issue?: number;
  /** Extra `cph start` flags. */
  args?: string[];
  env?: Record<string, string | undefined>;
}

export interface RunOptions {
  args?: string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
  tty?: boolean;
  /** Which Orca command override entry point to run. Defaults to `cph-claude`. */
  wrapper?: 'claude' | 'dsh';
  wrapperInstalledAsClaude?: boolean;
  wrapperInstalledAsDsh?: boolean;
  /** The \`cph\` CLI to run, when not this checkout's \`dist/cli.js\`. */
  cli?: string;
  /** Text written to the process's stdin, as `runCli` pipes it (Claude Code's status-line JSON). */
  input?: string;
  /** Keys typed at the end menu by `runWrapper`, one per question. Defaults to Enter, which is done. */
  endMenuKeys?: string[];
}

/** A wrapper running in a pseudo-terminal that the test drives key by key. */
export interface PtySession {
  pid: number;
  output(): string;
  /** Resolves once the output written since the last `waitFor` matches. */
  waitFor(pattern: RegExp): Promise<void>;
  type(keys: string): void;
  signal(name: NodeJS.Signals): void;
  exited: Promise<ProcessResult>;
}

/** One launch of a stub Harness, as `stubRuns` lists them. */
export interface StubRun {
  /** Its exit code; 0 by default. */
  exit?: number;
  /** False leaves no conversation behind. */
  saves?: boolean;
  /** What the agent said last. */
  says?: string;
  /** The human typed `/clear`, which started this new conversation. */
  clearsTo?: string;
  /** Run in the worktree before it exits. */
  shell?: string;
  /** Hold until this file exists. */
  waitFor?: string;
}

/** The env that makes the stub Harnesses act these launches out, the last one repeating. */
export function stubRuns(...runs: StubRun[]): { STUB_RUNS: string } {
  return { STUB_RUNS: JSON.stringify(runs) };
}

/** The questions the end menu asks, in order: the end reason, then (on abandon) Blame. */
export const END_MENU_PROMPTS = [/\[Enter\] done/, /Blame\?/];

/** A fresh git repo with no commits (an unborn `main`), for a Project with no base to cut a worktree from. */
export function unbornRepo(env: TestEnv): string {
  const path = join(env.root, 'unborn');
  mkdirSync(path);
  execFileSync(REAL_GIT, ['init', '-b', 'main'], { cwd: path, stdio: 'ignore' });
  return path;
}

/** Points Orca's only Project, acme/widgets, at `path` as its main worktree; null when Orca names none. */
export function setWidgetsProject(env: TestEnv, path: string | null, id = 'repo-1'): void {
  env.setRepos([
    { id, displayName: 'widgets', path, kind: 'git', gitRemoteIdentity: { canonicalKey: 'github.com/acme/widgets' } },
  ]);
}

/** The argv of every `gh issue edit` the stub was asked, as a launch writing score labels back. */
export function labelEdits(env: TestEnv): string[][] {
  return env
    .logs('gh')
    .filter((call) => call.argv[0] === 'issue' && call.argv[1] === 'edit')
    .map((call) => call.argv);
}

export function createTestEnv(): TestEnv {
  if (!existsSync(WRAPPER_PATH) || !existsSync(WRAPPER_DSH_PATH) || !existsSync(CLI_PATH)) {
    throw new Error('dist is missing; run `pnpm build` before the CLI tests');
  }

  const root = mkdtempSync(join(tmpdir(), 'cph-test-'));
  const servers: StartedUi[] = [];
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const realBin = join(root, 'real-bin');
  const cphHome = join(root, 'store');
  const pendingDir = join(cphHome, 'pending');
  const worktree = join(root, 'worktree');
  const claudeConfig = join(root, 'claude-config');
  const dshHome = join(root, 'dsh-home');
  const fixtures = join(root, 'fixtures');
  const logs = join(root, 'logs');
  const profileDir = join(root, 'profiles', 'work');

  for (const directory of [home, bin, realBin, cphHome, worktree, claudeConfig, dshHome, fixtures, logs]) {
    mkdirSync(directory, { recursive: true });
  }

  writeExecutable(bin, 'orca-ide');
  writeExecutable(bin, 'gh');
  writeExecutable(bin, 'git');
  writeExecutable(realBin, 'claude');
  writeExecutable(realBin, 'dsh-tui');
  writeExecutable(bin, 'browser');
  writeExecutable(bin, 'systemctl');
  writeExecutable(bin, 'pnpm');

  /** Writes a stub's fixture file, or removes it with null. */
  function setFixture(name: string, content: string | null): void {
    const path = join(fixtures, name);
    if (content === null) {
      rmSync(path, { force: true });
    } else {
      writeFileSync(path, content);
    }
  }

  function execGit(args: string[], cwd: string): string {
    return execFileSync(REAL_GIT, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  function writeWorktreeFixture(): void {
    writeFileSync(
      join(fixtures, 'worktree.json'),
      JSON.stringify({
        ok: true,
        result: {
          worktree: {
            id: 'wt-test',
            projectId: 'github:acme/widgets',
            path: worktree,
            branch: 'refs/heads/issue-42',
            baseRef: 'refs/heads/main',
            linkedIssue: 42,
          },
        },
      }),
    );
  }

  writeWorktreeFixture();

  writeFileSync(join(fixtures, 'version.txt'), '2.1.328 (Claude Code)\n');
  writeFileSync(join(fixtures, 'dsh-version.txt'), '@deepseek-harness-tui/dsh-tui 0.20.1 (launcher)\n');
  writeFileSync(
    join(fixtures, 'issue.json'),
    JSON.stringify({
      number: 42,
      title: 'Build the widget',
      body: 'Build the widget.\n',
      updatedAt: '2026-11-22T09:00:00Z',
      labels: [{ name: 'size:m' }, { name: 'verifiable:yes' }],
    }),
  );
  writeFileSync(join(fixtures, 'repo.json'), JSON.stringify({ nameWithOwner: 'acme/widgets' }));
  writeFileSync(join(fixtures, 'repos.json'), JSON.stringify({ ok: true, result: { repos: [] } }));
  writeFileSync(join(fixtures, 'issues.json'), JSON.stringify([]));
  writeFileSync(join(fixtures, 'worktrees.json'), JSON.stringify({ ok: true, result: { worktrees: [] } }));
  writeFileSync(join(fixtures, 'closed-issues.json'), JSON.stringify([]));
  writeFileSync(join(fixtures, 'prs.json'), JSON.stringify([]));
  writeFileSync(join(fixtures, 'outside-prs.json'), JSON.stringify([]));
  writeFileSync(join(fixtures, 'pr-facts.json'), JSON.stringify({}));
  writeFileSync(join(fixtures, 'claude-print.json'), JSON.stringify([]));

  execGit(['init', '-b', 'main'], worktree);
  execGit(['config', 'user.email', 'cph@example.test'], worktree);
  execGit(['config', 'user.name', 'cph tests'], worktree);
  writeFileSync(join(worktree, 'README.md'), 'base\n');
  execGit(['add', 'README.md'], worktree);
  execGit(['commit', '-m', 'base'], worktree);
  const mainSha = execGit(['rev-parse', 'HEAD'], worktree).trim();
  execGit(['checkout', '-b', 'issue-42'], worktree);
  writeFileSync(join(worktree, 'widget.txt'), 'widget\n');
  execGit(['add', 'widget.txt'], worktree);
  execGit(['commit', '-m', 'work'], worktree);

  function baseEnv(): NodeJS.ProcessEnv {
    const result: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(ORCA_|CLAUDE_|CPH_|XDG_DATA_HOME$|DSH_HOME$)/.test(key)) {
        continue;
      }
      result[key] = value;
    }
    result['HOME'] = home;
    result['PATH'] = [bin, realBin, process.env['PATH'] ?? ''].join(delimiter);
    result['TERM'] = 'xterm-256color';
    result['STUB_LOG_DIR'] = logs;
    result['STUB_FIXTURES_DIR'] = fixtures;
    result['REAL_GIT'] = REAL_GIT;
    result['CPH_HOME'] = cphHome;
    result['CLAUDE_CONFIG_DIR'] = claudeConfig;
    result['DSH_HOME'] = dshHome;
    result['ORCA_WORKTREE_ID'] = 'wt-test';
    result['ORCA_TERMINAL_HANDLE'] = 'term-test';
    result['ORCA_CLI_COMMAND'] = 'orca-ide';
    // Launches run bare unless a test turns the memory cap on.
    result['CPH_AGENT_MEMORY_MAX'] = 'off';
    // Reads of GitHub are not reused unless a test is about that.
    result['CPH_GITHUB_CACHE_MS'] = '0';
    return result;
  }

  function environment(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const result = baseEnv();
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete result[key];
      } else {
        result[key] = value;
      }
    }
    return result;
  }

  async function runWrapper(options: RunOptions = {}): Promise<ProcessResult> {
    const env = environment(options.env);
    const cwd = options.cwd ?? worktree;
    const args = options.args ?? [];
    const script = options.wrapper === 'dsh' ? WRAPPER_DSH_PATH : WRAPPER_PATH;

    if (options.wrapperInstalledAsClaude === true) {
      symlinkSync(WRAPPER_PATH, join(bin, 'claude'));
    }
    if (options.wrapperInstalledAsDsh === true) {
      symlinkSync(WRAPPER_DSH_PATH, join(bin, 'dsh-tui'));
    }

    if (options.tty === false) {
      return runWithPipes(script, args, cwd, env);
    }

    // Routed launches end at the end menu; answer it so the run can finish.
    const session = startPty(script, args, cwd, env);
    const keys = options.endMenuKeys ?? ['\r'];
    void (async () => {
      for (const [index, key] of keys.entries()) {
        await session.waitFor(END_MENU_PROMPTS[index] ?? /$^/);
        session.type(key);
      }
    })().catch(() => {});
    return session.exited;
  }

  function startWrapper(options: RunOptions = {}): PtySession {
    const script = options.wrapper === 'dsh' ? WRAPPER_DSH_PATH : WRAPPER_PATH;
    return startPty(script, options.args ?? [], options.cwd ?? worktree, environment(options.env));
  }

  async function runCli(args: string[], options: RunOptions = {}): Promise<ProcessResult> {
    return runWithPipes(CLI_PATH, args, options.cwd ?? worktree, environment(options.env), options.input);
  }

  async function planLaunch(options: PlanOptions = {}): Promise<void> {
    const args = [
      'start',
      String(options.issue ?? 42),
      ...(options.args ?? []),
    ];
    const result = await runCli(args, { env: options.env });
    if (result.code !== 0) {
      throw new Error(`cph start failed: ${result.output}`);
    }
  }

  function readLog(name: string): StubCall[] {
    const path = join(logs, `${name}.jsonl`);
    if (!existsSync(path)) {
      return [];
    }
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as StubCall);
  }

  function readPendingLaunches(): Array<Record<string, unknown>> {
    if (!existsSync(pendingDir)) {
      return [];
    }
    return readdirSync(pendingDir)
      .filter((file) => file.endsWith('.json'))
      .map((file) => JSON.parse(readFileSync(join(pendingDir, file), 'utf8')) as Record<string, unknown>);
  }

  return {
    root,
    home,
    bin,
    realBin,
    cphHome,
    pendingDir,
    worktree,
    claudeConfig,
    dshHome,
    fixtures,
    profileDir,
    mainSha,
    env: baseEnv,
    runWrapper,
    startWrapper,
    runCli,
    planLaunch,
    readPendingLaunches,
    logs: readLog,
    issueCalls(): number {
      return readLog('gh').filter((call) => call.argv[0] === 'issue').length;
    },
    events(): Array<Record<string, unknown>> {
      const path = join(cphHome, 'events.jsonl');
      if (!existsSync(path)) {
        return [];
      }
      return readFileSync(path, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    appendEvent(event: Record<string, unknown>): void {
      appendFileSync(join(cphHome, 'events.jsonl'), `${JSON.stringify(event)}\n`);
    },
    appendQuotaSample(sample: QuotaSampleFixture): void {
      mkdirSync(cphHome, { recursive: true });
      const window = (reading: [number, string] | null): Record<string, unknown> | null =>
        reading === null ? null : { usedPct: reading[0], resetsAt: reading[1] };
      appendFileSync(
        join(cphHome, 'quota.jsonl'),
        `${JSON.stringify({
          timestamp: sample.at,
          sessionId: sample.session ?? 'sess-other',
          sessionCostUSD: sample.cost,
          fiveHour: window(sample.fiveHour ?? null),
          sevenDay: window(sample.sevenDay ?? null),
        })}\n`,
      );
    },
    readBlob(hash: string): string {
      return zstdDecompressSync(readFileSync(join(cphHome, 'blobs', `${hash}.zst`))).toString('utf8');
    },
    breakSystemdRun(): void {
      writeExecutable(bin, 'systemd-run');
    },
    setWorktree(patch: Record<string, unknown>): void {
      const path = join(fixtures, 'worktree.json');
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
        result: { worktree: Record<string, unknown> };
      };
      Object.assign(parsed.result.worktree, patch);
      writeFileSync(path, JSON.stringify(parsed));
    },
    setIssue(patch: Record<string, unknown>): void {
      const path = join(fixtures, 'issue.json');
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      Object.assign(parsed, patch);
      writeFileSync(path, JSON.stringify(parsed));
    },
    setRepos(repos: Array<Record<string, unknown>>): void {
      writeFileSync(join(fixtures, 'repos.json'), JSON.stringify({ ok: true, result: { repos } }));
    },
    setWorktrees(worktrees: Array<Record<string, unknown>>): void {
      writeFileSync(join(fixtures, 'worktrees.json'), JSON.stringify({ ok: true, result: { worktrees } }));
    },
    setIssues(issues: Array<Record<string, unknown>>): void {
      writeFileSync(join(fixtures, 'issues.json'), JSON.stringify(issues));
    },
    setClosedIssues(issues: Array<Record<string, unknown>>): void {
      writeFileSync(join(fixtures, 'closed-issues.json'), JSON.stringify(issues));
    },
    setPrs(prs: Array<Record<string, unknown>>): void {
      writeFileSync(join(fixtures, 'prs.json'), JSON.stringify(prs));
    },
    setPrFacts(prs: Record<string, Record<string, unknown>> | 'fails'): void {
      writeFileSync(join(fixtures, 'pr-facts.json'), JSON.stringify(prs));
    },
    setOutsidePrs(nodes: Array<Record<string, unknown>>): void {
      writeFileSync(join(fixtures, 'outside-prs.json'), JSON.stringify(nodes));
    },
    setGhRateLimited(message: string | null): void {
      setFixture('rate-limited.txt', message);
    },
    setRateLimit(budget: { limit: number; remaining: number; resetAt: string } | 'fails'): void {
      setFixture('rate-limit.json', JSON.stringify(budget));
    },
    githubState(): Record<string, unknown> | null {
      const path = join(cphHome, 'github.json');
      return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>) : null;
    },
    ghCalls(): StubCall[] {
      return readLog('gh').filter((call) => !call.argv.some((arg) => arg.startsWith('query=') && arg.includes('rateLimit {')));
    },
    setClaudePrint(responses: ClaudePrintResponse[]): void {
      writeFileSync(join(fixtures, 'claude-print.json'), JSON.stringify(responses));
    },
    claudePrintCalls() {
      const path = join(logs, 'claude-print.jsonl');
      if (!existsSync(path)) {
        return [];
      }
      return readFileSync(path, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as { argv: string[]; cwd: string; stdin: string });
    },
    startUi(options: RunOptions = {}): Promise<UiServer> {
      const server = startUiServer(
        options.cli ?? CLI_PATH,
        ['ui', '--port', '0', ...(options.args ?? [])],
        options.cwd ?? worktree,
        environment({ BROWSER: 'browser', ...options.env }),
      );
      servers.push(server);
      return server.ready;
    },
    createCphCheckout(): CphCheckout {
      const checkout = mkdtempSync(join(root, 'cph-checkout-'));
      cpSync(join(REPO_ROOT, 'dist'), join(checkout, 'dist'), { recursive: true });
      cpSync(join(REPO_ROOT, 'config'), join(checkout, 'config'), { recursive: true });
      cpSync(join(REPO_ROOT, 'package.json'), join(checkout, 'package.json'));
      writeFileSync(join(checkout, '.gitignore'), 'dist/\n');
      writeFileSync(join(checkout, 'pnpm-lock.yaml'), 'lockfileVersion: 1\n');
      writeFileSync(join(checkout, 'notes.txt'), '0\n');
      execGit(['init', '-b', 'main'], checkout);
      execGit(['config', 'user.email', 'cph@example.test'], checkout);
      execGit(['config', 'user.name', 'cph tests'], checkout);
      execGit(['add', '.'], checkout);
      execGit(['commit', '-m', 'base'], checkout);
      let edits = 0;
      return {
        root: checkout,
        cli: join(checkout, 'dist', 'cli.js'),
        commit(file = 'notes.txt'): string {
          edits += 1;
          appendFileSync(join(checkout, file), `${String(edits)}\n`);
          execGit(['commit', '-am', `edit ${String(edits)}`], checkout);
          return execGit(['rev-parse', 'HEAD'], checkout).trim();
        },
        git: (args) => execGit(args, checkout).trim(),
      };
    },
    failPnpm(message: string | null): void {
      setFixture('pnpm-fail.txt', message);
    },
    holdPnpmBuild(release: string | null): void {
      setFixture('pnpm-hold.txt', release);
    },
    cleanup(): void {
      for (const server of servers) {
        server.kill();
      }
      // kill() doesn't wait: a server still shutting down can write under root mid-removal
      // (ENOTEMPTY), so let rmSync retry until it has gone.
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

/**
 * Appends 7d samples that fit half a Quota point per notional dollar: 2 points over $4, in the
 * window instance that resets three days from now.
 */
export function appendHalfPointPerDollarSamples(env: TestEnv): void {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const resetsAt = new Date(now + 3 * day).toISOString();
  const readings: Array<[usedPct: number, cost: number]> = [[20, 0], [21, 1], [22, 3], [23, 5]];
  readings.forEach(([usedPct, cost], index) => {
    env.appendQuotaSample({
      at: new Date(now - 3.9 * day + index * 60_000).toISOString(),
      cost,
      sevenDay: [usedPct, resetsAt],
    });
  });
}

interface StartedUi {
  ready: Promise<UiServer>;
  kill(): void;
}

function startUiServer(cli: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): StartedUi {
  const child = spawn(process.execPath, [cli, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));

  const ready = new Promise<UiServer>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`cph ui did not start; output so far:\n${output}`));
    }, 10_000);
    const onData = (data: Buffer): void => {
      output += data.toString();
      const match = /(http:\/\/[^\s]+\/)/.exec(output);
      if (match) {
        clearTimeout(timer);
        const url = match[1]!;
        resolve({
          url,
          output: () => output,
          async getJson(path: string) {
            return readJsonResponse(await fetch(new URL(path, url)));
          },
          async postJson(path: string, body: unknown) {
            return readJsonResponse(
              await fetch(new URL(path, url), {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
              }),
            );
          },
          async stop(signal: NodeJS.Signals = 'SIGTERM') {
            child.kill(signal);
            await exited;
          },
        });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('close', (code) => {
      clearTimeout(timer);
      reject(new Error(`cph ui exited (${String(code)}) before listening:\n${output}`));
    });
  });

  return { ready, kill: () => child.kill() };
}

async function readJsonResponse(response: Response): Promise<{ status: number; body: unknown }> {
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Leave non-JSON bodies as text so a failing test shows them.
  }
  return { status: response.status, body };
}

function writeExecutable(directory: string, name: string): void {
  const path = join(directory, name);
  writeFileSync(path, STUB_SOURCE);
  chmodSync(path, 0o755);
}

function startPty(
  script: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): PtySession {
  const child = pty.spawn(process.execPath, [script, ...args], {
    name: 'xterm-color',
    cols: 120,
    rows: 30,
    cwd,
    env: stringEnv(env),
  });

  let output = '';
  let cursor = 0;
  const waiters: Array<{ pattern: RegExp; resolve: () => void }> = [];

  const check = (): void => {
    const waiter = waiters[0];
    if (waiter === undefined) {
      return;
    }
    const match = waiter.pattern.exec(output.slice(cursor));
    if (match) {
      cursor += match.index + match[0].length;
      waiters.shift();
      waiter.resolve();
      check();
    }
  };

  child.onData((data) => {
    output += data;
    check();
  });

  const exited = new Promise<ProcessResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`PTY run timed out; output so far:\n${output}`));
    }, 20_000);

    child.onExit(({ exitCode, signal }) => {
      clearTimeout(timer);
      resolve({ code: exitCode, signal: signal ?? null, output });
    });
  });

  return {
    pid: child.pid,
    output: () => output,
    waitFor(pattern: RegExp): Promise<void> {
      return new Promise((resolve, reject) => {
        waiters.push({ pattern, resolve });
        check();
        void exited.then(
          () => {
            if (waiters.some((waiter) => waiter.resolve === resolve)) {
              reject(new Error(`exited before ${String(pattern)}; output:\n${output}`));
            }
          },
          reject,
        );
      });
    },
    type(keys: string): void {
      child.write(keys);
    },
    signal(name: NodeJS.Signals): void {
      process.kill(child.pid, name);
    },
    exited,
  };
}

async function runWithPipes(
  script: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  input?: string,
): Promise<ProcessResult> {
  const child = spawn(process.execPath, [script, ...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout.on('data', (data: Buffer) => {
    output += data.toString();
  });
  child.stderr.on('data', (data: Buffer) => {
    output += data.toString();
  });
  child.stdin.end(input);

  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      resolve({ code, signal, output });
    });
  });
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

const STUB_SOURCE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const logDir = process.env.STUB_LOG_DIR;
fs.mkdirSync(logDir, { recursive: true });
fs.appendFileSync(
  path.join(logDir, name + '.jsonl'),
  JSON.stringify({ argv: args, cwd: process.cwd(), env: process.env, cgroup: readCgroup() }) + '\\n',
);

function readCgroup() {
  try {
    return fs.readFileSync('/proc/self/cgroup', 'utf8').trim();
  } catch {
    return null;
  }
}

const fixtures = process.env.STUB_FIXTURES_DIR;
const read = (file) => fs.readFileSync(path.join(fixtures, file), 'utf8');
const fail = (message) => {
  process.stderr.write(message + '\\n');
  process.exit(1);
};

/**
 * With STUB_RUNS, a JSON list with one entry per launch of this Harness (the last repeats), acts one
 * out: saves the conversation it was launched on, then does what the entry says and exits.
 */
function playRun() {
  if (!process.env.STUB_RUNS) return;
  const counter = path.join(logDir, name + '.runs');
  const index = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
  fs.writeFileSync(counter, String(index + 1));
  const runs = JSON.parse(process.env.STUB_RUNS);
  const run = runs[Math.min(index, runs.length - 1)];
  const flag = (wanted) => {
    const at = args.findIndex((arg) => arg === wanted || arg.startsWith(wanted + '='));
    return at === -1 ? null : args[at].includes('=') ? args[at].slice(wanted.length + 1) : args[at + 1];
  };
  const id = flag('--resume') || flag('--session-id') || 'dsh-first';
  if (run.saves !== false) save(id, run.says || 'working', null);
  if (run.clearsTo) save(run.clearsTo, 'working after the clear', id);
  if (run.shell) childProcess.execFileSync('sh', ['-c', run.shell], { stdio: 'ignore' });
  if (run.waitFor) {
    process.stdout.write('stub run ' + index + ' waiting\\n');
    while (!fs.existsSync(run.waitFor)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  process.exit(run.exit || 0);
}

/** Appends a human and an assistant message to a conversation, as this Harness logs them. */
function save(id, says, after) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
  const now = new Date();
  const dash = args.indexOf('--');
  let sent = dash === -1 ? null : args[dash + 1];
  if (name === 'claude') {
    const resumed = args.indexOf('--resume');
    const prefill = args.indexOf('--prefill');
    sent = resumed !== -1 && args[resumed + 2] && !args[resumed + 2].startsWith('--') ? args[resumed + 2] : prefill !== -1 ? args[prefill + 1] : null;
    const folder = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(folder, { recursive: true });
    const rows = [
      ...(after === null ? [] : [{ type: 'derived-from', v: 1, sessionId: id, sessions: [{ type: 'claude_code_session', id: after, via: 'clear' }] }]),
      ...(sent === null ? [] : [{ type: 'user', timestamp: now.toISOString(), sessionId: id, origin: { kind: 'human' }, message: { role: 'user', content: sent } }]),
      {
        type: 'assistant', timestamp: new Date(now.getTime() + 1).toISOString(), sessionId: id, effort: 'high',
        message: {
          id: 'msg_' + process.pid + id, model: 'claude-haiku-5-5', role: 'assistant', content: [{ type: 'text', text: says }],
          usage: { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      },
    ];
    fs.appendFileSync(path.join(folder, id + '.jsonl'), rows.map((row) => JSON.stringify(row) + '\\n').join(''));
    return;
  }
  const folder = path.join(process.env.DSH_HOME, 'sessions', '--stub--', id);
  const file = path.join(folder, 'session.v4.jsonl');
  fs.mkdirSync(folder, { recursive: true });
  const seq = fs.existsSync(file) ? 100 * fs.readFileSync(file, 'utf8').split('\\n').length : 0;
  const rows = [
    ...(seq === 0 ? [{ type: 'session', version: 4, id, cwd: process.cwd(), createdAt: now.getTime() }] : []),
    ...(sent === null ? [] : [{ type: 'user/message', seq: seq + 1, time: now.getTime(), data: { content: [{ type: 'text', text: sent }], source: { kind: 'user' } } }]),
    {
      type: 'assistant/message', seq: seq + 2, time: now.getTime() + 1,
      data: { message: { id: 'msg-' + process.pid, content: [{ type: 'text', text: says }] }, usage: { inputTokens: 0, outputTokens: 10 } },
    },
  ];
  fs.appendFileSync(file, rows.map((row) => JSON.stringify(row) + '\\n').join(''));
}

if (name === 'claude') {
  if (args.includes('--version')) {
    process.stdout.write(read('version.txt'));
    process.exit(0);
  }
  if (args.includes('-p')) {
    // Print mode, as the grader runs it: answer from the canned responses by what the prompt says.
    const stdin = fs.readFileSync(0, 'utf8');
    fs.appendFileSync(
      path.join(logDir, 'claude-print.jsonl'),
      JSON.stringify({ argv: args, cwd: process.cwd(), stdin }) + '\\n',
    );
    const responses = JSON.parse(read('claude-print.json'));
    const response = responses.find((entry) => entry.match === undefined || stdin.includes(entry.match));
    if (!response) fail('claude stub: no canned -p response');
    while (response.holdUntil && !fs.existsSync(response.holdUntil)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    if (response.exit) fail(response.stderr || 'claude stub: -p failed');
    process.stdout.write(JSON.stringify(response.output));
    process.exit(0);
  }
  playRun();
  if (process.env.STUB_CLAUDE_ALLOCATE) {
    // A runaway Harness: allocate Buffers until something kills it.
    ${ALLOCATE_RUNAWAY}
  }
  if (process.env.STUB_CLAUDE_RUNAWAY_CHILD) {
    // A Harness that starts a runaway test process: the child dies over the cap and the Harness carries on.
    const child = childProcess.spawn(process.execPath, ['-e', ${JSON.stringify(ALLOCATE_RUNAWAY)}], { stdio: 'ignore' });
    child.on('exit', (code, signal) => {
      if (signal !== 'SIGKILL') {
        process.stderr.write('claude stub: runaway child exited ' + String(signal ?? code) + '\\n');
        process.exit(1);
      }
      // Linger, so a scope that stops on the OOM kill has time to take this process with it.
      setTimeout(() => process.exit(0), 1000);
    });
    return;
  }
  if (process.env.STUB_CLAUDE_UNTIL_FILE) {
    // Stay running until the test creates the file, like a Harness the human later quits.
    process.stdout.write('claude stub running\\n');
    setInterval(() => {
      if (fs.existsSync(process.env.STUB_CLAUDE_UNTIL_FILE)) process.exit(0);
    }, 25);
    return;
  }
  if (process.env.STUB_CLAUDE_HANG) {
    // Stay running like an interactive Harness until a signal ends it.
    process.stdout.write('claude stub running\\n');
    setInterval(() => {}, 1000);
    process.on('SIGHUP', () => {
      fs.appendFileSync(path.join(logDir, 'claude-signals.jsonl'), JSON.stringify({ signal: 'SIGHUP' }) + '\\n');
      process.exit(129);
    });
    return;
  }
  process.exit(Number(process.env.STUB_CLAUDE_EXIT || 0));
} else if (name === 'systemd-run') {
  // As on a machine with no user bus: the probe fails, and nothing may launch through it.
  fail('Failed to connect to user scope bus via local transport');
} else if (name === 'systemctl') {
  // The wrapper caps cph.slice through systemctl; the stub keeps the tests off the real slice.
  process.exit(0);
} else if (name === 'dsh-tui') {
  if (args.includes('--version')) {
    process.stdout.write(read('dsh-version.txt'));
    process.exit(0);
  }
  if (process.env.STUB_DSH_REQUIRE_PREFS) {
    // Fail the launch unless both saved preferences were already there at boot.
    const prefs = path.join(process.env.HOME || '', '.dsh-tui');
    for (const file of ['model.json', 'effort.json']) {
      if (!fs.existsSync(path.join(prefs, file))) {
        process.stderr.write('dsh-tui stub: missing ' + file + ' at boot\\n');
        process.exit(42);
      }
    }
  }
  playRun();
  process.exit(Number(process.env.STUB_DSH_EXIT || 0));
} else if (name === 'gh') {
  const askedFor = args.find((arg) => arg.startsWith('query=')) || '';
  if (args[0] === 'api' && args[1] === 'graphql' && askedFor.includes('rateLimit {')) {
    // GitHub's own budget, which a rate limit never stops from being read.
    const budget = fs.existsSync(path.join(fixtures, 'rate-limit.json'))
      ? JSON.parse(read('rate-limit.json'))
      : { limit: 5000, remaining: 4321, resetAt: new Date(Date.now() + 3600000).toISOString() };
    if (budget === 'fails') fail('HTTP 502: Bad Gateway');
    process.stdout.write(JSON.stringify({ data: { rateLimit: budget } }));
    process.exit(0);
  }
  if (fs.existsSync(path.join(fixtures, 'rate-limited.txt'))) fail(read('rate-limited.txt').trim());
  if (args[0] === 'pr' && args[1] === 'list') {
    process.stdout.write(read('prs.json'));
    process.exit(0);
  }
  if (args[0] === 'pr' && args[1] === 'view') {
    const prs = JSON.parse(read('prs.json'));
    const number = Number(args[2]);
    // A branch name (not a number) finds the branch's PR, which the stub holds as the only one.
    const pr = Number.isNaN(number) ? prs[0] : prs.find((entry) => entry.number === number);
    if (!pr) fail('no pull requests found for branch');
    process.stdout.write(JSON.stringify(pr));
    process.exit(0);
  }
  if (args[0] === 'api' && args[1] === 'graphql' && askedFor.includes('mergeStateStatus')) {
    const known = JSON.parse(read('pr-facts.json'));
    if (known === 'fails') fail('HTTP 502: Bad Gateway');
    const data = {};
    const errors = [];
    const repositories = /(\\w+): repository\\(owner: "([^"]+)", name: "([^"]+)"\\) \\{((?: \\w+: pullRequest\\(number: \\d+\\) \\{ \\.\\.\\.readiness \\})+) \\}/g;
    for (const [, alias, owner, name, selections] of askedFor.matchAll(repositories)) {
      data[alias] = {};
      for (const [, prAlias, number] of selections.matchAll(/(\\w+): pullRequest\\(number: (\\d+)\\)/g)) {
        const { refused, ...pr } = known[owner + '/' + name + '#' + number] || {};
        const found = pr.state !== undefined && !(refused && refused.length === 0);
        data[alias][prAlias] = found ? pr : null;
        if (refused) {
          if (refused.length > 0) delete pr[refused[0]];
          errors.push({ type: 'FORBIDDEN', path: [alias, prAlias, ...refused], message: 'Resource not accessible' });
        } else if (!found) {
          errors.push({ type: 'NOT_FOUND', path: [alias, prAlias], message: 'Could not resolve to a PullRequest with the number of ' + number + '.' });
        }
      }
    }
    process.stdout.write(JSON.stringify(errors.length > 0 ? { data, errors } : { data }));
    if (errors.length > 0) {
      process.stderr.write('gh: ' + errors[0].message + '\\n');
      process.exit(1);
    }
    process.exit(0);
  }
  if (args[0] === 'api' && args[1] === 'graphql' && askedFor.includes('search(type: ISSUE')) {
    const nodes = JSON.parse(read('outside-prs.json'));
    process.stdout.write(JSON.stringify({ data: { search: { issueCount: nodes.length, nodes }, viewer: { login: 'me' } } }));
    process.exit(0);
  }
  if (args[0] === 'api' && args[1] === 'graphql') {
    if (process.env.STUB_GH_GRAPHQL_FAIL) fail('graphql lookup failed');
    const flag = args.find((arg) => arg.startsWith('query='));
    const query = flag === undefined ? '' : flag.slice('query='.length);
    const closed = JSON.parse(read('closed-issues.json'));
    const asked = (field) => query.includes(field);
    const repository = {};
    const errors = [];
    // A sub-issue order read is about open containers, so it finds them among the open issues too.
    // An issue-fields read asks for state too, so open issues answer it as well, as OPEN.
    const known = asked('subIssues(') || asked('...issueFields')
      ? [...closed, ...JSON.parse(read('issues.json')).map((issue) => ({ state: 'OPEN', ...issue }))]
      : closed;
    for (const match of query.matchAll(/(\\w+): issue\\(number: (\\d+)\\)/g)) {
      const issue = known.find((entry) => entry !== null && entry.number === Number(match[2]));
      if (issue === undefined) {
        errors.push({ type: 'NOT_FOUND', path: ['repository', match[1]], message: 'Could not resolve to an Issue with the number of ' + match[2] + '.' });
      }
      repository[match[1]] =
        issue === undefined
          ? null
          : {
              number: issue.number,
              title: issue.title,
              url: issue.url,
              ...(asked('labels')
                ? { labels: { nodes: (issue.labels || []).map((label) => ({ name: typeof label === 'string' ? label : label.name })) } }
                : {}),
              ...(asked('parent') ? { parent: issue.parent === undefined ? null : issue.parent } : {}),
              ...(asked('blockedBy')
                ? { blockedBy: issue.blockedBy === undefined ? { nodes: [], totalCount: 0 } : issue.blockedBy }
                : {}),
              ...(asked('...issueFields') ? { state: issue.state || 'CLOSED' } : {}),
              ...(asked('bodyHTML')
                ? {
                    state: issue.state || 'OPEN',
                    bodyHTML: issue.bodyHTML || '',
                    comments: issue.comments || { totalCount: 0, nodes: [] },
                  }
                : {}),
              ...(asked('closedByPullRequestsReferences')
                ? { closedByPullRequestsReferences: { nodes: issue.closedByPullRequestsReferences || [] } }
                : {}),
              ...(asked('subIssues(')
                ? { subIssues: { nodes: (issue.subIssues || []).map((number) => ({ number })) } }
                : {}),
              ...(asked('subIssuesSummary')
                ? { subIssuesSummary: issue.subIssuesSummary || { total: 0, completed: 0 } }
                : {}),
            };
    }
    for (const match of query.matchAll(/(\\w+): pullRequest\\(number: (\\d+)\\)/g)) {
      const pr = JSON.parse(read('prs.json')).find((entry) => entry.number === Number(match[2]));
      if (pr === undefined) {
        errors.push({ type: 'NOT_FOUND', path: ['repository', match[1]], message: 'Could not resolve to a PullRequest with the number of ' + match[2] + '.' });
      }
      // The sweep's batched read asks for the head commit and the commits too.
      repository[match[1]] =
        pr === undefined
          ? null
          : query.includes('headRefOid')
            ? {
                number: pr.number,
                url: pr.url,
                state: pr.state || null,
                mergedAt: pr.mergedAt || null,
                mergeCommit: pr.mergeCommit || null,
                headRefOid: pr.headRefOid || null,
                commits: { nodes: (pr.commits || []).map((commit) => ({ commit })) },
              }
            : { number: pr.number, title: pr.title || null, url: pr.url, state: pr.state || null };
    }
    // As gh does: any error still prints the partial data, but exits non-zero.
    if (errors.length > 0) {
      process.stdout.write(JSON.stringify({ data: { repository }, errors }));
      process.stderr.write('gh: ' + errors[0].message + '\\n');
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ data: { repository } }));
    process.exit(0);
  }
  if (args[0] === 'issue' && args[1] === 'view') {
    process.stdout.write(read('issue.json'));
    process.exit(0);
  }
  if (args[0] === 'label' && args[1] === 'create') {
    // Like gh, refuse a label the repo already has; cph must not mind.
    if (process.env.STUB_GH_LABELS_EXIST) fail("label with name '" + args[2] + "' already exists");
    process.exit(0);
  }
  if (args[0] === '--version') {
    process.stdout.write('gh version ' + (process.env.STUB_GH_VERSION || '2.105.0') + ' (2026-11-17)\\n');
    process.exit(0);
  }
  if (args[0] === 'issue' && args[1] === 'create') {
    if (process.env.STUB_GH_CREATE_FAIL) fail(process.env.STUB_GH_CREATE_FAIL);
    const attached = args.flatMap((arg, index) => (args[index - 1] === '--attach' ? [arg] : []));
    // Read the files now: cph removes them once gh returns.
    fs.appendFileSync(
      path.join(logDir, 'gh-attached.jsonl'),
      JSON.stringify(attached.map((file) => ({ path: file, data: fs.readFileSync(file, 'base64') }))) + '\\n',
    );
    // As gh does: it stops at the first file that fails, and opens the issue only if one before it uploaded.
    const failed = attached.findIndex((file) => path.basename(file) === process.env.STUB_GH_ATTACH_FAIL);
    if (failed !== 0) {
      process.stdout.write('https://github.com/' + args[args.indexOf('--repo') + 1] + '/issues/77\\n');
    }
    if (failed !== -1) fail('could not upload ' + attached[failed] + ': Validation Failed');
    process.exit(0);
  }
  if (args[0] === 'issue' && args[1] === 'edit') {
    if (process.env.STUB_GH_EDIT_FAIL) fail("could not add label: '" + args[args.indexOf('--add-label') + 1] + "' not found");
    process.exit(0);
  }
  if (args[0] === 'issue' && args[1] === 'list') {
    process.stdout.write(read('issues.json'));
    process.exit(0);
  }
  if (args[0] === 'repo' && args[1] === 'view') {
    const repo = JSON.parse(read('repo.json'));
    if (args.includes('--jq')) {
      process.stdout.write(repo.nameWithOwner + '\\n');
    } else {
      process.stdout.write(JSON.stringify(repo));
    }
    process.exit(0);
  }
  fail('gh stub: unexpected ' + args.join(' '));
} else if (name === 'orca-ide') {
  if (args[0] === 'repo' && args[1] === 'list') {
    process.stdout.write(read('repos.json'));
    process.exit(0);
  }
  if (args[0] === 'worktree' && args[1] === 'list') {
    process.stdout.write(read('worktrees.json'));
    process.exit(0);
  }
  if (args[0] === 'worktree' && args[1] === 'rm') {
    if (process.env.STUB_ORCA_RM_FAIL) fail(process.env.STUB_ORCA_RM_FAIL);
    // As Orca does: the git worktree goes, from its main worktree, and Orca forgets the row.
    const listed = JSON.parse(read('worktrees.json'));
    const selector = args[args.indexOf('--worktree') + 1];
    const row = listed.result.worktrees.find((entry) => 'id:' + entry.id === selector);
    if (!row) fail('no worktree matches ' + selector);
    const common = childProcess
      .execFileSync(process.env.REAL_GIT, ['-C', row.path, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' })
      .trim();
    const removed = childProcess.spawnSync(
      process.env.REAL_GIT,
      ['-C', path.dirname(common), 'worktree', 'remove', ...(args.includes('--force') ? ['--force'] : []), row.path],
      { encoding: 'utf8' },
    );
    if (removed.status !== 0) fail(removed.stderr.trim());
    listed.result.worktrees = listed.result.worktrees.filter((entry) => entry !== row);
    fs.writeFileSync(path.join(fixtures, 'worktrees.json'), JSON.stringify(listed));
    process.stdout.write(JSON.stringify({ ok: true, result: { removed: true } }) + '\\n');
    process.exit(0);
  }
  if (args[0] === 'worktree' && args[1] === 'show') {
    process.stdout.write(read('worktree.json'));
    process.exit(0);
  }
  if (args[0] === 'worktree' && args[1] === 'create') {
    // Orca 1.4.255+ refuses a create without a name, before it makes anything.
    if (!args.includes('--name')) {
      process.stderr.write('Missing required --name\\n');
      process.exit(1);
    }
    if (process.env.STUB_ORCA_CREATE_FAIL) fail('worktree create failed');
    // The new worktree lands where \`worktree show\` says the test worktree is.
    const shown = JSON.parse(read('worktree.json')).result.worktree;
    process.stdout.write(JSON.stringify({ ok: true, result: { worktree: { id: 'wt-new', path: shown.path } } }) + '\\n');
    process.exit(0);
  }
  if (args[0] === 'agent' && args[1] === 'launch') {
    if (process.env.STUB_ORCA_LAUNCH_FAIL) fail('agent launch failed');
    process.stdout.write(JSON.stringify({ ok: true, result: { outcome: { kind: 'terminal' } } }) + '\\n');
    process.exit(0);
  }
  if (args[0] === 'terminal' && args[1] === 'send') {
    process.stdout.write('{}');
    process.exit(0);
  }
  fail('orca-ide stub: unexpected ' + args.join(' '));
} else if (name === 'git') {
  const result = childProcess.spawnSync(process.env.REAL_GIT, args, { stdio: 'inherit' });
  process.exit(result.status === null ? 1 : result.status);
} else if (name === 'browser') {
  process.exit(0);
} else if (name === 'pnpm') {
  const hold = path.join(fixtures, 'pnpm-hold.txt');
  if (args[0] === 'build' && fs.existsSync(hold)) {
    const release = fs.readFileSync(hold, 'utf8');
    while (!fs.existsSync(release)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  const failing = path.join(fixtures, 'pnpm-fail.txt');
  if (fs.existsSync(failing)) fail(fs.readFileSync(failing, 'utf8'));
  process.exit(0);
} else {
  fail('unknown stub ' + name);
}
`;
