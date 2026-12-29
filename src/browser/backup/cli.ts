import { readFileSync } from 'node:fs';
import { loadConfig } from '../../config.js';
import { errorPayload } from '../../errors.js';
import { createBackup } from './exporter.js';
import { restoreBackup } from './restorer.js';

/**
 * For `waymark backup` and `waymark restore` on a stopped instance (#116), run in the app's folder:
 *   node dist/browser/backup/cli.js backup <file> [--portable] [--mode desktop|server]
 *   node dist/browser/backup/cli.js restore <file> [--dry-run] [--mode desktop|server]
 * A passphrase is read from standard input, never from the command line, where other users of the machine can see it.
 * Prints one JSON object: the result, or {"error", "code", ...}.
 */
const [action, file, ...flags] = process.argv.slice(2);
const mode = flags.includes('--mode') && flags[flags.indexOf('--mode') + 1] === 'server' ? 'server' : 'desktop';
const passphrase = () => { try { return readFileSync(0, 'utf8').replace(/\r?\n$/, '') || undefined; } catch { return undefined; } };
try {
  if (!file || !['backup', 'restore'].includes(action)) throw new Error('Use: backup <file> [--portable] | restore <file> [--dry-run]');
  // A restore is there for the day the settings do not read, too.
  const config = loadConfig(mode, { quiet: true, settings: action === 'backup' });
  const result = action === 'backup'
    ? createBackup(config, file, flags.includes('--portable') ? { passphrase: passphrase() ?? '' } : {})
    : restoreBackup(config, file, { dryRun: flags.includes('--dry-run'), passphrase: flags.includes('--passphrase') ? passphrase() : undefined });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.log(JSON.stringify(errorPayload(error)));
  process.exitCode = 1;
}
