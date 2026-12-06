'use strict';

/** Limits are measured on the maintainer's desktop; slower machines scale them (docs/TESTING.md, "Time limits"). */
function timeScale() {
  return Number(process.env.VPE_TIME_SCALE) || (process.env.CI ? 3 : 1);
}

module.exports = { timeScale };
