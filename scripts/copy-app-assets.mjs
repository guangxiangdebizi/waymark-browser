import { mkdirSync, cpSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
mkdirSync('dist/app/shell', { recursive: true });
cpSync('src/app/shell', 'dist/app/shell', { recursive: true, filter: path => basename(path) !== 'mock-bridge.js' });
rmSync('dist/app/shell/mock-bridge.js', { force: true });
