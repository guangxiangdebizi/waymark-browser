import { pressShortcut } from './execution/CdpExecutor.js';
import clipboard from 'clipboardy';
import type { ClipboardCapability, ClipboardPasteInput } from './ClipboardProvider.js';
import type { CapabilityManifest } from '../core/options.js';
import { pasteOnce } from './pasteInsertion.js';

export class SystemClipboardProvider implements ClipboardCapability {
  readonly manifest: CapabilityManifest = { id: 'action.clipboard.system', version: '0.2.0', kind: 'action', runtime: 'node', dataEgress: 'local-only', description: 'Opt-in Windows clipboard integration. This mode intentionally shares clipboard state with other applications.' };
  constructor(private settleMs: number) {}
  async invoke({ page, text }: ClipboardPasteInput): Promise<void> {
    await this.write(text);
    await pasteOnce(page, text, this.settleMs, () => pressShortcut(page, 'v'));
  }
  read(): Promise<string> { return clipboard.read(); }
  async write(text: string): Promise<void> { await clipboard.write(text); }
  async clear(): Promise<void> { await clipboard.write(''); }
}
