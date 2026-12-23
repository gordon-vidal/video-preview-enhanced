import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { describeDivergence, firstDivergence, recordProblems, type TraceRecord } from './compare';
import type { ClipName } from './traces';

const execute = promisify(execFile);
const run = (command: string, args: readonly string[], cwd: string) =>
  execute(command, args, { cwd, windowsHide: true });

/** 0.16.0: the last engine before the strangler extractions. */
export const PINNED_BASELINE = '2f65c762';
/** What the harness needs of a checkout to run its engine: node_modules resolve from the repository above it. */
const TREE = [
  'media',
  'src/ts',
  'test/engine',
  'test/lib',
  'test/pool',
  'test/tracks',
  'tools',
  'config',
  'package.json',
];
const BUNDLES = ['playback', 'platform', 'engine', 'session'];
/** A baseline built from other paths or bundles is another tree. */
const RECIPE = createHash('sha1')
  .update(JSON.stringify([TREE, BUNDLES]))
  .digest('hex')
  .slice(0, 8);
const RECORD_TIMEOUT_MS = 180_000;

export interface RecordJob {
  readonly root: string;
  readonly clips: Readonly<Record<ClipName, string>>;
  readonly grep: string;
}

export interface OracleOptions {
  readonly repo: string;
  /** The JS entry a child process records with. */
  readonly entry: string;
  readonly baseline: string;
  readonly grep: string;
  readonly clips: Readonly<Record<ClipName, string>>;
}

async function build(root: string): Promise<void> {
  await Promise.all(BUNDLES.map((name) => run(process.execPath, [path.join('tools', 'build.js'), name], root)));
}

/** The engine at `ref`, built once per commit and recipe under test/out/oracle/. */
async function baselineTree(repo: string, ref: string): Promise<{ root: string; sha: string }> {
  const { stdout } = await run('git', ['rev-parse', '--verify', `${ref}^{commit}`], repo);
  const sha = stdout.trim();
  const root = path.join(repo, 'test', 'out', 'oracle', `${sha}-${RECIPE}`);
  if (existsSync(root)) return { root, sha };
  // Renamed into place once built: an interrupted run leaves no half tree that looks ready.
  const partial = `${root}.${process.pid}`;
  mkdirSync(partial, { recursive: true });
  try {
    await run(
      'git',
      ['archive', '--format=tar', `--output=${path.join(partial, 'tree.tar')}`, sha, '--', ...TREE],
      repo,
    );
    await run('tar', ['-xf', 'tree.tar'], partial);
    rmSync(path.join(partial, 'tree.tar'));
    await build(partial);
    renameSync(partial, root);
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }
  return { root, sha };
}

function record(entry: string, job: RecordJob): Promise<readonly TraceRecord[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, '--record'], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      timeout: RECORD_TIMEOUT_MS,
      windowsHide: true,
    });
    let records: readonly TraceRecord[] | null = null;
    child.on('message', (message) => {
      records = message as readonly TraceRecord[];
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (records && code === 0) resolve(records);
      else reject(new Error(`recording ${job.root} ended without a record (exit ${code ?? signal})`));
    });
    child.send(job);
  });
}

/** Replays every trace on both engines at once and prints one line per trace; true when nothing observable differs. */
export async function compareEngines(o: OracleOptions): Promise<boolean> {
  const [baseline] = await Promise.all([baselineTree(o.repo, o.baseline), build(o.repo)]);
  console.log(`differential replay: ${baseline.sha.slice(0, 8)} (${o.baseline}) against the working tree`);
  const [before, after] = await Promise.all(
    [baseline.root, o.repo].map((root) => record(o.entry, { root, clips: o.clips, grep: o.grep })),
  );
  if (!before?.length || before.length !== after?.length) throw new Error(`no trace matches "${o.grep}"`);
  writeFileSync(
    path.join(o.repo, 'test', 'out', 'oracle', 'last-run.json'),
    JSON.stringify({ before, after }, null, 1),
  );
  let same = true;
  before.forEach((base, i) => {
    const candidate = after[i];
    if (!candidate) return;
    const divergence = firstDivergence(base, candidate);
    // A record equal to a broken one proves nothing; the candidate's own problems only repeat its divergence.
    const problems = [
      ...recordProblems(base).map((problem) => `baseline: ${problem}`),
      ...(divergence ? [describeDivergence(divergence)] : []),
    ];
    console.log(`${problems.length ? 'FAIL' : 'ok  '} ${base.name} (${base.events.length} events)`);
    for (const line of problems.join('\n').split('\n').filter(Boolean)) console.log(`       ${line}`);
    same &&= problems.length === 0;
  });
  return same;
}
