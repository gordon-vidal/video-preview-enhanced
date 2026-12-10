#!/usr/bin/env node
'use strict';
// The server-side Policy gate (.github/workflows/policy-gate.yml): classifies base...head with the base's own
// tools/policy-classify.js and policy/autonomy.json, writes the tier and every reason to the job summary, and passes
// auto/autoVisual alone, humanGate only while the PR carries the human-approved label. Reads head as git data only.
// Usage: node tools/policy-gate.js --base <ref> --head <ref> [--labels-json <json array>] [--summary <file>] [--root <dir>]
//   labels default to $PR_LABELS (a JSON array of names); the summary defaults to $GITHUB_STEP_SUMMARY
// Exit: 0 pass, 1 fail (needs the label, or the diff could not be read), 2 usage.

const fs = require('fs');
const path = require('path');
const { APPROVAL_LABEL, classifyDiff, gateVerdict, gatherDiff, git } = require('./policy-classify');

const ROOT = path.resolve(__dirname, '..');
const USAGE = 'usage: node tools/policy-gate.js --base <ref> --head <ref> [--labels-json <json array>] [--summary <file>] [--root <dir>]';

/** @param {string[]} argv @param {NodeJS.ProcessEnv} env */
function parseArgs(argv, env = process.env) {
  const o = { base: '', head: '', labelsJson: env.PR_LABELS || '[]', summary: env.GITHUB_STEP_SUMMARY || '', root: ROOT };
  const keys = { '--base': 'base', '--head': 'head', '--labels-json': 'labelsJson', '--summary': 'summary', '--root': 'root' };
  for (let i = 0; i < argv.length; i++) {
    const key = keys[argv[i]];
    if (!key || i + 1 >= argv.length) throw new Error(USAGE);
    o[key] = argv[++i];
  }
  if (!o.base || !o.head) throw new Error(USAGE);
  let labels;
  try { labels = JSON.parse(o.labelsJson); } catch { throw new Error(`--labels-json is not JSON: ${o.labelsJson}`); }
  if (!Array.isArray(labels)) throw new Error('--labels-json must be a JSON array of label names');
  return { ...o, labels: labels.map(String) };
}

const md = (s) => String(s).replace(/[|\r\n]/g, ' ');

/**
 * @param {{tier: string, size: {changed: number, limit: number, excludedPathLines: number, mechanicalLines: number, mechanical: {sha: string, subject: string, reason: string, lines: number}[], ignoredMechanical: {sha: string, subject: string, reason: string, lines: number}[]}}} cls
 * @param {{pass: boolean, needsHuman: boolean, approved: boolean, reasons: string[]}} v
 * @param {{base: string, head: string, files: number}} ctx @returns {string}
 */
function renderSummary(cls, v, ctx) {
  const short = (x) => String(x).slice(0, 9);
  const verdict = v.pass
    ? (v.needsHuman ? `pass: \`${APPROVAL_LABEL}\` label present` : 'pass: no human approval needed')
    : `**fail: needs the \`${APPROVAL_LABEL}\` label**`;
  const lines = [
    '## Policy gate',
    '',
    '| | |',
    '|---|---|',
    `| Diff | \`${short(ctx.base)}...${short(ctx.head)}\`, ${ctx.files} file(s) |`,
    `| Tier | \`${cls.tier}\` |`,
    `| Changed lines | ${cls.size.changed} counted (limit ${cls.size.limit}); ${cls.size.excludedPathLines} in excluded paths, ${cls.size.mechanicalLines} in mechanical commits |`,
    `| Verdict | ${verdict} |`,
    '',
  ];
  if (v.reasons.length) lines.push('### Why a human must approve', '', ...v.reasons.map((r) => `- ${md(r)}`), '');
  if (cls.size.mechanical.length) lines.push('### Mechanical commits (not counted)', '', ...cls.size.mechanical.map((m) => `- \`${short(m.sha)}\` ${md(m.subject)}: ${md(m.reason)} (${m.lines} lines)`), '');
  if (cls.size.ignoredMechanical.length) lines.push('### Mechanical trailers ignored (reason too short)', '', ...cls.size.ignoredMechanical.map((m) => `- \`${short(m.sha)}\` ${md(m.subject)} (${m.lines} lines)`), '');
  if (v.needsHuman && !v.pass) {
    lines.push('### How to approve', '',
      `The maintainer reviews the diff and adds the \`${APPROVAL_LABEL}\` label. The \`labeled\` event re-runs this check, which then passes.`,
      `A new push removes the label again, so each approval covers the head it was given for.`, '');
  }
  return `${lines.join('\n')}\n`;
}

/** @param {string[]} argv @returns {number} */
function main(argv) {
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  const write = (text) => { process.stdout.write(text); if (o.summary) fs.appendFileSync(o.summary, text); };
  try {
    const policyText = git(o.root, 'show', `${o.base}:policy/autonomy.json`);
    if (!policyText.ok) throw new Error(`cannot read policy/autonomy.json at ${o.base}: ${policyText.err}`);
    const policy = JSON.parse(policyText.out);
    const { files, diffStat, mechanical } = gatherDiff(o.root, o.base, o.head, policy);
    const cls = classifyDiff(files, diffStat, policy, { mechanical });
    const v = gateVerdict(cls, o.labels);
    write(renderSummary(cls, v, { base: o.base, head: o.head, files: files.length }));
    return v.pass ? 0 : 1;
  } catch (e) {
    write(`## Policy gate\n\n**fail closed**: ${md(e.message)}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { parseArgs, renderSummary, main };
