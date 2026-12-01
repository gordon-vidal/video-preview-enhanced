'use strict';
// Decoder rule and the "no ffmpeg" prompt in a real VS Code (docs/PRODUCT.md, "Decoder rule" and "Onboarding").
//   onboarding-ffmpeg: with ffmpeg, 8-bit H.264 stays on the editor's GPU decoder (WebCodecs) and
//                      HEVC goes to native ffmpeg; no prompt (ffmpeg was found).
//   onboarding:        without ffmpeg, the prompt on the first video; a second video opened while it is still
//                      unanswered asks again (VS Code replaces the first, which settles as replaced, not closed);
//                      after it is closed (as with ×), the next video asks again.
//   onboarding-found:  Windows, no ffmpeg on PATH but one in winget's Links folder: used, no prompt.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { selected } = require('../lib');

const res = (name, problems, extra = {}) => ({ name, ok: !problems.length, problems, ...extra });
const ASKED = /ffmpeg prompt: no ffmpeg found on .*, asking to set it up/;
const ANSWERED = /ffmpeg prompt: (closed|set up|don't show again)$/;

/** Opens a clip and waits for its first frame; returns the log mark from before the open. */
async function show(vs, h, file, timeout = 45000) {
  const from = await h.openClip(vs, path.join(h.MEDIA, file));
  await vs.waitLog(new RegExp(`\\[${h.esc(file)}\\] webview: first frame shown`), { from, timeout, what: `${file}: first frame` });
  return from;
}

module.exports = [
  {
    name: 'onboarding-ffmpeg',
    ffmpeg: true,
    async run(vs, h) {
      const out = [];
      for (const [file, want, path_] of [
        ['h264_8_1080p.mp4', /decoder: built-in: 8-bit H\.264: the editor's GPU decoder \(WebCodecs\)/, 'webcodecs'],
        ['hevc_8_1080p.mp4', /decoder: native ffmpeg \(/, null],
      ]) {
        if (!selected(`decision/${file}`) && !selected('no-popup-with-ffmpeg')) continue;
        const p = [];
        let decision = null;
        try {
          const from = await show(vs, h, file);
          const line = await vs.waitLog(new RegExp(`\\[${h.esc(file)}\\] decoder: `), { from, timeout: 8000 }).catch(() => null);
          decision = line ? line.replace(/^.*?decoder: /, '') : null;
          if (!line || !want.test(line)) p.push(`decision: ${decision || 'none logged'}`);
          if (path_) {
            const st = await vs.waitLog(new RegExp(`\\[${h.esc(file)}\\] webview: streams: `), { from, timeout: 8000 }).catch(() => null);
            const m = st && /-> video (\w+)/.exec(st);
            if (!m || m[1] !== path_) p.push(`decoded by ${m ? m[1] : 'unknown'}, expected ${path_}`);
          }
        } catch (e) { p.push(e.message); }
        await h.closeClip(vs);
        out.push(res(`decision/${file}`, p, { decision }));
      }
      const asked = vs.lines.filter((l) => ASKED.test(l));
      out.push(res('no-popup-with-ffmpeg', asked.length ? ['the ffmpeg prompt was shown although ffmpeg is there'] : []));
      return out;
    },
  },
  {
    name: 'onboarding',
    async run(vs, h) {
      const p = [];
      const count = (from) => vs.lines.slice(from).filter((l) => ASKED.test(l)).length;
      try {
        // First video: asked. Nobody answers on the hidden desktop, so it is still unanswered when the second opens.
        const m0 = vs.mark();
        const from = await h.openClip(vs, path.join(h.MEDIA, 'h264_aac_anim_1080p.mp4'));
        await vs.waitLog(ASKED, { from, timeout: 30000, what: 'the prompt on the first video' });
        await vs.waitLog(/\[h264_aac_anim_1080p\.mp4\] webview: first frame shown/, { from, timeout: 45000 });
        await h.closeClip(vs);
        const second = await show(vs, h, 'hevc_8_1080p.mp4');
        await vs.waitLog(/\[hevc_8_1080p\.mp4\] ffmpeg prompt: no ffmpeg found/, { from: second, timeout: 30000,
          what: 'asked again while the first prompt is unanswered' });
        await vs.waitLog(/\[h264_aac_anim_1080p\.mp4\] ffmpeg prompt: replaced by a newer one/,
          { from: second, timeout: 10000, what: 'VS Code closed the identical first prompt' });
        await h.sleep(1500);
        await h.closeClip(vs);
        if (count(m0) !== 2) p.push(`asked ${count(m0)} times for two videos, expected twice`);
        const answered = vs.lines.slice(m0).filter((l) => ANSWERED.test(l));
        if (answered.length) p.push(`the replaced prompt was taken as an answer: ${answered.join(' | ')}`);
        // Closed (as with ×): the next video asks again.
        const m1 = vs.mark();
        vs.send({ command: 'notifications.clearAll' });
        await vs.waitLog(/ffmpeg prompt: closed/, { from: m1, timeout: 10000, what: 'the prompt closed' });
        const m2 = vs.mark();
        await show(vs, h, 'h264_aac_anim_1080p.mp4');
        await vs.waitLog(ASKED, { from: m2, timeout: 30000, what: 'the prompt on the next video' });
        await h.closeClip(vs);
      } catch (e) { p.push(e.message); }
      return [res('popup-every-open', p)];
    },
  },
  {
    // LOCALAPPDATA points at a temp folder whose Microsoft\WinGet\Links is a junction to the runner's ffmpeg folder.
    name: 'onboarding-found',
    async run(vs, h) {
      if (process.platform !== 'win32' || !h.ffmpeg) return [res('found-in-usual-folder', [], { skipped: 'Windows with ffmpeg only' })];
      const p = [];
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-winget-'));
      const links = path.join(tmp, 'Microsoft', 'WinGet', 'Links');
      fs.mkdirSync(path.dirname(links), { recursive: true });
      fs.symlinkSync(path.dirname(h.ffmpeg), links, 'junction');
      try {
        await h.hook({ env: { LOCALAPPDATA: tmp, VPE_FFMPEG_SEARCH: null } });
        const from = await show(vs, h, 'hevc_8_1080p.mp4');
        const found = vs.lines.slice(from).find((l) => /native ffmpeg: .*\[found: /.test(l));
        if (!found || !found.includes(`[found: ${links}]`)) p.push(`not found in ${links}: ${found || 'no log line'}`);
        const line = await vs.waitLog(/\[hevc_8_1080p\.mp4\] decoder: /, { from, timeout: 8000 }).catch(() => '');
        if (!/decoder: native ffmpeg \(/.test(line)) p.push(`decision: ${line || 'none logged'}`);
        if (vs.lines.slice(from).some((l) => ASKED.test(l))) p.push('asked although ffmpeg was found');
        await h.closeClip(vs);
      } catch (e) { p.push(e.message); } finally {
        await h.hook({ env: { LOCALAPPDATA: process.env.LOCALAPPDATA, VPE_FFMPEG_SEARCH: 'off' } }).catch(() => {});
        fs.unlinkSync(links);
        fs.rmSync(tmp, { recursive: true, force: true });
      }
      return [res('found-in-usual-folder', p)];
    },
  },
];
