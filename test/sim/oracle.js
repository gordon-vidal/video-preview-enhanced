'use strict';
// Expected pictures from the fixtures alone, never from production helpers, so a bug shared with the page cannot
// hide and moving the mapping (S3-S6) does not move the oracle.

/** A sync offset in the tile's own frames: frames, or { unit: 'ms' | 'frames', v }. */
function offsetFrames(off, fps) {
  if (typeof off === 'number') return off;
  if (!off || typeof off !== 'object') return 0;
  return off.unit === 'ms' ? ((Number(off.v) || 0) / 1000) * fps : Number(off.v) || 0;
}

/**
 * The frame a Compare tile shows at shared frame `g` (null: outside its clip). The documented rule (08eb884): the
 * tile's time is g / clockFps plus its offset; a follower is nudged a quarter frame early and presents a quarter frame
 * early, so it shows round(v), half up, v in its own frames.
 * @param {number} g @param {{ fps: number, frames: number }} tile @param {{ fps: number }} clock @param {any} off
 */
function tileFrame(g, tile, clock, off) {
  const v = (Math.abs(tile.fps - clock.fps) < 1e-9 ? g : (g / clock.fps) * tile.fps) + offsetFrames(off, tile.fps);
  const f = Math.floor(v + 0.5 + 1e-6);
  return f < 0 || f >= tile.frames ? null : f;
}

/** The same frame by the playback rule: follower time with its nudge, then the picture due a quarter frame early. */
function playbackFrame(g, tile, clock, off) {
  const t = g / clock.fps + offsetFrames(off, tile.fps) / tile.fps + 0.25 / tile.fps;
  const f = Math.floor(t * tile.fps + 0.25 + 1e-6);
  return f < 0 || f >= tile.frames ? null : f;
}

/**
 * The picture a settled paused seek or step to `target` shows, from the fixture's pictures ({ i, t }: frame number
 * and pts): that frame's picture, else across a gap the next one going forward (dir > 0), the one before otherwise.
 * @param {{ i: number, t: number }[]} pics @param {number} target @param {number} dir
 */
function landingPicture(pics, target, dir) {
  const exact = pics.find((x) => x.i === target);
  if (exact) return exact;
  const after = pics.find((x) => x.i > target);
  const before = pics.filter((x) => x.i < target).pop();
  return (dir > 0 ? after || before : before || after) || null;
}

module.exports = { offsetFrames, tileFrame, playbackFrame, landingPicture };
