/** Longest title a message quotes: characters as a reader counts them, and their length in the string (one letter can carry any number of marks). */
const MAX_CHARACTERS = 120;
const MAX_LENGTH = 600;
/** What stands in front of a title without a shape of its own: joiners, direction marks, zero-width spaces, invisible operators, controls. */
const LEAD = /^[\p{Default_Ignorable_Code_Point}\p{Cc}\s]+/u;
/** A start that is nothing unusual: none, plain spaces, or the one mark or opening control that gives a right-to-left or mixed title its direction. */
const KEPT = /^(?: *|[\u200E\u200F\u061C\u202A\u202B\u202D\u202E\u2066-\u2068])$/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * A page's title as a message shows it: without the run of invisible characters some pages put in front, and bounded.
 * Everything inside the title stays (emoji joiners, combining marks, right-to-left text), and so does one direction
 * mark at its start. Empty when nothing of the title can be seen. For reading only: whoever needs the exact title
 * takes the structured field beside the message.
 */
export function displayTitle(title: string): string {
  const lead = LEAD.exec(title)?.[0] ?? '';
  if (lead.length === title.length) return '';
  const shown = KEPT.test(lead) ? title : title.slice(lead.length);
  let text = '', count = 0;
  for (const { segment } of graphemes.segment(shown)) {
    if (++count > MAX_CHARACTERS || text.length + segment.length > MAX_LENGTH) return `${text}…`;
    text += segment;
  }
  return text;
}
