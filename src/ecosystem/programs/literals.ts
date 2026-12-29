/**
 * Reads the literals of a JavaScript text: strings, numbers, yes and no, lists and objects of these. It understands no
 * more, and what it does not is `undefined` in its place, so a form is made of what is certain. Nothing is ever run.
 */
class Reader {
  constructor(private readonly text: string, public at: number) {}

  private space(): void {
    for (;;) {
      const found = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\//y;
      found.lastIndex = this.at;
      if (!found.test(this.text)) return;
      this.at = found.lastIndex;
    }
  }
  private is(sign: string): boolean { this.space(); if (this.text[this.at] !== sign) return false; this.at++; return true; }

  value(): unknown {
    this.space();
    const sign = this.text[this.at];
    const known = sign === '{' ? this.object() : sign === '[' ? this.list(']') : sign === '"' || sign === "'" || sign === '`' ? this.string(sign) : this.word();
    this.space();
    // Something is done with it (`'a' + b`, `x.y()`), so it is not what stands here.
    if (this.at < this.text.length && !',)]}:;'.includes(this.text[this.at])) { this.skip(); return undefined; }
    return known;
  }

  private word(): unknown {
    const found = /-?\d[\d_]*(?:\.\d+)?|[\p{L}_$][\p{L}\p{N}_$]*/uy;
    found.lastIndex = this.at;
    const [said] = found.exec(this.text) ?? [];
    if (!said) return undefined;
    this.at += said.length;
    if (/^-?\d/.test(said)) return Number(said.replaceAll('_', ''));
    return ({ true: true, false: false, null: null } as Record<string, unknown>)[said];
  }

  private string(quote: string): string | undefined {
    let said = '';
    for (this.at++; this.at < this.text.length; this.at++) {
      const sign = this.text[this.at];
      if (sign === quote) { this.at++; return said; }
      if (sign === '\\') { const next = this.text[++this.at]; said += ({ n: '\n', t: '\t' } as Record<string, string>)[next] ?? next; continue; }
      if (quote === '`' && sign === '$' && this.text[this.at + 1] === '{') return undefined;
      said += sign;
    }
    return undefined;
  }

  /** Over whatever stands here, up to the comma or the bracket that ends it. */
  private skip(): void {
    for (let depth = 0; this.at < this.text.length; this.at++) {
      const sign = this.text[this.at];
      if (!depth && ',)]}'.includes(sign)) return;
      if ('([{'.includes(sign)) depth++;
      else if (')]}'.includes(sign)) depth--;
      else if ('"\'`'.includes(sign)) { const from = this.at; if (this.string(sign) === undefined && this.at === from) return; this.at--; }
    }
  }

  list(end: string): unknown[] {
    const found: unknown[] = [];
    this.at++;
    while (this.at < this.text.length && !this.is(end)) { const from = this.at; found.push(this.value()); if (!this.is(',') && this.at === from) this.skip(); }
    return found;
  }

  private object(): Record<string, unknown> {
    const found: Record<string, unknown> = {};
    this.at++;
    while (this.at < this.text.length && !this.is('}')) {
      const from = this.at, sign = this.text[this.at], key = sign === '"' || sign === "'" ? this.string(sign) : /[\p{L}_$][\p{L}\p{N}_$]*/uy.exec(this.text.slice(this.at, this.at + 100))?.[0];
      if (key !== undefined && sign !== '"' && sign !== "'") this.at += key.length;
      if (key !== undefined && this.is(':')) found[key] = this.value(); else this.skip();
      if (!this.is(',') && this.at === from) this.at++;
    }
    return found;
  }
}

/** The arguments of every call whose name fits, as far as they are literals. The pattern ends before the bracket. */
export function callsOf(text: string, name: RegExp): unknown[][] {
  const found: unknown[][] = [], pattern = new RegExp(`${name.source}\\s*\\(`, 'g');
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) found.push(new Reader(text, pattern.lastIndex - 1).list(')'));
  return found;
}
