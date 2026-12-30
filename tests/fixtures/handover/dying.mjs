import { app } from 'electron';
import { mkdirSync } from 'node:fs';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The desktop app with its icons in the folder of the test. TEST_DIES names the moment at which it ends itself, as if it were killed there:
//   +300            so many ms after it was asked to leave its browsers open
//   before claim    a word to the keeper of a browser (keeper.ts), or `after claim`, its answer
//   mirror          the window makes the first tab for a browser it has taken over
const home = process.env.WAYMARK_HOME, step = process.env.TEST_DIES, release = process.env.TEST_RELEASE || resolve('.');
mkdirSync(join(home, 'Microsoft/Windows/Start Menu/Programs'), { recursive: true });
app.setPath('appData', home);

const die = at => { if (at === step) process.kill(process.pid, 'SIGKILL'); };
if (step) {
  const { write } = net.Socket.prototype;
  net.Socket.prototype.write = function (...args) {
    const text = String(args[0]), ask = /"do":"(\w+)"/.exec(text)?.[1];
    if (/^\{.*"deadlineMs":/.test(text) && step.startsWith('+')) setTimeout(() => process.kill(process.pid, 'SIGKILL'), Number(step));
    if (ask) { die(`before ${ask}`); this.once('data', () => die(`after ${ask}`)); }
    return write.apply(this, args);
  };
  app.on('web-contents-created', (_event, contents) => { contents.on('did-start-navigation', details => { if (details.url.includes('waymark-mirror=1')) die('mirror'); }); });
}
await import(pathToFileURL(join(release, 'dist/app/electron-main.js')));
