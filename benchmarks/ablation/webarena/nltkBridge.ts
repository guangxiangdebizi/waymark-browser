import { spawnSync } from 'node:child_process';
import type { Tokenizer } from './official.js';

/**
 * NLTK word_tokenize from the pinned WebArena Python environment (review r6 §6.3 W2: a separate Python 3.10 venv with
 * the original requirements and the NLTK resources installed beforehand). The official must_include uses it for a
 * one-character reference (so "0" does not match "10"); punkt sentence splitting decides whether a final "0." is split,
 * which no regex reproduces, so the port asks the real tokenizer instead of approximating it.
 * The Python process runs isolated (-I) and gets the text on stdin; nothing is downloaded at scoring time.
 */
const SCRIPT = 'import json,sys\nfrom nltk.tokenize import word_tokenize\nprint(json.dumps([word_tokenize(t) for t in json.load(sys.stdin)]))';

export function nltkTokenizer(python: string, nltkData?: string): NonNullable<Tokenizer> & { version: () => string } {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', ...(nltkData ? { NLTK_DATA: nltkData } : {}) };
  const run = (texts: string[]): string[][] => {
    const result = spawnSync(python, ['-I', '-c', SCRIPT], { input: JSON.stringify(texts), env, encoding: 'utf8', timeout: 60_000 });
    if (result.status !== 0) throw new Error(`NLTK tokenizer failed (${result.status}): ${String(result.stderr).trim().split('\n').at(-1)}`);
    return JSON.parse(result.stdout) as string[][];
  };
  const tokenize = ((text: string) => run([text])[0]) as NonNullable<Tokenizer> & { version: () => string };
  tokenize.version = () => {
    const result = spawnSync(python, ['-I', '-c', 'import nltk; print(nltk.__version__)'], { env, encoding: 'utf8', timeout: 60_000 });
    return String(result.stdout).trim();
  };
  return tokenize;
}
