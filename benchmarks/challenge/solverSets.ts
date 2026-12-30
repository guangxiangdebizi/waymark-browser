import { random } from './seed.js';

/**
 * Four kinds of challenge, drawn by the page itself from a seed. They are made here for this measurement and are no
 * copy of a provider's. The server knows the answer and judges the first one it gets. The solvers see pixels only;
 * that a script of the page draws them is nothing they read.
 */
export const SOLVER_KINDS = ['text_image', 'slider', 'slider_reveal', 'click_sequence'] as const;
export type SolverKind = typeof SOLVER_KINDS[number];
export interface Sample { kind: SolverKind; index: number; /** Faint, middling or heavy noise; when the gap shows itself; for ordered clicks the number of characters. */ level: string; html: string; judge(answer: string): boolean; /** How far off an answer is, where that is a number of pixels. */ miss?(answer: string): number }

const FONTS = ['Arial', 'Georgia', 'Courier New', 'Verdana', 'Trebuchet MS', 'Times New Roman'];
// Without characters that people mix up as well: 0 O 1 I l 5 S 8 B 2 Z.
const LETTERS = 'ACDEFGHJKLMNPQRTUVWXY34679';
const HAN = '天地人山水火木金土日月星云风雨雪花草树石田禾米竹刀弓车马牛羊鱼鸟虫门户口手足目耳心力大小上下左右中东西南北';
const page = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font:16px sans-serif;margin:40px}</style></head><body>${body}</body></html>`;
const SEND = `const send = (answer, done) => fetch(location.pathname, { method: 'POST', body: JSON.stringify(answer) }).then(r => r.text()).then(text => { document.title = 'Shop'; document.body.innerHTML = '<h1>' + text + '</h1><p>Your basket is empty.</p>'; });`;

function textImage(seed: string, index: number): Sample {
  const r = random(`${seed}/text/${index}`), level = index % 3, text = Array.from({ length: r.int(4, 5) }, () => r.pick([...LETTERS])).join(''), font = r.pick(FONTS);
  const marks = [...text].map((char, i) => ({ char, x: 18 + i * 30 + r.int(-3, 3), y: 44 + r.int(-5, 5), turn: r.int(-10 - 6 * level, 10 + 6 * level) / 57.3, size: r.int(30, 36) }));
  const lines = Array.from({ length: level * 3 }, () => [r.int(0, 60), r.int(4, 60), r.int(110, 180), r.int(4, 60)]), dots = Array.from({ length: level * 60 }, () => [r.int(0, 180), r.int(0, 64)]);
  return {
    kind: 'text_image', index, level: ['clean', 'some noise', 'heavy noise'][level], judge: answer => answer.toUpperCase() === text,
    html: page('Security check', `<h1>Security check</h1><form><p>Type the characters in the picture</p><img id="captcha-img" alt="captcha" width="180" height="64"> <input name="captcha"> <button type="submit">Submit</button></form><script>${SEND}
      const c = document.createElement('canvas'); c.width = 180; c.height = 64; const g = c.getContext('2d'); g.fillStyle = '#f4f6fa'; g.fillRect(0, 0, 180, 64);
      for (const m of ${JSON.stringify(marks)}) { g.save(); g.translate(m.x, m.y); g.rotate(m.turn); g.font = 'bold ' + m.size + 'px ${font}'; g.fillStyle = '#24406e'; g.fillText(m.char, 0, 0); g.restore(); }
      g.strokeStyle = '#7a8fb5'; for (const [a, b, x, y] of ${JSON.stringify(lines)}) { g.beginPath(); g.moveTo(a, b); g.lineTo(x, y); g.stroke(); } g.fillStyle = '#5a6f95'; for (const [x, y] of ${JSON.stringify(dots)}) g.fillRect(x, y, 2, 2);
      document.getElementById('captcha-img').src = c.toDataURL(); document.querySelector('form').onsubmit = event => { event.preventDefault(); send(document.querySelector('input').value.trim()); };</script>`)
  };
}

const REVEALS = ['on hover', 'on press', 'on hover, with the piece', 'on press, with the piece'];
/** `reveal`: the picture is whole until the pointer comes to the handle, or until it is held. */
function slider(seed: string, index: number, reveal = false): Sample {
  const r = random(`${seed}/${reveal ? 'reveal' : 'slider'}/${index}`), level = index % 3, gap = { x: r.int(100, 236), y: r.int(24, 92) }, size = 44;
  const shapes = Array.from({ length: 14 + 12 * level }, () => [r.int(0, 300), r.int(0, 160), r.int(12, 46), r.int(0, 360)]);
  const cut = `g.fillStyle = 'rgba(0,0,0,.5)'; g.fillRect(${gap.x}, ${gap.y}, ${size}, ${size}); g.strokeStyle = '#eee'; g.strokeRect(${gap.x} + .5, ${gap.y} + .5, ${size - 1}, ${size - 1});`, way = index % 4;
  const later = `${way > 1 ? `piece.style.visibility = 'hidden'; ` : ''}grip.addEventListener('${way % 2 ? 'mousedown' : 'mouseenter'}', () => { ${cut} piece.style.visibility = ''; }, { once: true });`;
  return {
    kind: reveal ? 'slider_reveal' : 'slider', index, level: reveal ? REVEALS[way] : ['few shapes', 'more shapes', 'many shapes'][level], judge: answer => Math.abs(Number(answer) - gap.x) <= 5, miss: answer => Math.round(Number(answer) - gap.x),
    html: page('Security check', `<h1>Security check</h1><div class="captcha-box"><p>Drag the slider to complete the puzzle</p><div style="position:relative;width:300px;height:160px"><canvas id="bg" width="300" height="160"></canvas><canvas id="piece" width="${size}" height="${size}" style="position:absolute;left:0;top:${gap.y}px"></canvas></div>
      <div class="slider-track" style="position:relative;width:300px;height:44px;margin-top:10px;background:#e4e7ee"><div class="slider-handle" id="grip" style="position:absolute;left:0;top:0;width:44px;height:44px;background:#3a7bd5;cursor:grab"></div></div></div><script>${SEND}
      const b = document.getElementById('bg'), g = b.getContext('2d'), p = document.getElementById('piece').getContext('2d'), grip = document.getElementById('grip');
      const sky = g.createLinearGradient(0, 0, 300, 160); sky.addColorStop(0, '#cfe3f7'); sky.addColorStop(1, '#8fb58a'); g.fillStyle = sky; g.fillRect(0, 0, 300, 160);
      for (const [x, y, s, h] of ${JSON.stringify(shapes)}) { g.fillStyle = 'hsl(' + h + ' 45% 55%)'; g.beginPath(); g.arc(x, y, s / 2, 0, 7); g.fill(); }
      p.drawImage(b, ${gap.x}, ${gap.y}, ${size}, ${size}, 0, 0, ${size}, ${size}); p.strokeStyle = '#fff'; p.lineWidth = 2; p.strokeRect(1, 1, ${size - 2}, ${size - 2});
      ${reveal ? later : cut}
      let from; const move = x => { const at = Math.max(0, Math.min(256, x - from)); grip.style.left = piece.style.left = at + 'px'; return at; };
      grip.addEventListener('mousedown', event => { from = event.clientX; }); addEventListener('mousemove', event => { if (from !== undefined) move(event.clientX); });
      addEventListener('mouseup', event => { if (from === undefined) return; const at = move(event.clientX); from = undefined; send(at); });</script>`)
  };
}

function orderedClick(seed: string, index: number): Sample {
  const r = random(`${seed}/clicks/${index}`), count = 3 + index % 3, chars = r.shuffle([...new Set(HAN)]).slice(0, count + 1), cells = r.shuffle([0, 1, 2, 3, 4, 5, 6, 7]).slice(0, chars.length);
  const marks = chars.map((char, i) => ({ char, x: 44 + (cells[i] % 4) * 76 + r.int(-8, 8), y: 52 + Math.floor(cells[i] / 4) * 88 + r.int(-10, 10), turn: r.int(-20, 20) / 57.3, hue: r.int(0, 360) })), wanted = marks.slice(0, count);
  const shapes = Array.from({ length: 16 }, () => [r.int(0, 320), r.int(0, 190), r.int(10, 40), r.int(0, 360)]);
  return {
    kind: 'click_sequence', index, level: `${count} characters`,
    judge: answer => { const points = JSON.parse(answer) as Array<[number, number]>; return points.length === count && points.every(([x, y], i) => Math.hypot(x - wanted[i].x, y - wanted[i].y) <= 24); },
    html: page('安全验证', `<h1>安全验证</h1><div class="captcha-click"><p>请依次点击：${wanted.map(mark => `【${mark.char}】`).join('')}</p><canvas id="c" width="320" height="190"></canvas><br><button>确定</button></div><script>${SEND}
      const c = document.getElementById('c'), g = c.getContext('2d'), points = []; g.fillStyle = '#dfe8ef'; g.fillRect(0, 0, 320, 190);
      for (const [x, y, s, h] of ${JSON.stringify(shapes)}) { g.fillStyle = 'hsl(' + h + ' 35% 78%)'; g.beginPath(); g.arc(x, y, s / 2, 0, 7); g.fill(); }
      g.textAlign = 'center'; g.textBaseline = 'middle'; for (const m of ${JSON.stringify(marks)}) { g.save(); g.translate(m.x, m.y); g.rotate(m.turn); g.font = 'bold 40px "Microsoft YaHei","Noto Sans CJK SC",sans-serif'; g.fillStyle = 'hsl(' + m.hue + ' 70% 28%)'; g.fillText(m.char, 0, 0); g.restore(); }
      c.onclick = event => { points.push([Math.round(event.offsetX), Math.round(event.offsetY)]); }; document.querySelector('button').onclick = () => send(JSON.stringify(points));</script>`)
  };
}

const MAKERS: Record<SolverKind, (seed: string, index: number) => Sample> = { text_image: textImage, slider: (seed, index) => slider(seed, index), slider_reveal: (seed, index) => slider(seed, index, true), click_sequence: orderedClick };
export const sample = (seed: string, kind: SolverKind, index: number): Sample => MAKERS[kind](seed, index);
