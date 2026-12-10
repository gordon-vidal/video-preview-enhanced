import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

interface PullRequest {
  number: number;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  headRefName: string;
  headRefOid: string;
  mergedAt: string | null;
  url: string;
}
interface ExecResult {
  ok: boolean;
  out: string;
  err: string;
}
type Exec = (cmd: string, args: string[]) => ExecResult;
interface Finding {
  branch: string;
  ref: string;
  tip: string;
  pr: PullRequest;
  commits: Array<{ sha: string; subject: string }>;
}
interface Io {
  exec?: Exec;
  readStdin?: () => string;
  log?: (s: string) => void;
  error?: (s: string) => void;
  env?: Record<string, string | undefined>;
}
interface PostMergeCommits {
  checkPushRefs(stdin: string, exec: Exec): { refusals: string[]; warnings: string[] };
  scan(o: { exec: Exec }): Finding[];
  main(argv: string[], io?: Io): number;
}

const tool = createRequire(import.meta.url)('../../tools/post-merge-commits.js') as PostMergeCommits;

const ZERO = '0'.repeat(40);
const URL7 = 'https://github.com/o/r/pull/7';
const MISSING = 'f'.repeat(40);

/** The `gh pr list` GitHub would answer, filtered by `--head` like the real CLI; git goes to `git`, everything else fails. */
function fakeGh(prs: PullRequest[], git?: Exec): Exec & { calls: string[][] } {
  const calls: string[][] = [];
  const exec = (cmd: string, args: string[]): ExecResult => {
    calls.push([cmd, ...args]);
    if (cmd === 'git' && git) return git(cmd, args);
    if (cmd !== 'gh' || args[0] !== 'pr' || args[1] !== 'list') return { ok: false, out: '', err: `unexpected ${cmd}` };
    const head = args.indexOf('--head');
    const own = head >= 0 ? prs.filter((p) => p.headRefName === args[head + 1]) : prs;
    return { ok: true, out: JSON.stringify(own), err: '' };
  };
  return Object.assign(exec, { calls });
}

const merged = (branch: string, headRefOid: string, number = 7): PullRequest => ({
  number,
  state: 'MERGED',
  headRefName: branch,
  headRefOid,
  mergedAt: '2026-12-10T01:27:10Z',
  url: URL7,
});
const pushLine = (branch: string, sha: string, remoteSha = 'a'.repeat(40)): string =>
  `refs/heads/${branch} ${sha} refs/heads/${branch} ${remoteSha}\n`;

const gitEnv = (config: string): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: config,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 'you@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 'you@example.com',
});

interface Repo {
  dir: string;
  git: (...args: string[]) => string;
  exec: Exec;
  commitFile: (name: string, text: string, message: string) => string;
}

function openRepo(dir: string, config: string): Repo {
  const env = gitEnv(config);
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, env }).trim();
  const exec: Exec = (cmd, args) => {
    const r = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', windowsHide: true, env });
    return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  const commitFile = (name: string, text: string, message: string): string => {
    fs.writeFileSync(path.join(dir, name), text);
    git('add', name);
    git('commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { dir, git, exec, commitFile };
}

/**
 * The ci/policy-gate shape: the branch was squash-merged into main as PR #7, then gained one more commit; feat/done
 * sits on main. Built once per file, copied per test so no test sees another's edits.
 */
function useRepo(): { repo: () => Repo; sha: Record<string, string> } {
  const sha: Record<string, string> = {};
  let tmp = '';
  let template = '';
  let config = '';
  let current: Repo | undefined;
  // About 20 git spawns: past 15 s on Windows while verify:fast runs its other checks in parallel.
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-post-merge-'));
    config = path.join(tmp, 'empty.gitconfig');
    fs.writeFileSync(config, '');
    template = path.join(tmp, 'template');
    fs.mkdirSync(template);
    const t = openRepo(template, config);
    t.git('init', '--quiet', '-b', 'main');
    t.commitFile('base.txt', 'base\n', 'base');
    t.git('switch', '--quiet', '-c', 'ci/policy-gate');
    sha['head'] = t.commitFile('gate.txt', 'gate\n', 'ci: policy gate');
    t.git('switch', '--quiet', 'main');
    t.git('merge', '--quiet', '--squash', 'ci/policy-gate');
    t.git('commit', '--quiet', '-m', 'ci: policy gate (#7)');
    sha['main'] = t.git('rev-parse', 'HEAD');
    t.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    t.git('switch', '--quiet', 'ci/policy-gate');
    sha['after'] = t.commitFile('ruleset.json', '{"strict":false}\n', 'chore(ci): keep strict false');
    t.git('update-ref', 'refs/remotes/origin/ci/policy-gate', 'HEAD');
    t.git('switch', '--quiet', '-c', 'feat/done', 'main');
    t.git('update-ref', 'refs/remotes/origin/feat/done', 'HEAD');
    sha['done'] = t.git('rev-parse', 'HEAD');
  }, 60_000);
  let n = 0;
  beforeEach(() => {
    const dir = path.join(tmp, `repo-${++n}`);
    fs.cpSync(template, dir, { recursive: true });
    current = openRepo(dir, config);
  });
  afterEach(() => {
    if (current) fs.rmSync(current.dir, { recursive: true, force: true, maxRetries: 5 });
    current = undefined;
  });
  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    repo: () => {
      if (!current) throw new Error('no repo outside a test');
      return current;
    },
    sha,
  };
}

const { repo, sha } = useRepo();

describe('pre-push check', () => {
  const s = (k: string): string => sha[k] ?? '';

  it('refuses a push that adds a commit to a branch whose PR already merged', () => {
    const r = tool.checkPushRefs(
      pushLine('ci/policy-gate', s('after'), s('head')),
      fakeGh([merged('ci/policy-gate', s('head'))], repo().exec),
    );
    expect(r.refusals).toHaveLength(1);
    expect(r.refusals[0]).toContain(
      `ci/policy-gate: PR #7 merged at 2026-12-10T01:27:10Z with head ${s('head').slice(0, 9)}`,
    );
    expect(r.refusals[0]).toContain(`git cherry-pick ${s('head').slice(0, 9)}..${s('after').slice(0, 9)}`);
  });

  it('refuses re-creating a branch GitHub deleted after the merge when the push still carries the merged head', () => {
    const r = tool.checkPushRefs(
      pushLine('ci/policy-gate', s('after'), ZERO),
      fakeGh([merged('ci/policy-gate', s('head'))], repo().exec),
    );
    expect(r.refusals).toHaveLength(1);
  });

  it('allows a new branch from main that reuses the name of a merged PR', () => {
    const { git, commitFile, exec } = repo();
    git('switch', '--quiet', '-c', 'fix/flaky-tests', 'main');
    const fresh = commitFile('flaky.txt', 'retry\n', 'fix: flaky tests');
    const gh = fakeGh([merged('fix/flaky-tests', s('head'))], exec);
    expect(tool.checkPushRefs(pushLine('fix/flaky-tests', fresh, ZERO), gh)).toEqual({ refusals: [], warnings: [] });
  });

  it('allows a push that does not contain the head of a same-named merged PR from another fork', () => {
    const gh = fakeGh([merged('ci/policy-gate', MISSING)], repo().exec);
    expect(tool.checkPushRefs(pushLine('ci/policy-gate', s('after'), ZERO), gh)).toEqual({
      refusals: [],
      warnings: [],
    });
  });

  it('allows the push when the branch has an open PR again', () => {
    const open: PullRequest = { ...merged('ci/policy-gate', s('after'), 9), state: 'OPEN', mergedAt: null };
    const gh = fakeGh([merged('ci/policy-gate', s('head')), open], repo().exec);
    expect(tool.checkPushRefs(pushLine('ci/policy-gate', s('after')), gh)).toEqual({ refusals: [], warnings: [] });
  });

  it('allows a branch that never had a PR, and one closed without merging', () => {
    const closed: PullRequest = { ...merged('ci/policy-gate', s('head')), state: 'CLOSED', mergedAt: null };
    const gh = fakeGh([closed], repo().exec);
    const stdin = pushLine('feat/new', s('after')) + pushLine('ci/policy-gate', s('after'));
    expect(tool.checkPushRefs(stdin, gh)).toEqual({ refusals: [], warnings: [] });
  });

  it('allows pushing exactly the head GitHub merged', () => {
    const gh = fakeGh([merged('ci/policy-gate', s('head'))], repo().exec);
    expect(tool.checkPushRefs(pushLine('ci/policy-gate', s('head'), ZERO), gh)).toEqual({
      refusals: [],
      warnings: [],
    });
  });

  it('never asks GitHub about tags, deletions, main or a push that moves nothing', () => {
    const head = '1'.repeat(40);
    const after = '2'.repeat(40);
    const gh = fakeGh([merged('feat/x', head)]);
    const stdin = [
      `refs/tags/v1 ${after} refs/tags/v1 ${ZERO}`,
      `(delete) ${ZERO} refs/heads/feat/x ${head}`,
      `refs/heads/main ${after} refs/heads/main ${head}`,
      `refs/heads/feat/x ${head} refs/heads/feat/x ${head}`,
    ].join('\n');
    expect(tool.checkPushRefs(stdin, gh)).toEqual({ refusals: [], warnings: [] });
    expect(gh.calls).toEqual([]);
  });

  it('warns and allows the push when gh is missing or offline', () => {
    const offline: Exec = () => ({ ok: false, out: '', err: 'gh: command not found' });
    const r = tool.checkPushRefs(pushLine('feat/x', '2'.repeat(40)), offline);
    expect(r.refusals).toEqual([]);
    expect(r.warnings).toEqual([
      'feat/x: could not ask GitHub whether its PR already merged (gh: command not found); pushing anyway. Check later: node tools/post-merge-commits.js',
    ]);
  });

  it('exits 1 from the hook entry point and names an override that keeps the other pre-push checks', () => {
    const errors: string[] = [];
    const code = tool.main(['--check-push-refs'], {
      exec: fakeGh([merged('ci/policy-gate', s('head'))], repo().exec),
      readStdin: () => pushLine('ci/policy-gate', s('after')),
      error: (e) => errors.push(e),
      env: {},
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toBe(
      'pre-push: refused. If the commits are meant to be orphaned, push once with VPE_ALLOW_POST_MERGE_PUSH=1 set (bash: VPE_ALLOW_POST_MERGE_PUSH=1 git push); Git LFS and the branch-name check still run.',
    );
  });

  it('lets VPE_ALLOW_POST_MERGE_PUSH=1 through with a warning naming the commits', () => {
    const errors: string[] = [];
    const code = tool.main(['--check-push-refs'], {
      exec: fakeGh([merged('ci/policy-gate', s('head'))], repo().exec),
      readStdin: () => pushLine('ci/policy-gate', s('after')),
      error: (e) => errors.push(e),
      env: { VPE_ALLOW_POST_MERGE_PUSH: '1' },
    });
    expect(code).toBe(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(
      /^pre-push: WARNING \(allowed by VPE_ALLOW_POST_MERGE_PUSH=1\) ci\/policy-gate: PR #7 merged/,
    );
  });
});

describe('scan of branches after a squash or rebase merge', () => {
  const s = (k: string): string => sha[k] ?? '';
  const gate = (): Exec => fakeGh([merged('ci/policy-gate', s('head'))], repo().exec);
  const publishMain = (): void => {
    repo().git('update-ref', 'refs/remotes/origin/main', 'main');
  };

  it('lists the commit a branch gained after its PR merged, on the local and the origin ref once each', () => {
    const findings = tool.scan({ exec: gate() });
    expect(findings.map((f) => [f.ref, f.tip, f.commits])).toEqual([
      ['refs/heads/ci/policy-gate', s('after'), [{ sha: s('after'), subject: 'chore(ci): keep strict false' }]],
    ]);
  });

  it('stays quiet for a branch whose tip is the merged head', () => {
    const findings = tool.scan({ exec: fakeGh([merged('feat/done', s('done'), 8)], repo().exec) });
    expect(findings).toEqual([]);
  });

  it('stays quiet for a branch that reuses a merged name but does not contain its head', () => {
    const { git, commitFile, exec } = repo();
    git('switch', '--quiet', '-c', 'fix/flaky-tests', 'main');
    commitFile('flaky.txt', 'retry\n', 'fix: flaky tests');
    const prs = [merged('fix/flaky-tests', s('head')), merged('feat/done', MISSING, 8)];
    expect(tool.scan({ exec: fakeGh(prs, exec) })).toEqual([]);
  });

  it('stays quiet once main holds the same change under another commit', () => {
    const { git } = repo();
    git('switch', '--quiet', 'main');
    git('cherry-pick', s('after'));
    publishMain();
    expect(tool.scan({ exec: gate() })).toEqual([]);
  });

  it('stays quiet once main holds the same change squashed together with other edits', () => {
    const { git, dir } = repo();
    git('switch', '--quiet', 'main');
    fs.writeFileSync(path.join(dir, 'ruleset.json'), '{"strict":false}\n');
    fs.writeFileSync(path.join(dir, 'docs.txt'), 'ruleset is not strict\n');
    git('add', 'ruleset.json', 'docs.txt');
    git('commit', '--quiet', '-m', 'fix: ruleset not strict (#8)');
    publishMain();
    expect(tool.scan({ exec: gate() })).toEqual([]);
  });

  it('leaves out a post-merge commit main already picked while listing the one it did not', () => {
    const { git, commitFile } = repo();
    git('switch', '--quiet', 'ci/policy-gate');
    const second = commitFile('notes.txt', 'notes\n', 'docs: gate notes');
    git('switch', '--quiet', 'main');
    git('cherry-pick', s('after'));
    publishMain();
    const findings = tool.scan({ exec: gate() });
    expect(findings.map((f) => [f.ref, f.commits])).toEqual([
      ['refs/heads/ci/policy-gate', [{ sha: second, subject: 'docs: gate notes' }]],
    ]);
  });

  it('exits 1 from the command line and prints how to land the commits', () => {
    const lines: string[] = [];
    const code = tool.main(['--no-fetch'], { exec: gate(), log: (l) => lines.push(l) });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain(
      `refs/heads/ci/policy-gate: 1 commit after PR #7 merged at 2026-12-10T01:27:10Z (merged head ${s('head').slice(0, 9)}, tip ${s('after').slice(0, 9)}; ${URL7})`,
    );
  });
});
