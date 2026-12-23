import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describeDivergence, firstDivergence, recordProblems, type TraceRecord } from './compare';
import { OracleProcesses, type Runner } from './processes';
import type { ClipName } from './traces';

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
const GIT_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MS = 180_000;
const RECORD_TIMEOUT_MS = 180_000;

export interface RecordJob {
  readonly root: string;
  readonly clips: Readonly<Record<ClipName, string>>;
  readonly grep: string;
}

export interface OracleOptions {
  readonly repo: string;
  /** A ProcessRunner, injected by the entry. */
  readonly runner: Runner;
  /** The JS entry a child process records with. */
  readonly entry: string;
  readonly baseline: string;
  readonly grep: string;
  readonly clips: Readonly<Record<ClipName, string>>;
}

async function build(processes: OracleProcesses, root: string): Promise<void> {
  await processes.together(
    BUNDLES.map((name) =>
      processes.run({
        label: `building ${name} in ${root}`,
        command: process.execPath,
        args: [path.join('tools', 'build.js'), name],
        cwd: root,
        timeoutMs: BUILD_TIMEOUT_MS,
      }),
    ),
  );
}

/** The engine at `ref`, built once per commit and recipe under test/out/oracle/. */
async function baselineTree(
  processes: OracleProcesses,
  repo: string,
  ref: string,
): Promise<{ root: string; sha: string }> {
  const git = (label: string, args: readonly string[]) =>
    processes.run({ label, command: 'git', args, cwd: repo, timeoutMs: GIT_TIMEOUT_MS });
  const sha = (await git(`resolving ${ref}`, ['rev-parse', '--verify', `${ref}^{commit}`])).stdout.trim();
  const root = path.join(repo, 'test', 'out', 'oracle', `${sha}-${RECIPE}`);
  if (existsSync(root)) return { root, sha };
  // Renamed into place once built: an interrupted run leaves no half tree that looks ready.
  const partial = `${root}.${process.pid}`;
  mkdirSync(partial, { recursive: true });
  try {
    const output = `--output=${path.join(partial, 'tree.tar')}`;
    await git(`archiving ${sha}`, ['archive', '--format=tar', output, sha, '--', ...TREE]);
    // A relative archive name: GNU tar reads "C:" as a remote host.
    await processes.run({
      label: `unpacking ${sha}`,
      command: 'tar',
      args: ['-xf', 'tree.tar'],
      cwd: partial,
      timeoutMs: GIT_TIMEOUT_MS,
    });
    rmSync(path.join(partial, 'tree.tar'));
    await build(processes, partial);
    renameSync(partial, root);
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }
  return { root, sha };
}

/** The job and the record travel through files: ProcessRunner gives a child no stdin and no IPC channel. */
async function record(processes: OracleProcesses, entry: string, job: RecordJob): Promise<readonly TraceRecord[]> {
  const dir = mkdtempSync(path.join(tmpdir(), 'vpe-oracle-'));
  try {
    const jobFile = path.join(dir, 'job.json');
    const recordFile = path.join(dir, 'record.json');
    writeFileSync(jobFile, JSON.stringify(job));
    const { stdout, stderr } = await processes.run({
      label: `recording ${job.root}`,
      command: process.execPath,
      args: [entry, '--record', jobFile, recordFile],
      timeoutMs: RECORD_TIMEOUT_MS,
    });
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    if (!existsSync(recordFile)) throw new Error(`recording ${job.root} ended without a record`);
    return JSON.parse(readFileSync(recordFile, 'utf8')) as readonly TraceRecord[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function replay(processes: OracleProcesses, o: OracleOptions) {
  const [baseline] = await processes.together([
    baselineTree(processes, o.repo, o.baseline),
    build(processes, o.repo).then(() => null),
  ]);
  if (!baseline) throw new Error('no baseline tree');
  console.log(`differential replay: ${baseline.sha.slice(0, 8)} (${o.baseline}) against the working tree`);
  const [before, after] = await processes.together(
    [baseline.root, o.repo].map((root) => record(processes, o.entry, { root, clips: o.clips, grep: o.grep })),
  );
  return { before, after };
}

/** Replays every trace on both engines at once and prints one line per trace; true when nothing observable differs. */
export async function compareEngines(o: OracleOptions): Promise<boolean> {
  const processes = new OracleProcesses(o.runner);
  // On POSIX each child leads its own process group, so an interrupted terminal does not reach it.
  const interrupt = (): void => processes.dispose();
  process.once('SIGINT', interrupt).once('SIGTERM', interrupt);
  const { before, after } = await replay(processes, o).finally(() => {
    process.off('SIGINT', interrupt).off('SIGTERM', interrupt);
  });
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
