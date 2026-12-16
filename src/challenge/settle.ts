export const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };

export interface PageFacts {
  title: string;
  length: number;
  textSignal: boolean;
  field: boolean;
  widget: boolean;
  knownFrame: boolean;
  frameCheck?: boolean;
  frames: number;
  interstitial?: boolean;
  strongSignal?: boolean;
  captchaImage?: boolean;
  otpForm?: boolean;
  otpOnly?: boolean;
}

/** Navigation and coarse DOM changes tell the broker when to recheck a previous result. */
export function probeKey(url: string, facts: PageFacts): string {
  return [
    url, facts.title, facts.textSignal, facts.field, facts.widget, facts.knownFrame,
    facts.interstitial, facts.strongSignal, facts.captchaImage, facts.otpForm, facts.otpOnly,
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
