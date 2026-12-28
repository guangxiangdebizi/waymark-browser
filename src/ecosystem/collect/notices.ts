import type { ViewOptions, Words } from './report.js';

interface Rule<Reading, Text> {
  id: string;
  compares: string;
  fires: (reading: Reading) => boolean;
  sentence: (text: Text, words: Words) => string;
}
interface Price {
  price?: number;
  base?: number;
  before: number[];
  stock: string;
  available: unknown;
  options: ViewOptions;
}
interface Label { change: string; stock: string; price: string; limit: number; first: boolean }

// From 20.20 to 19.19 is five percent, and in binary numbers a little less.
export const reaches = (was: number, price: number, percent: number) => Math.abs(price - was) * 100 >= percent * was * (1 - 1e-9);
const moved = ({ price, base, options }: Price) => price !== undefined && base !== undefined && price !== base && reaches(base, price, options.percent ?? 0);

const rules: Rule<Price, Label>[] = [
  {
    id: 'below', compares: 'price',
    fires: ({ price, before, options: { below } }) => !!below && price !== undefined && price < below && (before.findLast(value => value !== below) ?? Infinity) > below,
    sentence: ({ price, limit, first }, { t }) => first ? t('{0}，已低于你设的 {1}', [price, limit]) : t('{0}，低于你设的 {1}', [price, limit])
  },
  {
    id: 'cheaper', compares: 'price',
    fires: reading => moved(reading) && reading.price! < reading.base! && reading.price! < reading.before.at(-1)!,
    sentence: ({ change }, { t }) => t('降价：{0}', [change])
  },
  {
    id: 'restock', compares: 'available',
    fires: ({ stock, available }) => !!stock && available === true,
    sentence: ({ stock }) => stock
  },
  {
    id: 'any', compares: 'price, available',
    fires: reading => !!reading.stock || moved(reading),
    sentence: ({ change }) => change
  },
  {
    id: 'stock', compares: 'available',
    fires: ({ stock }) => !!stock,
    sentence: ({ stock }) => stock
  }
];

export function priceNotice(reading: Price) {
  const { when = 'any', below } = reading.options;
  const enabled = below ? ['below', ...(when === 'any' ? ['stock'] : when === 'restock' ? ['restock'] : [])] : [when];
  return rules.find(rule => enabled.includes(rule.id) && rule.fires(reading));
}
