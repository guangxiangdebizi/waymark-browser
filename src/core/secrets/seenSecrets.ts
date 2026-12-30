/**
 * Values this process has seen used as secrets: cookies, authorization headers, passwords typed into a password field,
 * the token of a one-time link. A site often sends such a value on under a name that says nothing about it, so what is
 * written to disk is searched for the values themselves (#196). They are held in memory only.
 */
const MIN_LENGTH = 6;
const MAX_VALUES = 1000;

export class SeenSecrets {
  private readonly values = new Map<string, string[]>();
  /** Every written form, by its first four characters, so that a text is read once whatever the number of secrets. */
  private readonly byStart = new Map<number, string[]>();
  /** How many of them begin with these two characters. Nearly every place of a text is passed over by this alone. */
  private readonly pairs = new Uint16Array(0x10000);
  /** Those that Waymark uses for as long as it runs. The values of sites come and go, and must not push them out. */
  private readonly held = new Set<string>();

  get size(): number { return this.values.size; }

  note(value: string | undefined | null, minLength = MIN_LENGTH): void {
    if (!value || value.length < minLength || value.length > 8192) return;
    const known = this.values.get(value);
    if (known) { this.values.delete(value); this.values.set(value, known); return; }
    const forms = formsOf(value);
    this.values.set(value, forms);
    for (const form of forms) {
      const key = start(form, 0), same = this.byStart.get(key);
      // The longest first: a secret can begin with another one.
      if (same) { same.push(form); same.sort((a, b) => b.length - a.length); } else { this.byStart.set(key, [form]); this.pairs[key & 0xffff]++; }
    }
    if (this.values.size - this.held.size > MAX_VALUES) for (const oldest of this.values.keys()) if (!this.held.has(oldest)) { this.forget(oldest); break; }
  }

  /** The same for a secret of the person's own, such as the key of a provider: it is known until the end. */
  hold(value: string | undefined | null): void {
    this.note(value);
    if (value && this.values.has(value)) this.held.add(value);
  }

  private forget(value: string): void {
    for (const form of this.values.get(value) ?? []) {
      const key = start(form, 0), left = this.byStart.get(key)?.filter(item => item !== form);
      if (left?.length) this.byStart.set(key, left); else if (this.byStart.delete(key)) this.pairs[key & 0xffff]--;
    }
    this.values.delete(value);
  }

  clear(): void { this.values.clear(); this.byStart.clear(); this.pairs.fill(0); this.held.clear(); }

  has(text: string): boolean { return this.find(text, 0) !== undefined; }

  private find(text: string, from: number): { at: number; form: string } | undefined {
    if (!this.byStart.size) return undefined;
    const { pairs } = this;
    for (let at = from; at + 4 <= text.length; at++) {
      if (!pairs[(text.charCodeAt(at) & 0xff) | (text.charCodeAt(at + 1) & 0xff) << 8]) continue;
      const forms = this.byStart.get(start(text, at));
      const form = forms?.find(item => text.startsWith(item, at));
      if (form) return { at, form };
    }
    return undefined;
  }

  /** A text that comes in parts, scrubbed. What a secret could still be the start of waits for the next part. */
  async *scrubParts(parts: AsyncIterable<string> | Iterable<string>, mask: (secret: string) => string): AsyncGenerator<string> {
    let rest = '';
    for await (const part of parts) {
      const text = this.scrub(rest + part, mask), longest = Math.max(0, ...[...this.values.values()].flat().map(form => form.length));
      let keep = Math.min(text.length, longest);
      // Not between the halves of a surrogate pair, which would be written as two other characters.
      if (keep && keep < text.length && /[\uDC00-\uDFFF]/.test(text[text.length - keep])) keep++;
      rest = keep ? text.slice(-keep) : '';
      const ready = keep ? text.slice(0, -keep) : text;
      if (ready) yield ready;
    }
    if (rest) yield rest;
  }

  /** `text` with every known secret replaced. */
  scrub(text: string, mask: (secret: string) => string): string {
    let found = this.find(text, 0);
    if (!found) return text;
    let result = '', from = 0;
    while (found) {
      result += text.slice(from, found.at) + mask(found.form);
      from = found.at + found.form.length;
      found = this.find(text, from);
    }
    return result + text.slice(from);
  }
}

/**
 * A value in every way it is written: in an address and in a form, which differ in "!" and in a space, in the source of a
 * page, and each of these inside JSON; and in base64.
 */
function formsOf(value: string): string[] {
  const address = encodeURIComponent(value), form = new URLSearchParams({ v: value }).toString().slice(2);
  const and = value.replaceAll('&', '&amp;'), text = and.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const written = [value, ...[address, form].flatMap(one => [one, one.replace(/%../g, sign => sign.toLowerCase())]), ...[and, text].flatMap(one => [one, one.replaceAll('"', '&quot;')])];
  return [...new Set([...written.flatMap(one => [one, JSON.stringify(one).slice(1, -1)]), Buffer.from(value).toString('base64').replace(/=+$/, ''), Buffer.from(value).toString('base64url')])];
}

function start(text: string, at: number): number {
  return (text.charCodeAt(at) & 0xff) | (text.charCodeAt(at + 1) & 0xff) << 8 | (text.charCodeAt(at + 2) & 0xff) << 16 | (text.charCodeAt(at + 3) & 0xff) << 24;
}

export const seenSecrets = new SeenSecrets();
