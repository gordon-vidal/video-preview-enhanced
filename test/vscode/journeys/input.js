'use strict';
// Trusted keyboard input for the journeys: real Input.dispatchKeyEvent through the hidden workbench's DevTools port,
// the same route as test/vscode/trusted-input.js (which only exports Space), so the keys go through VS Code's own
// key forwarding into the focused webview, not through a synthetic event in the page.
const fs = require('node:fs');
const path = require('node:path');
const { clickWebview, pressSpace } = require('../trusted-input');

const KEYS = {
  ',': { code: 'Comma', key: ',', windowsVirtualKeyCode: 188, text: ',' },
  '.': { code: 'Period', key: '.', windowsVirtualKeyCode: 190, text: '.' },
  Home: { code: 'Home', key: 'Home', windowsVirtualKeyCode: 36 },
  End: { code: 'End', key: 'End', windowsVirtualKeyCode: 35 },
  Escape: { code: 'Escape', key: 'Escape', windowsVirtualKeyCode: 27 },
  f: { code: 'KeyF', key: 'f', windowsVirtualKeyCode: 70, text: 'f' },
  m: { code: 'KeyM', key: 'm', windowsVirtualKeyCode: 77, text: 'm' },
};

async function send(socket, id, method, params) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.removeEventListener('message', receive); reject(new Error(`TIMEOUT waiting for ${method}`)); }, 5000);
    const receive = ({ data }) => {
      const reply = JSON.parse(data);
      if (reply.id !== id) return;
      clearTimeout(timer);
      socket.removeEventListener('message', receive);
      if (reply.error) reject(new Error(reply.error.message)); else resolve(reply.result);
    };
    socket.addEventListener('message', receive);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

/** One trusted key press (keyDown then keyUp) into whatever the hidden workbench has focused. */
async function pressKey(vs, name) {
  const key = KEYS[name];
  if (!key) throw new Error(`journeys/input.js has no key "${name}"`);
  const port = Number(fs.readFileSync(path.join(vs.user, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
  const workbench = targets.find((t) => t.type === 'page' && t.url.includes('workbench'));
  if (!workbench) throw new Error('No hidden VS Code workbench for trusted input');
  const socket = new WebSocket(workbench.webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('TIMEOUT opening the hidden workbench debugger')), 5000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Hidden workbench debugger failed')); }, { once: true });
    });
    await send(socket, 1, 'Input.dispatchKeyEvent', { ...key, type: key.text ? 'keyDown' : 'rawKeyDown' });
    await send(socket, 2, 'Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
  } finally { socket.close(); }
}

module.exports = { pressKey, clickWebview, pressSpace };
