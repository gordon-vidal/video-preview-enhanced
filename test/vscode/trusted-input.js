'use strict';
const fs = require('node:fs');
const path = require('node:path');

function exchange(socket, id, method, params) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeEventListener('message', receive);
    };
    const receive = ({ data }) => {
      const reply = JSON.parse(data);
      if (reply.id !== id) return;
      cleanup();
      if (reply.error) reject(new Error(reply.error.message));
      else resolve(reply.result);
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`TIMEOUT waiting for ${method}`)); }, 5000);
    socket.addEventListener('message', receive);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function inputWebview(vs, x, y, key) {
  const port = Number(fs.readFileSync(path.join(vs.user, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
  const targets = await response.json();
  const workbench = targets.find((target) => target.type === 'page' && target.url.includes('workbench'));
  if (!workbench) throw new Error('No hidden VS Code workbench for trusted input');
  const socket = new WebSocket(workbench.webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('TIMEOUT opening the hidden workbench debugger')), 5000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Hidden workbench debugger failed')); },
        { once: true });
    });
    const { result } = await exchange(socket, 1, 'Runtime.evaluate', {
      expression: `[...document.querySelectorAll('iframe.webview.ready')].map(e => {
        const r = e.getBoundingClientRect();
        return { x: r.x, y: r.y, visible: r.width > 0 && r.height > 0 && getComputedStyle(e).visibility === 'visible' };
      }).find(r => r.visible)`,
      returnByValue: true,
    });
    if (key) {
      await exchange(socket, 2, 'Input.dispatchKeyEvent', { ...key, type: 'keyDown' });
      await exchange(socket, 3, 'Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
      return;
    }
    if (!result.value) throw new Error('No visible editor webview in the hidden workbench');
    const position = { x: x + result.value.x, y: y + result.value.y, button: 'left', clickCount: 1 };
    await exchange(socket, 2, 'Input.dispatchMouseEvent', { ...position, type: 'mousePressed' });
    await exchange(socket, 3, 'Input.dispatchMouseEvent', { ...position, type: 'mouseReleased' });

  } finally {
    socket.close();
  }
}

const clickWebview = (vs, x, y) => inputWebview(vs, x, y);
const pressSpace = (vs) => inputWebview(vs, 0, 0, {
  code: 'Space', key: ' ', windowsVirtualKeyCode: 32,
});

module.exports = { clickWebview, pressSpace };
