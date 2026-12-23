#!/usr/bin/env node
'use strict';
// One Compare (or one video) over a simulated Remote-SSH link, as a user meets it: the real extension host with real
// ffmpeg, the production page in headless Chrome (WebCodecs H.264), every message through src/ts/link-sim.ts.
//
//   node test/benchq.js node test/perf/remote_link.js --link fast-ssh --clips a.mkv,b.mkv [--ffmpeg <exe>]
//        [--phases cold,seek,scrub,step,resume] [--play <s>] [--state <json>] [--json <out>] [--shots <dir>] [--log <file>]
//
// Times count from the command that opens the view. The page is read by sampling its decoders on every display frame.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TwinServer, TwinPanel, ROOT } = require('../twin/server');

const LINKS = { 'very-slow-ssh': 'mbps=1,rtt=150,jitter=30', 'dip-ssh': 'mbps=25,rtt=15,jitter=3,dip=2.5/12000/32000' };
const PHASES = ['cold', 'seek', 'scrub', 'step', 'resume'];
/** 25 Mb/s that drops to 2.5 Mb/s for 20 s; the times count from the start of the extension. */
const DIP = { fromMs: 12000, toMs: 32000, endMs: 50000 };
const SYNC_S = 0.1; // three pictures at 24 fps: what a viewer reads as one moment in a grid
const SEEK_LIMIT_MS = 12000;

function parseArgs(argv) {
  const o = { link: 'fast-ssh', clips: [], ffmpeg: '', phases: PHASES, play: 15, state: '', json: '', shots: '', log: '', settings: {} };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    const value = argv[i + 1];
    if (!(key in o) || value === undefined) throw new Error(`bad argument ${argv[i]}`);
    if (key === 'clips' || key === 'phases') o[key] = value.split(',').filter(Boolean);
    else if (key === 'settings') o.settings = JSON.parse(value);
    else o[key] = key === 'play' ? Number(value) : value;
  }
  if (!o.clips.length) throw new Error('--clips needs at least one file');
  return o;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (x, n = 0) => (Number.isFinite(x) ? Number(x.toFixed(n)) : null);
function quantile(values, q) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)] : null;
}

/** How busy everything else keeps this machine: a run is only comparable with one that had the same. */
async function ambientCpu(ms = 1000) {
  const read = () => os.cpus().reduce((n, c) => { const all = Object.values(c.times).reduce((a, b) => a + b, 0); return [n[0] + c.times.idle, n[1] + all]; }, [0, 0]);
  const a = read(); await sleep(ms); const b = read();
  return round(1 - (b[0] - a[0]) / (b[1] - a[1]), 2);
}

function binaryBytes(v) {
  if (v === null || typeof v !== 'object') return typeof v === 'string' ? v.length : 8;
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return v.byteLength;
  let n = 0;
  for (const x of Array.isArray(v) ? v : Object.values(v)) n += binaryBytes(x);
  return n;
}

/** Runs in the page: samples every decoder once per display frame. Rows: [ms, [relShown, count, playing, settled, frame, height, ahead]...]. */
function sampler() {
  const rows = [];
  const bench = { players: [], rows, on: true };
  self.__bench = bench;
  const read = (p) => {
    try {
      const shown = p.shownT === null || p.shownT === undefined ? null : p.shownT - (p.startT || 0);
      const f = p.portFacts();
      const last = p.queue.length ? p.queue[p.queue.length - 1].t : null;
      return [shown, f.shownCount, f.playing ? 1 : 0, f.pendingSeek || f.stale || f.owesFrame ? 0 : 1, f.frame,
        p.info?.remoteStream ? p.cv?.height || 0 : -1, last === null || shown === null ? 0 : last - (p.startT || 0) - shown];
    } catch { return [null, 0, 0, 0, null, 0, 0]; }
  };
  const loop = () => {
    if (bench.on) rows.push([performance.timeOrigin + performance.now(), bench.players.filter((p) => !p.disposed).map(read)]);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

const ENGINE_HOOK = `
;{ const make = createEngine; createEngine = function (env) {
  const e = make(env); const Base = e.LibavPlayer;
  return { ...e, LibavPlayer: class extends Base { constructor(...a) { super(...a); self.__bench?.players.push(this); } } };
}; }`;

class Bench {
  constructor(o) {
    this.o = o;
    this.log = [];
    this.wire = [];
    this.errors = [];
  }

  async start() {
    const { chromium } = require(path.join(ROOT, 'ui', 'node_modules', 'playwright'));
    this.browser = await chromium.launch({
      headless: true, channel: 'chrome', args: ['--disable-audio-output', '--autoplay-policy=no-user-gesture-required'],
    });
    process.env.VPE_SIMULATE_LINK = LINKS[this.o.link] || this.o.link;
    this.server = new TwinServer({
      debug: true,
      settings: { ...(this.o.ffmpeg ? { 'videoPreviewEnhanced.ffmpegPath': path.resolve(this.o.ffmpeg) } : {}), 'videoPreviewEnhanced.compare.maxVideos': 16, ...this.o.settings },
    });
    this.server.logLines.push = (line) => { this.log.push([Date.now(), String(line)]); return 0; };
    await this.server.listen();
    const { state } = this.server.ext.context.globalState;
    if (this.o.state && fs.existsSync(this.o.state)) for (const [k, v] of JSON.parse(fs.readFileSync(this.o.state, 'utf8'))) state.set(k, v);
    const context = await this.browser.newContext({ viewport: { width: 1920, height: 1040 }, deviceScaleFactor: 1 });
    this.page = await context.newPage();
    this.page.on('pageerror', (e) => this.errors.push(String(e && e.stack || e)));
    await this.page.addInitScript(sampler);
    await this.page.route(/\/media\/engine\.js/, async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, body: (await res.text()) + ENGINE_HOOK });
    });
  }

  meter(panel) {
    panel.posted = { push: (m) => { this.wire.push([Date.now(), binaryBytes(m)]); } };
    panel.received = { push() {} };
  }

  async open() {
    const files = this.o.clips.map((c) => path.resolve(c));
    this.t0 = Date.now();
    if (files.length === 1) {
      this.panel = await this.server.open(files[0]);
      this.meter(this.panel);
    } else {
      const { vscode } = this.server.ext;
      vscode.window.createWebviewPanel = () => {
        this.panel = new TwinPanel(this.server, `p${++this.server.seq}`);
        this.meter(this.panel);
        this.server.panels.set(this.panel.id, this.panel);
        return this.panel.vscodePanel;
      };
      for (const f of files) this.server.allowed.add(f);
      const uris = files.map((f) => vscode.Uri.file(f));
      await vscode._commands['videoPreviewEnhanced.compare'](uris[0], uris);
    }
    await this.page.goto(this.panel.url);
  }

  async rows(from = 0) {
    const rows = await this.page.evaluate((n) => self.__bench.rows.slice(n), from);
    return rows.map(([t, tiles]) => [t - this.t0, tiles]);
  }

  count() { return this.page.evaluate(() => self.__bench.rows.length); }

  async shot(name) {
    if (!this.o.shots) return;
    fs.mkdirSync(this.o.shots, { recursive: true });
    await this.page.screenshot({ path: path.join(this.o.shots, `${name}.png`) });
  }

  /** From the command to a grid that runs as one, then how well it keeps running. */
  async cold() {
    const n = this.o.clips.length;
    const limit = 45000;
    const shots = [1000, 2000, 3000, 5000, 8000];
    let state = null;
    while (Date.now() - this.t0 < limit) {
      state = await this.page.evaluate(() => {
        const r = self.__bench.rows[self.__bench.rows.length - 1];
        return r ? r[1] : [];
      }).catch(() => []);
      if (this.o.shots && shots.length && Date.now() - this.t0 >= shots[0]) await this.shot(`cold-${shots.shift()}`);
      if (state.length === n && state.every((t) => t[1] > 0 && t[2])) break;
      await sleep(50);
    }
    const since = Date.now();
    while (Date.now() - since < this.o.play * 1000) {
      if (this.o.shots && shots.length && Date.now() - this.t0 >= shots[0]) await this.shot(`cold-${shots.shift()}`);
      await sleep(100);
    }
    await this.shot('playing');
    const rows = await this.rows();
    const first = Array.from({ length: n }, (_, i) => rows.find((r) => r[1][i] && r[1][i][1] > 0)?.[0] ?? null);
    const start = rows.find((r) => r[1].length === n && r[1].some((t) => t[2]) && r[1].every((t) => t[1] > 0))?.[0] ?? null;
    const together = (r) => {
      const at = r[1].map((t) => t[0]);
      return r[1].length === n && at.every((x) => x !== null) && Math.max(...at) - Math.min(...at) <= SYNC_S;
    };
    // In sync for a second in which every tile's pictures moved on by most of a second.
    let synced = null;
    for (let i = 0, from = 0; i < rows.length; i++) {
      if (!together(rows[i]) || rows[i][0] < (start ?? Infinity)) { from = i + 1; continue; }
      if (rows[i][0] - rows[from][0] < 1000) continue;
      if (rows[i][1].every((t, k) => t[0] - rows[from][1][k][0] >= 0.85)) { synced = rows[from][0]; break; }
      from++;
    }
    const out = {
      firstPictureMs: round(Math.min(...first.map((x) => x ?? Infinity))), allPicturesMs: first.includes(null) ? null : round(Math.max(...first)),
      perTileFirstMs: first.map((x) => round(x)), startMs: round(start), syncedMs: round(synced),
    };
    if (start !== null) Object.assign(out, this.steady(rows.filter((r) => r[0] >= start && r[0] <= start + this.o.play * 1000), together));
    const last = rows[rows.length - 1][1];
    out.heights = last.map((t) => t[5]);
    out.aheadS = last.map((t) => round(t[6], 2));
    return out;
  }

  /** Motion over a stretch that should play: speed against real time, freezes a viewer sees, and time out of sync. */
  steady(rows, together) {
    const n = rows[0][1].length;
    const wall = (rows[rows.length - 1][0] - rows[0][0]) / 1000;
    let out = 0;
    for (let i = 1; i < rows.length; i++) if (!together(rows[i])) out += rows[i][0] - rows[i - 1][0];
    const speed = [];
    const frozen = [];
    const stalls = [];
    let shown = 0;
    for (let k = 0; k < n; k++) {
      speed.push((rows[rows.length - 1][1][k][0] - rows[0][1][k][0]) / wall);
      let held = 0;
      let since = rows[0][0];
      for (let i = 1; i <= rows.length; i++) {
        const moved = i === rows.length || rows[i][1][k][1] !== rows[i - 1][1][k][1];
        if (!moved) continue;
        const at = i === rows.length ? rows[i - 1][0] : rows[i][0];
        if (at - since > 250) {
          held += at - since;
          stalls.push({ tile: k, atMs: round(since), ms: round(at - since), aheadS: rows[i - 1][1].map((t) => round(t[6], 2)) });
        }
        since = at;
      }
      frozen.push(held);
      shown += (rows[rows.length - 1][1][k][1] - rows[0][1][k][1]) / wall;
    }
    return {
      windowS: round(wall, 1), speed: round(Math.min(...speed), 2), frozenMs: round(Math.max(...frozen)), freezes: stalls.length, stalls: stalls.slice(0, 20),
      outOfSyncMs: round(out), fps: round(shown / n, 1),
    };
  }

  async playing(on) {
    const now = await this.page.evaluate(() => self.__bench.players.some((p) => !p.disposed && p.playing));
    if (now !== on) await this.page.locator('#vpe-svelte [data-player-bar]').getByRole('button', { name: on ? /^Play\b/ : /^Pause\b/ }).first().click();
  }

  async bar() {
    const box = await this.page.locator('#vpe-svelte [role="slider"][aria-label="Seek"]').boundingBox();
    if (!box) throw new Error('no seek bar');
    return { at: (f) => box.x + box.width * f, y: box.y + box.height / 2 };
  }

  /** Waits until every tile shows its picture of the same new moment; how long the first and the last took. */
  async landing(from, t, { frame = null } = {}) {
    const base = (await this.rows(Math.max(0, from - 1)))[0][1].map((x) => x[1]);
    const until = Date.now() + SEEK_LIMIT_MS;
    let first = null;
    let all = null;
    while (Date.now() < until && all === null) {
      await sleep(30);
      const rows = await this.rows(from);
      first = rows.find((r) => r[1].some((x, k) => x[1] !== base[k]))?.[0] ?? null;
      all = rows.find((r) => r[1].every((x, k) => x[3] && (frame !== null ? x[4] === frame : x[1] !== base[k]))
        && Math.max(...r[1].map((x) => x[0])) - Math.min(...r[1].map((x) => x[0])) <= SYNC_S)?.[0] ?? null;
    }
    return { firstMs: first === null ? null : round(first - t), allMs: all === null ? null : round(all - t) };
  }

  async seekTo(f) {
    const bar = await this.bar();
    await this.page.mouse.move(bar.at(f), bar.y);
    const from = await this.count();
    const t = Date.now() - this.t0;
    await this.page.mouse.click(bar.at(f), bar.y);
    return this.landing(from, t);
  }

  async seek() {
    await this.playing(false);
    await sleep(1500);
    const cold = [];
    for (const f of [0.62, 0.31, 0.83, 0.47, 0.72]) { cold.push(await this.seekTo(f)); await sleep(700); }
    const cached = [];
    for (const f of [0.47, 0.83, 0.31]) { cached.push(await this.seekTo(f)); await sleep(700); }
    const stat = (list) => ({
      p50: quantile(list.map((x) => x.allMs), 0.5), p95: quantile(list.map((x) => x.allMs), 0.95),
      firstP50: quantile(list.map((x) => x.firstMs), 0.5), missed: list.filter((x) => x.allMs === null).length, all: list.map((x) => x.allMs),
    });
    return { cold: stat(cold), cached: stat(cached) };
  }

  /** A 2 s drag over a quarter of the clip: how often the pictures follow, and when they settle after the release. */
  async scrub() {
    await this.playing(false);
    await sleep(500);
    const bar = await this.bar();
    await this.page.mouse.move(bar.at(0.2), bar.y);
    const from = await this.count();
    await this.page.mouse.down();
    const began = Date.now() - this.t0;
    for (let i = 1; i <= 40; i++) { await this.page.mouse.move(bar.at(0.2 + i * 0.00625), bar.y); await sleep(50); }
    const release = Date.now() - this.t0;
    const during = (await this.rows(from)).filter((r) => r[0] <= release);
    const pictures = during[0][1].map((x, k) => during[during.length - 1][1][k][1] - x[1]);
    const at = await this.count();
    await this.page.mouse.up();
    const settle = await this.landing(at, release);
    return { dragMs: release - began, pictures: Math.min(...pictures), settleMs: settle.allMs };
  }

  async burst(key, dir, presses, gapMs) {
    await sleep(800);
    const from = await this.count();
    const start = (await this.rows(from - 1))[0][1][0][4];
    const times = [];
    for (let i = 0; i < presses; i++) { times.push(Date.now() - this.t0); await this.page.keyboard.press(key); await sleep(gapMs); }
    const goal = start + dir * presses;
    const until = Date.now() + SEEK_LIMIT_MS;
    let rows = [];
    const reached = (r, f) => r[1].every((x) => x[4] !== null && (dir > 0 ? x[4] >= f : x[4] <= f));
    while (Date.now() < until) { await sleep(40); rows = await this.rows(from); if (rows.some((r) => reached(r, goal))) break; }
    const lat = times.map((t, i) => {
      const r = rows.find((x) => x[0] >= t && reached(x, start + dir * (i + 1)));
      return r ? r[0] - t : null;
    });
    return { p50: round(quantile(lat, 0.5)), p95: round(quantile(lat, 0.95)), missed: lat.filter((x) => x === null).length };
  }

  /** Steps at a held key's pace; the backward one goes 60 pictures back, past the start of a 2 s keyframe interval. */
  async step() {
    await this.playing(false);
    await this.seekTo(0.55);
    return { forward: await this.burst('.', 1, 24, 60), backward: await this.burst(',', -1, 60, 60) };
  }

  /** Playing from a new place: the time to moving pictures on every tile, and the first 5 s after it. */
  async resume() {
    await this.playing(true);
    await sleep(2500);
    const from = await this.count();
    const bar = await this.bar();
    const t = Date.now() - this.t0;
    await this.page.mouse.click(bar.at(0.15), bar.y);
    await sleep(10000);
    const rows = await this.rows(from);
    const base = rows[0][1].map((x) => x[1]);
    const moving = rows.find((r) => r[0] > t && r[1].every((x, k) => x[1] >= base[k] + 6 && x[3]));
    if (!moving) return { movingMs: null };
    const after = rows.filter((r) => r[0] >= moving[0]);
    const together = (r) => Math.max(...r[1].map((x) => x[0])) - Math.min(...r[1].map((x) => x[0])) <= SYNC_S;
    return { movingMs: round(moving[0] - t), ...this.steady(after, together) };
  }

  /** After `cold` over dip-ssh: how the group plays while the link is slow, and once it is fast again. */
  async dip() {
    while (Date.now() - this.t0 < DIP.endMs) await sleep(200);
    const rows = await this.rows();
    const together = (r) => Math.max(...r[1].map((x) => x[0])) - Math.min(...r[1].map((x) => x[0])) <= SYNC_S;
    const part = (from, to) => {
      const { stalls, ...rest } = this.steady(rows.filter((r) => r[0] >= from && r[0] < to), together);
      return { ...rest, longestMs: Math.max(0, ...stalls.map((x) => x.ms)) };
    };
    const heights = (at) => Math.max(...rows.filter((r) => r[0] < at).at(-1)[1].map((x) => x[5]));
    return {
      slow: part(DIP.fromMs, DIP.toMs), after: part(DIP.toMs, DIP.endMs),
      heights: [DIP.fromMs, DIP.toMs, DIP.endMs].map(heights),
    };
  }

  hostFacts(from = 0) {
    const lines = this.log.filter((l) => l[0] >= from).map((l) => l[1]);
    const n = (re) => lines.filter((l) => re.test(l)).length;
    return {
      spawns: n(/remote stream from/), prerollRetries: n(/prerolling again/), tierDown: n(/quality down/), tierUp: n(/quality up/),
      cpuEncodes: n(/remote stream from .*(libx264|libopenh264)/), encoder: /H\.264 \S+ \(([^,)]+)/.exec(lines.find((l) => /remote stream from/.test(l)) || '')?.[1] ?? null,
      rebuffers: n(/rebuffer|buffering/i),
    };
  }

  async run() {
    const result = { ambientCpu: await ambientCpu(), link: this.o.link, tiles: this.o.clips.length, clips: this.o.clips.map((c) => path.basename(c)) };
    await this.start();
    await this.open();
    for (const phase of this.o.phases) {
      const wire = this.wire.length;
      const at = Date.now();
      try { result[phase] = await this[phase](); } catch (e) { result[phase] = { error: String(e && e.message || e).split('\n')[0] }; }
      const bytes = this.wire.slice(wire).reduce((s, w) => s + w[1], 0);
      Object.assign(result[phase], { wireKB: Math.round(bytes / 1024), tookMs: Date.now() - at, host: this.hostFacts(phase === 'cold' ? 0 : at) });
    }
    if (this.o.state) fs.writeFileSync(this.o.state, JSON.stringify([...this.server.ext.context.globalState.state]));
    result.errors = [...this.errors, ...this.server.hostErrors];
    return result;
  }

  async stop() {
    if (this.o.log) fs.writeFileSync(this.o.log, this.log.map(([t, l]) => `${t - (this.t0 || t)} ${l}`).join('\n'));
    await this.server?.close();
    await this.browser?.close();
  }
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const bench = new Bench(o);
  try {
    const result = await bench.run();
    if (o.json) { fs.mkdirSync(path.dirname(path.resolve(o.json)), { recursive: true }); fs.writeFileSync(o.json, JSON.stringify(result, null, 1)); }
    console.log(JSON.stringify(result));
  } finally { await bench.stop(); }
}

main().then(() => process.exit(0), (e) => { console.error(e && e.stack || e); process.exit(1); });
