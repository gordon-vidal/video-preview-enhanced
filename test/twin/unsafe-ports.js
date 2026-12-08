'use strict';
// Chromium's kRestrictedPorts (net/base/port_util.cc): a page on one of these fails with net::ERR_UNSAFE_PORT.
const UNSAFE_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113,
  115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556,
  563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667,
  6668, 6669, 6679, 6697, 10080,
]);

/** @param {number} port */
const isUnsafePort = (port) => UNSAFE_PORTS.has(port);

module.exports = { UNSAFE_PORTS, isUnsafePort };

/**
 * Binds `server` to an OS-assigned 127.0.0.1 port Chromium accepts: a restricted pick is closed and retried.
 * @param {{ once(e: string, f: (err: Error) => void): void, off?: Function, listen(p: number, h: string, cb: () => void): void, close(cb: () => void): void, address(): { port: number } }} server
 * @param {number} [tries]
 * @returns {Promise<number>}
 */
function bindSafePort(server, tries = 50) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const bind = (left) => server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      if (!isUnsafePort(port)) { resolve(port); return; }
      if (left <= 0) { server.close(() => reject(new Error(`no browser-safe port after ${tries} tries (last ${port})`))); return; }
      server.close(() => bind(left - 1));
    });
    bind(tries);
  });
}

module.exports.bindSafePort = bindSafePort;
