'use strict';
// One 4K video on native ffmpeg: the frame size of every ffmpeg start, from the real page's layout to the real decoder.
// The twin's frames travel as messages, so "full size" here is that link's 1080p cap (test/host/size_frames_test.js: 2160p).
const CLIP = 'media/probe/hevc_10_2160.mkv';
const START = /native decode from [\d.]+ s: (\d+x\d+)/;
const FULL = '1920x1080';
const NATIVE = { 'videoPreviewEnhanced.decoder': 'ffmpeg', 'videoPreviewEnhanced.gpuDecoding': false };

/** The frame size of each ffmpeg start since log line `from`. */
const starts = (t, from = 0) => t.server.logLines.slice(from).flatMap((l) => START.exec(l)?.[1] ?? []);
const tiles = (t) => t.panel.received.filter((m) => m && m.type === 'tileSize').map((m) => m.tile);

async function expectStarts(t, expected, from = 0) {
  await t.waitFor(() => starts(t, from).length >= expected.length, { message: `${expected.length} ffmpeg start(s)` });
  t.assert(JSON.stringify(starts(t, from)) === JSON.stringify(expected),
    `ffmpeg starts: expected ${expected.join(', ')}, got ${starts(t, from).join(', ')}`);
}

/** The opening is over once the host heard the tile's size: a wrong first guess has restarted or queued a resize by then. */
async function expectOpening(t, expected) {
  await t.waitFor(() => tiles(t).length, { message: 'a tileSize at the host' });
  await expectStarts(t, [expected]);
  const queued = t.server.logLines.filter((l) => /native: picture .*->/.test(l));
  t.assert(!queued.length, `the opening size was corrected: ${queued.join(' | ')}`);
}

/** Runs `act` and waits for the tile report it causes; the log line it started at. */
async function afterReport(t, act) {
  const from = t.server.logLines.length;
  const n = tiles(t).length;
  await act();
  await t.waitFor(() => tiles(t).length > n, { message: 'a new tileSize at the host' });
  return from;
}

async function zoomIn(t) {
  await t.page.mouse.move(400, 300);
  await t.page.keyboard.down('Control');
  await t.page.mouse.wheel(0, -300);
  await t.page.keyboard.up('Control');
}

/** What a decoder started now would open with (media/decoder-boot.js), in the live page. */
const openingArea = (t) => t.page.evaluate(() => globalThis.VpeDecoderBoot.pictureArea());

module.exports.tests = [
  {
    name: 'a 4K video opens with one ffmpeg start at the size of its picture',
    clip: CLIP,
    settings: NATIVE,
    async run(t) {
      await expectOpening(t, '1280x720');
      const { video } = t.panel.posted.find((m) => m.type === 'nd' && m.m.type === 'streams').m.info;
      t.assert(video.width === 1280 && video.sourceWidth === 3840, `streams: ${video.width} of ${video.sourceWidth}`);
    },
  },
  {
    name: 'the opening size counts device pixels',
    clip: CLIP,
    settings: NATIVE,
    viewport: { width: 500, height: 400 },
    async run(t) {
      await expectOpening(t, '960x540');
      const context = await t.context.browser().newContext({ viewport: { width: 500, height: 400 }, deviceScaleFactor: 2 });
      try {
        const page = await context.newPage();
        const from = t.server.logLines.length;
        await page.goto(t.panel.url);
        await expectStarts(t, ['1280x720'], from);
      } finally {
        await context.close();
      }
    },
  },
  {
    name: 'at 100 % the frames grow to full size, and a decoder started then is not held to the panel',
    clip: CLIP,
    settings: NATIVE,
    async run(t) {
      await expectOpening(t, '1280x720');
      const area = await openingArea(t);
      t.assert(area.w === 1280 && area.h > 600, `the area at Fit: ${JSON.stringify(area)}`);
      const actual = await afterReport(t, async () => {
        for (let i = 0; i < 3; i++) await t.page.keyboard.press('z'); // Fit, Fill, Stretch, 100 %
      });
      await expectStarts(t, [FULL], actual);
      t.assert(tiles(t).at(-1).actual, 'the picture is not at 100 %');
      t.assert((await openingArea(t)) === null, `the area at 100 %: ${JSON.stringify(await openingArea(t))}`);
    },
  },
  {
    name: 'sizeFramesToView off opens at the cap whatever the picture size',
    clip: CLIP,
    settings: { ...NATIVE, 'videoPreviewEnhanced.sizeFramesToView': false },
    async run(t) { await expectOpening(t, FULL); },
  },
  {
    name: 'a number in nativeMaxHeight wins over the picture size',
    clip: CLIP,
    settings: { ...NATIVE, 'videoPreviewEnhanced.nativeMaxHeight': 900 },
    async run(t) { await expectOpening(t, '1600x900'); },
  },
  {
    name: 'a larger panel grows the frames at once, a smaller one waits for the next seek',
    clip: CLIP,
    settings: NATIVE,
    viewport: { width: 700, height: 500 },
    async run(t) {
      const { page } = t;
      await expectOpening(t, '960x540');
      const grown = await afterReport(t, () => page.setViewportSize({ width: 1280, height: 720 }));
      await expectStarts(t, ['1280x720'], grown);
      const shrunk = await afterReport(t, () => page.setViewportSize({ width: 700, height: 500 }));
      await t.waitFor(() => t.server.logLines.slice(shrunk).some((l) => /frames 1280x720 -> 960x540 at the next seek/.test(l)),
        { message: 'the smaller frames waiting for the next seek' });
      await expectStarts(t, [], shrunk);
    },
  },
  {
    name: 'zooming in grows the frames at once, and a zoomed tab reopens at the size of its unzoomed picture',
    clip: CLIP,
    settings: NATIVE,
    async run(t) {
      await expectOpening(t, '1280x720');
      const zoomed = await afterReport(t, () => zoomIn(t));
      await expectStarts(t, [FULL], zoomed);
      const { zoom } = tiles(t).at(-1);
      const area = await openingArea(t);
      t.assert(zoom > 1.5 && Math.abs(area.w - 1280 * zoom) < 2, `the area at zoom ${zoom}: ${JSON.stringify(area)}`);
      const reopened = t.server.logLines.length;
      await t.page.reload();
      await expectStarts(t, ['1280x720'], reopened);
    },
  },
];
