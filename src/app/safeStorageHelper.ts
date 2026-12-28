import { app, safeStorage } from 'electron';
import { readFileSync, writeSync } from 'node:fs';
import { SAFE_STORAGE_FLAG, type SafeStorageReply, type SafeStorageRequest } from '../core/secrets/safeStorageProtocol.js';

/**
 * A short-lived Electron process that wraps and unwraps one key with safeStorage (src/core/secrets/keyBackends.ts):
 * the request comes over stdin, the answer goes to stdout, and no window opens.
 */
function answer({ op, data }: SafeStorageRequest): SafeStorageReply {
  if (!safeStorage.isEncryptionAvailable()) return { error: 'the operating system offers no encryption here' };
  // Without a keyring Chromium "encrypts" with a password everybody knows. That is not a key store.
  const backend = process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : 'system';
  if (backend === 'basic_text' || backend === 'unknown') return { error: `no keyring is running (${backend})` };
  if (op === 'wrap') return { data: safeStorage.encryptString(data).toString('base64') };
  return op === 'unwrap' ? { data: safeStorage.decryptString(Buffer.from(data, 'base64')) } : { data: backend };
}

const request = JSON.parse(readFileSync(0, 'utf8')) as SafeStorageRequest;
app.setPath('userData', request.folder);
app.disableHardwareAcceleration();
if (process.platform === 'darwin') app.dock?.hide();
void app.whenReady().then(() => {
  let reply: SafeStorageReply;
  try { reply = answer(request); } catch (error) { reply = { error: error instanceof Error ? error.message : 'safeStorage failed' }; }
  writeSync(1, `\n${SAFE_STORAGE_FLAG}${JSON.stringify(reply)}\n`);
  app.exit(0);
});
