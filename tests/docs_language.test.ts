import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uff00-\uffef]/u;

// Match only the literal that needs to be shown. Check the rest of the line as usual.
const examples = new Map<string, string>([
  // Bilibili's signed-out JSON response, quoted verbatim for comparison with a probe.
  ['docs/auth-status.md', '"message":"账号未登录"'],
  // The manifest example maps an exact source label to its zh-CN translation.
  ['docs/recipes.md', '{"zh-CN": {"Video file": "视频文件"}}'],
  // A working Chinese discovery query demonstrates multilingual tool lookup.
  ['docs/tool-profiles.md', '{"query": "验证码"}'],
  // These are the two literal search triggers in the skill's description.
  ['skills/waymark-hot-lists-and-trending-topics/SKILL.md', 'including 热榜 and 热搜.'],
]);

test('tracked English Markdown contains no stray CJK text', () => {
  // Git supplies slash-separated paths even on Windows. No shell globbing or quoted filenames.
  // A folder whose notes are written in any language says so in its .gitattributes: `*.md any-language`.
  const files = execFileSync('git', ['ls-files', '-z', '--', '*.md', ':(exclude,attr:any-language)'], { encoding: 'utf8' })
    .split('\0').filter(file => file && !file.includes('zh'));
  assert.ok(files.includes('README.md'), 'expected the repository Markdown files');
  const problems: string[] = [];
  for (const file of files) {
    const name = file.slice(file.lastIndexOf('/') + 1, -3);
    const sibling = file.replace(/\.md$/, '.zh-CN.md');
    const target = file.startsWith('docs/releases/')
      ? 'https://github.com/guangxiangdebizi/waymark-browser/blob/' + name + '/' + sibling
      : name + '.zh-CN.md';
    const link = '[简体中文](' + target + ')';
    const sample = examples.get(file);
    let linked = false, quoted = false;
    readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, index) => {
      if (!linked && index < (file === 'README.md' ? 16 : 5) && line.includes(link) && existsSync(sibling)) {
        linked = true;
        line = line.replace(link, '');
      }
      if (!quoted && sample && line.includes(sample)) {
        quoted = true;
        line = line.replace(sample, '');
      }
      if (cjk.test(line)) problems.push(file + ':' + (index + 1) + ': ' + line.trim());
    });
  }
  assert.deepEqual(problems, [], 'translate the prose or document a necessary literal');
});
