import { NO_ANSWERS, normalizeNote, type Blame, type EndAnswers, type EndReason } from './attempt.js';

const CTRL_C = '\u0003';
const CTRL_D = '\u0004';

/** The terminal closed (or stdin ended) before the menu was answered. */
export const HANGUP = Symbol('hangup');

/** The human asked to go back into the conversation instead of ending the Attempt. */
export const RESUME = Symbol('resume');

/** The menu's answers, plus the note an escalating human typed (null when none). */
export interface MenuAnswers extends EndAnswers {
  escalationNote: string | null;
}

export interface EndMenuOptions {
  /** Why escalating is refused here, shown if `e` is pressed; null when escalation can go ahead. */
  escalationRefusal: string | null;
  /** There is a conversation to resume, so `r` is offered. */
  resumable?: boolean;
}

/**
 * The one-key end menu: done (the default, Enter or `d`) / escalate / abandon. Done records at
 * once; abandon goes on to the optional Blame question, where any other key skips; escalate asks
 * only for an optional note, ended by Enter; resume, when offered, answers nothing and ends nothing. Ctrl-C or Ctrl-D leaves with whatever is answered.
 */
export async function askEndMenu(
  options: EndMenuOptions = { escalationRefusal: null },
): Promise<MenuAnswers | typeof HANGUP | typeof RESUME> {
  const output = process.stdout;
  const keys = new KeyReader(process.stdin);
  const answers: EndAnswers = { ...NO_ANSWERS };

  try {
    const askReason = (): void => {
      output.write(`\r\nEnd of Attempt: [Enter] done  ${options.resumable === true ? '[r]esume  ' : ''}[e]scalate  [a]bandon `);
    };
    askReason();
    for (;;) {
      const key = await keys.next();
      if (key === HANGUP) {
        return HANGUP;
      }
      if (key === CTRL_C || key === CTRL_D) {
        output.write('\r\n');
        return { ...answers, escalationNote: null };
      }
      if (options.resumable === true && key.toLowerCase() === 'r') {
        output.write('resume\r\n');
        return RESUME;
      }
      const reason = REASON_KEYS[key.toLowerCase()];
      if (reason === 'escalated' && options.escalationRefusal !== null) {
        output.write(`\r\n${options.escalationRefusal}\r\n`);
        askReason();
        continue;
      }
      if (reason === undefined) {
        continue;
      }
      answers.reason = reason;
      output.write(`${reason}\r\n`);
      if (reason === 'escalated') {
        const note = await askNote(keys, output);
        return note === HANGUP ? HANGUP : { ...answers, escalationNote: note };
      }
      if (reason === 'done') {
        return { ...answers, escalationNote: null };
      }
      break;
    }

    output.write('Blame? [r]oute  [s]pec  [e]nvironment  (other key skips) ');
    const blame = await keys.next();
    if (blame === HANGUP) {
      return HANGUP;
    }
    answers.blame = BLAME_KEYS[blame.toLowerCase()] ?? null;
    output.write(`${answers.blame ?? 'skipped'}\r\n`);
    return { ...answers, escalationNote: null };
  } finally {
    keys.close();
  }
}

/**
 * Reads the optional note for the next Attempt, echoing it, until Enter. Backspace edits it, and
 * Ctrl-C or Ctrl-D ends it early with what was typed. Null when nothing was typed.
 */
async function askNote(keys: KeyReader, output: NodeJS.WritableStream): Promise<string | null | typeof HANGUP> {
  output.write('Note for the next Attempt (Enter skips): ');
  let note = '';
  for (;;) {
    const key = await keys.next();
    if (key === HANGUP) {
      return HANGUP;
    }
    if (key === '\r' || key === '\n' || key === CTRL_C || key === CTRL_D) {
      output.write('\r\n');
      return normalizeNote(note);
    }
    if (key === '\u007f' || key === '\b') {
      if (note !== '') {
        note = Array.from(note).slice(0, -1).join('');
        output.write('\b \b');
      }
      continue;
    }
    if (key >= ' ') {
      note += key;
      output.write(key);
    }
  }
}

const REASON_KEYS: Record<string, EndReason> = { '\r': 'done', '\n': 'done', d: 'done', e: 'escalated', a: 'abandoned' };
const BLAME_KEYS: Record<string, Blame> = { r: 'route', s: 'spec', e: 'environment' };

/** Reads single keypresses in raw mode; keys typed ahead are queued, one per question. */
class KeyReader {
  private readonly queue: string[] = [];
  private waiting: ((key: string | typeof HANGUP) => void) | null = null;
  private closed = false;
  private readonly wasRaw: boolean;

  constructor(private readonly input: NodeJS.ReadStream) {
    this.wasRaw = input.isRaw === true;
    if (input.isTTY) {
      input.setRawMode(true);
    }
    input.setEncoding('utf8');
    input.on('data', this.onData);
    input.on('end', this.onEnd);
    input.on('error', this.onEnd);
    input.resume();
  }

  next(): Promise<string | typeof HANGUP> {
    const key = this.queue.shift();
    if (key !== undefined) {
      return Promise.resolve(key);
    }
    if (this.closed) {
      return Promise.resolve(HANGUP);
    }
    return new Promise((resolve) => {
      this.waiting = resolve;
    });
  }

  close(): void {
    this.input.off('data', this.onData);
    this.input.off('end', this.onEnd);
    this.input.off('error', this.onEnd);
    this.input.pause();
    if (this.input.isTTY) {
      try {
        this.input.setRawMode(this.wasRaw);
      } catch {
        // The terminal may already be gone.
      }
    }
  }

  private readonly onData = (chunk: string | Buffer): void => {
    for (const key of Array.from(String(chunk))) {
      this.queue.push(key);
    }
    this.deliver();
  };

  private readonly onEnd = (): void => {
    this.closed = true;
    this.deliver();
  };

  private deliver(): void {
    const waiting = this.waiting;
    if (waiting === null) {
      return;
    }
    const key = this.queue.shift();
    if (key !== undefined) {
      this.waiting = null;
      waiting(key);
    } else if (this.closed) {
      this.waiting = null;
      waiting(HANGUP);
    }
  }
}
