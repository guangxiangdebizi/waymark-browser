import type { Words } from './context.js';
import type { Starter } from './starter.js';

/**
 * Why a run stopped at its draft although a person had allowed its schedule more (#476): it would have taken effect with
 * something that person has not seen. Several of these may hold at once. The names are those of the form, in the
 * language of the interface.
 */
export interface Held {
  /** Inputs that are not what the person saw. A password has no values here. */
  changed?: Array<{ key: string; name: string; was?: string; is?: string }>;
  account?: { was: string; is: string };
  /** Files named by the inputs that have another size or time now. */
  files?: string[];
  /** Filled in when the run began, from the run before it or with the files that came. */
  open?: Array<{ key: string; name: string; is?: string }>;
  /** Who changed the inputs or the account, as far as they said. */
  by?: string;
  /** Who started it out of its turn, by itself or by starting the schedule before it. */
  early?: Pick<Starter, 'name'>;
  /** Of the grant it was held against: a later one has settled it. */
  grantAt: string;
}

/** A run of a schedule that stopped at its draft: which run of the recipe it is, and why, where a person had allowed more. */
export interface Draft { run: string; held?: Held }
/** Whether a run waits there for a person (#504). It has not ended, so what comes after it waits as well (chain.ts). */
export const atDraft = ({ status, code }: { status?: string; code?: string }): boolean => status === 'interrupted' && code === 'GATED';
export const draftText = (held: Held | undefined, words: Words): string => held ? heldText(held, words) : words.t('做到草稿就停了。你允许后它从这里接着做，排在它后面的任务也一起等着。');

/** The reasons in sentences, and what came of them. `ahead`: no run has stopped for it yet. */
export function heldText({ changed = [], account, files, open, by, early }: Held, { t, locale, profile = name => name }: Words, ahead = false): string {
  const names = [...changed.map(({ name }) => name), ...(account ? [t('账号')] : [])].join(t('、')), program = t('某个程序');
  return [
    names && t('{0} 在你允许之后改了：{1}。', [by ?? program, names]),
    account && t('账号从 {0} 换成了 {1}。', [profile(account.was), profile(account.is)]),
    files?.length && t('文件在你允许之后变了：{0}。', [files.join(t('、'))]),
    open?.length && t('这次填进来的内容你还没看过：{0}。', [open.map(({ name }) => name).join(t('、'))]),
    early && t('{0} 提前启动了它。', [early.name ?? program]),
    ahead ? t('你看过并允许之前，它只做到草稿。') : t('所以停在草稿，等你看一眼。')
  ].filter(Boolean).join(/^(?:zh|ja)/.test(locale) ? '' : ' ');
}
