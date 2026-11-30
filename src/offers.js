'use strict';
const { effectiveRemoteName } = require('./link-sim');

// checkJs: start
/**
 * @param {object} deps
 * @param {any} deps.vscode
 * @param {{ get(key: string): any, update(key: string, value: any): PromiseLike<void> }} deps.globalState
 * @param {(msg: string) => void} deps.log
 * @param {any} deps.decide
 * @param {any} deps.probe
 * @param {any} deps.remoteff
 * @param {any} deps.setup
 * @param {() => Promise<any>} deps.tools
 * @param {() => { gpuDecoding: boolean, decoder: string, transcode: string }} deps.config
 * @param {(t: any) => any} deps.probeRecordFor
 * @param {() => boolean} deps.probeRunning
 * @param {() => Promise<any>} deps.machine
 * @param {(t: any, hw: any, o: any) => Promise<any>} deps.runProbeUi
 * @param {() => void} deps.setupFfmpeg
 * @param {() => Promise<void>} deps.downloadRemoteFfmpeg
 * @param {(settingId: string) => void} [deps.openSettings]
 * @param {() => string} deps.hostPlatform
 * @param {() => string} deps.hostArch
 * @param {() => string} deps.hostname
 * @param {Iterable<any>} deps.sessions
 */
function createOffers(deps) {
  const { vscode, globalState, log, decide, probe, remoteff, setup, tools, config, probeRecordFor, probeRunning, machine, runProbeUi,
    setupFfmpeg, downloadRemoteFfmpeg, openSettings, hostPlatform, hostArch, hostname, sessions } = deps;
  let hintShown = false;
  let onboardPending = false;
  let onboardShown = 0;
  let onboardingDecisions = 0;
  let hintPending = false;
  let probeOfferShown = false;
  let probeOfferPending = false;
  const remoteOfferAsked = new Set();
  let remoteOfferPending = false;

  function popupPending() {
    return onboardPending || hintPending || remoteOfferPending || probeOfferPending;
  }

  async function maybeOnboard() {
    const base = { state: globalState.get(decide.ONBOARD_KEY), remote: effectiveRemoteName(vscode), trusted: vscode.workspace.isTrusted, pending: popupPending(), shownThisSession: onboardShown > 0 };
    if (!decide.shouldOnboard({ ...base, toolsInstalled: false })) { onboardingDecisions++; return; }
    onboardPending = true;
    let decided = false;
    try {
      const t = await tools();
      if (t) { await globalState.update(decide.ONBOARD_KEY, decide.afterOnboard('had-ffmpeg')); return; }
      const st0 = globalState.get(decide.ONBOARD_KEY);
      if (st0 && st0.choice === 'builtin') return;
      onboardShown++;
      onboardingDecisions++;
      decided = true;
      log('onboarding: first video, asking about ffmpeg');
      const answer = await vscode.window.showInformationMessage(decide.ONBOARD_TEXT.replace('{mb}', setup.downloadSizeMB()), decide.ONBOARD_SETUP, decide.ONBOARD_LATER, decide.ONBOARD_BUILTIN);
      const st = decide.afterOnboard(answer);
      await globalState.update(decide.ONBOARD_KEY, st);
      log(`onboarding: answer ${st.choice}`);
      if (st.choice === 'ffmpeg') setupFfmpeg();
    } finally {
      if (!decided) onboardingDecisions++;
      onboardPending = false;
    }
  }

  async function maybeHint(/** @type {{ name: string, slowRun: number }} */ sess, /** @type {{ ratio: number }} */ sample) {
    if (popupPending()) return;
    if (!vscode.workspace.isTrusted) return; // shouldHint says no anyway; don't run ffmpeg -version to learn it
    const t = await tools();
    const ok = decide.shouldHint({
      hint: globalState.get(decide.HINT_KEY), onboard: globalState.get(decide.ONBOARD_KEY), now: Date.now(), shownThisSession: hintShown, toolsInstalled: !!t,
      remote: effectiveRemoteName(vscode), trusted: vscode.workspace.isTrusted, slowRun: sess.slowRun, ratio: sample.ratio,
    });
    if (!ok) return;
    hintShown = true;
    const rec = probe.latest(globalState);
    const text = decide.hintText(sample, { mb: setup.downloadSizeMB(), probeRecord: rec && rec.complete ? rec : null });
    log(`[${sess.name}] built-in decoding at ${sample.ratio.toFixed(2)}x (sample ${sess.slowRun}); suggesting ffmpeg: ${text}`);
    hintPending = true;
    let answer;
    try { answer = await vscode.window.showInformationMessage(text, 'Set up', 'Not now', "Don't Show Again"); } finally { hintPending = false; }
    await globalState.update(decide.HINT_KEY, decide.afterHint(globalState.get(decide.HINT_KEY), answer));
    if (answer === 'Set up') setupFfmpeg();
  }

  async function maybeOfferProbe(/** @type {any} */ sess, /** @type {{ ratio: number, native?: boolean }} */ sample) {
    if (probeOfferShown || popupPending() || probeRunning()) return;
    const remote = effectiveRemoteName(vscode);
    if (remote || !vscode.workspace.isTrusted) return; // never run ffmpeg -version to learn what shouldOfferProbe says anyway
    const t = await tools();
    const ctx = {
      offer: globalState.get(decide.PROBE_OFFER_KEY), shownThisSession: probeOfferShown, toolsInstalled: !!t, probeRecord: !!probeRecordFor(t),
      gpu: config().gpuDecoding, remote, trusted: vscode.workspace.isTrusted, pending: popupPending(), running: probeRunning(),
      slowRun: sess.slowRun, ratio: sample.ratio,
    };
    if (!decide.shouldOfferProbe(ctx)) return;
    probeOfferShown = true;
    probeOfferPending = true;
    log(`[${sess.name}] ${sample.native ? 'native ffmpeg' : 'built-in decoder'} at ${sample.ratio.toFixed(2)}x (sample ${sess.slowRun}), no GPU test yet: offering it`);
    let answer;
    try {
      answer = await vscode.window.showInformationMessage(decide.PROBE_OFFER_TEXT, decide.PROBE_OFFER_RUN, decide.PROBE_OFFER_LATER, decide.PROBE_OFFER_NEVER, 'Settings');
    } finally { probeOfferPending = false; }
    await globalState.update(decide.PROBE_OFFER_KEY, decide.afterProbeOffer(globalState.get(decide.PROBE_OFFER_KEY), answer));
    log(`GPU test offer: ${answer || 'dismissed'}`);
    if (answer === 'Settings') { if (openSettings) openSettings('videoPreviewEnhanced.gpuDecoding'); return null; }
    if (answer !== decide.PROBE_OFFER_RUN) return null;
    for (const x of sessions) if (x.native && !x.disposed) x.post({ type: 'pauseForTest' });
    return runProbeUi(t, await machine(), { userAsked: true, reload: sess });
  }

  async function maybeOfferRemoteFfmpeg(/** @type {{ name: string }} */ sess, /** @type {{ codec?: unknown }} */ m = {}) {
    // The real window, not the simulated one: this downloads a Linux build into the remote host's extension folder.
    const remote = vscode.env.remoteName;
    const c = config();
    const key = remoteff.remoteKey(remote);
    const ctx = () => ({
      remote, platform: hostPlatform(), arch: hostArch(), trusted: vscode.workspace.isTrusted,
      streamOn: c.transcode !== 'off', builtinOnly: c.decoder === 'builtin',
      askedThisSession: remoteOfferAsked, state: globalState.get(remoteff.OFFER_KEY), key, pending: popupPending(),
    });
    if (!remoteff.shouldOffer(ctx())) return;
    if (await tools()) return;
    if (!remoteff.shouldOffer(ctx())) return; // another tab asked meanwhile
    remoteOfferAsked.add(key);
    remoteOfferPending = true;
    const host = hostname();
    const codec = typeof m.codec === 'string' && /^[\w-]{1,24}$/.test(m.codec) ? m.codec : '';
    let answer;
    try {
      log(`[${sess.name}] ${codec ? `${codec} decodes in WebAssembly` : 'opened'} and ${host} has no ffmpeg: offering the download`);
      answer = await vscode.window.showInformationMessage(remoteff.offerText({ host, mb: setup.downloadSizeMB('linux', hostArch()) }),
        remoteff.OFFER_DOWNLOAD, remoteff.OFFER_LATER, remoteff.OFFER_NEVER);
    } finally { remoteOfferPending = false; }
    await globalState.update(remoteff.OFFER_KEY, remoteff.afterOffer(globalState.get(remoteff.OFFER_KEY), key, answer));
    if (answer === remoteff.OFFER_DOWNLOAD) await downloadRemoteFfmpeg();
  }

  function reset() {
    hintShown = false;
    onboardShown = 0;
    onboardingDecisions = 0;
    probeOfferShown = false;
    remoteOfferAsked.clear();
  }

  return { reset, popupShown: () => onboardShown, onboardingDecisions: () => onboardingDecisions, onboardingPending: () => onboardPending, maybeOnboard, maybeHint, maybeOfferProbe, maybeOfferRemoteFfmpeg, popupPending };
}
// checkJs: end

module.exports = { createOffers };
