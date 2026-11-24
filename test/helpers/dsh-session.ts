import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';

/**
 * Builds dsh session logs shaped like the real ones under `$DSH_HOME/sessions/`: one
 * concatenated-frame zstd file per session, holding a `session` header line and then
 * sequenced events. Fields follow dsh-core 0.2.2-rc.1's records; only what the collector
 * reads varies by test.
 */

/**
 * dsh's project directory name for a cwd: `--`, then the path with runs of separators
 * collapsed to `-` and leading dashes dropped, then `--`. Deliberately a copy of dsh's
 * rule, so the fixture writes where dsh would rather than importing the reader's logic.
 */
function projectKey(cwd: string): string {
  let readable = '';
  let separatorRun = false;
  for (const character of cwd) {
    if (character === '/' || character === '\\' || character === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else {
      readable += character;
      separatorRun = false;
    }
  }
  return `--${readable.replace(/^-+/, '').slice(0, 251) || 'root'}--`;
}

export interface Usage {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
}

/** One zstd frame per header and every few event lines, as dsh appends durable batches. */
function compressFrame(text: string): Buffer {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
}

export interface SessionOptions {
  /** The parent session's id, for a subagent session. */
  parentSession?: string;
}

export class DshSessionFixture {
  readonly records: Array<Record<string, unknown>> = [];
  readonly sessionId: string;
  private seq = 0;
  private step = 0;
  private turn = 1;
  private model = 'deepseek-flash';

  constructor(
    private readonly dshHome: string,
    private readonly cwd: string,
    private readonly options: SessionOptions = {},
  ) {
    this.sessionId = randomUUID();
  }

  get id(): string {
    return this.sessionId;
  }

  private time(at: string): number {
    return Date.parse(at);
  }

  private event(at: string, type: string, data: Record<string, unknown>): this {
    this.records.push({ type, seq: this.seq, time: this.time(at), data });
    this.seq += 1;
    return this;
  }

  /** A message the human typed, including a slash command they ran. */
  human(at: string, text: string, kind = 'user'): this {
    return this.event(at, 'user/message', {
      content: [{ type: 'text', text }],
      source: { kind },
      role: 'user',
      id: randomUUID(),
    });
  }

  /** The human typing a slash command also logs the command before its message. */
  command(at: string, name: string): this {
    return this.event(at, 'command/run', {
      commandId: `cmd-${randomUUID().slice(0, 8)}-${this.seq}`,
      name,
      source: { kind: 'user' },
    });
  }

  selection(at: string, model: string, effort: string, provider = 'deepseek-official'): this {
    this.model = model;
    return this.event(at, 'model/selection', { provider, model, reasoningEffort: effort });
  }

  /** A request header; `reason: "change"` marks a different header from the last request. */
  requestHeader(at: string, reason: string, model: string, effort: string): this {
    this.model = model;
    return this.event(at, 'request/header', {
      header: {
        config: { provider: 'deepseek-official', model, reasoningEffort: effort, maxTokens: 256000 },
      },
      reason,
    });
  }

  /** One model step's response, with the token accounting dsh attaches to it. */
  assistant(at: string, usage: Usage, options: { model?: string; messageId?: string; text?: string } = {}): this {
    this.step += 1;
    return this.event(at, 'assistant/message', {
      turn: this.turn,
      step: this.step,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: options.text ?? 'done' }],
        source: { kind: 'model', provider: 'deepseek-official', model: options.model ?? this.model },
        id: options.messageId ?? randomUUID(),
      },
      usage: {
        inputTokens: usage.input ?? 0,
        outputTokens: usage.output ?? 0,
        cacheReadTokens: usage.cacheRead ?? 0,
        cacheWriteTokens: usage.cacheWrite ?? 0,
        totalTokens:
          (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0),
      },
      stream: [],
    });
  }

  /** A completed tool call; `result` is the model-facing text the tool returned. */
  toolCall(at: string, name: string, args: string, result: string): this {
    this.step += 1;
    const callId = `call_${randomUUID().slice(0, 12)}`;
    this.event(at, 'tool/call', { turn: this.turn, step: this.step, callId, name, arguments: args });
    this.event(at, 'tool/result', {
      turn: this.turn,
      step: this.step,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: result }],
      },
    });
    return this;
  }

  /**
   * Writes the session under the dsh home; returns the log file's path. The header is its
   * own zstd frame and the events follow in small batches, so the file is concatenated-frame
   * like a real one.
   */
  write(): string {
    const firstEvent = Math.min(...this.records.map((record) => record['time'] as number));
    const createdAt = new Date(Number.isFinite(firstEvent) ? firstEvent : Date.now()).toISOString();
    const header = {
      type: 'session',
      version: 4,
      id: this.sessionId,
      createdAt: Date.parse(createdAt),
      cwd: this.cwd,
      ...(this.options.parentSession === undefined
        ? {}
        : { parentSession: this.options.parentSession, origin: 'subagent' }),
      isSeeded: false,
      delegationDepth: this.options.parentSession === undefined ? 0 : 1,
      agentPreset: 'standard',
    };

    const lines = this.records.map((record) => JSON.stringify(record));
    const frames = [compressFrame(`${JSON.stringify(header)}\n`)];
    for (let index = 0; index < lines.length; index += 4) {
      frames.push(compressFrame(`${lines.slice(index, index + 4).join('\n')}\n`));
    }

    const directory = join(this.dshHome, 'sessions', projectKey(this.cwd), this.sessionId);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, 'session.v4.jsonl.zstd');
    writeFileSync(path, Buffer.concat(frames));
    return path;
  }
}
