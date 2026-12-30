export const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };

export interface PageFacts {
  title: string;
  length: number;
  textSignal: boolean;
  field: boolean;
  widget: boolean;
  knownFrame: boolean;
  frameCheck?: boolean;
  /** Something in this document can be worked: a field, a button, a canvas, a frame. Links lead elsewhere and do not count. */
  controls?: boolean;
  frames: number;
  /** Which frames of this document are in sight, by their place in it. As long as this stays, nobody has to ask again. */
  sight?: string;
  interstitial?: boolean;
  strongSignal?: boolean;
  captchaImage?: boolean;
  /** There is a field for a code that comes by message, by mail or from an app. */
  otpForm?: boolean;
  otpOnly?: boolean;
  /** Something to fill in or to choose that belongs to no check. A search box in the head of a site does not count. */
  form?: boolean;
  /** Only where a title or a line says that the visitor has to wait: whether the page waits for a check, and not for a ticket to be printed. */
  waiting?: boolean;
}

/** Navigation and coarse DOM changes tell the broker when to recheck a previous result. */
export function probeKey(url: string, facts: PageFacts): string {
  return [
    url, facts.title, facts.textSignal, facts.field, facts.widget, facts.knownFrame,
    facts.interstitial, facts.strongSignal, facts.captchaImage, facts.controls, facts.otpForm, facts.otpOnly, facts.form,
    facts.frames, Math.floor(facts.length / 64)
  ].join('\n');
}

export function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    timer.unref?.();
    work.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

const PATIENCE_MS = 1500, KNOWN_SILENT_MS = 300;
const silent = new WeakSet<object>();
/** What a frame says, in time. One that did not answer once is asked again, but no longer holds up every look at the page around it (#437). */
export async function answerOf<T>(frame: object, work: Promise<T>): Promise<T> {
  let refused = false;
  const said = await bounded(work.catch(error => { refused = true; throw error; }), silent.has(frame) ? KNOWN_SILENT_MS : PATIENCE_MS).catch(error => { if (!refused) silent.add(frame); throw error; });
  silent.delete(frame);
  return said;
}
