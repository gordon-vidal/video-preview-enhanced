'use strict';

const TOKEN = 'FINISHED';

/** The line test/run.js requires (docs/TESTING.md, "Every file says it finished"): print it after the last case ran. */
function finish(summary) {
  console.log(`${TOKEN} ${summary}`);
}

const FINISHED_LINE = new RegExp(`^${TOKEN} `, 'm');

module.exports = { finish, FINISHED_LINE };
