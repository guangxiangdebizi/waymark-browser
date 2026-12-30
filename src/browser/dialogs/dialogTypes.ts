export type DialogKind = 'alert' | 'confirm' | 'prompt' | 'beforeunload';

export interface DialogRequest {
  kind: DialogKind;
  message: string;
  defaultValue: string;
  /** Host of the page that asks, for the person to see. */
  origin: string;
  /** The page keeps asking: offer the person a way to silence it. */
  repeated: boolean;
  /** Not a dialog of the page: its site wants to use this of the computer, in the person's words (app/sitePermissions.ts). */
  wants?: string[];
}

export interface DialogAnswer {
  accept: boolean;
  text?: string;
  /** The person wants no more dialogs from this page. */
  mute?: boolean;
}

export interface DialogPlace { owner: 'agent' | 'user'; foreground: boolean }

/** The desktop window's part: where a tab is, and Waymark's own prompt on it. Without a window nobody can be asked. */
export interface DialogSurface {
  place(shellId: number): DialogPlace | undefined;
  /** The person's answer; undefined when the prompt went away unanswered (aborted, or the tab left the foreground). */
  ask(shellId: number, request: DialogRequest, signal: AbortSignal): Promise<DialogAnswer | undefined>;
  /** The DevTools connection is gone and with it the way to answer: let waiting pages go on, as if dismissed. */
  release(): void;
}

/** What an agent is told about a dialog on its tab. */
export interface DialogNotice {
  type: DialogKind;
  message: string;
  answer: 'accepted' | 'dismissed' | 'closed';
  /** agent: the action that opened it had said how (`onDialog`). */
  by: 'policy' | 'user' | 'agent';
  at: string;
}

/** What an action wants to be answered to the dialogs it opens (#103). */
export interface DialogWish { answer: 'accept' | 'dismiss'; text?: string }

/**
 * How a dialog is answered when no person is there to answer it. An alert only waits to be acknowledged. A question is
 * declined, the answer that changes nothing. Leaving is allowed, because the agent's own navigation or close asked.
 */
export const UNATTENDED_ANSWER: Readonly<Record<DialogKind, boolean>> = { alert: true, confirm: false, prompt: false, beforeunload: true };
