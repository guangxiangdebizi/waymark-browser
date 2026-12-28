import type { Frame, Page } from 'playwright-core';
import type { CdpSessionPort, PoolPage } from '../../core/cdpPort.js';
import { FrameSessionPool } from './FrameSessionPool.js';

/** The one pool of this process, over Playwright's pages. Playwright refuses a session for a frame that has none of its own. */
export const framePool = new FrameSessionPool<Page & PoolPage<Frame>, Frame>(
  async (page, frame) => await page.context().newCDPSession(frame ?? page) as unknown as CdpSessionPort
);
