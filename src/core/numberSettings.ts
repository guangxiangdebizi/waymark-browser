/** A group of settings that are whole numbers. Each has a least value and a default, and none has a highest one. */
export interface NumberSettings<T extends Record<string, number>> {
  readonly name: string;
  readonly keys: ReadonlyArray<keyof T & string>;
  readonly defaults: Readonly<T>;
  /** What is wrong with a value for one of them. */
  problem(key: string, value: unknown): string | undefined;
  /** What a file says, without what cannot be. */
  options(raw: unknown): Partial<T>;
  /** The settings in force. */
  of(set: Partial<T> | undefined): T;
  /** What a request changes. A value that cannot be, or a name that is none, throws before anything is applied. */
  patch(raw: unknown): Partial<T> | undefined;
}

export function numberSettings<T extends Record<string, number>>(name: string, defaults: T, least: Readonly<Record<keyof T, number>>): NumberSettings<T> {
  const keys = Object.keys(least) as Array<keyof T & string>, record = (raw: unknown) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const problem = (key: string, value: unknown) => !Object.hasOwn(least, key) ? `${name}.${key} is no setting; there are ${keys.join(' and ')}`
    : Number.isSafeInteger(value) && (value as number) >= least[key] ? undefined : `${name}.${key} is ${JSON.stringify(value)}, and it must be a whole number from ${least[key]} up`;
  const options = (raw: unknown) => { const given = record(raw); return Object.fromEntries(keys.filter(key => given[key] !== undefined && !problem(key, given[key])).map(key => [key, given[key]])) as Partial<T>; };
  return {
    name, keys, defaults, problem, options, of: set => ({ ...defaults, ...options(set) }),
    patch: raw => {
      if (raw === undefined) return undefined;
      const given = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { [name]: raw };
      for (const [key, value] of Object.entries(given)) { const wrong = problem(key, value); if (wrong) throw new Error(`${wrong}.`); }
      return given as Partial<T>;
    }
  };
}
