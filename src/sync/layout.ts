/**
 * The names in the storage (#123):
 *
 *   keys/<key id>.json                                     salts, signed (keys.ts)
 *   p/<profile tag>/lease/<computer>-<number>.wmk          who has the profile open, one file per computer and change
 *   p/<profile tag>/lease/now.wmk                          the same in one object, where the storage swaps versions
 *   p/<profile tag>/versions/<number>-<computer>-<id>.wmk  one file per version
 *   p/<profile tag>/versions/<number>.wmk                  the same where the storage lets only one of two writers in
 *   p/<profile tag>/content/<content id>.wmk               pieces of files, named by what is in them
 *
 * Nothing is ever written twice under one name by two computers. A provider that meets two files of one name keeps
 * both and adds something of its own to one (" (1)", "-LAPTOP", ".sync-conflict-…"), so what follows a name is allowed.
 */
export const KEY_FOLDER = 'keys';
const root = (tag: string) => `p/${tag}`;
export const leaseFolder = (tag: string): string => `${root(tag)}/lease`;
export const versionFolder = (tag: string): string => `${root(tag)}/versions`;
export const contentFolder = (tag: string): string => `${root(tag)}/content`;
export const PROFILES = 'p';

const digits = (value: number, length: number) => String(value).padStart(length, '0');
export const claimName = (writer: string, seq: number): string => `${writer}-${digits(seq, 10)}.wmk`;
export const versionName = (gen: number, writer?: string, id?: string): string => writer ? `${digits(gen, 8)}-${writer}-${id}.wmk` : `${digits(gen, 8)}.wmk`;
export const contentName = (id: string): string => `${id}.wmk`;

export interface NamedClaim { file: string; writer: string; seq: number }
export function parseClaim(file: string): NamedClaim | undefined {
  const match = /^([0-9a-f]{12})-(\d{10})(?!\d)/.exec(file);
  return match && !partial(file) ? { file, writer: match[1], seq: Number(match[2]) } : undefined;
}

/** `exact`: the name Waymark gave it, not one a provider made of it. */
export interface NamedVersion { file: string; gen: number; writer?: string; id?: string; exact: boolean }
export function parseVersion(file: string): NamedVersion | undefined {
  const match = /^(\d{8})(?!\d)(?:-([0-9a-f]{12})-([0-9a-f]{32}))?/.exec(file);
  return match && !partial(file) ? { file, gen: Number(match[1]), ...(match[2] ? { writer: match[2], id: match[3] } : {}), exact: file === `${match[0]}.wmk` } : undefined;
}

export const parseContent = (file: string): string | undefined => partial(file) ? undefined : /^([0-9a-f]{40})/.exec(file)?.[1];

/** A download that is still going on. */
const partial = (file: string) => /\.(?:tmp|part|partial|crdownload)$|^~/i.test(file);
