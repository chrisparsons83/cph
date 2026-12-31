import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Builds Claude Code transcripts shaped like the real ones under `<config>/projects/`: one
 * JSONL file per session, with subagent sessions in `<session>/subagents/agent-*.jsonl`.
 * Fields follow Claude Code 2.1.330's records; only what the collector reads varies by test.
 */

/**
 * Claude Code's project folder name for a cwd: every non-alphanumeric character becomes `-`.
 * Deliberately a copy of the collector's rule, so the tests check it rather than import it.
 */
export function projectFolder(configDir: string, worktree: string): string {
  return join(configDir, 'projects', worktree.replace(/[^a-zA-Z0-9]/g, '-'));
}

export interface Usage {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
}

export class TranscriptBuilder {
  readonly records: Array<Record<string, unknown>> = [];
  private parent: string | null = null;

  constructor(
    readonly sessionId: string,
    private readonly cwd: string,
    readonly sidechain: { agentId: string } | null = null,
  ) {
    if (sidechain === null) {
      this.records.push(
        { type: 'mode', mode: 'normal', sessionId },
        { type: 'permission-mode', permissionMode: 'bypassPermissions', sessionId },
      );
    }
  }

  private base(type: string, at: string): Record<string, unknown> {
    const uuid = randomUUID();
    const record: Record<string, unknown> = {
      parentUuid: this.parent,
      isSidechain: this.sidechain !== null,
      ...(this.sidechain === null ? {} : { agentId: this.sidechain.agentId }),
      type,
      uuid,
      timestamp: at,
      userType: 'external',
      entrypoint: 'cli',
      cwd: this.cwd,
      sessionId: this.sessionId,
      version: '2.1.330',
      gitBranch: 'issue-42',
    };
    this.parent = uuid;
    return record;
  }

  /** Claude Code's note, in a conversation a `/clear` opened, of the one it left. */
  clearedFrom(sessionId: string): this {
    this.records.push({ type: 'derived-from', v: 1, sessionId: this.sessionId, sessions: [{ type: 'claude_code_session', id: sessionId, via: 'clear' }] });
    return this;
  }

  /** A message the human typed (or a slash command they ran) in the prompt box. */
  human(at: string, content: string): this {
    this.records.push({
      ...this.base('user', at),
      promptId: randomUUID(),
      message: { role: 'user', content },
      origin: { kind: 'human' },
      turnOrigin: 'human',
    });
    return this;
  }

  /** A skill invocation the human typed, as Claude Code records it. */
  skill(at: string, name: string, args = ''): this {
    return this.human(
      at,
      `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`,
    );
  }

  /** A local command such as `/model`, with the caveat and stdout records around it. */
  localCommand(at: string, name: string, stdout: string): this {
    this.records.push({
      ...this.base('user', at),
      message: {
        role: 'user',
        content:
          '<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user.</local-command-caveat>',
      },
      isMeta: true,
    });
    this.records.push({
      ...this.base('user', at),
      message: {
        role: 'user',
        content: `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args></command-args>`,
      },
    });
    this.records.push({
      ...this.base('system', at),
      subtype: 'local_command',
      content: `<local-command-stdout>${stdout}</local-command-stdout>`,
      level: 'info',
    });
    return this;
  }

  /** An assistant turn's tool call, before its result comes back. */
  toolCall(at: string, toolUseId: string, name: string, input: Record<string, unknown>): this {
    this.records.push({
      ...this.base('assistant', at),
      message: {
        model: 'claude-sonnet-5-5',
        id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        type: 'message',
        role: 'assistant',
        content: [{ type: 'tool_use', id: toolUseId, name, input }],
        stop_reason: 'tool_use',
        usage: {
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 0,
        },
      },
    });
    return this;
  }

  /** Claude Code links the session to a GitHub PR once one is opened. */
  prLink(at: string, number: number, url: string, repository: string): this {
    this.records.push({
      type: 'pr-link',
      sessionId: this.sessionId,
      prNumber: number,
      prUrl: url,
      prRepository: repository,
      timestamp: at,
    });
    return this;
  }

  /** A tool result fed back to the model (not the human). */
  toolResult(at: string, toolUseId: string, content: string): this {
    this.records.push({
      ...this.base('user', at),
      message: { role: 'user', content: [{ tool_use_id: toolUseId, type: 'tool_result', content, is_error: false }] },
      origin: null,
    });
    return this;
  }

  /**
   * One API response. Claude Code writes one record per content block, all with the same
   * `message.id` and usage, so `blocks > 1` repeats the usage the way real transcripts do.
   */
  assistant(at: string, model: string, effort: string, usage: Usage, options: { id?: string; blocks?: number } = {}): this {
    const id = options.id ?? `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const blocks = options.blocks ?? 1;
    for (let index = 0; index < blocks; index += 1) {
      this.records.push({
        ...this.base('assistant', at),
        requestId: `req_${id.slice(4)}`,
        requestedModel: model,
        effort,
        perTurnEffort: effort,
        madeBy: 'model',
        apiBlockIndex: index,
        message: {
          model,
          id,
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: `block ${index}` }],
          stop_reason: index === blocks - 1 ? 'end_turn' : null,
          usage: {
            input_tokens: usage.input ?? 0,
            cache_creation_input_tokens: usage.cacheWrite ?? 0,
            cache_read_input_tokens: usage.cacheRead ?? 0,
            output_tokens: usage.output ?? 0,
            service_tier: 'standard',
            cache_creation: { ephemeral_1h_input_tokens: usage.cacheWrite ?? 0, ephemeral_5m_input_tokens: 0 },
          },
        },
      });
    }
    return this;
  }

  /** An assistant turn that says this text, as the Harness's closing summary would. */
  said(at: string, text: string): this {
    const id = `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    this.records.push({
      ...this.base('assistant', at),
      requestId: `req_${id.slice(4)}`,
      message: {
        model: 'claude-opus-5-5',
        id,
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      },
    });
    return this;
  }

  /** The API error record Claude Code writes when a request fails; it has no real usage. */
  syntheticError(at: string): this {
    this.records.push({
      ...this.base('assistant', at),
      isApiErrorMessage: true,
      message: {
        model: '<synthetic>',
        id: randomUUID(),
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'API Error' }],
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      },
    });
    return this;
  }

  /**
   * The record Claude Code writes when the subscription's usage limit stops a request: a
   * synthetic API-error assistant message whose `error` is `rate_limit`.
   */
  rateLimited(at: string, text: string): this {
    this.records.push({
      ...this.base('assistant', at),
      error: 'rate_limit',
      isApiErrorMessage: true,
      message: {
        model: '<synthetic>',
        id: randomUUID(),
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text }],
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      },
    });
    return this;
  }

  /** The running session total Claude Code appends; the last one in a file is the session's. */
  costState(totalCostUSD: number): this {
    this.records.push({
      type: 'cost-state',
      sessionId: this.sessionId,
      totalCostUSD,
      totalAPIDuration: 1000,
      modelUsage: {},
      hasUnknownModelCost: false,
    });
    return this;
  }

  toJsonl(): string {
    return this.records.map((record) => JSON.stringify(record)).join('\n') + '\n';
  }
}

/** A session in the worktree's project folder, written to disk by `write()`. */
export class SessionFixture extends TranscriptBuilder {
  private readonly subagents: TranscriptBuilder[] = [];

  constructor(
    private readonly configDir: string,
    private readonly worktree: string,
    sessionId: string = randomUUID(),
  ) {
    super(sessionId, worktree);
  }

  subagent(agentId: string): TranscriptBuilder {
    const builder = new TranscriptBuilder(this.sessionId, this.worktree, { agentId });
    this.subagents.push(builder);
    return builder;
  }

  /** Writes the session and its subagents; returns the top-level file's path. */
  write(): string {
    const folder = projectFolder(this.configDir, this.worktree);
    mkdirSync(folder, { recursive: true });
    const path = join(folder, `${this.sessionId}.jsonl`);
    writeFileSync(path, this.toJsonl());
    if (this.subagents.length > 0) {
      const directory = join(folder, this.sessionId, 'subagents');
      mkdirSync(directory, { recursive: true });
      this.subagents.forEach((builder, index) => {
        const agentId = builder.sidechain?.agentId ?? String(index);
        writeFileSync(join(directory, `agent-${agentId}.jsonl`), builder.toJsonl());
        writeFileSync(
          join(directory, `agent-${agentId}.meta.json`),
          JSON.stringify({ agentType: 'general-purpose', description: `subagent ${index}`, finished: true }),
        );
      });
    }
    return path;
  }
}
