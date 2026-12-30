import { HelperError, type LiveHelpers } from './helpers.js';
import { NotRecorded, type OfficialPage } from './official.js';

/**
 * The official evaluation as evidence. Question: how can the verifier, which has no browser and no container, give the
 * official score, and give the same one again later? The recorder (recorder.ts) runs the official evaluator on the
 * frozen copy and writes down every operation it asks of the page and of the site, in order, with its answer; the
 * verifier runs the evaluator again on those answers. Invariant: the replay is strict. An operation that is not the
 * next recorded one, or one more than was recorded, gives no score (unavailable); nothing is looked up out of order.
 */

export type TraceOp = { op: 'url' | 'goto' | 'content' | 'evaluate' | 'helper'; arg: string | null } & ({ value: unknown; none?: 'undefined' } | { throws: string; kind: 'page' | 'helper' });

export interface OfficialTrace {
  schema: 'wm-official-trace/1';
  task_id: string;
  release: string;
  /** Digest of the eval spec the operations were asked for (compiled for the copies' addresses). */
  eval_sha256: string;
  port: string;
  browser: string;
  ops: TraceOp[];
}

const helperArg = (name: string, args: readonly string[]) => JSON.stringify([name, ...args]);

export class RecordingPage implements OfficialPage {
  readonly ops: TraceOp[] = [];
  constructor(private readonly page: OfficialPage) {}

  private keep(op: TraceOp['op'], arg: string | null, value: unknown): void {
    // A value a page cannot return as JSON never happens here: evaluate() results crossed the DevTools protocol.
    this.ops.push(value === undefined ? { op, arg, value: null, none: 'undefined' } : { op, arg, value });
  }
  private async run<T>(op: TraceOp['op'], arg: string | null, kind: 'page' | 'helper', action: () => Promise<T>): Promise<T> {
    try { const value = await action(); this.keep(op, arg, op === 'goto' ? null : value); return value; } catch (err) { this.ops.push({ op, arg, throws: String((err as Error).message ?? err).slice(0, 500), kind }); throw err; }
  }
  url(): string { const value = this.page.url(); this.keep('url', null, value); return value; }
  goto(url: string): Promise<void> { return this.run('goto', url, 'page', () => this.page.goto(url)); }
  content(): Promise<string> { return this.run('content', null, 'page', () => this.page.content()); }
  evaluate(expression: string): Promise<unknown> { return this.run('evaluate', expression, 'page', () => this.page.evaluate(expression)); }

  /** The site helpers with their answers recorded; a helper that reads the page has its page operations recorded instead. */
  helpers(live: LiveHelpers): LiveHelpers {
    return { call: (name, args) => name.startsWith('gitlab_') ? live.call(name, args, this) : this.run('helper', helperArg(name, args), 'helper', () => live.call(name, args, this.page)) };
  }
}

export class ReplayPage implements OfficialPage {
  private at = 0;
  constructor(private readonly ops: readonly TraceOp[]) {}

  private next(op: TraceOp['op'], arg: string | null): unknown {
    const row = this.ops[this.at];
    if (!row || row.op !== op || row.arg !== arg) throw new NotRecorded(`the trace has ${row ? `${row.op} ${String(row.arg ?? '').slice(0, 60)}` : 'nothing more'} where the evaluator asks for ${op} ${String(arg ?? '').slice(0, 60)}`);
    this.at++;
    if ('throws' in row) throw row.kind === 'helper' ? new HelperError(row.throws) : new Error(row.throws);
    return row.none ? undefined : row.value;
  }
  url(): string { return this.next('url', null) as string; }
  async goto(url: string): Promise<void> { this.next('goto', url); }
  async content(): Promise<string> { return this.next('content', null) as string; }
  async evaluate(expression: string): Promise<unknown> { return this.next('evaluate', expression); }
  helpers(live: LiveHelpers): LiveHelpers {
    return { call: async (name, args) => name.startsWith('gitlab_') ? await live.call(name, args, this) : String(this.next('helper', helperArg(name, args))) };
  }
  /** Operations recorded and not asked for. */
  get left(): number { return this.ops.length - this.at; }
}
