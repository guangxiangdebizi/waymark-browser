import { createHmac } from 'node:crypto';
import type { Notice } from '../core/notifications.js';

/**
 * How each chat service wants a message (#111). One entry is one service; nothing outside this table knows any of them.
 * Checked in December 2026 against the services' own documentation, linked at each entry.
 */
export interface WebhookRequest { url: URL; headers?: Record<string, string>; body: string }
export interface WebhookFormat {
  id: string;
  label: string;
  /** Hosts whose addresses are of this kind, so that nobody has to choose. */
  hosts: readonly string[];
  /** The service has a signing secret for its bots. */
  signs: boolean;
  request(notice: Notice, to: { url: URL; secret?: string; now: number }): WebhookRequest;
  /** Services that answer HTTP 200 to everything say in this field of the body whether the message was taken. */
  result?: { field: string; ok: number; message: string };
}

const hmac = (key: string, data: string) => createHmac('sha256', key).update(data).digest();
const whole = ({ title, lines, link }: Notice) => [title, ...lines, ...(link ? [link] : [])].join('\n');
/** Texts longer than a service takes are cut at the end, where the least is. */
const within = (value: string, limit: number) => value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;

export const WEBHOOK_FORMATS: readonly WebhookFormat[] = [
  {
    // https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot: the text to sign is the key, and the message is empty.
    id: 'feishu', label: 'Feishu / Lark', hosts: ['open.feishu.cn', 'open.larksuite.com', 'open.larkoffice.com'], signs: true, result: { field: 'code', ok: 0, message: 'msg' },
    request(notice, { url, secret, now }) {
      const timestamp = String(Math.floor(now / 1000));
      return { url, body: JSON.stringify({ ...(secret ? { timestamp, sign: hmac(`${timestamp}\n${secret}`, '').toString('base64') } : {}), msg_type: 'text', content: { text: whole(notice) } }) };
    }
  },
  {
    // https://help.dingtalk.io/zh/open/dingstart/customize-robot-security-settings.md
    id: 'dingtalk', label: 'DingTalk', hosts: ['oapi.dingtalk.com', 'oapi.dingtalk.io'], signs: true, result: { field: 'errcode', ok: 0, message: 'errmsg' },
    request(notice, { url, secret, now }) {
      const to = new URL(url);
      if (secret) { to.searchParams.set('timestamp', String(now)); to.searchParams.set('sign', hmac(secret, `${now}\n${secret}`).toString('base64')); }
      return { url: to, body: JSON.stringify({ msgtype: 'text', text: { content: whole(notice) }, at: { isAtAll: false } }) };
    }
  },
  {
    // https://developer.work.weixin.qq.com/document/path/91770: at most 2048 bytes of text.
    id: 'wecom', label: 'WeCom', hosts: ['qyapi.weixin.qq.com'], signs: false, result: { field: 'errcode', ok: 0, message: 'errmsg' },
    request: (notice, { url }) => ({ url, body: JSON.stringify({ msgtype: 'text', text: { content: within(whole(notice), 680) } }) })
  },
  {
    // https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks
    id: 'slack', label: 'Slack', hosts: ['hooks.slack.com', 'hooks.slack-gov.com'], signs: false,
    request: (notice, { url }) => ({ url, body: JSON.stringify({ text: whole(notice).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }) })
  },
  {
    // https://docs.discord.com/developers/resources/webhook: 2000 characters; nobody is mentioned, whatever a name says.
    id: 'discord', label: 'Discord', hosts: ['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com'], signs: false,
    request: (notice, { url }) => ({ url, body: JSON.stringify({ content: within(whole(notice), 2000), allowed_mentions: { parse: [] } }) })
  },
  {
    // https://github.com/Finb/bark-server/blob/master/docs/API_V2.md. The app shows its address with a sample text behind the key.
    id: 'bark', label: 'Bark', hosts: ['api.day.app'], signs: false, result: { field: 'code', ok: 200, message: 'message' },
    request(notice, { url }) {
      const to = new URL(url);
      if (this.hosts.includes(to.hostname)) to.pathname = `/${to.pathname.split('/')[1] ?? ''}`;
      return { url: to, body: JSON.stringify({ title: notice.title, body: notice.lines.join('\n') || notice.title, group: 'Waymark', ...(notice.link ? { url: notice.link } : {}), ...(notice.urgent ? { level: 'timeSensitive' } : {}) }) };
    }
  },
  {
    // For programs of one's own: the fields, and a signature over "<timestamp>.<body>" (docs/notifications.md).
    id: 'generic', label: 'Webhook (JSON)', hosts: [], signs: true,
    request(notice, { url, secret, now }) {
      const body = JSON.stringify({ source: 'waymark', title: notice.title, text: whole(notice), events: notice.facts }), timestamp = String(Math.floor(now / 1000));
      return { url, body, ...(secret ? { headers: { 'X-Waymark-Timestamp': timestamp, 'X-Waymark-Signature': `sha256=${hmac(secret, `${timestamp}.${body}`).toString('hex')}` } } : {}) };
    }
  }
];

const GENERIC = WEBHOOK_FORMATS.at(-1)!;
export const webhookFormat = (id: string): WebhookFormat | undefined => WEBHOOK_FORMATS.find(format => format.id === id);
/** The format a channel names, or the one its address belongs to. */
export function formatOf({ type, url }: { type?: string; url: string }): WebhookFormat {
  const host = new URL(url).hostname.toLowerCase();
  return (type ? webhookFormat(type) : WEBHOOK_FORMATS.find(({ hosts }) => hosts.includes(host))) ?? GENERIC;
}
