import type { TargetWay } from '../../core/plaza/sitePack.js';

/**
 * What the recipe runner needs of a browser, and nothing more: the runner decides, the driver does. The real driver
 * (runtimeDriver.ts) goes through the browser runtime, so humanised input, evidence screenshots, the upload allowlist
 * and redaction stay as they are; the tests drive an offline fake back office through the same port.
 */

export type ActKind = 'click' | 'check' | 'hover' | 'fill' | 'type' | 'select' | 'press';

/** What a probe saw of one element. `found: false` and nothing else when no way matched. */
export interface ElementState { found: boolean; visible?: boolean; enabled?: boolean; checked?: boolean; text?: string; value?: string }

/**
 * Where the rows of a list are: a dotted path into the rendered page's state (`state`), or the page's own response while
 * it loads (`response`, a path prefix of its address, and `path` into its JSON). Waymark never calls the address itself.
 */
export interface RowsSpec { state?: string; response?: string; path?: string }

export interface RowsRead {
  rows: unknown[];
  /** The page had more rows than were asked for. */
  more?: true;
  url: string;
  title?: string;
  status?: number;
  /** The site answered with a challenge: captchas are the person's, so the visit to the site ends. */
  challenge?: boolean;
  /** The `code` of the JSON the rows came from, for refusals a site says in its answer. */
  code?: number;
  /** Selectors of the pack's refusals that are on the page. */
  matched?: string[];
}

export interface RecipePage {
  /** The address the tab shows now. */
  url(): Promise<string>;
  navigate(url: string, timeoutMs: number): Promise<{ url: string; status?: number; challenge?: boolean }>;
  /** One way to find the target. Throws TARGET_NOT_FOUND when nothing matches, so the runner can try the next way. `content`: the recipe says that the value is a text for readers. */
  act(kind: ActKind, way: TargetWay | undefined, value: string | undefined, timeoutMs: number, content?: boolean): Promise<void>;
  upload(way: TargetWay, files: string[], timeoutMs: number): Promise<void>;
  /** `timeoutMs`: how long a page that does not answer is waited for. What is not there is answered at once. */
  probe(way: TargetWay, timeoutMs?: number): Promise<ElementState>;
  /** Opens `url` and reads rows as `spec` says; `selectors` are looked for on the page as well. */
  readRows(url: string, spec: RowsSpec, options: { timeoutMs: number; max: number; selectors?: string[] }): Promise<RowsRead>;
  screenshot(): Promise<Buffer | undefined>;
}

export interface RecipeDriver {
  /**
   * Holds the profile for the whole run: idle reclaim and memory parking leave its browser open between phases, where a
   * tab sits unused while a person looks at a draft or an upload is processed. The returned function lets go.
   */
  hold(profile: string, run: string): () => void;
  /** The run's own tab in that profile. A second call after the tab was lost opens a new one. */
  open(profile: string, run: string): Promise<RecipePage>;
  /** The browser of a profile, and the country it reaches these sites from, as far as they are known. Nothing is asked for it. */
  madeWith?(profile: string, origins: readonly string[]): { browser?: string; exit?: string };
  /** The run is over. `keep`: its tab stays for the person who looks at it or goes on with the run. Answers with the tab that stays. */
  close?(run: string, keep: boolean): Promise<number | undefined>;
}

/** Visits of sites, paced per site and exit by the schedules' pacer (src/schedules/visits.ts RunVisits). */
export interface RecipeVisits {
  enter(url: string, profile: string, pauseMs?: number): Promise<void>;
  /** The site refused: it rests for every schedule. Always throws. */
  refused(url: string, profile: string, reason: string): never;
  /** The run is through with the sites this profile is on, and others may go there. */
  done(profile: string): void;
}
