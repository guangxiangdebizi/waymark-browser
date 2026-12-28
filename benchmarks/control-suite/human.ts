/**
 * What has been published about people. Every range names its source, the year and who was measured; where a paper
 * gives a mean and a standard deviation over its participants, the range is the mean plus and minus two of them. A
 * metric for which no figure was found has no range and gets no verdict.
 */
export interface Source { id: string; title: string; authors: string; year: number; where: string; url: string; sample: string }
export const SOURCES = {
  dhakal2018: { id: 'dhakal2018', title: 'Observations on Typing from 136 Million Keystrokes', authors: 'Dhakal, Feit, Kristensson, Oulasvirta', year: 2018, where: 'CHI 2018, Table 3 and "Results"', url: 'https://www.pokristensson.com/pubs/DhakalEtAlCHI2018.pdf', sample: '168,960 volunteers, transcription typing, physical keyboards' },
  mackenzie2001: { id: 'mackenzie2001', title: 'Accuracy Measures for Evaluating Computer Pointing Devices', authors: 'MacKenzie, Kauppinen, Silfverberg', year: 2001, where: 'CHI 2001, Table 1 (mouse)', url: 'https://www.yorku.ca/mack/CHI01.htm', sample: '12 participants, 16 targets of 30 px on a circle of 400 px, the layout used here' },
  phillips2000: { id: 'phillips2000', title: 'Cursor Control Device Characteristics', authors: 'Phillips, Triggs', year: 2000, where: 'AJIS 7(2), Table 1 and the text on deceleration', url: 'https://distantreader.org/stacks/journals/ajis02/ajis02-269.htm', sample: 'targets of 6 and 12 mm at 53.5 and 107 mm' },
  soukoreff2004: { id: 'soukoreff2004', title: "Towards a standard for pointing device evaluation, perspectives on 27 years of Fitts' law research in HCI", authors: 'Soukoreff, MacKenzie', year: 2004, where: 'IJHCS 61(6), effective target width We = 4.133 SD', url: 'https://www.yorku.ca/mack/ijhcs2004.html', sample: 'a relation, not a sample: SD/W = 0.242 where 4% of the clicks miss' }
} as const satisfies Record<string, Source>;

export interface HumanRange { low: number; high: number; source: keyof typeof SOURCES; how: string }
const twoSd = (mean: number, sd: number, source: keyof typeof SOURCES): HumanRange => ({ low: Math.max(0, +(mean - 2 * sd).toFixed(2)), high: +(mean + 2 * sd).toFixed(2), source, how: `${mean} ± 2 × ${sd}` });

export interface MetricSpec { id: string; label: string; unit: string; human?: HumanRange; /** Why there is no verdict, or what to know when reading it. */ note?: string }
export const METRICS: readonly MetricSpec[] = [
  { id: 'trusted', label: 'Events with isTrusted', unit: '%', note: 'Events sent through DevTools are trusted, for both arms. Only script-made events are not.' },
  { id: 'keyHoldMs', label: 'Key hold, mean', unit: 'ms', human: twoSd(116.25, 23.88, 'dhakal2018') },
  { id: 'keyHoldCv', label: 'Key hold, coefficient of variation', unit: '', note: 'No published value within a person was found.' },
  { id: 'interKeyMs', label: 'Time from key to key, mean', unit: 'ms', human: { low: 60, high: 900, source: 'dhakal2018', how: 'no typist under about 60 ms; slow typists up to 900 ms' } },
  { id: 'rolloverPercent', label: 'Keys pressed before the last one was let go', unit: '%', note: 'People: 25 ± 17% (Dhakal et al. 2018). Slow typists use nearly none, so none is no sign of a machine.' },
  { id: 'movementErrorPx', label: 'Movement error: mean distance from the straight line', unit: 'px', human: twoSd(11.6, 4.7, 'mackenzie2001') },
  { id: 'movementVariabilityPx', label: 'Movement variability: spread around a parallel to it', unit: 'px', human: twoSd(10.5, 3.9, 'mackenzie2001') },
  { id: 'directionChanges', label: 'Changes of direction across the line', unit: 'per move', human: twoSd(3.6, 1.0, 'mackenzie2001') },
  { id: 'axisCrossings', label: 'Crossings of the straight line', unit: 'per move', human: twoSd(1.7, 0.2, 'mackenzie2001') },
  { id: 'targetReentries', label: 'Target entered again', unit: 'per move', note: 'People: 0.07 ± 0.04 (MacKenzie et al. 2001). Too rare to judge a run of this size.' },
  { id: 'decelerationPercent', label: 'Share of the move after its peak speed', unit: '%', human: { low: 55, high: 81.4, source: 'phillips2000', how: 'ordinary pointing 55 to 65%, mouse 71.0%, pen 81.4%' } },
  { id: 'moveMs', label: 'Duration of a move, median', unit: 'ms', note: 'People: 643 ms with a mouse, other targets (Phillips, Triggs 2000).' },
  { id: 'pathRatio', label: 'Straight distance to path length', unit: '', note: 'No published value for this layout was found.' },
  { id: 'speedCv', label: 'Speed within a move, coefficient of variation', unit: '', note: 'No published value was found.' },
  { id: 'clickScatter', label: 'Spread of the clicks on a target, SD to target width', unit: '', note: 'Reference point 0.242: 4% of the clicks miss (Soukoreff, MacKenzie 2004). No lower bound is published.' },
  { id: 'clickHoldMs', label: 'Mouse button hold, median', unit: 'ms', note: 'No published value was found.' },
  { id: 'wheelEvents', label: 'Wheel events for one scroll of 900 px', unit: '', note: 'A notched wheel sends steps, a touchpad a decaying series. No published value was found.' },
  { id: 'wheelDecay', label: 'Last wheel step to the largest', unit: '', note: 'Under 1 where a scroll dies away.' }
];

export type Verdict = 'inside' | 'outside' | 'not judged';
export function judge(spec: MetricSpec, value: number | undefined): Verdict {
  if (!spec.human) return 'not judged';
  return value !== undefined && value >= spec.human.low && value <= spec.human.high ? 'inside' : 'outside';
}
