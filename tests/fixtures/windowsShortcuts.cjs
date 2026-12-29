const { app, shell } = require('electron');
const assert = require('node:assert/strict');
const { constants, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join, relative } = require('node:path');
const { pathToFileURL } = require('node:url');

async function run() {
  const root = process.cwd();
  assert.equal(dirname(root).toLowerCase(), realpathSync.native(tmpdir()).toLowerCase());
  assert.match(basename(root), /^waymark shortcuts-/);
  assert.deepEqual(readdirSync(root), []);
  const directory = path => { mkdirSync(path, { recursive: true }); return path; };
  for (const key of ['home', 'appData', 'userData', 'sessionData', 'desktop']) {
    const path = directory(join(root, key));
    app.setPath(key, path);
    assert.equal(app.getPath(key), path);
  }
  const programs = 'Microsoft/Windows/Start Menu/Programs';
  const menu = directory(join(root, 'appData', programs));
  const pins = directory(join(root, 'appData/Microsoft/Internet Explorer/Quick Launch/User Pinned/TaskBar'));
  const desktop = join(root, 'desktop');
  process.env.WAYMARK_HOME = join(root, 'home', '.waymark');
  const permitted = new Set(), writes = [];
  const write = shell.writeShortcutLink.bind(shell);
  const guard = (file, ...args) => {
    writes.push(file);
    assert(permitted.has(file), 'shortcut outside the fixture');
    return write(file, ...args);
  };
  shell.writeShortcutLink = guard;
  assert.equal(shell.writeShortcutLink, guard);

  const install = directory(join(root, 'Waymark'));
  writeFileSync(join(install, 'install.ini'), '[Waymark]\r\nName=Waymark\r\n');
  const appRoot = join(install, 'app-2.0.0'), previous = join(install, 'app-1.0.0');
  const executable = folder => join(folder, 'node_modules/electron/dist/electron.exe');
  const entry = folder => join(folder, 'dist/app/electron-main.js');
  const dataFolder = directory(join(root, 'data'));
  const start = { platform: 'win32', appRoot, dataFolder, configPath: join(dataFolder, 'config.json') };
  const args = folder => '"' + entry(folder) + '" --waymark-inprocess "--waymark-data=' + dataFolder + '"';
  for (const file of [executable(previous), executable(appRoot), entry(previous), entry(appRoot), join(appRoot, 'helper.exe')]) {
    directory(dirname(file));
    writeFileSync(file, '');
  }
  // Installer shortcuts launch inside the install tree: resolving an empty target against cwd used to claim Explorer.
  process.chdir(dirname(executable(appRoot)));
  const moduleUrl = pathToFileURL(process.argv[2]);
  const { followShortcuts, keepStartMenuIcon, shareStartMenuIcon } = await import(moduleUrl);
  const { windowsAppUserModelId } = await import(new URL('./windowsTaskbar.js', moduleUrl));
  const id = windowsAppUserModelId(start);
  const make = (file, details) => {
    assert([desktop, menu, pins].includes(dirname(file)));
    permitted.add(file);
    assert.equal(guard(file, 'create', details), true);
    return file;
  };
  const legacy = make(join(desktop, 'Waymark.lnk'), { target: executable(appRoot), args: args(appRoot) });
  const pin = make(join(pins, 'Waymark.lnk'), { target: executable(previous), args: args(previous), appUserModelId: id });
  const others = [
    make(join(desktop, 'Folder.lnk'), { target: dirname(entry(appRoot)) }),
    make(join(menu, 'Helper.lnk'), { target: join(appRoot, 'helper.exe') }),
    make(join(pins, 'Other.lnk'), { target: executable(previous), args: args(previous).replace(dataFolder, join(root, 'other')) })
  ];
  const alias = make(join(menu, 'Alias.lnk'), { target: executable(previous), args: args(previous), appUserModelId: id });
  linkSync(alias, join(root, 'Original.lnk'));
  others.push(alias);
  const unrelated = others.length;
  // Copy the Windows shell namespace link from the default profile, never a user's menu or pinned links.
  const explorer = join(process.env.SystemDrive + '\\', 'Users/Default/AppData/Roaming', programs, 'File Explorer.lnk');
  if (existsSync(explorer)) {
    for (const folder of [menu, pins]) {
      const copy = join(folder, 'File Explorer.lnk');
      copyFileSync(explorer, copy, constants.COPYFILE_EXCL);
      const link = shell.readShortcutLink(copy);
      assert.equal(link.appUserModelId, 'Microsoft.Windows.Explorer');
      assert.equal(link.target, '');
      permitted.add(copy);
      others.push(copy);
    }
  }
  const snapshot = files => Array.from(files, file => [file, readFileSync(file)]);
  const modified = before => before.filter(([file, bytes]) => !readFileSync(file).equals(bytes)).map(([file]) => relative(root, file));
  const untouched = snapshot(others);
  writes.length = 0;
  const changed = followShortcuts(start);
  assert.deepEqual(modified(untouched), [], 'foreign shortcuts must remain byte-identical');
  assert.deepEqual(changed.sort(), [legacy, pin].sort());
  assert.deepEqual(writes.sort(), [legacy, pin].sort());
  for (const file of [legacy, pin]) {
    const link = shell.readShortcutLink(file);
    assert.equal(link.target.toLowerCase(), process.execPath.toLowerCase());
    assert.equal(link.appUserModelId, id);
    assert(link.args.includes(entry(appRoot)) && link.args.includes('--waymark-data=' + dataFolder));
  }
  const once = snapshot(permitted);
  writes.length = 0;
  assert.deepEqual(followShortcuts(start), []);
  assert.deepEqual(writes, []);
  assert.deepEqual(modified(once), [], 'second pass changed a shortcut');

  // A colliding name alone must not authorize replacement or cleanup.
  make(join(menu, 'Waymark.lnk'), { target: dirname(entry(appRoot)) });
  make(join(menu, 'Waymark Backup 123.lnk'), { target: join(root, 'missing.exe') });
  make(join(menu, 'Waymark 456.lnk'), { target: join(root, 'missing.exe') });
  make(join(menu, 'Electron.lnk'), { target: join(appRoot, 'helper.exe'), appUserModelId: 'Waymark.BrowserOther' });
  const beforeMenu = snapshot(permitted);
  writes.length = 0;
  keepStartMenuIcon(start, 9510);
  shareStartMenuIcon(start, 9510, true);
  assert.deepEqual(writes, []);
  assert.deepEqual(modified(beforeMenu), [], 'menu maintenance changed a foreign shortcut');
  console.log('Verified Windows shortcuts: two migrated, %d untouched (%d Explorer copies), second pass unchanged, four menu collisions preserved', others.length, others.length - unrelated);
}

app.disableHardwareAcceleration();
run().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
