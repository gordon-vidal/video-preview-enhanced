# Factory: how work is verified and landed

The map from "an agent changed code" to "it is on `main`". Numbers and file lists live in the linked commands and
files, never here. Product intent: [PRODUCT.md](PRODUCT.md). Test detail: [TESTING.md](TESTING.md).

## Verification pyramid

Cheapest signal first; run a slower step only for what the faster ones cannot see.

| Step | Command | Proves | Rough cost |
|---|---|---|---|
| Static and structural | `npm run verify:fast` | Types, bundle freshness, dependency boundaries, dead code, syntax, hygiene (personal data, links, skill sync, policy) | seconds to a minute |
| Layers 1-2: logic | `node test/run.js unit engine` | Pure logic, adapter contracts, WebAssembly decoders in Node (what CI runs) | seconds to a minute |
| Layer 3: webview digital twin | `node test/run.js twin` | The production page in headless Chromium over the real extension host: boot, host wiring, layout, Svelte surfaces ([test/twin/](../test/twin/)) | about a minute |
| Layer 4: slim real VS Code | `node test/run.js vscode --thin --serve --grep <re>` | What only the real editor shows: GPU decoding, WebGL, native ffmpeg, panels ([test/vscode/](../test/vscode/)) | minutes |

Rules of thumb:

- Prove page behaviour in the twin first; reach for layer 4 only for the real-editor boundary it covers.
- Locally, keep the loop thin: `npm run verify:fast`, `node test/run.js unit engine --changed`, and 1-3 targeted
  layer-4 scenarios only when the change touches a real-VS-Code boundary, each named with a reason
  ([TESTING.md](TESTING.md) has the picking table).
- CI on the pull request is the authoritative pre-merge gate: static checks, layers 1-2 on Linux and Windows, the
  twin and the `ui/` tests, the secret scan and the package dry run ([.github/workflows/ci.yml](../.github/workflows/ci.yml)).
- UI states are first looked at in the Svelte workbench (`ui/src/workbench/`), see the `ui-mockup` skill.
- Layer 5 (performance) is a release-time comparison, not a gate.

## Autonomy classes

[policy/autonomy.json](../policy/autonomy.json) is the single source. [tools/policy-classify.js](../tools/policy-classify.js)
computes the class of a branch from its diff against `main`, for both `tools/land.js` and the server-side Policy gate;
nobody declares it.

| Class | Rule in the policy | What it means |
|---|---|---|
| `auto` | the `default` | The pull request auto-merges without a human once the required CI checks pass. |
| `autoVisual` | `autoVisual` globs (UI sources and player CSS) | Auto-merges like `auto`, but is reported as a visible change so the maintainer can look at the result afterwards (workbench render or twin screenshots). |
| `humanGate` | `humanGate.paths`, `packageJsonFields` and `sizeLimit` | The pull request waits for maintainer review: the policy itself, the classifier, landing tool, workflows and agent hooks, protected tests, the parity ledger, `package.json` fields such as `version` and dependencies, and diffs over the size limit. |

The size limit counts added plus deleted lines. Only diffs a machine can verify as non-logic are left out:
`sizeLimit.excludePaths` (lockfiles) and pure renames (git reports an unchanged rename as 0/0). A `Mechanical: <reason>`
commit trailer is a self-declaration, so it never lowers the count; the Policy gate lists those commits so the reviewer
can check the claim. Paths git would have to quote (non-ASCII or control characters) are read NUL-delimited; any path
that still looks quoted fails closed to `humanGate`. The highest class touched by the diff wins. Protected tests (`protectedTests` in the policy) may not be weakened by
the branch that needs them: `tools/land.js` runs a tamper guard over removed or assertion-stripped tests.

Two diff-shape rules (`diffShape` in the policy) also gate to `humanGate`, in `tools/land.js` and the Policy gate alike:
- **Test weakening:** a test file (`diffShape.testPaths`) that gains `.skip`/`.only`/`xit`/`xdescribe`, or loses more assertion lines than it adds, counted per file so dummy assertions elsewhere never pay for it; a deleted legacy test's assertions must be re-added in its port target (`diffShape.testPort`).
- **One kind of change:** a test port (a deleted `testPort.from` file plus an added `testPort.to` file) in the same diff as a production edit (`diffShape.productionPaths`); land the port and the production change as separate PRs.

## Deterministic landing

Trunk-based: short-lived branches reach `main` only through a pull request that passes the required CI checks.
[tools/land.js](../tools/land.js) is the only path to `main` for agent work. It never force-pushes, never pushes to
`main` and never touches package versions. Branch names are `feat|fix|docs|refactor|perf|test|chore|ci/<lowercase-kebab-topic>`:
`land.js` refuses anything else (`--allow-branch-name` overrides) and [.githooks/pre-push](../.githooks/pre-push)
refuses to push it, both through `checkBranchName` in `land.js`.

```powershell
node tools/land.js <branch> --check-only
```

1. Classify the branch against the policy and run the tamper guard (`--check-only` stops here; exit 0 means
   landable without a human).
2. Rebase onto current `main` in a temporary worktree.
3. Run the thin local premerge ([tools/premerge.js](../tools/premerge.js)): fast feedback, not the gate. Every run
   writes its full output to a log in the git common directory (vpe-land-logs, newest 20 runs kept) and its summary
   prints the log's path; on a failure it also names the failing tests, and land's error repeats the path.
4. Push the feature branch and open a pull request against `main`. `--dry-run` does everything except the push.
5. For `auto` and `autoVisual`, arm GitHub auto-merge: the pull request merges itself once every required check
   passes. For `humanGate`, the pull request waits for the maintainer's review and merge.

Exit codes: 0 pull request opened, 1 gate or premerge failed, 2 usage or preflight, 3 needs a human.
`--allow-human-gate` is the maintainer's approval flag, never an agent's.

## The Policy gate

[.github/workflows/policy-gate.yml](../.github/workflows/policy-gate.yml) enforces the classes on GitHub, so a
pull request opened without `tools/land.js` (`gh pr create` plus `gh pr merge --auto`) cannot merge a `humanGate`
change alone. It runs on `pull_request` (GitHub blocks `pull_request_target` on public repositories by default),
checks out the base branch so the code and policy come from `main`, reads the pull request head as git data only,
and runs [tools/policy-gate.js](../tools/policy-gate.js); the job summary shows the tier and every reason. The workflow
file itself runs as the pull request has it, so an edit to it can pass its own gate: review workflow changes before
approving or merging them.

- `auto` and `autoVisual` pass on their own.
- `humanGate` (or any holdout, tamper or size finding) passes only while the pull request has the `human-approved`
  label. The maintainer adds it after reviewing; the `labeled` event re-runs the gate, it turns green, and an armed
  auto-merge then completes.
- A new push removes the label, so an approval covers only the head it was given for.

Only the maintainer adds `human-approved`. [tools/hooks/block-self-approval.js](../tools/hooks/block-self-approval.js)
blocks agents from adding it, approving reviews, merging with `--admin` and writing rulesets, statuses, reviews or
checks.

## The `main` ruleset

[config/github-main-ruleset.json](../config/github-main-ruleset.json) is the repository ruleset for `main`, in the
shape of the GitHub Rulesets REST API. It blocks deleting `main`, force-pushes and direct pushes, requires linear
history and a pull request (no approving review, so `auto` pull requests can merge themselves), and requires the CI
checks it lists to pass. It does not require the branch to be up to date with `main`
(`strict_required_status_checks_policy: false`): strict mode made every merge force a rebase and a full CI rerun of
every other open pull request. Its check names must match the job names in
[.github/workflows/ci.yml](../.github/workflows/ci.yml) and [policy-gate.yml](../.github/workflows/policy-gate.yml);
rename both together. Every required check is pinned to the GitHub Actions app (`integration_id`), so a commit status
with the same name posted by anyone else does not satisfy it.

The maintainer applies it once, from a checkout with an authenticated `gh` (an admin token):

```powershell
gh api --method POST repos/{owner}/{repo}/rulesets --input config/github-main-ruleset.json
```

Then enable **Allow auto-merge** in the repository settings (General > Pull Requests), or with
`gh repo edit --enable-auto-merge`. To change the ruleset later, edit the file and send it with
`--method PUT` to `repos/{owner}/{repo}/rulesets/<id>` (`gh api repos/{owner}/{repo}/rulesets` lists the id).

### Drift sensor

A ruleset edited by hand in the repository settings drifts from this file without a trace in git.
[.github/workflows/ruleset-drift.yml](../.github/workflows/ruleset-drift.yml) runs
[tools/check-ruleset.js](../tools/check-ruleset.js) daily, on every change to the file or the checker on `main`, and on
demand: it reads the live ruleset and fails on any difference in meaning (order and the read-only fields GitHub adds
do not count). A ruleset it cannot read in full also fails the run. To check by hand, with the maintainer's `gh`:

```powershell
npm run check:ruleset
```

Exit 0 means the live ruleset matches, 1 lists each difference, 2 means it could not be read. Fix drift by applying
the file again (above) or by changing the file in a reviewed pull request.

One-time setup for the workflow: GitHub returns a ruleset's `bypass_actors` only to a token with write access to it,
and `GITHUB_TOKEN` cannot get that, so the job needs its own token.

1. Create a fine-grained personal access token: resource owner the repository owner, **Only select repositories** with
   this repository, Repository permissions **Administration: Read and write** (Metadata: Read comes with it). The
   checker only reads.
2. Settings > Environments > **New environment** `ruleset-sensor`; Deployment branches and tags: **Selected branches**,
   add `main`. Add the token as the environment secret `RULESET_TOKEN`. The branch rule keeps it out of every pull
   request workflow.
3. Actions > **Ruleset drift** > **Run workflow** once to see it pass. Renew the token before it expires; an expired
   or missing token fails the run.

## Escape-to-Sensor law

A bug a human found is a hole in the pyramid. The fix is not done until the pyramid would have caught it:

1. Reproduce it as a failing test at the lowest step that can see it (unit, then twin, then layer 4).
2. Watch it fail for the right reason, then fix the root cause (and ask whether the bug is one of a class).
3. Keep the test; the report names the root cause and the sensor added.

Tests that guard user journeys and the twin's specs are protected: changing them is a `humanGate` change.

## Where things live

| Concern | Place |
|---|---|
| Autonomy policy and its checker | [policy/autonomy.json](../policy/autonomy.json), [tools/check-policy.js](../tools/check-policy.js) |
| Landing and premerge | [tools/land.js](../tools/land.js), [tools/premerge.js](../tools/premerge.js) |
| Pre-merge CI, the `main` ruleset and its drift sensor | [.github/workflows/ci.yml](../.github/workflows/ci.yml), [config/github-main-ruleset.json](../config/github-main-ruleset.json), [.github/workflows/ruleset-drift.yml](../.github/workflows/ruleset-drift.yml), [tools/check-ruleset.js](../tools/check-ruleset.js) |
| Policy gate and classifier | [.github/workflows/policy-gate.yml](../.github/workflows/policy-gate.yml), [tools/policy-gate.js](../tools/policy-gate.js), [tools/policy-classify.js](../tools/policy-classify.js) |
| Static checks | [tools/verify-fast.js](../tools/verify-fast.js) |
| Test runner and layers | [test/run.js](../test/run.js), [TESTING.md](TESTING.md) |
| Digital twin | [test/twin/](../test/twin/) |
| Human review of a branch | [REVIEW.md](REVIEW.md) |
| Releases (never an agent's call) | [RELEASING.md](RELEASING.md) |
