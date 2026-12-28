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

  get size(): number { return this.values.size; }

  note(value: string | undefined | null, minLength = MIN_LENGTH): void {
    if (!value || value.length < minLength || value.length > 8192) return;
    const known = this.values.get(value);
    if (known) { this.values.delete(value); this.values.set(value, known); return; }
    const forms = [...new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1), Buffer.from(value).toString('base64').replace(/=+$/, ''), Buffer.from(value).toString('base64url')])];
    this.values.set(value, forms);
    for (const form of forms) {
      const key = start(form, 0), same = this.byStart.get(key);
      // The longest first: a secret can begin with another one.
      if (same) { same.push(form); same.sort((a, b) => b.length - a.length); } else this.byStart.set(key, [form]);
    }
    if (this.values.size > MAX_VALUES) this.forget(this.values.keys().next().value!);
  }

  private forget(value: string): void {
    for (const form of this.values.get(value) ?? []) {
      const key = start(form, 0), left = this.byStart.get(key)?.filter(item => item !== form);
      if (left?.length) this.byStart.set(key, left); else this.byStart.delete(key);
    }
    this.values.delete(value);
  }

  clear(): void { this.values.clear(); this.byStart.clear(); }

  has(text: string): boolean { return this.find(text, 0) !== undefined; }

  private find(text: string, from: number): { at: number; form: string } | undefined {
    if (!this.byStart.size) return undefined;
    for (let at = from; at + 4 <= text.length; at++) {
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

function start(text: string, at: number): number {
  return (text.charCodeAt(at) & 0xff) | (text.charCodeAt(at + 1) & 0xff) << 8 | (text.charCodeAt(at + 2) & 0xff) << 16 | (text.charCodeAt(at + 3) & 0xff) << 24;
}

export const seenSecrets = new SeenSecrets();
