---
name: architecture-acceptance
description: Accept, revise or split a change that creates or moves shared behaviour - before code, a one-screen brief naming the user action, today's owners, the simplest design and what gets deleted; after code, a cold check that one owner remains and nothing shadows it. Use when a behaviour gains a second consumer or host, when an owner, timing or API shape changes, or when asked for an architecture review or acceptance.
metadata:
  internal: true
---

# Architecture acceptance

A light gate for one question: does each shared behaviour end up with exactly one owner, at the smallest cost?
Ordinary work inside one owner skips it and goes straight to `evaluate`. A major or long-lived decision becomes an
ADR in [docs/adr/](../../../docs/adr/README.md); this skill only accepts or rejects a concrete change.

**Principles**

- **One owner before the second consumer ships.** Reuse the existing owner, or extract the smallest common piece in
  the same change. Nobody owes a later cleanup.
- **Owners by kind.** Playback semantics live in the session or engine, shared interaction in the UI library
  (`ui/src/`), and each host (the extension webview, the workbench, any other page that embeds the player) owns
  its layout, permissions, shortcuts and file access. Hosts never import each other; layer rules are in
  [docs/ARCHITECTURE.md](../../../docs/ARCHITECTURE.md).
- **No layer without a reason.** No speculative interface, separate package or identical-presentation requirement.
  Pick more than a function only for a difference you observed between real consumers.

## 1. Brief (before code)

The file fence, out-of-scope list and verification commands are the `scope-contract`; do not repeat them. The
implementer adds these ownership fields to it, in the thread or PR description, never as a new tracked file:

```text
Action:     <the real user action, e.g. "press I to see media info">
Owners now: <for each host: file:line traced from the input to the observable result>
From scratch: <the simplest design if nothing existed>
Options:    keep as is | extract a function | add an interface  -> chosen, and the observed difference that needs it
Migration:  <smallest safe steps; existing behaviour tests first>
Deletes:    <paths, branches and wrappers that disappear, and the test or git grep proving the old decision cannot fire>
Evidence:   <one observable result at the affected boundary>
```

The reviewer accepts it only when every **Owners now** line was traced in code (not guessed), **Deletes** is not
empty (each entry with its proof) or explains why nothing can go, and the chosen option is the smallest that
survives the observed difference.

## 2. Acceptance (after code)

Start cold from `git diff main...<branch>` and the brief; read the implementer's rationale only afterwards. Trace
the same action through every host, then look for:

- the same decision made in two places (key maps, guards, defaults), or a value cached beside its owner;
- host checks inside the session, engine or shared UI;
- wrappers that now only forward, and fallbacks no real caller can reach;
- listeners, timers or subscriptions with no teardown test (`test/lib/teardown.js`).

```
git grep -n '<symbol or key>'                     # every place that still decides it
node --require ./tools/svelte-from-ui.cjs node_modules/dependency-cruiser/bin/dependency-cruiser.mjs --config config/dependency-cruiser.cjs --output-type mermaid <dirs>
```

Keep the `--require` preload (the same one `npm run verify:fast` uses): without it the graph silently drops every
import made from a `.svelte` file.

Ask what else could be deleted with the same tests still passing. Keep compatibility or fallback code only for a
named platform, data-loss or accessibility case.

## 3. Decide

Report **Accept**, **Revise** or **Split**. Each blocking finding names the behaviour, its file and line, the risk
and the smallest change that clears it; preferences are listed as advisory. When no simpler design passes the same
tests, stop refactoring. Rounds here count toward the 2-round review limit in `evaluate`. Repository checks,
`evaluate` and the human gates in
[docs/FACTORY.md](../../../docs/FACTORY.md) still decide whether the branch lands.

## 4. Cumulative checkpoint

At a designated cutover or release candidate, a fresh reviewer who built none of it traces the cumulative diff from
the baseline to the candidate through every affected host and one interrupted operation (closed, cancelled or
replaced mid-way), names each competing writer or surviving fallback and the test that would detect its return, and
returns **Accept**, **Revise** or **Split**. Dependent work waits until it is accepted; an unresolved contract change
goes to the maintainer.
