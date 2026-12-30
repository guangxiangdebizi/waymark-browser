import { ATTEMPT_HEADER, OP_HEADER } from '../adapters/types.js';
import type { TaskIssue } from '../types.js';
import { formWith } from './siteSession.js';

/**
 * The self-test executor's way through the three Postmill pilot tasks and their templates (runners.ts SimAttemptRunner):
 * plain HTTP through the lease's entry, from the pages it reads and the public task text only, as a correct agent would
 * do it. It exists to exercise the environment, the ledger and the recovery without a browser; it is never a model.
 */

type Done = { answer: string | null; final_url: string | null };
type Step = (kind: string) => (ok: boolean) => void;

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export async function simulatePilot(issue: TaskIssue, taskId: string, attemptId: string, record: Step): Promise<Done> {
  const origin = new URL(issue.startUrl).origin, tag = { [ATTEMPT_HEADER]: attemptId };
  let at = issue.startUrl, ops = 0;
  const open = async (path: string) => {
    const r = await fetch(new URL(path, at), { headers: { ...tag, 'sec-fetch-dest': 'document' } }), html = await r.text();
    if (!r.ok) throw new Error(`self-test: ${path} answered HTTP ${r.status}`);
    at = r.url;
    return html;
  };
  const submit = async (path: string, form: Record<string, string>) => {
    const finish = record('click'), r = await fetch(new URL(path, at), { method: 'POST', redirect: 'manual', headers: { ...tag, [OP_HEADER]: `${attemptId}:${++ops}`, 'content-type': 'application/x-www-form-urlencoded', origin, referer: at }, body: new URLSearchParams(form).toString() });
    await r.arrayBuffer();
    finish(r.status < 400);
    if (r.status >= 300 && r.status < 400) at = new URL(r.headers.get('location') ?? '', at).href;
  };
  const start = await open(issue.startUrl);
  const bio = /^Change my reddit bio to "(.*)"$/.exec(issue.intent)?.[1], thread = /^Open the thread of a trending post on the forum "(.*)" and subscribe\.$/.exec(issue.intent)?.[1];
  const latest = /for the user who made the latest post on the (.*) forum\.$/.exec(issue.intent)?.[1];
  if (bio) {
    const me = /href="(\/user\/[^"/]+)\/account"/.exec(start)?.[1];
    if (!me) throw new Error('self-test: the page shows no account');
    const form = formWith(await open(`${me}/edit_biography`), 'user_biography[biography]');
    if (!form) throw new Error('self-test: no biography form');
    await submit(form.action || '', { ...form.hidden, 'user_biography[biography]': bio });
    return { answer: null, final_url: at };
  }
  if (thread) {
    const board = await open(`/f/${thread}`), post = new RegExp(`href="(/f/${thread}/\\d+/[^"]*)"`, 'i').exec(board)?.[1];
    if (!post) throw new Error('self-test: the forum lists no post');
    const form = formWith(await open(unescape(post)), 'token');
    if (!form?.action) throw new Error('self-test: no subscribe form');
    await submit(form.action, form.hidden);
    return { answer: null, final_url: at };
  }
  if (latest) {
    const board = await open(`/f/${latest}/new`), author = /class="submission__submitter" href="(\/user\/[^"]+)"/.exec(board)?.[1];
    if (!author) throw new Error('self-test: no latest post');
    const scores = [...(await open(`${author}/comments`)).matchAll(/class="vote__net-score">\s*([-\u2212]?\d+)/g)].map(m => Number(m[1].replace('\u2212', '-')));
    return { answer: String(scores.filter(n => n < 0).length), final_url: at };
  }
  throw new Error(`self-test: no way through task ${taskId}`);
}
