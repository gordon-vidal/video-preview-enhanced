'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const BROWSERS = [
  process.env.HERO_BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

function findBrowser() {
  const found = BROWSERS.find((p) => p && fs.existsSync(p));
  if (!found) throw new Error('No Edge or Chrome found: set HERO_BROWSER to a Chromium executable');
  return found;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((res, rej) => http.get(url, (r) => {
    let d = '';
    r.on('data', (c) => { d += c; });
    r.on('end', () => res(JSON.parse(d)));
  }).on('error', rej));
}

/**
 * Opens a file in a headless Chromium (never a visible window) and drives it over the DevTools protocol.
 * @param {string} file
 * @param {{ width: number, height: number, dpr?: number, profile: string }} o
 */
async function openPage(file, { width, height, dpr = 2, profile }) {
  fs.mkdirSync(profile, { recursive: true });
  fs.rmSync(path.join(profile, 'DevToolsActivePort'), { force: true });
  const proc = spawn(findBrowser(), ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--force-device-scale-factor=${dpr}`,
    '--allow-file-access-from-files', `--user-data-dir=${profile}`, `--window-size=${width},${height}`, '--remote-debugging-port=0',
    'about:blank'], { stdio: 'ignore' });
  let port;
  for (let i = 0; i < 150 && !port; i++) {
    await sleep(100);
    try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { /* starting */ }
  }
  if (!port) { proc.kill(); throw new Error('The headless browser did not start'); }
  const target = (await getJson(`http://127.0.0.1:${port}/json/list`)).find((p) => p.type === 'page');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0;
  const waits = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(String(m.data));
    if (d.id && waits.has(d.id)) { waits.get(d.id)(d); waits.delete(d.id); return; }
    if (d.method === 'Runtime.exceptionThrown') console.error('page:', d.params.exceptionDetails.exception?.description);
    if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') {
      console.error('page:', d.params.args.map((a) => a.value || a.description).join(' ').slice(0, 300));
    }
  };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; waits.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    return r.result.result.value;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false });
  await send('Page.navigate', { url: 'file:///' + file.replace(/\\/g, '/') });
  return {
    evaluate,
    async waitFor(expr, ms = 30000) {
      for (let t = 0; t < ms; t += 100) {
        await sleep(100);
        try { if (await evaluate(expr)) return; } catch { /* loading */ }
      }
      throw new Error('Timed out waiting for ' + expr);
    },
    async capture(clip, format = 'png') {
      const r = await send('Page.captureScreenshot', { format, ...(format === 'jpeg' ? { quality: 92 } : {}), ...(clip ? { clip } : {}) });
      return Buffer.from(r.result.data, 'base64');
    },
    close() {
      ws.close();
      const exited = new Promise((r) => { if (proc.exitCode !== null) r(); else proc.once('exit', r); });
      proc.kill();
      return exited;
    },
  };
}

module.exports = { openPage };
