---
name: work-ticket
description: Take one assigned ticket from the team's issue tracker to a reviewable branch - read it, restate its acceptance evidence, fence the scope, build, verify and hand back a report that can be judged without the thread. Use when given a ticket ID or asked to implement, fix or investigate a tracked ticket.
metadata:
  internal: true
---

# Work a ticket

The tracker is the only live record of a ticket. Whoever assigned the work (a coordinator or the maintainer) owns
its state; the implementer produces a branch and evidence, never a second record.

**Rules**

- **One record.** Never change a ticket's state, and never keep a task log, status table or board for it in the
  repo or a side file. Comment on the ticket only when the assignment asks; otherwise the report carries everything.
- **The ticket stays out of tracked text.** Ticket IDs and tracker links go in the thread title and the report.
  Files, commit messages and code describe the change for a reader who has no tracker access.
- **Gates are unchanged.** Landing, review and release follow [AGENTS.md](../../../AGENTS.md) and
  [docs/FACTORY.md](../../../docs/FACTORY.md). Land only when the assignment says so, and only through `tools/land.js`.

## 1. Read

Read the ticket itself: outcome, acceptance evidence, dependencies, linked decisions. If you cannot open the
tracker, say so at the top of the report and work only from the brief, listing what you assumed. Stop and report
**Blocked** with one concrete question when a dependency is unfinished, the ticket needs a decision first, or its
acceptance evidence contradicts [docs/PRODUCT.md](../../../docs/PRODUCT.md).

## 2. Restate

Before editing, write four lines in the thread:

```text
Ticket:    <ID> <title>
Outcome:   <one sentence a reviewer can check>
Evidence:  <each acceptance item as an observation at the boundary that matters: what is run, what is seen>
Excludes:  <neighbouring work this ticket does not do>
```

A behaviour that gains a second consumer or host, or an owner, timing or API shape that changes, goes through
`architecture-acceptance` first. A change over 2 files or 200 lines gets a `scope-contract` (and the diagram
AGENTS.md asks for).

## 3. Build

- Fresh worktree from `main`, branch `<kind>/<topic>` ([docs/FACTORY.md](../../../docs/FACTORY.md#deterministic-landing)).
- A reported bug starts as a failing test (`write-tests`); keep existing behaviour tests green before a refactor.
- Several tickets in one assignment: one commit per ticket, in the assigned order, so each can be reviewed and
  reverted alone. Leave edits you did not make untouched.

## 4. Pass 2 - greenfield refactor

Once the acceptance tests pass, reread the whole touched boundary and `git diff main...HEAD` as if writing it from
scratch. Within the scope fence, shrink it to the smallest strict-TS design the same evidence still proves:

- `git grep` for an existing implementation to reuse, every caller, and each path the change declares replaced;
- delete decisions now made twice, scaffolding, forwarding wrappers and glue the new design no longer needs;
- never weaken an assertion or widen the fence; an unrelated refactor or a pure JS to TS port is its own branch.

The inspection is mandatory, a rewrite only where it finds something. Note what disappeared or why nothing more
could; step 5 then proves the same evidence still holds.

## 5. Verify

Run the thin loop from AGENTS.md and `npm run build -- --check`, then produce each **Evidence** line yourself at
its boundary (a unit test for logic; the twin, `test/web/` or a named layer-4 scenario for what only the page, the
web player or the editor shows). A spy that received a command
is not evidence that the user sees the result.

## 6. Hand back

```text
Ticket:          <ID> (tracker read: yes | no, from the brief only)
Branch / base:   <branch> from <base SHA>
Commits:         <SHA> <subject>   -> <ID>       (one line each)
Diff scope:      git diff --stat <base>...HEAD  (files and lines)
Root cause:      <for a fix>
Retirement:      <removed paths, remaining callers, the git grep that shows it>
Not done:        <deferred, split or blocked items, each with the reason>
Implied decisions: <or None>
Proposed state:  <Review | Blocked | Split> for the owner to set
Look at it:      review.cmd <branch> / review.sh <branch>   (docs/REVIEW.md)

Evidence (one block per acceptance item):
  Item:     <the Evidence line from step 2>
  Ran:      <command, test or scenario>
  Saw:      <the output line or observation that shows it>
  Result:   PASS | FAIL | not run - <why>
```

Then stop. The owner decides what happens next:

- **Review:** the owner picks an independent reviewer and decides on landing.
- **Blocked:** the owner answers the question, settles the dependency or records a decision, then reassigns.
- **Split:** the owner creates or reorders the follow-up tickets; the implementer does not.
- **Done:** the owner marks a ticket Done only after checking that the merged revision is on `main` (the PR's
  merged commits, which rebase landing gives new SHAs, are reachable from `origin/main`), or after recording the
  decision that closes it without code.
