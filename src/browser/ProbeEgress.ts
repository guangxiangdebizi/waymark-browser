import type { BrowserContext } from 'playwright-core';

/** Read inside Chromium's network stack without moving a tab or using its cookies. */
export async function chromiumEcho(context: BrowserContext, url: string): Promise<string> {
  const page = context.pages().find(candidate => !candidate.isClosed());
  if (!page) return '';
  const cdp = await context.newCDPSession(page);
  const timer = setTimeout(() => { void cdp.detach().catch(() => undefined); }, 5000);
  try {
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const { resource } = await cdp.send('Network.loadNetworkResource', { frameId: frameTree.frame.id, url, options: { disableCache: true, includeCredentials: false } });
    const refused = resource.httpStatusCode && resource.httpStatusCode !== 200 ? new Error(`HTTP ${resource.httpStatusCode}`) : undefined;
    if (!resource.stream) { if (refused) throw refused; return ''; }
    try {
      if (refused) throw refused;
      if (!resource.success) return '';
      const chunks: Buffer[] = [];
      let length = 0;
      for (;;) {
        const data = await cdp.send('IO.read', { handle: resource.stream, size: 8192 });
        const chunk = Buffer.from(data.data, data.base64Encoded ? 'base64' : 'utf8');
        length += chunk.length;
        if (length > 8192) return '';
        chunks.push(chunk);
        if (data.eof) return Buffer.concat(chunks, length).toString('utf8');
      }
    } finally { await cdp.send('IO.close', { handle: resource.stream }).catch(() => undefined); }
  } finally { clearTimeout(timer); await cdp.detach().catch(() => undefined); }
}
