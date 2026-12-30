import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { INPUT_SECRETS } from './artifacts.js';
import { unavailable } from './SecretCipher.js';
import type { SecretStore } from './SecretStore.js';

/**
 * Passwords that a schedule needs at its time (docs/secret-store.md). The plan keeps `{secret:input-3f9a…}` where one
 * stands, so neither the store of schedules, nor a list, nor an export has it; the value is in the sealed file
 * `secrets/inputs.enc`.
 */
const REFERENCE = /^\{secret:(input-[0-9a-f]{16})\}$/;
type Values = Record<string, unknown>;
const idIn = (value: unknown): string | undefined => typeof value === 'string' ? REFERENCE.exec(value)?.[1] : undefined;

export class InputSecrets {
  constructor(private readonly store: () => SecretStore) {}
  private file(): string { return join(this.store().root, INPUT_SECRETS); }
  private read(): Record<string, string> {
    const content = this.store().read(this.file(), 'settings');
    return content === undefined ? {} : (JSON.parse(content) as { values: Record<string, string> }).values;
  }

  /** The fields that name a password which nobody has entered there: `plans` has the inputs of every plan of the same recipe. */
  strange(inputs: Values, names: readonly string[], plans: readonly Values[]): string[] {
    return names.filter(name => idIn(inputs[name]) && !plans.some(plan => plan[name] === inputs[name]));
  }

  /** The inputs as they may be written down. `used`: the inputs of every other plan, whose passwords stay; those that no plan names any more go. */
  seal(inputs: Values, names: readonly string[], used: () => Values[]): Values {
    const open = names.filter(name => typeof inputs[name] === 'string' && inputs[name] !== '' && !idIn(inputs[name]));
    if (!open.length) return inputs;
    return this.store().exclusive(() => {
      const named = new Set([inputs, ...used()].flatMap(item => Object.values(item).flatMap(value => idIn(value) ?? [])));
      const values = Object.fromEntries(Object.entries(this.read()).filter(([id]) => named.has(id))), sealed = { ...inputs };
      for (const name of open) { const id = `input-${randomBytes(8).toString('hex')}`; values[id] = String(inputs[name]); sealed[name] = `{secret:${id}}`; }
      this.store().write(this.file(), 'settings', JSON.stringify({ values }));
      return sealed;
    });
  }

  /**
   * The inputs as a run needs them. `names`: the fields that hold a password. In any other the same text is only a text:
   * whoever may read a plan could copy the reference into one that is printed.
   */
  open(inputs: Values, names: readonly string[]): Values {
    if (!names.some(name => idIn(inputs[name]))) return inputs;
    const values = this.read();
    return Object.fromEntries(Object.entries(inputs).map(([name, value]) => {
      const id = names.includes(name) ? idIn(value) : undefined;
      if (id && values[id] === undefined) throw unavailable(`The password "${name}" of this schedule is not in ${this.file()} any more. Edit the schedule and enter it again.`, { input: name });
      return [name, id ? values[id] : value];
    }));
  }
}
