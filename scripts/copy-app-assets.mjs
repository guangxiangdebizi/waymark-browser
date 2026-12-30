import { mkdirSync, rmSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { basename } from 'node:path';
mkdirSync('dist/app/shell', { recursive: true });
await cp('src/app/shell', 'dist/app/shell', { recursive: true, filter: path => basename(path) !== 'mock-bridge.js' });
rmSync('dist/app/shell/mock-bridge.js', { force: true });
await cp('src/app/icon.ico', 'dist/app/icon.ico');

mkdirSync('dist/browser/cookies', { recursive: true });
await cp('src/browser/cookies/decrypt_helper.py', 'dist/browser/cookies/decrypt_helper.py');

mkdirSync('dist/challenge', { recursive: true });
for (const script of ['checkParts.js', 'pageFacts.js', 'widgetDetectDom.js']) await cp(`src/challenge/${script}`, `dist/challenge/${script}`);
