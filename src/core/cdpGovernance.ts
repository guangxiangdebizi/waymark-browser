/**
 * What stands between another program's DevTools connection and the browser (#106). The proxy knows the wire and none of
 * the rules; the rules know tabs, tasks and people and nothing of the wire.
 */
export interface CdpCommand {
  method: string;
  params: Record<string, unknown>;
  /** The tab it is for: also for its frames and workers. Absent for the browser as a whole. */
  target?: string;
  /** What the command is sent to: page, iframe, worker... or browser. */
  type: string;
}

export interface CdpGovernance {
  /**
   * Before a command goes to the browser. Nothing: it goes. `{ result }`: it is answered here and does not go. Throwing
   * refuses it: the client gets the error's code and message as the answer. Commands of one tab are asked one after the other.
   */
  before(command: CdpCommand): Promise<void | { result: unknown }>;
  /** The browser made a tab for this client, or a page opened one (`opener`). */
  opened(target: string, opener?: string): void;
  /** A person holds this tab: what the page sends and receives is not for the client. Asked for every event, so it must be quick. */
  private(target: string): boolean;
  /** Pages of Waymark's own that are no tabs. */
  hidden(target: string): boolean;
  connected(): void;
  disconnected(): void;
}

/** How the endpoint is reached: under a path nobody can guess, by one client at a time. */
export interface CdpDoor { secret: string; governance: CdpGovernance }
