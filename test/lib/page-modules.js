'use strict';
// The page root's legacy parts as the classic scripts publish them on the window (src/unified-html.js): Node tests
// hand them to media/page/ boot() in its widgets.
module.exports = {
  VpePlayback: require('../../media/dist/playback-core'),
  VpePlayerSubs: require('../../media/player-subs'),
  VpePlayerToolHosts: require('../../media/player-tool-hosts'),
  VpePlayerProbe: require('../../media/player-probe'),
};
