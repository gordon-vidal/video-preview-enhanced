# 0009: One NoticeCoordinator for the host's VS Code notifications

- **Status:** Proposed
- **Builds on:** [0005: Strict TypeScript, OOP Boundaries & Headless Session Layer](0005-typescript-oop-and-headless-session.md)

## Context

The host raises notifications on its own: the first-video ffmpeg prompt, the slow-playback setup hint, the GPU test
offer, the remote ffmpeg offer and the NVENC driver notice. Each keeps its own `*Pending` / "shown this session" flag
(`src/offers.js`, `maybeShowDriverNotice` in `src/extension.js`), and `popupPending()` ORs them. A `show*Message`
promise only settles on a button or ×; a toast that VS Code moves into the notification centre (after a few seconds
of focused-window time, or at once in Do Not Disturb) stays pending for the session, so its flag blocks every later
notice. Requests that meet a pending flag are dropped, not queued; priorities are implicit in call order; each
notice invents its own "Don't Show Again" key and host scoping; nothing tests the notices as a whole.

## Decision

- **One `NoticeCoordinator` per extension host** (strict TypeScript, `src/ts/notices/`) owns every unsolicited host
  notification: one priority queue, at most one notice on screen, dedupe, per-session limits, answer storage and the
  answer's action. Callers only `request()` a typed notice; no other code calls `show*Message` for them.
- **Lifecycle** of a request: `queued → showing → parked → settled`, where settled is `answered | closed | expired |
  superseded | disposed`.
  - `showing` ends after a budget of **focused-window time** (about 15 s, measured in layer 3) or on an answer.
  - `parked` (the toast sits in the notification centre) frees the slot, so the next notice may show. A parked notice
    still accepts its answer later.
  - `queued` notices are ordered by priority class, then age: `problem` (something works worse right now: NVENC
    driver) › `setup` (first-video prompt, remote ffmpeg) › `tip` (slow-playback hint, GPU test).
- **Re-check before acting.** Each notice's eligibility is checked when queued, again just before it shows (a queued
  notice whose reason is gone, e.g. ffmpeg was found or its tab closed, is `expired`), and again when an answer
  arrives (a late "Set up ffmpeg" after ffmpeg was found does nothing but log).
- **Late answers never corrupt newer state.** Every show gets a ticket. An answer is stored only if no newer ticket
  or other window has written that notice's record since the ticket was issued; actions are idempotent (a second
  "Run test" while the test runs is a no-op).
- **Dedupe by key** (kind + HostContext scope + the kind's own subject, e.g. ffmpeg build + driver). A request whose
  key is already queued replaces the queued payload (newer numbers win); one whose key is showing or parked is
  dropped, unless the kind's `reraise` policy is `afterParked` (the A3 `SetupPrompt`: a new video open may raise it
  again once the earlier toast has parked; every outstanding ticket for the key settles on the first answer).
- **Answers are stored per HostContext** (A2): one `AnswerStore` over `globalState`, scoped by the context's storage
  key, so "Don't Show Again" in a remote window is per remote host and never silences the local window. Each spec owns
  a small codec for its stored record; existing keys and shapes are read and written unchanged (below).
- **Out of scope, on purpose:**
  - Replies to a user's own command (results, errors, `Saved … / Open`), modal confirmations and `withProgress`: the
    user is waiting for them, so they must never queue behind an offer. They stay direct calls.
  - The in-player `#notice` and toasts (session core, `PanelAndChromeManager`): per tab, tied to the picture and
    already one owner per page (ADR 0005). The first-time Live transcode notice is one of them and stays there.

### Interface

```ts
type NoticeRequest =
  | { kind: 'setupFfmpeg' }
  | { kind: 'remoteFfmpeg'; codec: string | null }
  | { kind: 'slowPlayback'; session: SessionRef; sample: SpeedSample }
  | { kind: 'gpuTest'; session: SessionRef; sample: SpeedSample }
  | { kind: 'nvencDriver'; tools: ToolId; driver: string | null; notice: DriverNotice };

type NoticeAnswer<K extends NoticeRequest['kind']> = ActionId<K> | 'closed';

interface NotificationPort {           // VsCodeNotificationPort in production, a fake in tests
  show(n: RenderedNotice): { readonly answer: Promise<string | undefined> };
  readonly focused: boolean;
  onDidChangeFocus(cb: (focused: boolean) => void): Disposable;
}

interface NoticeSpec<R extends NoticeRequest> {
  readonly kind: R['kind'];
  readonly priority: 'problem' | 'setup' | 'tip';
  readonly reraise: 'never' | 'afterParked';
  key(r: R, host: HostContext): string;
  eligible(r: R, now: EligibilityFacts): boolean | Promise<boolean>;
  render(r: R, host: HostContext): RenderedNotice;      // severity, text, actions with ids and labels
  record(stored: unknown, key: string, answer: NoticeAnswer<R['kind']>, at: number): unknown;
  act(answer: NoticeAnswer<R['kind']>, r: R): Promise<void>;
}

class NoticeCoordinator implements Disposable {
  constructor(port: NotificationPort, store: AnswerStore, host: HostContext, specs: NoticeSpecs, clock: Clock, log: Log);
  request(r: NoticeRequest): void;
  readonly onDidSettle: Event<NoticeSettled>;
  snapshot(): NoticeSnapshot;          // for debug-cmd and tests; replaces popupPending / onboardingPending
  resetSession(): void;
  dispose(): void;                     // settles everything as `disposed`; later answers are ignored
}
```

### Design rules

1. **Every blocking state has a bounded exit.** `queued` expires on its re-check or when its tab closes; `showing` parks
   after the focused-time budget. `parked` never blocks the slot. A test asserts this for every spec.
2. **Every answer is a value, × included.** `closed` (×) is a member of the answer union and each spec says what it
   means (today: "Not now"); no code reads a raw label string. A notice still parked at `dispose()` stores nothing.
3. **Log every decision, show only what needs the user.** Queued, dropped, expired, shown, parked and answered all
   log one line; the layer-3 cases read these lines.

## Migration

- Moves in: `maybeOnboard` (replaced by the A3 `SetupPrompt` spec), `maybeHint`, `maybeOfferProbe`,
  `maybeOfferRemoteFfmpeg`, `maybeShowDriverNotice`. `src/offers.js` and the `shouldX` / `afterX` helpers in
  `src/decide.js` and `src/remoteff.js` fold into the specs; texts and labels stay as they are.
- Stored answers survive: the specs keep `videoPreviewEnhanced.onboarding`, `.setupHint`, `.gpuTestOffer`,
  `.remoteFfmpegOffer` (its per-`remote:hostname` map) and `.nvencDriverNotice` (its per-ffmpeg-and-driver map), with
  their current shapes. New notices use `<key>@<HostContext scope>` with `{ at, answer, never, snoozedUntil? }`.
- The driver notice keeps its rule that any answer, × included, means "not again for this ffmpeg and driver".

## Testing

- Layer 1: behavioural tests of `NoticeCoordinator` on a fake port, clock and store: one notice on screen, priority
  order, parking only on focused time, a late answer acting once and losing to a newer stored answer, dedupe and
  `afterParked`, per-HostContext "Don't Show Again", legacy records read and written unchanged, `dispose()`. Each spec
  gets its own text, eligibility and record tests. `offers_test.js`, `gpu_offer_test.js` and `onboarding_test.js` are
  replaced, not kept beside (ADR 0005).
- Layer 3: `onboarding` no longer needs `notifications.clearAll` to unblock the slow-playback hint (the prompt parks
  and the hint follows); `remote_stream` keeps the remote offer per host.

## Prior art

- Media3 reports every playback error as one typed `PlaybackException` with an error code through
  `Player.Listener.onPlayerError`: one channel, typed values, no strings to match.
- hls.js sends every error as one `ERROR` event with `type`, `details` and `fatal`; severity decides handling.
- mpv keeps log messages apart from events and properties: the log explains, events are what callers act on.
- VS Code's own `NotificationService` has one toast queue, severities, Do Not Disturb, toasts that hide into the
  centre on focused time, and a scoped `neverShowAgain` (workspace, profile, application) that extensions cannot use.

## Consequences

- One place decides what the user sees and when; adding a notice is one spec, not a new flag and `popupPending` term.
- A parked notice can still be answered hours later; the action re-checks and may do nothing.
- Command replies and modals can still appear beside an offer; that is accepted, since the user asked for them.
- Depends on A2 (`HostContext`) and A3 (`SetupPrompt`, `FfmpegLocator` events, which expire queued setup notices).

## Discussed & rejected

- **Status-quo flags** — the stuck-pending bug is built in: VS Code gives no "moved to the centre" signal, and every
  new notice adds another flag and another OR term.
- **VS Code's queue only** (call `show*Message` freely) — it stacks our notices with no order between them, no dedupe,
  no scoped "Don't Show Again" for extensions, and still no way to bound "asked this session".
- **A webview-side notice centre** — needs an open, visible player; host facts (driver, remote ffmpeg) concern every
  tab and arrive with none open; each tab would ask again; answers would round-trip to the host anyway.
