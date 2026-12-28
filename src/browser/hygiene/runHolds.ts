/**
 * Profiles held by a recipe run (#94). Between two phases a run's tab sits unused while an upload is processed or a person
 * looks at a draft; without a hold, the idle and memory sweeps would close its browser and the next phase would find
 * none. A hold is a lease like an agent call (leases.ts), counted per run, and ends with the run.
 */
const holds = new Map<string, Set<string>>();

/** Holds `profile` for run `run`; the returned function lets go, once. */
export function holdProfile(profile: string, run: string): () => void {
  let set = holds.get(profile);
  if (!set) holds.set(profile, set = new Set());
  set.add(run);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    set!.delete(run);
    if (!set!.size) holds.delete(profile);
  };
}

export const heldByRun = (profile: string): boolean => Boolean(holds.get(profile)?.size);
/** The runs that hold each profile, for the health report. */
export const runHolds = (): Record<string, string[]> => Object.fromEntries([...holds].map(([profile, runs]) => [profile, [...runs]]));
