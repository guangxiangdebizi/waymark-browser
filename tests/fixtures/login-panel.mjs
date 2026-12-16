import { app } from 'electron';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

if (app.commandLine.hasSwitch('remote-debugging-port')) throw new Error('No debug port allowed');
app.disableHardwareAcceleration();
app.on('browser-window-created', (_event, win) => {
  const contents = win.webContents;
  contents.once('did-finish-load', async () => {
    const run = code => contents.executeJavaScript(code);
    const wait = async condition => {
      for (let i = 0; i < 150; i++) {
        if (await run(condition)) return;
        await sleep(100);
      }
      throw new Error('Panel timeout');
    };
    try {
      await wait("document.querySelector('#controls').disabled === false");
      if (await run("document.querySelector('#target').hidden")) {
        process.send({ test: await run("document.querySelector('#notice').innerText") });
        return;
      }
      const stage = process.env.LOGIN_TEST_STAGE;
      if (!win.isVisible()) win.show();
      await sleep(400);
      const shot = await win.capturePage().catch(() => undefined);
      if (shot && !shot.isEmpty()) writeFileSync(join(dirname(process.env.WAYMARK_CONFIG), stage + '.png'), shot.toPNG());
      process.send({ test: 'visible' });
      if (stage === 'select') {
        await wait("document.querySelectorAll('[data-op=select]').length === 2");
        await run("document.querySelectorAll('[data-op=select]')[1].click()");
        await run("document.getElementById('confirm').click()");
        await wait("document.querySelector('[data-op=use]')?.closest('li').innerText.includes('Studio')");
        process.send({ test: 'selected' });
        win.close();
        return;
      }
      if (stage === 'add') {
        await run("document.querySelector('#add').click()");
      } else {
        await wait("!document.querySelector('#autoSave').checked");
        process.send({ test: 'policy' });
        await run("document.querySelector('#autoSave').click()");
      }
      await wait("!document.querySelector('#controls').disabled && document.querySelector('#remember').checked");
      const value = randomUUID();
      await run(`(() => {
        const field = key => document.getElementById(key);
        field('label').value = '${stage === 'add' ? 'Studio' : 'Desk'}';
        field('user').value = 'fiction-' + '${value}';
        field('secret').value = 'fixture-' + '${value}';
        field('signin').click();
      })()`);
      await wait("!document.querySelector('#controls').disabled");
      process.send({ test: 'status:' + await run("document.querySelector('#status').innerText") });
      win.close();
    } catch (e) { process.send({ test: 'panel-failure:' + e.name + ':' + e.stack?.split('\n')[1]?.split(':').slice(-2).join(':') }); }
  });
});
await import('../../dist/app/login/panel.js');
