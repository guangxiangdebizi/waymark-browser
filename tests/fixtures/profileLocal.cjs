// The desktop test's --host-resolver-rules applies to Chromium, not to the Node bridge.
const dns = require('node:dns');
const lookup = dns.lookup;
dns.lookup = (name, ...args) => lookup(name === 'x.wm-dead.test' ? '127.0.0.1' : name, ...args);
require('node:module').syncBuiltinESMExports();
