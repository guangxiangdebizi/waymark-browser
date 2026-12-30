/**
 * Why a run ended as it did, as data: a code, and what it is about. Whoever ends a run knows both. The sentence is made
 * where the language and the clock of the reader are known (said.ts, which has one for each code). The English message
 * beside it is for logs and programs, and nothing is read out of it.
 */
export const WHY = [
  'SITE_REFUSED', 'SITE_RESTS', 'SITE_JUST_VISITED', 'SITE_FULL', 'OTHER_SITE', 'IS_A_FILE', 'NOT_LOADED', 'NOTHING_READ', 'STEP_FAILED', 'NEEDS_INPUTS', 'NOT_READ_ONLY', 'PROFILE_GONE', 'NO_TAB',
  'NO_MODEL', 'MODEL_FAILED', 'NOT_COLLECTED', 'NOT_SAVED', 'OTHER_VERSION', 'TIME_OVER', 'WORK_LEFT', 'WAYMARK_ENDED', 'PROGRAM_GONE', 'PROGRAM_FAILED'
] as const;
export interface Why { code: typeof WHY[number]; values?: Readonly<Record<string, string | number>> }

/** Of an error. A module throws what it likes, and only a code of this list has a sentence. */
export const whyOf = (error: unknown): Why | undefined => { const why = (error as { why?: Why } | null | undefined)?.why; return WHY.includes(why?.code as Why['code']) ? why : undefined; };

/** What a program or a site said to a recipe (ecosystem/programs, ecosystem/recipes): `about` names what it is about. */
export function whyOfRecipe(status: string, { reason, about = {} }: { reason?: string; about?: Record<string, string | number> } = {}, program = false): Why | undefined {
  if (status === 'interrupted') return { code: program ? 'TIME_OVER' : 'WORK_LEFT' };
  if (reason === 'PROGRAM_GONE') return { code: 'PROGRAM_GONE', values: { path: about.path ?? '' } };
  if (reason === 'NOTHING_READ' && about.first !== undefined) return { code: 'NOTHING_READ', values: { first: about.first } };
  // One that waits for input, or has a mistake in it, has a sentence of its own by its code.
  if (about.exit !== undefined && !['ASKED_FOR_INPUT', 'SCRIPT_ERROR'].includes(reason ?? '')) return { code: 'PROGRAM_FAILED', values: { exit: about.exit, ...(about.said !== undefined ? { words: about.said } : {}) } };
  return undefined;
}
