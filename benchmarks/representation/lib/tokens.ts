import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Tiktoken } from 'js-tiktoken/lite';
import cl100k from 'js-tiktoken/ranks/cl100k_base';
import o200k from 'js-tiktoken/ranks/o200k_base';

/**
 * Exact BPE token counts with js-tiktoken (a JavaScript port of OpenAI's tiktoken, ranks bundled in the package, no
 * network). Special-token strings such as <|endoftext|> are encoded as ordinary text (allowed and disallowed sets
 * empty) so that page text can never abort a count. Never estimated from characters.
 */
export const TOKENIZERS = ['cl100k_base', 'o200k_base'] as const;
export type TokenizerName = typeof TOKENIZERS[number];

const encoders: Record<TokenizerName, Tiktoken> = { cl100k_base: new Tiktoken(cl100k), o200k_base: new Tiktoken(o200k) };

export function countTokens(text: string, tokenizer: TokenizerName): number {
  return encoders[tokenizer].encode(text, [], []).length;
}

export function countAll(text: string): Record<TokenizerName, number> {
  return { cl100k_base: countTokens(text, 'cl100k_base'), o200k_base: countTokens(text, 'o200k_base') };
}

/** Package name, version and SHA-256 of each rank file, for the run manifest. */
export function tokenizerProvenance() {
  const require = createRequire(import.meta.url);
  // The package does not export ./package.json; dist/lite.cjs sits one level below the package root.
  const root = dirname(dirname(require.resolve('js-tiktoken/lite')));
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string; version: string };
  const ranks = Object.fromEntries(TOKENIZERS.map(name => {
    const file = join(root, 'dist', 'ranks', `${name}.js`);
    return [name, { file: `js-tiktoken/dist/ranks/${name}.js`, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') }];
  }));
  return { implementation: pkg.name, version: pkg.version, specialTokens: 'encoded as ordinary text', ranks };
}
