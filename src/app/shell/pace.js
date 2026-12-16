// How often the window draws what the agents did. Dozens of busy tabs report something every few milliseconds. Drawing
// each report kept this renderer working without a pause, so the answers the window waits for (a tab switch, a menu, the
// side panel's data) were not read for seconds or minutes: the window froze (issue #21). So reports are drawn together,
// drawing gets at most a fifth of the time, and nothing is replaced under a pressed mouse button (a click on a replaced
// button is lost). What the person did is drawn at once: .now().
(function (root) {
  'use strict';
  const SHARE = 0.2, MIN_GAP_MS = 100, PRESS_CHECK_MS = 50, PRESS_LIMIT_MS = 2000;
  let pressedAt = -Infinity;
  const pressed = () => performance.now() - pressedAt < PRESS_LIMIT_MS;
  root.addEventListener('pointerdown', () => { pressedAt = performance.now(); }, true);
  // After the release the click itself still has to arrive.
  for (const type of ['pointerup', 'pointercancel']) root.addEventListener(type, () => setTimeout(() => { pressedAt = -Infinity; }, 0), true);

  function paced(draw) {
    let frame = 0, timer = 0, freeAt = 0, measuring = false, asked = false;
    const now = () => {
      cancelAnimationFrame(frame); clearTimeout(timer);
      frame = timer = 0;
      const from = performance.now();
      draw();
      if (measuring) return;
      measuring = true;
      // Style, layout and paint come after this; the next task runs when they are done. Only then is the cost known.
      setTimeout(() => {
        const to = performance.now();
        freeAt = Math.max(from + MIN_GAP_MS, to + (to - from) * (1 / SHARE - 1));
        measuring = false;
        if (asked) { asked = false; schedule(); }
      }, 0);
    };
    const wait = ms => { timer = setTimeout(() => { timer = 0; frame = requestAnimationFrame(onFrame); }, ms); };
    const onFrame = () => { frame = 0; if (pressed()) wait(PRESS_CHECK_MS); else now(); };
    const schedule = () => {
      if (measuring) asked = true;
      else if (!frame && !timer) wait(Math.max(0, freeAt - performance.now()));
    };
    schedule.now = now;
    return schedule;
  }
  root.WaymarkPace = { paced };
})(window);
