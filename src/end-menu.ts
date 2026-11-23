import { NO_ANSWERS, type Blame, type EndAnswers, type EndReason } from './attempt.js';

const CTRL_C = '\u0003';
const CTRL_D = '\u0004';

/** The terminal closed (or stdin ended) before the menu was answered. */
export const HANGUP = Symbol('hangup');

/**
 * The one-key end menu: done / abandon, then the optional "route again?" and Blame
 * questions, where any other key skips. Ctrl-C or Ctrl-D leaves with whatever is answered.
 */
export async function askEndMenu(): Promise<EndAnswers | typeof HANGUP> {
  const output = process.stdout;
  const keys = new KeyReader(process.stdin);
  const answers: EndAnswers = { ...NO_ANSWERS };

  try {
    output.write('\r\nEnd of Attempt: [d]one  [a]bandon ');
    for (;;) {
      const key = await keys.next();
      if (key === HANGUP) {
        return HANGUP;
      }
      if (key === CTRL_C || key === CTRL_D) {
        output.write('\r\n');
        return answers;
      }
      const reason = REASON_KEYS[key.toLowerCase()];
      if (reason !== undefined) {
        answers.reason = reason;
        output.write(`${reason}\r\n`);
        break;
      }
    }

    output.write('Route again? [y]es  [n]o  (other key skips) ');
    const again = await keys.next();
    if (again === HANGUP) {
      return HANGUP;
    }
    answers.routeAgain = again.toLowerCase() === 'y' ? true : again.toLowerCase() === 'n' ? false : null;
    output.write(`${answers.routeAgain === null ? 'skipped' : answers.routeAgain ? 'yes' : 'no'}\r\n`);
    if (again === CTRL_C || again === CTRL_D) {
      return answers;
    }

    output.write('Blame? [r]oute  [s]pec  [e]nvironment  (other key skips) ');
    const blame = await keys.next();
    if (blame === HANGUP) {
      return HANGUP;
    }
    answers.blame = BLAME_KEYS[blame.toLowerCase()] ?? null;
    output.write(`${answers.blame ?? 'skipped'}\r\n`);
    return answers;
  } finally {
    keys.close();
  }
}

const REASON_KEYS: Record<string, EndReason> = { d: 'done', a: 'abandoned' };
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
