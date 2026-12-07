'use strict';
// The bar at panel widths users really have: a narrow side panel up to a wide editor, resized live.
const CLIP = 'test/media/cases/long_20s.mp4';
const SIZES = [[360, 640], [480, 640], [800, 600], [1280, 720]];
const PRIMARY = ['Play', 'Previous frame', 'Next frame', 'Settings'];
const EPS = 0.5;

const overlap = (a, b) => a.x + EPS < b.x + b.width && b.x + EPS < a.x + a.width && a.y + EPS < b.y + b.height && b.y + EPS < a.y + a.height;

async function checkLayout(t, w, h) {
  const { page } = t;
  // What a user feels: a sideways wheel over the page moves nothing. (An edge tab may hang past a body that clips it.)
  const offsets = () => page.evaluate(() => [scrollX, document.documentElement.scrollLeft, document.body.scrollLeft]);
  const before = await offsets();
  await page.mouse.move(w / 2, h / 3);
  await page.mouse.wheel(600, 0);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const after = await offsets();
  t.assert(after.every((v, i) => v === before[i]), `${w}x${h}: a sideways wheel scrolls the page (${before} -> ${after})`);

  const bar = await t.bar().boundingBox();
  t.assert(bar, `${w}x${h}: the player bar is not visible`);
  t.assert(bar.x >= -EPS && bar.x + bar.width <= w + EPS && bar.y >= -EPS && bar.y + bar.height <= h + EPS,
    `${w}x${h}: the bar ${JSON.stringify(bar)} leaves the viewport`);

  const boxes = [];
  for (const name of PRIMARY) {
    const b = t.button(name);
    t.assert(await b.isVisible(), `${w}x${h}: ${name} is not visible`);
    const box = await b.boundingBox();
    t.assert(box && box.width >= 16 && box.height >= 16, `${w}x${h}: ${name} is too small (${JSON.stringify(box)})`);
    boxes.push({ name, box });
  }
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      t.assert(!overlap(boxes[i].box, boxes[j].box), `${w}x${h}: ${boxes[i].name} overlaps ${boxes[j].name}`);
    }
  }

  // Every control the bar shows: inside the viewport and the bar, not clipped by its own box.
  const sel = t.svelte ? '#vpe-svelte [data-player-bar]' : '#bar';
  const clipped = await page.evaluate(({ sel, w }) => {
    const root = document.querySelector(sel);
    const out = [];
    for (const el of root.querySelectorAll('button, [role="slider"], input')) {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (r.width === 0 || r.height === 0 || s.visibility === 'hidden' || s.display === 'none') continue;
      const name = el.getAttribute('aria-label') || el.textContent.trim() || el.id || el.tagName;
      if (r.left < -0.5 || r.right > w + 0.5) out.push(`${name} at ${Math.round(r.left)}..${Math.round(r.right)}`);
      else if (el.tagName === 'BUTTON' && el.scrollWidth > el.clientWidth + 1 && s.overflow !== 'visible') out.push(`${name} clips its content`);
    }
    return out;
  }, { sel, w });
  t.assert(!clipped.length, `${w}x${h}: controls outside the viewport or clipped: ${clipped.join(', ')}`);
}

module.exports.tests = [
  {
    name: 'the bar fits 360, 480, 800 and 1280 px panels',
    ui: ['svelte', 'legacy'],
    clip: CLIP,
    viewport: { width: 1280, height: 720 },
    async run(t) {
      for (const [w, h] of SIZES) {
        await t.page.setViewportSize({ width: w, height: h });
        // Two frames: the bar's ResizeObserver reflows after the viewport settles.
        await t.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        await checkLayout(t, w, h);
      }
    },
  },
  ...SIZES.map(([w, h]) => ({
    name: `opens straight into a ${w}x${h} panel with the bar intact`,
    ui: ['svelte', 'legacy'],
    clip: CLIP,
    viewport: { width: w, height: h },
    async run(t) { await checkLayout(t, w, h); },
  })),
];
