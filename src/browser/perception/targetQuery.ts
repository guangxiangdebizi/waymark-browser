/** Which element an act means, in words instead of a ref. isolatedTarget.ts finds it. */
export interface TargetQuery {
  selector?: string;
  text?: string;
  role?: string;
  name?: string;
  exact?: boolean;
  frame?: number;
  nth?: number;
}

export function hasTargetQuery(input: Partial<TargetQuery> & { find?: TargetQuery; target?: TargetQuery }): boolean {
  const q = input.find ?? input.target ?? input;
  return Boolean(q.selector || q.text || q.role || q.name);
}

/** Every field of a query, in one place for whoever carries it out, writes it down or repeats it: the compiler wants a new one here (#277). */
const QUERY_FIELDS = Object.keys({ selector: 0, text: 0, role: 0, name: 0, exact: 0, frame: 0, nth: 0 } satisfies Record<keyof TargetQuery, 0>) as Array<keyof TargetQuery>;

export function mergeTargetQuery(input: Partial<TargetQuery> & { find?: TargetQuery; target?: TargetQuery }): TargetQuery {
  const f = input.find ?? input.target ?? {};
  return Object.fromEntries(QUERY_FIELDS.map(field => [field, f[field] ?? input[field]])) as TargetQuery;
}

/** The query as it was asked, with nothing in it that was not: what the ledger keeps, and what a script made of it repeats. */
export function askedQuery(input: Parameters<typeof mergeTargetQuery>[0]): TargetQuery {
  return Object.fromEntries(Object.entries(mergeTargetQuery(input)).filter(([, value]) => value !== undefined));
}
