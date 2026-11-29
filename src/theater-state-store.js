'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const KEY = 'theater.snapshot';

class TheaterStateStore {
  constructor(directory, state, report) {
    this.file = path.join(directory, 'theater-state.json');
    this.state = state;
    this.report = report;
    const name = process.platform === 'win32' ? this.file.toLowerCase() : this.file;
    const hash = createHash('sha256').update(name).digest('hex');
    // The OS releases the lock when the extension host dies.
    this.address = process.platform === 'win32'
      ? { path: String.raw`\\.\pipe\vpe-theater-${hash}` }
      : { host: '127.0.0.1', port: 49152 + (parseInt(hash.slice(0, 4), 16) % 16384), exclusive: true };
  }

  async transact(action) {
    const lock = await this.acquire();
    try {
      let current;
      try {
        current = JSON.parse(await fs.readFile(this.file, 'utf8')) ?? undefined;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        current = this.state.get(KEY);
      }
      await action({
        read: () => current,
        write: async (value) => {
          // The Memento cache is per host. Publish a fresh copy before releasing the lock.
          await fs.mkdir(path.dirname(this.file), { recursive: true });
          const temp = `${this.file}.${randomUUID()}.tmp`;
          try {
            await fs.writeFile(temp, JSON.stringify(value ?? null));
            await fs.rename(temp, this.file);
          } finally {
            await fs.rm(temp, { force: true });
          }
          current = value;
          try { await this.state.update(KEY, value); }
          catch (error) { this.report(error); }
        },
      });
    } finally {
      await new Promise((resolve) => lock.close(resolve));
    }
  }

  async acquire() {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const server = net.createServer((socket) => socket.destroy());
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(this.address, resolve);
        });
        return server;
      } catch (error) {
        if (error.code !== 'EADDRINUSE' || Date.now() >= deadline) throw error;
        await delay(50);
      }
    }
  }
}

module.exports = { TheaterStateStore };
