import { createPublicKey, randomUUID, verify, type KeyObject } from 'node:crypto';
import type { Express } from 'express';
import { z } from 'zod';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { activeTask, type TaskStore } from './TaskStore.js';
import { openHelp, type HelpRequest, type HumanHelp } from './HumanHelp.js';

const opaque = z.string().regex(/^[0-9a-f]{64}$/);
const binding = {
  instance: z.uuidv4(), owner: opaque, conversation: opaque, task: z.string().regex(/^[0-9a-f]{8}$/),
  page: z.number().int().positive(), flow: z.uuidv4(), issuedAt: z.number().int().positive()
};
const bound = { ...binding, request: z.uuidv4() };
const statement = z.discriminatedUnion('op', [
  z.strictObject({ ...binding, op: z.literal('open') }),
  z.strictObject({ ...bound, op: z.literal('status') }),
  z.strictObject({ ...bound, op: z.literal('return'), event: opaque, intent: z.literal('owner-explicit-handback') }),
  z.strictObject({ ...bound, op: z.literal('verify'), receipt: z.uuidv4(), read: z.literal('fresh'),
    signedIn: z.literal(true), account: z.literal('expected') })
]);
type Claim = z.infer<typeof statement>;
const envelope = z.strictObject({
  payload: z.string().max(4096).regex(/^[\w-]+$/),
  signature: z.string().regex(/^[\w-]{86}$/)
});

function authenticate(body: unknown, publicKey: KeyObject): Claim {
  const { payload, signature } = envelope.parse(body);
  const signed = Buffer.from('waymark.host-login.v1.' + payload, 'ascii');
  if (!verify(null, signed, publicKey, Buffer.from(signature, 'base64url'))) throw new Error();
  const claim = statement.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
  const age = Date.now() - claim.issuedAt;
  if (age < -5000 || age > 60000) throw new Error();
  return claim;
}

interface Flow {
  owner: string; conversation: string; item: HelpRequest; expiresAt: number; receipt?: string;
  event?: string;
}

type HostRuntime = Pick<BrowserRuntime, 'tabOwnership' | 'getPage'> & Partial<Pick<BrowserRuntime, 'signInWarning'>>;

// Only a trusted chat host can create a remotely completable request. No owner identifiers,
// signed messages or verification receipts enter the task stream, desktop or MCP result.
class HostLogins {
  readonly instance = randomUUID();
  private readonly flows = new Map<string, Flow>();
  private readonly events = new Map<string, string>();

  constructor(private readonly tasks: TaskStore, private readonly help: HumanHelp, private readonly runtime: HostRuntime) {
    tasks.on('removed', (id: string) => {
      for (const [key, flow] of this.flows) {
        if (flow.item.taskId !== id) continue;
        if (flow.event) this.events.delete(flow.event);
        this.flows.delete(key);
      }
    });
  }

  private owns({ task, page }: Claim, allowResumable = false) {
    const current = this.tasks.get(task);
    const live = current && (activeTask(current) || (allowResumable && current.status === 'idle' && this.tasks.keepIdle()));
    if (!live) return false;
    const ownerId = this.runtime.tabOwnership.get(page)?.taskId;
    if (ownerId === task) return true;
    if (!allowResumable || !ownerId) return false;
    const ownerTask = this.tasks.get(ownerId);
    return Boolean(ownerTask && activeTask(ownerTask) && ownerTask.groupId === current.groupId);
  }

  async accept(claim: Claim) {
    const { owner, conversation, page, task, flow: key } = claim;
    if (this.instance !== claim.instance) return;
    if (!this.flows.has(key) && claim.op === 'open') {
      if (!this.owns(claim)) return;
      const [tab, warning] = await Promise.all([this.runtime.getPage(page), this.runtime.signInWarning?.({ page })]);
      // Recheck after the only yield: concurrent retries must not mint two prompts.
      if (tab.isClosed() || !this.owns(claim) || Date.now() - claim.issuedAt > 60000) return;
      if (!this.flows.has(key)) {
        if (this.help.pending(page) || this.help.awaitingAccount(page)) return;
        const item = this.help.requestHostLogin(task, page, warning);
        this.flows.set(key, { owner, conversation, item, expiresAt: Date.now() + 600000 });
      }
    }
    const flow = this.flows.get(key);
    if (!flow || flow.owner !== owner || flow.conversation !== conversation) return;
    const { item, expiresAt } = flow;
    if (item.taskId !== task || item.page !== page || (claim.op !== 'open' && claim.request !== item.id)) return;
    if (claim.op === 'return') {
      const used = this.events.get(claim.event);
      if (used && used !== key) return;
      if (openHelp(item)) {
        if (Date.now() >= expiresAt || !this.owns(claim, true)) return;
        this.events.set(claim.event, key);
        flow.event = claim.event;
        this.help.finish(item.id, 'resolved');
      }
    }
    if (claim.op === 'verify') {
      if (item.status !== 'resolved' || flow.receipt !== claim.receipt || !this.owns(claim, true)) return;
      if (item.accountCheck === 'required') this.help.verifyAccount(item);
    }
    const check = item.status === 'resolved' && item.accountCheck === 'required';
    if (check) flow.receipt ??= randomUUID();
    return {
      request: item.id, status: item.status, expiresAt, expired: openHelp(item) && Date.now() >= expiresAt,
      ...(check ? { receipt: flow.receipt } : {}), ready: item.accountCheck === 'verified' && !!this.owns(claim, true)
    };
  }
}

export function attachHostLogin(app: Express, tasks: TaskStore, help: HumanHelp, runtime: HostRuntime,
                               spki = process.env.WAYMARK_HANDBACK_PUBLIC_KEY) {
  if (!spki) return;
  const key = createPublicKey({ key: Buffer.from(spki, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Host handback requires an Ed25519 public key');
  const service = new HostLogins(tasks, help, runtime);
  const path = '/api/host-login';
  app.get(path, (_req, res) => res.set('Cache-Control', 'no-store').json({ instance: service.instance }));
  app.post(path, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.get('origin') || req.get('sec-fetch-site')) return res.sendStatus(403);
    let claim: Claim;
    try { claim = authenticate(req.body, key); }
    catch { return res.sendStatus(403); }
    try {
      const result = await service.accept(claim);
      if (result) return res.json(result);
    } catch { /* A missing, stopped or replaced tab is not a valid target. */ }
    return res.sendStatus(409);
  });
}
