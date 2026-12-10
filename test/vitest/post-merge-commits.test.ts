import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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
}
interface PostMergeCommits {
  checkPushRefs(stdin: string, exec: Exec): { refusals: string[]; warnings: string[] };
  scan(o: { exec: Exec }): Finding[];
  main(argv: string[], io?: Io): number;
}

const tool = createRequire(import.meta.url)('../../tools/post-merge-commits.js') as PostMergeCommits;

const ZERO = '0'.repeat(40);
const URL7 = 'https://github.com/o/r/pull/7';

/** The `gh pr list` GitHub would answer, filtered by `--head` like the real CLI; every other command fails. */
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

describe('pre-push check', () => {
  const head = '1'.repeat(40);
  const after = '2'.repeat(40);

  it('refuses a push that adds a commit to a branch whose PR already merged', () => {
    const r = tool.checkPushRefs(pushLine('ci/policy-gate', after, head), fakeGh([merged('ci/policy-gate', head)]));
    expect(r.refusals).toHaveLength(1);
    expect(r.refusals[0]).toContain('ci/policy-gate: PR #7 merged at 2026-12-10T01:27:10Z with head 111111111');
    expect(r.refusals[0]).toContain('git cherry-pick 111111111..222222222');
  });

  it('allows the push when the branch has an open PR again', () => {
    const open: PullRequest = { ...merged('feat/x', after, 9), state: 'OPEN', mergedAt: null };
    const r = tool.checkPushRefs(pushLine('feat/x', after), fakeGh([merged('feat/x', head), open]));
    expect(r).toEqual({ refusals: [], warnings: [] });
  });

  it('allows a branch that never had a PR, and one closed without merging', () => {
    const closed: PullRequest = { ...merged('feat/y', head), state: 'CLOSED', mergedAt: null };
    const r = tool.checkPushRefs(pushLine('feat/new', after) + pushLine('feat/y', after), fakeGh([closed]));
    expect(r).toEqual({ refusals: [], warnings: [] });
  });

  it('allows pushing exactly the head GitHub merged', () => {
    const r = tool.checkPushRefs(pushLine('feat/x', head), fakeGh([merged('feat/x', head)]));
    expect(r).toEqual({ refusals: [], warnings: [] });
  });

  it('never asks GitHub about tags, deletions, main or a push that moves nothing', () => {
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
    const r = tool.checkPushRefs(pushLine('feat/x', after), offline);
    expect(r.refusals).toEqual([]);
    expect(r.warnings).toEqual([
      'feat/x: could not ask GitHub whether its PR already merged (gh: command not found); pushing anyway. Check later: node tools/post-merge-commits.js',
    ]);
  });

  it('exits 1 from the hook entry point and names the override', () => {
    const errors: string[] = [];
    const code = tool.main(['--check-push-refs'], {
      exec: fakeGh([merged('feat/x', head)]),
      readStdin: () => pushLine('feat/x', after),
      error: (s) => errors.push(s),
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toBe(
      'pre-push: refused. Override only if you know the commits are meant to be orphaned: git push --no-verify',
    );
  });
});

describe('scan of branches after a squash or rebase merge', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-post-merge-'));
  const emptyConfig = path.join(tmp, 'empty.gitconfig');
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 'you@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 'you@example.com',
  };
  const repo = path.join(tmp, 'repo');
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, env }).trim();
  const realGit: Exec = (cmd, args) => {
    const r = spawnSync(cmd, args, { cwd: repo, encoding: 'utf8', windowsHide: true, env });
    return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  const commitFile = (name: string, text: string, message: string): string => {
    fs.writeFileSync(path.join(repo, name), text);
    git('add', name);
    git('commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const sha: Record<string, string> = {};

  beforeAll(() => {
    fs.writeFileSync(emptyConfig, '');
    fs.mkdirSync(repo);
    git('init', '--quiet', '-b', 'main');
    commitFile('base.txt', 'base\n', 'base');
    git('switch', '--quiet', '-c', 'ci/policy-gate');
    sha['head'] = commitFile('gate.txt', 'gate\n', 'ci: policy gate');
    git('switch', '--quiet', 'main');
    git('merge', '--quiet', '--squash', 'ci/policy-gate');
    git('commit', '--quiet', '-m', 'ci: policy gate (#7)');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('switch', '--quiet', 'ci/policy-gate');
    sha['after'] = commitFile('ruleset.json', '{"strict":false}\n', 'chore(ci): keep strict false');
    git('update-ref', 'refs/remotes/origin/ci/policy-gate', 'HEAD');
    git('switch', '--quiet', '-c', 'feat/done', 'main');
    git('update-ref', 'refs/remotes/origin/feat/done', 'HEAD');
    sha['done'] = git('rev-parse', 'HEAD');
  });
  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('lists the commit a branch gained after its PR merged, on the local and the origin ref once each', () => {
    const findings = tool.scan({ exec: fakeGh([merged('ci/policy-gate', sha['head'] ?? '')], realGit) });
    expect(findings.map((f) => [f.ref, f.tip, f.commits])).toEqual([
      ['refs/heads/ci/policy-gate', sha['after'], [{ sha: sha['after'], subject: 'chore(ci): keep strict false' }]],
    ]);
  });

  it('stays quiet for a branch whose tip is the merged head', () => {
    const findings = tool.scan({ exec: fakeGh([merged('feat/done', sha['done'] ?? '', 8)], realGit) });
    expect(findings).toEqual([]);
  });

  it('stays quiet once main holds the same change under another commit', () => {
    git('switch', '--quiet', 'main');
    git('cherry-pick', sha['after'] ?? '');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const findings = tool.scan({ exec: fakeGh([merged('ci/policy-gate', sha['head'] ?? '')], realGit) });
    git('reset', '--quiet', '--hard', 'HEAD~1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    expect(findings).toEqual([]);
  });

  it('stays quiet once main holds the same change squashed together with other edits', () => {
    git('switch', '--quiet', 'main');
    fs.writeFileSync(path.join(repo, 'ruleset.json'), '{"strict":false}\n');
    fs.writeFileSync(path.join(repo, 'docs.txt'), 'ruleset is not strict\n');
    git('add', 'ruleset.json', 'docs.txt');
    git('commit', '--quiet', '-m', 'fix: ruleset not strict (#8)');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const findings = tool.scan({ exec: fakeGh([merged('ci/policy-gate', sha['head'] ?? '')], realGit) });
    git('reset', '--quiet', '--hard', 'HEAD~1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    expect(findings).toEqual([]);
  });

  it('reports the tip when the merged head is not in the clone, instead of passing silently', () => {
    const missing = 'f'.repeat(40);
    const findings = tool.scan({ exec: fakeGh([merged('feat/done', missing, 8)], realGit) });
    expect(findings.map((f) => [f.ref, f.commits])).toEqual([
      [
        'refs/heads/feat/done',
        [{ sha: sha['done'], subject: '(merged head fffffffff is not in this clone; fetch it to list the commits)' }],
      ],
    ]);
  });

  it('exits 1 from the command line and prints how to land the commits', () => {
    const lines: string[] = [];
    const code = tool.main(['--no-fetch'], {
      exec: fakeGh([merged('ci/policy-gate', sha['head'] ?? '')], realGit),
      log: (s) => lines.push(s),
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain(
      `refs/heads/ci/policy-gate: 1 commit after PR #7 merged at 2026-12-10T01:27:10Z (merged head ${sha['head']?.slice(0, 9)}, tip ${sha['after']?.slice(0, 9)}; ${URL7})`,
    );
  });
});
