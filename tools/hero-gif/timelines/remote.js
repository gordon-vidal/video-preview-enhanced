'use strict';
const path = require('path');
const { execFileSync } = require('child_process');
const { clockPast, openRail, closeRail } = require('./common');

const FILE = 'tears_of_steel_4k.mov';
const HOST = 'render-box';

/** The native ffmpeg the real Live transcode path runs; the twin hides the machine's usual folders, so the setting names it. */
function ffmpegPath() {
  const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['ffmpeg'], { encoding: 'utf8' });
  return out.split(/\r?\n/)[0].trim();
}

const stage = {
  side: { root: 'RENDER-BOX [SSH: RENDER-BOX]', dirs: ['dailies', 'plates'], files: [FILE, 'tos_4k_prores.mov', 'tos_grade_v3.mxf', 'tos_proxy_1080p.mp4'] },
  title: FILE + ' [SSH: ' + HOST + ']', remote: HOST, status: ['3840 × 1600', '24 fps'],
};
const file = (f) => `#side .it[data-f="${f}"]`;

/** @param {import('../lib/recorder').Recorder} r */
async function run(r) {
  const P = (sel, fx, fy) => r.at(r.page.locator(sel), fx, fy);
  const seek = () => r.vp.getByRole('slider', { name: 'Seek' });
  await r.stage('editor', false);
  r.page.mouse.move(1100, 400);

  r.start(path.join(r.out, 'remote-ssh-frames'));
  await r.caption('Video on a remote machine?', 'Remote-SSH · WSL · Dev Containers');
  await r.mark(r.page.locator('#side .sec'), 1000, true);
  await r.mark(r.page.locator('#stb .r'), 1000, true);
  await r.hold(1000);
  r.focus(1.45);
  await r.glide(() => P(file(FILE), 0.35, 0.5), 700);
  await r.click({ hold: 70, after: 60 });
  await r.stage('select', FILE);
  await r.click({ hold: 70, after: 20 });
  await r.stage('editor', true);
  await r.press(r.btn('Play'));
  await r.caption('Plays at once', 'no download, no copy');
  r.focus(1);
  const t0 = performance.now();
  await r.run(2600, async () => {});
  await r.cut(() => clockPast(r, 0.4, 20000));
  await r.hold(Math.max(0, 1400 - (performance.now() - t0 - 2600)));

  await r.caption('4K HEVC, streamed live', 'decoded on the server, sized to your link');
  const chip = r.vp.getByRole('button', { name: /^Quality/ });
  r.focus(1.4, { x: 500, y: 560 });
  await r.glide(() => r.at(chip), 600);
  await r.mark(chip, 1100, true);
  await r.mark(r.page.locator('#stb .r'), 1100, true);
  await r.hold(1200);

  await r.caption('4K HEVC, streamed live', 'the real file: 3840 × 1600');
  r.focus(1);
  await r.hold(250);
  let rail;
  await r.cut(async () => {
    rail = await openRail(r);
    await rail.getByRole('tab', { name: 'Tools' }).click();
    const head = rail.getByRole('button', { name: /^Media info/ });
    if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
    await r.page.waitForTimeout(500);
  });
  await r.chip('I', { x: 700, y: 440 });
  r.focus(1.7, { x: 830, y: 300 });
  await r.hold(1600);
  await r.mark(rail.getByText(/^Live transcode/), 800, true);
  await r.hold(1900);
  r.focus(1);
  await r.cut(() => closeRail(r, rail));

  await r.caption('Seeks feel local', '64 MB cache, warm standby encoder');
  r.focus(1);
  await r.hold(300);
  r.focus(1.5);
  await r.glide(async () => r.at(seek(), 0.55, 0.5), 450);
  await r.glide(async () => r.at(seek(), 0.12, 0.5), 1000);
  await r.click();
  await r.hold(800);
  r.focus(1);
  await r.hold(500);
  return null;
}

module.exports = {
  stage, run, name: 'remote-ssh', out: 'remote-ssh.gif', file: (media) => path.join(media.remote, FILE),
  env: { VPE_SIMULATE_REMOTE: 'ssh-remote' }, get settings() { return { 'videoPreviewEnhanced.ffmpegPath': ffmpegPath() }; },
};
