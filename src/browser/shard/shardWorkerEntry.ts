/**
 * Child process entry of an engine shard (issue #10), started by ShardHost with child_process.fork: compiled
 * (node dist/browser/shard/shardWorkerEntry.js) or from source under tsx. Everything else is in ShardWorkerServer.ts.
 */
import { runShardWorker } from './ShardWorkerServer.js';

runShardWorker();
