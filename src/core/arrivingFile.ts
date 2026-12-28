/** A file the browser is receiving for a page, whoever tells of it: Playwright, or the desktop window for its own tabs. */
export interface ArrivingFile {
  name: string;
  url: string;
  contentType?: string;
  /** Where the browser has put it, once all of it is there. Rejects with a sentence that says why it did not arrive. */
  path(): Promise<string>;
  cancel(): Promise<void>;
  /** Lets go of whatever the browser still keeps of it. */
  dispose(): Promise<void>;
  /** Hears that Waymark takes it, with the status `running`, and what became of it; nothing when somebody stopped it. */
  told?(file: KeptFile | undefined): void;
}

/** The part of a download's record (src/browser/Downloads.ts) that a person is told. */
export interface KeptFile { id: string; name: string; path?: string; status: 'saved' | 'quarantined' | 'running' | 'not_saved' }

/**
 * The desktop window tells of the files its tabs receive. `tab` is the native tab the file belongs to. `worked` says
 * whether an agent has worked in a tab: in one that only a person uses, the person is asked where the file goes.
 */
export interface FileSurface { onFile(listener: (tab: number, file: ArrivingFile) => void, worked: (tab: number) => boolean): void }

export const CUT_SHORT = 'It was cancelled, or its browser was closed, before the whole file had arrived.';
export const notFinished = (reason: string): string => `The browser could not finish it: ${reason}`;
