/** One of several runs that together look at the whole set: `2/3` takes every third template or sample, from the second. */
export interface Part { number: number; of: number }
export const WHOLE: Part = { number: 1, of: 1 };
export function partOf(text: string | undefined): Part | undefined {
  if (text === undefined) return WHOLE;
  const [number, of, ...more] = text.split('/').map(Number);
  return !more.length && Number.isInteger(number) && Number.isInteger(of) && number >= 1 && number <= of ? { number, of } : undefined;
}
export const mine = ({ number, of }: Part, index: number): boolean => index % of === number - 1;
