/** Settings that belong together. Each has a default and says what is wrong with a value. */
export interface SettingsGroup<T extends object> {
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

export function settingsGroup<T extends object>(name: string, defaults: T, wrong: Readonly<Record<keyof T, (value: unknown) => string | undefined>>): SettingsGroup<T> {
  const keys = Object.keys(wrong) as Array<keyof T & string>, record = (raw: unknown) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const problem = (key: string, value: unknown) => {
    if (!Object.hasOwn(wrong, key)) return `${name}.${key} is no setting; there are ${keys.join(' and ')}`;
    const why = wrong[key as keyof T](value);
    return why && `${name}.${key} is ${JSON.stringify(value)}, and it ${why}`;
  };
  const options = (raw: unknown) => { const given = record(raw); return Object.fromEntries(keys.filter(key => given[key] !== undefined && !problem(key, given[key])).map(key => [key, given[key]])) as Partial<T>; };
  return {
    name, keys, defaults, problem, options, of: set => ({ ...defaults, ...options(set) }),
    patch: raw => {
      if (raw === undefined) return undefined;
      const given = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { [name]: raw };
      for (const [key, value] of Object.entries(given)) { const why = problem(key, value); if (why) throw new Error(`${why}.`); }
      return given as Partial<T>;
    }
  };
}

/** A group of whole numbers. Each has a least value, and none has a highest one. */
export function numberSettings<T extends Record<string, number>>(name: string, defaults: T, least: Readonly<Record<keyof T, number>>): SettingsGroup<T> {
  const from = (lowest: number) => (value: unknown) => Number.isSafeInteger(value) && (value as number) >= lowest ? undefined : `must be a whole number from ${lowest} up`;
  return settingsGroup(name, defaults, Object.fromEntries(Object.entries(least).map(([key, lowest]) => [key, from(lowest as number)])) as Record<keyof T, (value: unknown) => string | undefined>);
}
