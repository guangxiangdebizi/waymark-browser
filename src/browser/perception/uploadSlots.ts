/**
 * Browser-side: which part of the page a file input belongs to. Shared by the snapshot and by upload targeting, so both
 * see the same inputs under the same names. Needs DEEP_DOM_SOURCE and VISIBLE_SOURCE.
 *
 * - `uploadHostOf(input)`: what a person sees of the input: itself, its label, or the upload box a hidden one sits in;
 *   null when the input is switched off or nothing of it is on show.
 * - `uploadMarks(inputs)`: inputs that share one box, such as a component library's "add" and "replace" inputs, get a
 *   mark each: their place in the box and what their own attributes say that the others' do not.
 */
export const UPLOAD_SLOT_SOURCE = `
      const FILE_INPUT = 'input[type="file" i]';
      const uploadHostOf = (input) => {
        if (!(input instanceof HTMLInputElement) || input.type !== 'file' || input.disabled || input.getAttribute('aria-disabled') === 'true') return null;
        if (visible(input)) return input;
        const label = (input.labels && input.labels[0]) || input.closest('label');
        if (label && visible(label)) return label;
        let p = composedParent(input);
        for (let depth = 0; p && p !== document.body && p !== document.documentElement && depth < 5; depth++) {
          if (p.hasAttribute('hidden') || p.getAttribute('aria-hidden') === 'true') return null;
          if (visible(p)) return p;
          p = composedParent(p);
        }
        return null;
      };
      const uploadMarks = (inputs) => {
        const boxes = new Map(), marks = new Map();
        for (const input of inputs) { const host = uploadHostOf(input); if (host) boxes.set(host, [...boxes.get(host) || [], input]); }
        const ownWords = (input) => new Set([input.id, input.name, input.getAttribute('class') || ''].join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
          .split(/[^a-z0-9\\u00c0-\\uffff]+/).filter(word => word.length > 1 && !/[0-9]/.test(word)));
        for (const group of boxes.values()) {
          if (group.length < 2) continue;
          const words = group.map(ownWords);
          group.forEach((input, at) => {
            const own = Array.from(words[at]).filter(word => !words.some((others, other) => other !== at && others.has(word))).slice(0, 3);
            if (input.webkitdirectory && !group.every(other => other.webkitdirectory)) own.unshift('folder');
            marks.set(input, (at + 1) + ' of ' + group.length + (own.length ? ': ' + own.join(' ') : ''));
          });
        }
        return marks;
      };`;
