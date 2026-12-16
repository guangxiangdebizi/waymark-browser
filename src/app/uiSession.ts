import { session, type Session } from 'electron';

/** The browser session of Waymark's own UI (the window, input shield, console windows, toasts): no profile's. */
export function uiSession(): Session { return session.fromPartition('persist:waymark-ui'); }
