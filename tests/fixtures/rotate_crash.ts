import { useSecretStore } from '../../src/core/secrets/instance.js';
import { rotateKeys } from '../../src/core/secrets/KeyRotation.js';
import { loadConfig } from '../../src/config.js';
import { protectStoredSecrets } from '../../src/core/secrets/protect.js';
import { fakeSecretStore } from './secretStores.js';

// Changes the key of the instance in the current folder and dies, without any cleanup, right after the named step.
const [keys, crashAt] = process.argv.slice(2);
const { store } = fakeSecretStore('data', keys);
useSecretStore(store);
protectStoredSecrets(loadConfig('server', { defaults: 'default.json', form: 'default.json', local: 'none.json', quiet: true }));
rotateKeys(store, step => { if (step === crashAt) process.kill(process.pid, 'SIGKILL'); });
