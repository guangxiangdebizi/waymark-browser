import { format } from 'node:util';

/**
 * Imported first by the executor entry: stdout carries frames only, so anything that would print to it through the
 * console (a library's log line) goes to stderr instead. A module that writes to process.stdout directly would still
 * break the channel; the coordinator then ends the attempt as a protocol violation, never misreads it.
 */
for (const name of ['log', 'info', 'debug'] as const) console[name] = (...args: unknown[]) => { process.stderr.write(`${format(...args)}\n`); };
