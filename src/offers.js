'use strict';

// checkJs: start
/**
 * @param {object} deps
 * @param {any} deps.vscode
 * @param {{ get(key: string): any, update(key: string, value: any): PromiseLike<void> }} deps.globalState
 * @param {(msg: string) => void} deps.log
 * @param {any} deps.decide
 * @param {() => Promise<any>} deps.settledTools
 * @param {() => { gpuDecoding: boolean }} deps.config
 * @param {(t: any) => any} deps.probeRecordFor
 * @param {() => boolean} deps.probeRunning
 * @param {() => Promise<any>} deps.machine
 * @param {(t: any, hw: any, o: any) => Promise<any>} deps.runProbeUi
 * @param {(settingId: string) => void} [deps.openSettings]
 * @param {() => import('./host-context').HostContext} deps.host
 * @param {() => boolean} deps.otherPending  the ffmpeg prompt or the setup list is up
 * @param {Iterable<any>} deps.sessions
 */
function createOffers(deps) {
  const { vscode, globalState, log, decide, settledTools, config, probeRecordFor, probeRunning, machine, runProbeUi,
    openSettings, host, otherPending, sessions } = deps;
  let probeOfferShown = false;
  let probeOfferPending = false;

  function popupPending() {
    return probeOfferPending || otherPending();
  }

  async function maybeOfferProbe(/** @type {any} */ sess, /** @type {{ ratio: number, native?: boolean }} */ sample) {
    if (probeOfferShown || popupPending() || probeRunning()) return;
    const remote = host().policyRemoteName;
    if (remote || !vscode.workspace.isTrusted) return; // never run ffmpeg -version to learn what shouldOfferProbe says anyway
    const t = await settledTools();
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

  function reset() {
    probeOfferShown = false;
  }

  return { reset, maybeOfferProbe, popupPending, probeOfferPending: () => probeOfferPending };
}
// checkJs: end

module.exports = { createOffers };
