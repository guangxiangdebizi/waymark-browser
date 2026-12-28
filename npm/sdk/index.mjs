// The same classes as `require('waymark-browser')`, so `instanceof` holds in a program that uses both.
import sdk from './index.cjs';

export const { WaymarkClient, WaymarkError, NotRunningError, PausedError, StaleRefError, PageClosedError, AccessError, UncertainError, version } = sdk;
