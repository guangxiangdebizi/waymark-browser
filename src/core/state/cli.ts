import { readFileSync } from 'node:fs';
import { stateFiles, statePlaces, takeInventory, type StateConfig } from './inventory.js';
import { lastCopy, undoUpgrade } from './upgrade.js';

/**
 * For scripts/upgrade_windows.py, on a stopped instance. The configuration file must name its folders with full paths.
 *   node dist/core/state/cli.js count <config.json>
 *   node dist/core/state/cli.js backup-files <config.json>
 *   node dist/core/state/cli.js undo <config.json> [lastCopy as count reported it before the upgrade]
 */
const [action, file, seen] = process.argv.slice(2);
const config = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as StateConfig;
if (action === 'count') console.log(JSON.stringify({ ...takeInventory(statePlaces(config)), lastCopy: lastCopy(config) }));
else if (action === 'backup-files') {
  // An external project folder may contain unrelated files alongside Waymark's state.
  const places = statePlaces(config);
  const registered = stateFiles(places).filter(({ entry }) => entry.area !== 'profile' &&
    (entry.keep === 'must' || entry.area === 'tasks' || entry.area === 'audit'));
  if (config.browser.profilesRoot) throw new Error('External profile roots need a separate backup');
  console.log(JSON.stringify({ files: [...new Set([config.browser.userDataDir, ...registered.flatMap(item => item.files)])] }));
}
else if (action === 'undo') console.log(JSON.stringify({ undone: undoUpgrade(config, seen) }));
else throw new Error('Use: count <config.json> | backup-files <config.json> | undo <config.json> [copy]');
