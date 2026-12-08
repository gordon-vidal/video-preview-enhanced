'use strict';
// The REVIEW.md written into the review folder when no --checklist is given.
const { LINKS, linkEnv } = require('./args');

function defaultChecklist({
  o, describe, version, sha, vs, items, missing, sidecar, stressWhat = {}, extraFolders = [],
}) {
  let md = `# Review: ${describe}\n\nversion ${version}, commit ${sha}, VS Code ${vs.version}\n\n`;
  if (o.link !== 'off') {
    const vars = Object.entries(linkEnv(o.link)).map(([k, v]) => `${k}=${v}`).join(', ');
    md += `SSH link simulation: ${LINKS[o.link]} (${vars})\n\n`;
  }
  if (o.transcode) md += `Live transcode setting: ${o.transcode}\n\n`;
  if (extraFolders.length) {
    md += `## local folders\n${extraFolders.map((f) => `- ${f.name}: \`${f.path}\`\n`).join('')}\n`;
  }
  if (o.media) return `${md}Your own folder: ${o.media}\n`;
  md += 'This folder holds linked copies of test clips (deleted when the window closes). '
    + 'Open them and check they play:\n\n';
  for (const g of [...new Set(items.map((i) => i[0]))]) {
    const intro = g !== 'stress' ? '' : 'On a slow link (--link slow-ssh / very-slow-ssh): play, pause, jump away and '
      + 'back, step back and forward, scrub. The burned-in number is the frame (1-based) and its time: check it '
      + 'matches the bar.\n';
    const what = (name) => (stressWhat[name] ? `: ${stressWhat[name]}` : '');
    md += `## ${g}\n${intro}${items.filter((i) => i[0] === g).map((i) => `- [ ] ${i[2]}${what(i[2])}\n`).join('')}\n`;
  }
  if (sidecar) md += '## subtitles\n- [ ] long_20s.mp4 (with long_20s.en.srt next to it)\n\n';
  if (missing.length) md += `Not available here: ${missing.join(', ')}\n`;
  return md;
}

module.exports = { defaultChecklist };
