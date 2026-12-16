// Drive only the test window, without attaching a debugging port.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { app } from 'electron';
import { readFileSync } from 'node:fs';
import tls from 'node:tls';

// Pin only the throwaway loopback test certificate, in the isolated test process.
if (process.env.LOGIN_TEST_CERT) tls.setDefaultCACertificates([readFileSync(process.env.LOGIN_TEST_CERT, 'utf8')]);

const spawn = cp.spawn;
cp.spawn = (program, args, options) => {
  const debug = args?.find(arg => arg.startsWith('--remote-debugging-port='));
  if (debug && process.env.LOGIN_TEST_SPKI && args.some(arg => arg.startsWith('--user-data-dir='))) {
    process.send({ debug: Number(debug.split('=')[1]), program });
    return spawn(program, ['--ignore-certificate-errors-spki-list=' + process.env.LOGIN_TEST_SPKI, ...args], options);
  }
  if (program !== process.execPath || args[0] !== resolve('dist/app/login/panel.js')) return spawn(program, args, options);
  const fixture = fileURLToPath(new URL('./login-panel.mjs', import.meta.url));
  const child = spawn(program, [fixture, ...args.slice(1)], { ...options, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  child.on('message', msg => { if (msg.test) process.send({ test: msg.test }); });
  child.on('exit', code => process.send?.({ test: 'closed:' + code }));
  return child;
};
syncBuiltinESMExports();
process.on('message', message => { if (message === 'quit') app.quit(); });
await import('../../dist/app/electron-main.js');
