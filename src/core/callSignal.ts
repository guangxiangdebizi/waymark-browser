import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Whether the caller of the current tool call is still there. An MCP client that gave up (timeout, cancel, closed
 * connection) aborts its request's signal; work that waits its turn (NavigationGate) leaves the queue then (#19).
 */
const storage = new AsyncLocalStorage<AbortSignal | undefined>();

export const withCallSignal = <T>(signal: AbortSignal | undefined, work: () => T): T => signal ? storage.run(signal, work) : work();
export const callSignal = (): AbortSignal | undefined => storage.getStore();
