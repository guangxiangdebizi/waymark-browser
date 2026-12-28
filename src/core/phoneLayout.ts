interface PhoneHardware {
  /** Major Android version, as Chrome for Android puts it into Sec-CH-UA-Platform-Version ("16.0.0"). */
  android: number;
  cores: number;
  /** navigator.deviceMemory: Chrome for Android answers 8 at most. */
  memoryGb: number;
  /** The card a real one names. Chrome has no control for it, so the doctor reports the difference. */
  gpu: string;
}
interface PhoneTemplate {
  size: { width: number; height: number; screenWidth: number; screenHeight: number; dpr: number };
  /** How much of the page's height its keyboard takes, in CSS pixels. */
  keyboard: { portrait: number; landscape: number };
  hardware: PhoneHardware;
}

/**
 * The phones a profile can be. One row is a whole device; a new model is a new row. None was recorded from a phone:
 * sizes are those of the installed playwright-core Android descriptors, hardware is from the maker's published
 * specification, and the Android version is a choice (Pixel 5: the last one it got; Pixel 7: one it has). Keyboard heights
 * are plausible values, not recordings: people set their own, and it differs by keyboard app and language.
 */
const android = new Map<string, PhoneTemplate>([
  ['Pixel 7', { size: { width: 412, height: 839, screenWidth: 412, screenHeight: 915, dpr: 2.625 }, keyboard: { portrait: 300, landscape: 200 }, hardware: { android: 16, cores: 8, memoryGb: 8, gpu: 'Mali-G710' } }],
  ['Pixel 5', { size: { width: 393, height: 727, screenWidth: 393, screenHeight: 851, dpr: 2.75 }, keyboard: { portrait: 290, landscape: 190 }, hardware: { android: 14, cores: 8, memoryGb: 8, gpu: 'Adreno 620' } }]
]);
export const phoneHardware = (model: string): PhoneHardware => android.get(model)!.hardware;
export const phoneModels = [...android.keys()];
export type LayoutOptions = {
  form?: 'desktop' | 'phone';
  model?: string | string[];
  orientation?: 'portrait' | 'landscape';
  input?: 'mouse' | 'touch';
  /** CSS pixels the on-screen keyboard takes while a text field has the focus; 0 for none. */
  keyboard?: number;
};
export type PhoneLayout = {
  form: 'phone'; model: string; orientation: 'portrait' | 'landscape'; input: 'mouse' | 'touch';
  width: number; height: number; screenWidth: number; screenHeight: number; dpr: number;
  /** 0: no keyboard, which is also what a phone with a mouse has. */
  keyboard: number;
};

export function phoneLayout(o: Record<string,unknown>, signedIn: boolean,
  refuse: (field:string,message:string)=>Error, profile:string): PhoneLayout | undefined {
  if (o.form !== undefined && o.form !== 'phone' && o.form !== 'desktop') throw refuse('form','expected desktop or phone');
  if (o.form !== 'phone') {
    for (const key of ['orientation','model','keyboard']) if (o[key] !== undefined) throw refuse(key,'requires form=phone');
    if (o.input !== undefined && o.input !== 'mouse') throw refuse('input','desktop supports mouse');
    return;
  }
  if (signedIn) throw refuse('form','phone layouts require a separate anonymous profile; the signed-in profile is unchanged');
  if (o.input !== undefined && o.input !== 'mouse' && o.input !== 'touch') throw refuse('input','expected touch or mouse');
  if (o.orientation !== undefined && o.orientation !== 'portrait' && o.orientation !== 'landscape') throw refuse('orientation','expected portrait or landscape');
  for (const key of ['screen','gpu','memory','cores']) {
    if (o[key] !== undefined) throw refuse(key,'cannot override an Android layout template');
  }
  if (o.keepSiteData) throw refuse('keepSiteData','use a separate empty phone profile');
  if (o.change !== undefined && o.change !== 'never') throw refuse('change','automatic phone layout rotation is not supported');
  const list = o.model === undefined ? ['Pixel 7'] : Array.isArray(o.model) ? o.model : [o.model];
  if (!list.length || list.some(name=>!android.has(name))) throw refuse('model','expected Pixel 7 or Pixel 5');
  let hash = 0;
  for (const c of profile + ':' + String(o.seed ?? '').trim()) hash = (Math.imul(hash,31)+c.charCodeAt(0))>>>0;
  const model = list[hash%list.length];
  const { size, keyboard } = android.get(model)!;
  const rotated = o.orientation === 'landscape', height = rotated ? size.width : size.height;
  // What is left has to hold the field that is typed into.
  const most = height - 120;
  if (o.keyboard !== undefined && !(Number.isInteger(o.keyboard) && (o.keyboard as number) >= 0 && (o.keyboard as number) <= most)) throw refuse('keyboard',`expected a height from 0 (none) to ${most} CSS pixels for this phone`);
  const keys = o.input === 'mouse' ? 0 : o.keyboard as number | undefined ?? keyboard[rotated ? 'landscape' : 'portrait'];
  return {form:'phone',model,orientation:rotated?'landscape':'portrait',input:o.input === 'mouse'?'mouse':'touch',keyboard:keys,
    ...size,...(rotated?{width:size.height,height:size.width,screenWidth:size.screenHeight,screenHeight:size.screenWidth}:{})};
}
