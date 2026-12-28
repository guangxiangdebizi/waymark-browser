import { randomUUID } from 'node:crypto';
import { refusal } from '../../errors.js';

/** One admission queue per pool, including background scans and echo checks. */
export class ProbeGate {
  private active = 0;
  // Start with a control and one candidate. Slow start stops at the first sign of congestion.
  private window = 2;
  private growing = true;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly ceiling: () => number = () => Infinity) {}
  get capacity() { return this.ceiling(); }
  get concurrency() { return Math.min(this.window, this.capacity); }

  async run<T>(work: () => Promise<T>): Promise<T> {
    await new Promise<void>(resolve => { this.waiting.push(resolve); this.drain(); });
    try { return await work(); }
    finally { this.active--; this.drain(); }
  }

  /** Only an independent check of a previously responsive path can report pressure. */
  observe(pressure: boolean) {
    if (pressure) this.growing = false;
    const more = this.growing ? this.concurrency * 2 : this.concurrency + 1;
    this.window = pressure ? Math.max(1, Math.floor(this.concurrency / 2)) : Math.min(this.capacity, more);
  }

  private drain() {
    while (this.active < this.concurrency && this.waiting.length) {
      this.active++;
      this.waiting.shift()!();
    }
  }
}

/** One repeat measurement per two windows, in a slot already held. Rotate a failed reference. */
export class RoadControl {
  private reference?: { id: string; delay: number };
  private next?: { id: string; delay: number };
  private busy = false;
  private count = 0;
  constructor(private readonly gate: ProbeGate) {}

  async sample(id: string, delay: number | null, probe: (id: string) => Promise<number | null>) {
    if (delay !== null && delay > 0) {
      if (!this.reference) this.reference = { id, delay };
      else if (id !== this.reference.id) this.next = { id, delay };
    }
    if (!this.reference || this.busy || ++this.count < 2 * this.gate.concurrency) return;
    this.busy = true;
    this.count = 0;
    try {
      const answer = await probe(this.reference.id);
      this.gate.observe(answer === null || answer > 3 * this.reference.delay);
      if (answer === null && this.next) { this.reference = this.next; this.next = undefined; }
    } finally { this.busy = false; }
  }
}

interface HealthJob {
  id: string;
  state: 'starting' | 'running' | 'complete' | 'failed' | 'interrupted';
  startedAt: string;
  finishedAt?: string;
  total: number;
  done: number;
  error?: string;
}

export class HealthJobs {
  road?: string;
  private job?: HealthJob;
  private targets = new Set<string>();
  private answered = new Set<string>();
  private key = '';
  private work?: Promise<void>;
  constructor(readonly gate: ProbeGate) {}

  status() { return this.job && { ...this.job, underlay: this.road, concurrency: this.gate.concurrency }; }
  get busy() { return !!this.job && !this.job.finishedAt; }
  settled() { return this.work; }

  freshness(id: string, checked: boolean) {
    if (!this.targets.has(id)) return undefined;
    return this.answered.has(id) ? 'fresh' : checked ? 'previous' : 'pending';
  }

  start(key: string, run: (begin: (ids: string[]) => void, answer: (id: string) => void) => Promise<boolean>) {
    if (this.busy) {
      if (key !== this.key) throw refusal('test-busy', 'A different network test is already running. Check network status.');
      return this.status();
    }
    this.key = key;
    this.road = undefined;
    const job: HealthJob = this.job = { id: randomUUID(), state: 'starting', startedAt: new Date().toISOString(), done: 0, total: 0 };
    this.targets.clear();
    this.answered.clear();
    const begin = (ids: string[]) => {
      this.targets = new Set(ids);
      job.total = this.targets.size;
      job.state = 'running';
    };
    const answer = (id: string) => { if (this.targets.has(id)) job.done = this.answered.add(id).size; };
    this.work = run(begin, answer).then(valid => {
      job.state = valid && job.done === job.total ? 'complete' : 'interrupted';
    }, () => {
      job.state = 'failed';
      job.error = 'The proxy pool could not run the test. Check network status.';
    }).finally(() => { job.finishedAt = new Date().toISOString(); });
    return this.status();
  }
}
