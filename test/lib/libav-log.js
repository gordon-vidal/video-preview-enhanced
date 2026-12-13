'use strict';

// libav.js prints FFmpeg's own log (av_log) with console.error: "[mov,mp4 @ 0x5b6e00] moov atom not found". Only that
// exact shape is not a page error; the page's own console.error always fails the test.
const LIBAV_LOG = /^\[(?:[\w,.-]+ @ 0x[0-9a-f]+|avformat_open_input_js)\] /;

module.exports = { LIBAV_LOG };
