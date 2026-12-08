# Factory: how work is verified and landed

The map from "an agent changed code" to "it is on `main`". Numbers and file lists live in the linked commands and
files, never here. Product intent: [PRODUCT.md](PRODUCT.md). Test detail: [TESTING.md](TESTING.md).

## Verification pyramid

Cheapest signal first; run a slower speed only for what the faster ones cannot see.

| Speed | Command | Proves | Rough cost |
|---|---|---|---|
| 1. Static and structural | `npm run verify:fast` | Types, bundle freshness, dependency boundaries, dead code, syntax, hygiene (personal data, links, skill sync, policy) | seconds to a minute |
| 2. Logic (layers 1-2) | `node test/run.js unit engine` | Pure logic, adapter contracts, WebAssembly decoders in Node (what CI runs) | seconds to a minute |
| 2.5. Webview digital twin | `node test/run.js twin` | The production page in headless Chromium over the real extension host: boot, host wiring, layout, Svelte surfaces ([test/twin/](../test/twin/)) | about a minute |
| 3. Slim real VS Code | `node test/run.js vscode --thin --serve --grep <re>` | What only the real editor shows: GPU decoding, WebGL, native ffmpeg, panels ([test/vscode/](../test/vscode/)) | minutes |

Rules of thumb:

- Prove page behaviour in the twin first; reach for layer 3 only for the real-editor boundary it covers.
- Before a merge: layers 1-2, the twin, and 1-3 targeted layer-3 scenarios, each named with a reason
  ([TESTING.md](TESTING.md) has the picking table).
- UI states are first looked at in the Svelte workbench (`ui/src/workbench/`), see the `ui-mockup` skill.
- Layer 4 (performance) is a release-time comparison, not a gate.

## Autonomy classes

[policy/autonomy.json](../policy/autonomy.json) is the single source. `tools/land.js` computes the class of a
branch from its diff against `main`; nobody declares it.

| Class | Rule in the policy | What it means |
|---|---|---|
| `auto` | the `default` | Lands without a human once the gates pass. |
| `autoVisual` | `autoVisual` globs (UI sources and player CSS) | Lands automatically, but is reported as a visible change so the maintainer can look at the result afterwards (workbench render or twin screenshots). |
| `humanGate` | `humanGate.paths` and `packageJsonFields` | Needs maintainer approval first: the policy itself, the landing tool, protected tests, the parity ledger, and `package.json` fields such as `version` and dependencies. |

The highest class touched by the diff wins. Protected tests (`protectedTests` in the policy) may not be weakened by
the branch that needs them: `tools/land.js` runs a tamper guard over removed or assertion-stripped tests.

## Deterministic landing

[tools/land.js](../tools/land.js) is the only path to `main` for agent work. It never force-pushes and never
touches package versions. Branch names are `feat|fix|docs|refactor|perf|test|chore|ci/<lowercase-kebab-topic>`
(or `main`): `land.js` refuses anything else (`--allow-branch-name` overrides) and [.githooks/pre-push](../.githooks/pre-push)
refuses to push it, both through `checkBranchName` in `land.js`.

```powershell
node tools/land.js <branch> --check-only
```

1. Classify the branch against the policy and run the tamper guard (`--check-only` stops here; exit 0 means
   landable without a human).
2. Rebase onto current `main` in a temporary worktree.
3. Run the premerge gate ([tools/premerge.js](../tools/premerge.js)).
4. Fast-forward `main` and push. `--dry-run` does everything except the merge and the push.

Exit codes: 0 landed, 1 gate or premerge failed, 2 usage or preflight, 3 needs a human. `--allow-human-gate` is
the maintainer's approval flag, never an agent's.

## Escape-to-Sensor law

A bug a human found is a hole in the pyramid. The fix is not done until the pyramid would have caught it:

1. Reproduce it as a failing test at the lowest speed that can see it (unit, then twin, then layer 3).
2. Watch it fail for the right reason, then fix the root cause (and ask whether the bug is one of a class).
3. Keep the test; the report names the root cause and the sensor added.

Tests that guard user journeys and the twin's specs are protected: changing them is a `humanGate` change.

## Where things live

| Concern | Place |
|---|---|
| Autonomy policy and its checker | [policy/autonomy.json](../policy/autonomy.json), [tools/check-policy.js](../tools/check-policy.js) |
| Landing and premerge | [tools/land.js](../tools/land.js), [tools/premerge.js](../tools/premerge.js) |
| Static checks | [tools/verify-fast.js](../tools/verify-fast.js) |
| Test runner and layers | [test/run.js](../test/run.js), [TESTING.md](TESTING.md) |
| Digital twin | [test/twin/](../test/twin/) |
| Human review of a branch | [REVIEW.md](REVIEW.md) |
| Releases (never an agent's call) | [RELEASING.md](RELEASING.md) |
