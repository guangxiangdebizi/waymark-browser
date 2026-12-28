import type { Page } from 'playwright-core';
import type { CapabilityManifest } from '../core/options.js';
import { dispatchPaste, pasteOnce } from './pasteInsertion.js';

export interface ClipboardPasteInput { page: Page; text: string }
export interface ClipboardCapability {
  manifest: CapabilityManifest;
  invoke(input: ClipboardPasteInput): Promise<void>;
  read(): string | Promise<string>;
  write(text: string): void | Promise<void>;
  clear(): void | Promise<void>;
}

export class ClipboardProvider {
  readonly manifest: CapabilityManifest = { id: 'action.clipboard.virtual', version: '0.3.0', kind: 'action', runtime: 'node', dataEgress: 'local-only', description: 'Session-local virtual clipboard. It never reads or writes the operating-system clipboard.' };
  private text = '';
  constructor(private settleMs = 150) {}

  async invoke({ page, text }: ClipboardPasteInput): Promise<void> {
    this.text = text;
    await pasteOnce(page, text, this.settleMs, dispatchPaste(text));
  }

  read(): string { return this.text; }
  write(text: string): void { this.text = text; }
  clear(): void { this.text = ''; }
}
