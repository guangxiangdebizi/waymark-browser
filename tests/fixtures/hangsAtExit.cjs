// The last JavaScript of the desktop's main process never returns, as when Chromium waits for a call to the system that nobody answers (#396).
const { app } = require('electron');
app.on('quit', () => { process.stderr.write('HANGS\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });
