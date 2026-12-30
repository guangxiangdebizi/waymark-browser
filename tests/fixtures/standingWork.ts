import { threadId } from 'node:worker_threads';

/** What tests/issue_484.test.ts has done in a standing thread. */
export const threadOf = (): number => threadId;
export const never = (): Promise<never> => new Promise(() => { setInterval(() => undefined, 1000); });
export const fails = (): never => { throw Object.assign(new Error('no'), { code: 'ENOENT' }); };
export const ends = (): Promise<never> => new Promise(() => { process.exit(3); });
export const endsLater = (ms: number): number => { setTimeout(() => process.exit(0), ms); return threadId; };
