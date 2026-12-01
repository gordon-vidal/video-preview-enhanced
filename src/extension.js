'use strict';
const T_LOAD = Date.now();
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  VIDEO_EXT, MOVE_TO_NEW_WINDOW, videoPickerOptions, isLocalFile, videoColumn, localVideoTarget, playerViewType,
} = require('./open-video');
// Lazy: a window start pays only for what it runs; the proxy forwards property reads to the real module.
const lazy = (load) => { let m; return new Proxy({}, { get: (_, k) => (m || (m = load()))[k] }); };
const { findSequence } = require('./sequence');
const ff = require('./ffmpeg');
const setup = lazy(() => require('./setup'));
const hardware = require('./hardware');
const { NativeDecoder, onGuessFailed } = require('./native');
const { ExactFrameGrabber } = require('./exact_frame');
const frameserver = require('./frameserver');
const remotestream = lazy(() => require('./remotestream'));
const transcodePolicy = lazy(() => require('./transcode_policy'));
const driverNoticeUi = lazy(() => require('./driver_notice'));
const transcodeProbe = lazy(() => require('./transcode_probe'));
const transcodeArgs = lazy(() => require('./transcode_args'));
const probe = lazy(() => require('./probe'));
const decide = require('./decide');
const localff = lazy(() => require('./localff'));
const remoteff = lazy(() => require('./remoteff'));
const walkthrough = lazy(() => require('./walkthrough'));
const agentInstructions = lazy(() => require('./agent-instructions'));
const proxy = lazy(() => require('./proxy'));
const { rotationOf } = require('./rotation');
const { createUnifiedRegistry, sourceKindOf } = require('./unified-session');
const unifiedViewer = require('./unified-viewer');
const { createSequenceDecoder, createUrlDecoder, sequenceFacts } = require('./unified-sources');
const {
  pickRows, pushRecent, droppedVideos, collectFolderVideos, compareTargets, VIDEO_EXT: COMPARE_VIDEO_EXT, setPickHook, getPickHook,
} = require('./comparepick');
const { BURST_WINDOW_MS, createBurst, leftoverTabs } = require('./burst');
const Grid = require('../media/compare-grid');
const { parseFragment } = require('../media/inspect.js');
const { findSidecars, MAX_BYTES: MAX_SUB_BYTES } = require('./sidecars');
const rangecmd = lazy(() => require('./rangecmd'));
const exclusiveWrite = lazy(() => require('./exclusivewrite'));
const clipExport = lazy(() => require('./clipexport'));
const { syntheticRefusal, compareClipJobs } = require('./clipsource');
const membudget = require('../media/membudget.js');
const urlsource = lazy(() => require('./urlsource'));
const { createSettings, PREFS } = require('./settings');
const { createOffers } = require('./offers');
const { createAssociations } = require('./associations');
const { createFrameLink, isLocalVideo, hlsPlanText } = require('./framelink');
const { createDebugCommands } = require('./debug-cmd');
const { linkSimulatorFromEnv, effectiveRemoteName } = require('./link-sim');
const { HostContext, MANAGED_KEY } = require('./host-context');
const { FfmpegLocator } = require('./ffmpeg-locator');
const { LoginShellLookup } = require('./login-shell');
const { nodeLocatorFs } = require('./ffmpeg-places');
const { LinkSessionMemory } = require('./stream-adapt');
const { watchFile } = require('./file-watch');
const folderRail = require('./folder-rail');

const HIDE_SLOW_PLAYBACK_NOTICE = 'videoPreviewEnhanced.hideSlowPlaybackNotice';
const HIDE_REDUCED_RES_NOTICE = 'videoPreviewEnhanced.hideReducedResNotice';
const NOTICE_KEYS = {
  hideSlowPlaybackNotice: HIDE_SLOW_PLAYBACK_NOTICE, hideReducedResNotice: HIDE_REDUCED_RES_NOTICE,
};
const VIEW_TYPES = ['videoPreviewEnhanced.player', 'videoPreviewEnhanced.playerOptional'];
const COMPARE_VIEW_TYPE = 'videoPreviewEnhanced.compare';
const SEQUENCE_VIEW_TYPE = 'videoPreviewEnhanced.sequence';
const RECENT_KEY = 'videoPreviewEnhanced.compareRecent';

let out;
let globalState;
let storageDir = '';
let locator = null;
let hostContext = null;
let extensionDir = '';
let agentInstructionsPanel = null;
let hwPromise = null;
let probeRun = null;
let offers = null;
let speedsMem = null;
let speedsTimer = null;
const POSITIONS_KEY = 'videoPreviewEnhanced.positions';
const FS_SCHEMES = new Set(['file', 'vscode-remote']);
// Only the VPE_LOG env var turns these on, never a setting: a workspace could point it at any file and run commands.
const logFile = process.env.VPE_LOG || '';
const debugPool = (() => { try { return logFile && process.env.VPE_POOL ? JSON.parse(process.env.VPE_POOL) : undefined; } catch { return undefined; } })();
function host() {
  const facts = {
    remoteName: vscode.env.remoteName, policyRemoteName: effectiveRemoteName(vscode),
    platform: process.platform, arch: process.arch, hostname: os.hostname(),
  };
  if (!hostContext || !hostContext.describes(facts)) hostContext = new HostContext(facts);
  return hostContext;
}
// Real remote paths, URIs and the host's own state keys keep using the real remoteName.
const remoteName = () => host().policyRemoteName;
let linkSim = null;
const sessionLink = new LinkSessionMemory();
const { FullscreenController } = require('./fullscreen-controller');
const { VscodeWorkbench } = require('./vscode-workbench');

const unifiedViewers = new Set();
let fullscreen;
const unifiedRegistry = createUnifiedRegistry();
let unifiedDeps = null;
let lastViewer = null;
const clipExports = new WeakSet();
const wcFailed = new Set();
const pendingGoto = new Map();
const railHandoffs = folderRail.createHandoffs();
const railMeta = folderRail.createMetaCache();
async function railProbe(file, signal) {
  if (!vscode.workspace.isTrusted || config().decoder === 'builtin') return null;
  const t = await tools();
  if (!t || signal.aborted) return null;
  const pr = await ff.probe(t, file, signal);
  return { duration: pr.duration, width: pr.video && pr.video.width, height: pr.video && pr.video.height, codec: pr.video && pr.video.codec };
}
const railPrefs = {
  get: () => globalState.get(folderRail.RAIL_PREFS_KEY),
  set: (v) => globalState.update(folderRail.RAIL_PREFS_KEY, v),
};
const ADOPT_MS = Number(process.env.VPE_ADOPT_MS) > 0 && logFile ? Number(process.env.VPE_ADOPT_MS) : 20000;
const PENDING_GOTO_MS = 30e3; // a link's viewer normally opens within a second

function log(msg) {
  out.appendLine(msg);
  if (logFile) fs.appendFile(logFile, `${new Date().toISOString()} ${msg}\n`, () => {});
}

const { prefTarget, rememberPlaybackPrefs, prefsOf, config, setSetting } = createSettings({
  vscode, getState: () => globalState, log, transcodePolicy, pages: unifiedViewers,
});
const { makeDefault, undoDefault, autoDefault, fileIcons } = createAssociations({ vscode, getState: () => globalState, log });
const {
  gotoFrom, parseLink, parseCompareLink, remoteAuthority, localTarget, frameLink, nativeHeights, fitsView, nativeHeight, probeSummary, urlBase,
} = createFrameLink({ vscode, config, decide, nativeTransport, probe, urlsource, parseFragment });

const EXT_ID = 'gordon-vidal.video-preview-enhanced'; // must match publisher.name in package.json

function settledTools() {
  return locator ? locator.settled() : Promise.resolve(null);
}

function tools() {
  return locator ? locator.tools() : Promise.resolve(null);
}

const TOOLS_KEY = 'videoPreviewEnhanced.toolsCheck';

function createLocator(runner) {
  const cache = { get: () => globalState.get(TOOLS_KEY), set: (rec) => globalState.update(TOOLS_KEY, rec) };
  const located = new FfmpegLocator({
    host, env: process.env, fs: nodeLocatorFs, uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    check: (ffmpeg, ffprobe) => ff.locateTools(ffmpeg, ffprobe, cache),
    setting: () => config().ffmpegPath,
    // Remote windows: this host's build; an older install there may still be under the shared key.
    managed: () => [globalState.get(host().managedKey), globalState.get(MANAGED_KEY)].find((m) => m && m.ffmpeg && fs.existsSync(m.ffmpeg)) || null,
    memory: { get: () => globalState.get(host().foundKey), set: (pair) => globalState.update(host().foundKey, pair) },
    loginShell: new LoginShellLookup(runner, process.env, process.platform),
    log,
  });
  located.onDidChange(({ previous, current }) => {
    if (previous.kind === 'missing' && current.kind === 'found') reloadViewers('ffmpeg found');
  });
  return located;
}

function machine() {
  if (!hwPromise) {
    hwPromise = hardware.detect();
    hwPromise.then((hw) => {
      // A failed detection is no "no GPU": not stored, so the next window detects again.
      if (!hw || hw.status === 'unknown') return;
      hwKnown = { os: hw.os, gpus: hw.gpus.map((g) => ({ vendor: g.vendor, name: g.name })), at: Date.now() };
      hwStale = false;
      if (globalState) globalState.update(host().gpuKey, hwKnown);
    }, () => {});
  }
  return hwPromise;
}

let hwKnown = null;
// One PowerShell start costs ~0.3-1 s of CPU.
const HW_MAX_AGE_MS = 30 * 24 * 3600e3;
let hwStale = false;
const HW_WAIT_MS = 2500;

// Linux: VA-API needs a DRM render node (hardware.detect() checks the same; the stored GPU record does not keep it).
let vaapiNode = null;

function previewGpu() {
  if (!config().gpuDecoding) return null;
  if (!hwKnown) { machine(); return null; }
  if (vaapiNode === null) vaapiNode = process.platform === 'linux' && fs.existsSync('/dev/dri/renderD128');
  return { ...hwKnown, vaapi: vaapiNode };
}

function gpusForMethod(t, c = config()) {
  if (!t || !c.gpuDecoding || probeRecordFor(t)) return Promise.resolve(null);
  if (hwKnown && !hwStale && Date.now() - (hwKnown.at || 0) < HW_MAX_AGE_MS) return Promise.resolve(hwKnown);
  const detecting = machine();
  if (hwKnown) return Promise.resolve(hwKnown);
  return Promise.race([detecting.then(() => hwKnown, () => null), new Promise((r) => setTimeout(() => r(null), HW_WAIT_MS))]);
}

function prefetchGpus(c = config()) {
  if (!c.gpuDecoding || (hwKnown && !hwStale && Date.now() - (hwKnown.at || 0) < HW_MAX_AGE_MS)) return;
  machine();
}

function probeRecordFor(t) {
  const r = probe.latest(globalState);
  if (!r || !r.complete || !t) return null;
  if (r.ffmpeg !== t.version || r.ffmpegPath !== t.ffmpeg || !!r.cpuOnly !== !config().gpuDecoding) return null;
  return r;
}

function runProbeUi(t, hw, { userAsked = false, reload = null } = {}) {
  if (probeRun) return probeRun;
  const gpu = config().gpuDecoding;
  const abort = new AbortController();
  probeRun = Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Video Preview: testing ffmpeg on this computer', cancellable: true }, async (progress, token) => {
    token.onCancellationRequested(() => abort.abort());
    let last = 0;
    return probe.runProbe({
      tools: t, hw, clipDir: path.join(extensionDir, 'media', 'probe'), maxHeight: config().nativeMaxHeight,
      methods: gpu ? undefined : ['none'], signal: abort.signal, log,
      // Not while native ffmpeg plays: 4K HEVC fell from 15 to 6 fps under a probe, and its timings read too low.
      idle: async () => {
        for (let said = false; !abort.signal.aborted && [...unifiedViewers].some((v) => v.busy()); said = true) {
          if (!said) { log('ffmpeg probe: waiting while native playback runs'); progress.report({ message: 'waiting while a video plays' }); }
          await new Promise((r) => setTimeout(r, 1000));
        }
      },
      onProgress: (fr, text) => { const pct = Math.round(fr * 100); progress.report({ increment: Math.max(0, pct - last), message: text }); last = Math.max(last, pct); },
    });
  })).then(async (rec) => {
    if (!rec || !rec.complete) { log('ffmpeg probe cancelled; results not stored'); return null; }
    rec.cpuOnly = !gpu;
    await probe.save(globalState, rec);
    log(probe.table(rec));
    if (userAsked) {
      const again = reload && !reload.disposed ? 'Reopen video' : null;
      vscode.window.showInformationMessage(`Video Preview: ${probeSummary(rec)}${again ? ' The new method applies when a video opens.' : ''}`, ...(again ? [again] : []), 'Show Details').then((p) => {
        if (p === 'Show Details') out.show();
        else if (p && p === again && !reload.disposed) reload.reload('GPU test done');
      });
    }
    return rec;
  }, (e) => {
    log(`ffmpeg probe failed: ${e && e.stack || e}`);
    if (userAsked) vscode.window.showErrorMessage(`Video Preview: the ffmpeg test failed: ${e && e.message || e}`);
    return null;
  }).finally(() => { probeRun = null; });
  return probeRun;
}

async function retestFfmpeg() {
  locator.refresh();
  hwPromise = null;
  const t = await settledTools();
  if (!t) {
    const p = await vscode.window.showInformationMessage('Video Preview: no ffmpeg found to test.', 'Set Up ffmpeg…');
    if (p) setupFfmpeg();
    return null;
  }
  return runProbeUi(t, await machine(), { userAsked: true });
}

function speeds() {
  return speedsMem || globalState.get(decide.SPEED_KEY) || {};
}

function recordSpeed(sample) {
  speedsMem = decide.recordSpeed(speeds(), sample);
  if (!speedsTimer) {
    speedsTimer = setTimeout(() => { speedsTimer = null; globalState.update(decide.SPEED_KEY, speedsMem); }, 15000);
  }
}

function flushSpeeds() {
  if (speedsTimer) { clearTimeout(speedsTimer); speedsTimer = null; }
  if (speedsMem) globalState.update(decide.SPEED_KEY, speedsMem);
}

// Raw native frames are fine locally and in WSL, too much for SSH and containers.
function nativeAllowedHere() {
  const remote = remoteName();
  return !remote || remote === 'wsl';
}

// postMessage in remote windows: in WSL, 127.0.0.1 is the remote side.
function nativeTransport() {
  if (remoteName()) return 'message';
  const t = logFile ? process.env.VPE_NATIVE_TRANSPORT : '';
  return /^(message|http|ws|fail)$/.test(t || '') ? t : 'http';
}

function proxyAgent() {
  const h = vscode.workspace.getConfiguration('http');
  return proxy.agentFactory({ proxy: h.get('proxy') || '', strictSSL: h.get('proxyStrictSSL', true), env: process.env });
}

async function pickLocalFfmpeg(kind) {
  const win = process.platform === 'win32';
  const f = await vscode.window.showOpenDialog(kind === 'folder'
    ? { canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'Use the ffmpeg in this folder' }
    : { canSelectFiles: true, canSelectMany: false, openLabel: 'Use this ffmpeg', filters: win ? { 'ffmpeg or archive': ['exe', 'zip', '7z'], 'All files': ['*'] } : undefined });
  if (!f || !f.length) return false;
  let found;
  try {
    found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Video Preview: checking that ffmpeg…' },
      () => localff.resolveLocal(f[0].fsPath, { storageDir }));
  } catch (e) {
    const again = await vscode.window.showErrorMessage(`Video Preview: can't use that ffmpeg: ${e.message}`, 'Choose Another…');
    return again ? pickLocalFfmpeg(kind) : false;
  }
  log(`local ffmpeg: ${found.version} at ${found.ffmpeg}${found.unpackedTo ? ` (unpacked to ${found.unpackedTo})` : ''}`);
  await setSetting('ffmpegPath', found.ffmpeg, vscode.ConfigurationTarget.Global);
  return true;
}

function hostPlatform() { return (logFile && process.env.VPE_TEST_PLATFORM) || process.platform; }
function hostArch() { return (logFile && process.env.VPE_TEST_ARCH) || process.arch; }
function buildBase() { return (logFile && process.env.VPE_BTBN_URL) || undefined; }

async function downloadManaged(build) {
  const remote = host().remoteName;
  const abort = new AbortController();
  let res = null;
  try {
    res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Downloading ${build.label}${remote ? ` on ${host().hostname}` : ''}`, cancellable: true }, async (progress, token) => {
      let last = 0;
      token.onCancellationRequested(() => abort.abort());
      const onProgress = (fr) => {
        const pct = Math.round(fr * 100);
        if (pct > last) { progress.report({ increment: pct - last, message: `${pct}%` }); last = pct; }
      };
      return remote ? remoteff.installRemoteBuild(build, storageDir, onProgress, abort.signal) : setup.installBuild(build, storageDir, onProgress, abort.signal);
    });
  } catch (e) {
    if (abort.signal.aborted) { vscode.window.showInformationMessage('Video Preview: ffmpeg download cancelled.'); return null; }
    if (!proxy.looksBlocked(e)) throw e;
    log(`download blocked: ${e.stack || e}`);
    const next = await vscode.window.showErrorMessage(
      `Video Preview: the ffmpeg download didn't get through (${e.message}). Behind a proxy, set "http.proxy"; or download the build in a browser and choose it here.`,
      'Use an ffmpeg I already have…', 'Copy Download Link');
    if (next === 'Copy Download Link') { await vscode.env.clipboard.writeText(build.files[0].url); return null; }
    if (!next || !(await pickLocalFfmpeg('file'))) return null;
    return 'picked';
  }
  await globalState.update(host().managedKey, { ffmpeg: res.ffmpeg, ffprobe: res.ffprobe, label: build.label });
  log(`downloaded ${build.label} to ${res.dir}`);
  return res;
}

async function downloadRemoteFfmpeg() {
  const { hostname } = host();
  setup.setAgentFor(proxyAgent());
  let build;
  try {
    build = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Video Preview: finding the ffmpeg build for ${hostname}…` },
      () => remoteff.chooseRemoteBuild(hostArch(), { base: buildBase(), detect: machine }));
  } catch (e) {
    log(`remote ffmpeg: no build: ${e.stack || e}`);
    vscode.window.showErrorMessage(`Video Preview: no ffmpeg download for ${hostname}: ${e.message}${proxy.looksBlocked(e) ? ' (behind a proxy? set "http.proxy")' : ''}. Install ffmpeg there, or set "videoPreviewEnhanced.ffmpegPath".`);
    return;
  }
  let res;
  try { res = await downloadManaged(build); } catch (e) {
    log(`remote ffmpeg: download failed: ${e.stack || e}`);
    vscode.window.showErrorMessage(`Video Preview: the ffmpeg download on ${hostname} failed: ${e.message}`);
    return;
  }
  if (!res) return;
  locator.refresh();
  const nt = await tools();
  vscode.window.showInformationMessage(nt ? `Video Preview: ffmpeg ready on ${hostname} (${nt.version.replace(/ Copyright.*/, '')}). Live transcode uses it from now on.` : `Video Preview: ffmpeg was downloaded on ${hostname} but does not run there; see the output log.`);
  reloadViewers('ffmpeg changed');
}

const DRIVER_NOTICE_KEY = 'videoPreviewEnhanced.nvencDriverNotice';

function maybeShowDriverNotice(t, enc, nvidiaDriver) {
  const notice = enc.driverNotice;
  if (!notice || !globalState) return;
  const key = `${t.ffmpeg}|${t.version || ''}|${nvidiaDriver || ''}`;
  const seen = globalState.get(DRIVER_NOTICE_KEY) || {};
  if (seen[key]) return;
  if (offers && offers.popupPending()) return;
  // Recorded before it shows: every answer, closing included, means "not again for this ffmpeg + driver".
  seen[key] = Date.now();
  globalState.update(DRIVER_NOTICE_KEY, seen).then(undefined, () => {});
  const here = host();
  const model = driverNoticeUi.driverNotice({
    notice, installedDriver: nvidiaDriver, host: here.kind === 'remote' ? here.hostname : null, otherGpuEncoder: !!enc.hw,
  });
  log(`[live transcode] ${model.text}${notice.requiredApi && notice.foundApi ? ` (NVENC API ${notice.requiredApi} vs ${notice.foundApi})` : ''}`);
  driverNoticeUi.showDriverNotice(vscode, model, { setupFfmpeg: () => setupFfmpeg({ driverNotice: notice }) }).catch((e) => log(`driver notice: ${e.stack || e}`));
}

async function transcodeOptions(t, pr, c, remote, reprobe = true) {
  const hw = await machine().catch(() => null);
  const nvidiaDriver = hw && hw.nvidiaDriver;
  const [enc, audioEncoder] = await Promise.all([
    transcodeProbe.encoderFor(t, ff.run, globalState, log, { nvidiaDriver }),
    remote && pr.audio ? remotestream.audioEncoderFor(t) : null,
  ]);
  if (enc.driverNotice) maybeShowDriverNotice(t, enc, nvidiaDriver);
  if (!enc.encoder) return null;
  const decodeMethod = c.gpuDecoding === false ? 'none'
    : decide.nativeMethod(remote ? null : probeRecordFor(t), pr.video, true, hw).method;
  return {
    encoder: enc.encoder, device: enc.device, cpuEncoder: enc.cpu, audioEncoder, decodeMethod, remote,
    // Compare can exhaust simultaneous GPU sessions even when the cached open probe is valid.
    onEncoderFail: reprobe ? () => transcodeProbe.encoderFailed(t, enc, nvidiaDriver) : undefined,
  };
}

async function confirmDownload(build) {
  const f = build.files[0] || {};
  const SHOW = 'Show source';
  const DL = 'Download';
  for (;;) {
    const detail = [
      `${build.label}, about ${build.sizeMB} MB, licence ${build.licence}, from ${build.source}.`,
      '',
      `File: ${f.url || f.name}`,
      f.sha256 ? `SHA-256: ${f.sha256} (checked after the download)` : 'Checked against the SHA-256 published next to it after the download.',
      build.page ? `Release page: ${build.page}` : '',
      '',
      `It goes into the extension's own folder (${path.join(storageDir, 'ffmpeg-builds')}): nothing is installed system-wide and no admin rights are needed. "Remove the downloaded ffmpeg" in the setup menu deletes it again.`,
    ].filter((l, i, a) => l || a[i - 1]).join('\n');
    const pick = await vscode.window.showInformationMessage('Download portable ffmpeg?', { modal: true, detail }, DL, ...(build.page ? [SHOW] : []));
    if (pick === SHOW) { await vscode.env.openExternal(vscode.Uri.parse(build.page)); continue; }
    return pick === DL;
  }
}

const OFFERED_USE = 'Use';
const OFFERED_DOWNLOAD = 'Download instead';

/** @param {{ dir: string }} place @returns {Promise<string | undefined>} */
function askToUseOffered(place) {
  return vscode.window.showInformationMessage(`Use the ffmpeg in ${place.dir}?`, {
    modal: true,
    detail: 'Another user of this PC could have put it there, so Video Preview does not use it by itself. Choose Use if you '
      + 'or your administrator installed it: it is saved as the ffmpeg path in Settings (all windows). Otherwise download '
      + 'a portable build into the extension\'s own folder.',
  }, OFFERED_USE, OFFERED_DOWNLOAD);
}

/** @param {{ driverNotice?: any, fromGuide?: boolean }} [opts] */
async function setupFfmpeg(opts = {}) {
  if (host().kind === 'remote' && remoteff.supported(hostPlatform(), hostArch())) {
    return downloadRemoteFfmpeg();
  }
  const state = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Video Preview: checking this computer…' }, async () => {
    hwPromise = null;
    const info = await machine();
    locator.refresh();
    const t = await settledTools();
    let build = null;
    let buildError = '';
    setup.setAgentFor(proxyAgent());
    try { build = await setup.chooseBuild(info); } catch (e) { buildError = e.message; }
    return { info, t, build, buildError };
  });
  const { info, t, build, buildError } = state;
  if (!t) {
    const offered = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Video Preview: looking for ffmpeg on this computer…' },
      () => locator.offered().catch(() => null));
    const answer = offered && await askToUseOffered(offered);
    if (offered && !answer) return;
    if (answer === OFFERED_USE) {
      try {
        const r = await localff.resolveLocal(offered.ffmpeg, { storageDir });
        await setSetting('ffmpegPath', r.ffmpeg, vscode.ConfigurationTarget.Global);
        log(`setup: found ffmpeg ${r.version} at ${r.ffmpeg}`);
        return finishSetup();
      } catch (e) { log(`setup: found ${offered.ffmpeg} but can't use it: ${e.message}`); }
    }
    if (answer === OFFERED_DOWNLOAD && build) {
      try {
        if (!(await confirmDownload(build)) || !(await downloadManaged(build))) return;
        return finishSetup();
      } catch (e) {
        vscode.window.showErrorMessage(`Video Preview setup failed: ${e.message}`);
        log(`setup failed: ${e.stack || e}`);
        return;
      }
    }
    if (build) {
      const DL = 'Download portable ffmpeg';
      const OWN = 'Use one I already have…';
      const MORE = 'More options…';
      const choice = await vscode.window.showInformationMessage('Video Preview: no ffmpeg found on this computer. Download portable ffmpeg?', {
        modal: true,
        detail: `About ${build.sizeMB} MB from ${build.source}, into the extension's own folder: nothing is installed system-wide and no admin rights are needed. The next step shows the exact file and its checksum.`,
      }, DL, OWN, MORE);
      try {
        if (choice === DL) { if (!(await confirmDownload(build)) || !(await downloadManaged(build))) return; return finishSetup(); }
        if (choice === OWN) { if (!(await pickLocalFfmpeg('file'))) return; return finishSetup(); }
      } catch (e) {
        vscode.window.showErrorMessage(`Video Preview setup failed: ${e.message}`);
        log(`setup failed: ${e.stack || e}`);
        return;
      }
      if (choice !== MORE) return;
    }
  }
  const gpus = info.gpus.map((g) => `${g.name}${g.driver ? ` (driver ${g.driver})` : ''}`).join(', ') || 'no GPU found';
  const now = t ? `${t.version.replace(/ Copyright.*/, '')} [${t.source}]` : 'not installed — the built-in decoder plays everything up to about 1080p';
  const driverNotice = build ? (opts.driverNotice || transcodeProbe.knownDriverNotice(t, globalState, info.nvidiaDriver)) : null;
  const dlItem = build ? setup.downloadItem({ build, found: t, nvidiaDriver: info.nvidiaDriver, driverNotice }) : null;
  if (opts.fromGuide && t && (!dlItem || !dlItem.recommended)) {
    vscode.window.showInformationMessage(`Video Preview: using ffmpeg already on this computer (${t.version.replace(/ Copyright.*/, '')}).`);
    return;
  }
  const mismatch = dlItem && dlItem.mismatch;
  const keepItem = {
    id: 'keep',
    label: '$(check) Keep current setup',
    detail: mismatch
      ? `Keep ffmpeg${mismatch.have ? ` ${mismatch.have}` : ''} [${t.source}] — GPU decoding works; GPU encoding (NVENC) needs ${mismatch.need}`
      : `Native ffmpeg: ${now}`,
  };
  const retestItem = t ? { id: 'retest', label: '$(beaker) Re-test ffmpeg on this computer', detail: 'Measures each GPU decoding method with short test clips (a minute or two, in the background).' } : null;
  const keepFirst = !!(t && (!dlItem || !dlItem.recommended));
  const items = [];
  if (keepFirst) items.push(keepItem, retestItem);
  if (dlItem) {
    items.push(dlItem);
  } else {
    const blocked = buildError && proxy.looksBlocked({ message: buildError });
    items.push({ id: 'none', label: '$(warning) No ffmpeg download available', detail: `${buildError}${blocked ? ' (blocked? set http.proxy, or download ffmpeg in a browser and use it below)' : ''}` });
  }
  if (mismatch && !keepFirst) items.push(keepItem);
  items.push({
    id: 'pickFile', label: '$(file-binary) Use an ffmpeg I already have…', description: process.platform === 'win32' ? 'ffmpeg.exe, or a downloaded .zip / .7z' : 'ffmpeg, or a downloaded archive',
    detail: 'ffprobe is looked up next to it; an archive is unpacked into the extension\'s folder.',
  });
  items.push({ id: 'pickFolder', label: '$(folder) Use an ffmpeg folder I already have…', detail: 'A folder with ffmpeg and ffprobe in it or in its bin/ folder (an unpacked build).' });
  items.push({ id: 'pm', label: '$(terminal) Install ffmpeg with the package manager', description: setup.packageManagerCommand(), detail: 'Opens a terminal with the command typed in; you press Enter. May need admin rights.' });
  if (retestItem && !keepFirst) items.push(retestItem);
  if (t && t.source === 'downloaded') items.push({ id: 'remove', label: '$(trash) Remove the downloaded ffmpeg' });
  if (!keepFirst && !mismatch) items.push(keepItem);
  const placeHolder = mismatch
    ? `Found ffmpeg${mismatch.have ? ` ${mismatch.have}` : ''} [${t.source}] — GPU decoding works, but NVENC needs ${mismatch.need} or ffmpeg ${mismatch.buildLine}`
    : `Native ffmpeg now: ${now}`;
  const pick = await vscode.window.showQuickPick(items, {
    title: `Video Preview: optional ffmpeg · ${process.platform} ${process.arch} · ${gpus}`,
    placeHolder, matchOnDetail: true, ignoreFocusOut: true,
  });
  if (!pick || pick.id === 'keep' || pick.id === 'none') return;
  if (pick.id === 'retest') { retestFfmpeg(); return; }
  try {
    if (pick.id === 'build') {
      if (!(await confirmDownload(build))) return;
      const res = await downloadManaged(build);
      if (!res) return;
    } else if (pick.id === 'pm') {
      const term = vscode.window.createTerminal('Install ffmpeg');
      term.show();
      term.sendText(setup.packageManagerCommand(), false);
      vscode.window.showInformationMessage('Press Enter in the terminal to install ffmpeg, then run "Video Preview: Re-test ffmpeg".');
      return;
    } else if (pick.id === 'pickFile' || pick.id === 'pickFolder') {
      if (!(await pickLocalFfmpeg(pick.id === 'pickFolder' ? 'folder' : 'file'))) return;
    } else if (pick.id === 'remove') {
      await globalState.update(host().managedKey, undefined);
      await fs.promises.rm(path.join(storageDir, 'ffmpeg-builds'), { recursive: true, force: true }).catch(() => {});
    }
  } catch (e) {
    vscode.window.showErrorMessage(`Video Preview setup failed: ${e.message}`);
    log(`setup failed: ${e.stack || e}`);
    return;
  }
  return finishSetup();
}

async function finishSetup() {
  locator.refresh();
  const nt = await settledTools();
  vscode.window.showInformationMessage(nt ? `Video Preview: ffmpeg is set up (${nt.version.replace(/ Copyright.*/, '')}).` : 'Video Preview: ffmpeg not found yet');
  reloadViewers('ffmpeg changed');
  // No automatic GPU test after setup: "Re-test ffmpeg" runs it on request.
}

function libavBuild(extUri) {
  const dir = vscode.Uri.joinPath(extUri, 'media', 'libav-vpe');
  const loader = fs.readdirSync(dir.fsPath).find((n) => /^libav-[\d.]+-vpe\.js$/.test(n));
  return { dir, loader, variant: 'vpe' };
}

function activeViewer() {
  return [...unifiedViewers].find((v) => v.panel.active) || (lastViewer && !lastViewer.disposed ? lastViewer : null);
}

function askRange(then) {
  const v = activeViewer();
  const first = v && v.session.clips[0];
  if (!v || (first && first.kind === 'sequence')) {
    vscode.window.showInformationMessage(v ? 'Video Preview: frame export works for video files.' : 'Video Preview: open a video and set an A-B loop (A and B keys) first.');
    return undefined;
  }
  v.queryAb(then);
  return undefined;
}

function askClipRange(compare) {
  const target = [...unifiedViewers].find((v) => v.panel.active && (!compare || v.session.clips.length >= 2));
  if (target) target.queryAb('clip');
  else vscode.window.showInformationMessage('Video Preview: open a video or Compare and mark an A-B range first.');
}

/** @param {string} why */
function reloadViewers(why) {
  for (const v of unifiedViewers) v.reloadAll(why).catch((e) => log(`reload (${why}) failed: ${e && e.message || e}`));
}

async function exportClips(viewer, clip, jobs, compare = false) {
  if (clipExports.has(viewer)) return;
  const source = clip && clip.uri;
  if (!source || clip.kind === 'url' || clip.kind === 'sequence' || !FS_SCHEMES.has(source.scheme)) {
    vscode.window.showInformationMessage('Video Preview: clip export requires a video file on this host.');
    return;
  }
  if (!jobs.length) {
    vscode.window.showInformationMessage('Video Preview: set an A-B loop first with A and B.');
    return;
  }
  const live = viewer.session.clips.flatMap((c, i) => (viewer.decoderKind(c.id) === 'stream' ? [i] : []));
  const refusal = syntheticRefusal(jobs, live, compare);
  if (refusal) {
    const answer = await vscode.window.showWarningMessage(refusal.message, ...(refusal.label ? [refusal.label] : []));
    if (answer && answer === refusal.label && !viewer.disposed) {
      if (refusal.tiles.length) viewer.useOriginalVideo();
      else viewer.useFullRes();
    }
    return;
  }
  if (!vscode.workspace.isTrusted) {
    vscode.window.showWarningMessage('Video Preview: clip export requires native ffmpeg in a trusted workspace.');
    return;
  }
  clipExports.add(viewer);
  if (logFile) viewer.debugClipExported = null;
  try {
    const native = await settledTools();
    if (!native) {
      const setup = 'Set Up Optional ffmpeg';
      const answer = await vscode.window.showInformationMessage(
        'Video Preview: A-B clip export requires native ffmpeg and ffprobe on this host.', setup,
      );
      if (answer === setup) await vscode.commands.executeCommand('videoPreviewEnhanced.setupFfmpeg');
      return;
    }
    const testDir = logFile && process.env.VPE_CLIP_EXPORT_DIR;
    const written = await clipExport.exportClips({
      vscode, tools: native, jobs, compare, defaultUri: vscode.Uri.joinPath(source, '..'), log,
      announce: (message) => viewer.post({ type: 'toast', text: message, ms: 5000 }),
      testFolder: testDir ? vscode.Uri.file(testDir) : undefined,
      testConfirm: !!testDir && process.env.VPE_CLIP_EXPORT_CONFIRM === '1',
    });
    if (logFile) viewer.debugClipExported = written || 0;
  } catch (e) {
    if (logFile) viewer.debugClipExported = 0;
    log(`A–B export failed: ${e.message}`);
    vscode.window.showErrorMessage(`Video Preview: A–B export failed. ${e.message}`);
  } finally {
    clipExports.delete(viewer);
  }
}

function memBudgets(forNative = false) {
  const emulated = logFile && Number(process.env.VPE_TOTALMEM) > 0 ? Number(process.env.VPE_TOTALMEM) : 0;
  // WSL's native queue lives on the host, even though its webview is on the client.
  if (!emulated && remoteName() && !(forNative && nativeAllowedHere())) return null;
  // macOS counts its file cache as used, so a healthy Mac looks nearly full: size from the total alone.
  const free = process.platform === 'darwin' ? undefined : os.freemem();
  return membudget.budgets(emulated ? membudget.basisGB(emulated) : membudget.basisGB(os.totalmem(), free));
}

function nativeQueue() { return (memBudgets(true) || membudget.budgets(null)).nativeQueue; }

let T_ACTIVATE = 0;
let T_ACTIVATED = 0;

const URL_VIEW_TYPE = 'videoPreviewEnhanced.url';

// The URL only ever comes from this input box (typed, pasted or picked), never from a command link or a page.
async function promptUrl() {
  const recent = urlsource.recentUrls(globalState);
  if (recent.length) {
    const NEW = { label: '$(link) Enter a URL…', alwaysShow: true };
    const pick = await vscode.window.showQuickPick([NEW, ...recent.map((u) => ({ label: urlsource.displayName(u), description: urlsource.redact(u), url: u }))], {
      placeHolder: 'Open a video URL: enter a new one or pick a recent one', matchOnDescription: true,
    });
    if (!pick) return undefined;
    if (pick.url) return pick.url;
  }
  let clip = '';
  try { clip = (await vscode.env.clipboard.readText()).trim(); } catch {}
  const text = await vscode.window.showInputBox({
    title: 'Open Video URL',
    prompt: 'A direct link to a video file (MP4, WebM, MKV…) or an HLS (.m3u8) / DASH (.mpd) stream. http:// and https:// only.',
    placeHolder: 'https://example.com/video.mp4',
    value: !urlsource.checkUrl(clip).error ? clip : '',
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? urlsource.checkUrl(v).error || null : null),
  });
  if (text === undefined || !text.trim()) return undefined;
  const c = urlsource.checkUrl(text);
  if (c.error) { vscode.window.showWarningMessage(`Video Preview: ${c.error}`); return undefined; }
  return c.url;
}

function workspaceFolder() {
  const f = vscode.workspace.workspaceFolders;
  return f && f.length ? f[0].uri : undefined;
}

function netOpts() {
  const h = vscode.workspace.getConfiguration('http');
  const cfg = { proxy: h.get('proxy') || '', strictSSL: h.get('proxyStrictSSL', true), env: process.env };
  return { agentFor: proxy.agentFactory(cfg), proxyFor: (u) => proxy.proxyFor(u, cfg), maxHeight: 1080 };
}

async function firstBytes(plan, opts) {
  const pl = plan.playlist;
  const s = pl.segments[0];
  if (!s || pl.encrypted) return Buffer.alloc(0);
  const get = async (url, range, max) => {
    const a = range ? range.start : 0;
    const n = range ? Math.min(range.len, max) : max;
    const r = await urlsource.fetchRange(url, a, a + n - 1, { ...opts, maxBody: 64 * 1024 * 1024 });
    return r.status === 200 ? r.body.subarray(a, a + n) : r.body;
  };
  const init = pl.map ? await get(pl.map.url, pl.map.range, 64 * 1024) : Buffer.alloc(0);
  return Buffer.concat([init, await get(s.url, s.range, 256 * 1024)]);
}

async function openUrl(context, url, where = 'active') {
  const c = urlsource.checkUrl(url);
  if (c.error) { vscode.window.showWarningMessage(`Video Preview: ${c.error}`); return undefined; }
  await urlsource.rememberUrl(globalState, c.url);
  const column = videoColumn(where, vscode.ViewColumn);
  const name = urlsource.displayName(c.url);
  const panel = vscode.window.createWebviewPanel(URL_VIEW_TYPE, name, { viewColumn: column, preserveFocus: false }, { retainContextWhenHidden: true, enableFindWidget: false });
  panel.iconPath = new vscode.ThemeIcon('globe');
  if (where === 'window') {
    // The new panel is the active editor: move it (the webview moves with its context kept).
    try { await vscode.commands.executeCommand(MOVE_TO_NEW_WINDOW); }
    catch (e) { log(`open URL in a new window: ${e && e.message || e}`); }
  }
  const clip = unifiedViewer.sourceClip('url', c.url, { label: name, source: { url: c.url } });
  const viewer = await showViewer(context, panel, clip);
  log(`[${name}] URL tab opened (${where})`);
  return viewer;
}

/** @param {import('./open-video').OpenTarget} where @param {unknown} [clicked] */
async function openLocalVideo(where, clicked) {
  const activeInput = () => vscode.window.tabGroups?.activeTabGroup.activeTab?.input;
  let moving = false;
  try {
    const target = localVideoTarget(where, clicked, activeInput()?.uri ?? vscode.window.activeTextEditor?.document.uri)
      ?? (await vscode.window.showOpenDialog(videoPickerOptions()))?.[0];
    if (target === undefined) return;
    if (!isLocalFile(target)) {
      void vscode.window.showWarningMessage('Video Preview: choose a local video file.');
      return;
    }
    if (where === 'window') {
      moving = true;
      const commands = await vscode.commands.getCommands(true);
      if (!commands.includes(MOVE_TO_NEW_WINDOW)) {
        throw new Error('requires VS Code 1.85 or newer');
      }
      moving = false;
    }
    const viewType = playerViewType(target);
    await vscode.commands.executeCommand('vscode.openWith', target, viewType, {
      viewColumn: videoColumn(where, vscode.ViewColumn), preview: false, preserveFocus: false,
    });
    if (where === 'window') {
      moving = true;
      // The move command acts on the active tab. Focus can change while openWith is running.
      const input = activeInput();
      if (input?.viewType !== viewType || input.uri?.toString() !== target.toString()) {
        throw new Error('the video tab is no longer active');
      }
      await vscode.commands.executeCommand(MOVE_TO_NEW_WINDOW);
    }
  } catch (e) {
    const action = moving ? 'open the video in a new window' : 'open the video file';
    void vscode.window.showErrorMessage(`Video Preview: could not ${action}: ${e?.message || e}`);
  }
}

let burst = null;
const panelViewers = new WeakMap();
let testCompareFiles;

function maybeOpenSetupGuide() {
  const ctx = {
    opened: globalState.get(walkthrough.GUIDE_KEY),
    onboarding: globalState.get(decide.ONBOARD_KEY),
    openOnInstall: vscode.workspace.getConfiguration('workbench.welcomePage').get('walkthroughs.openOnInstall'),
  };
  if (!walkthrough.shouldOpenGuide(ctx)) return;
  globalState.update(walkthrough.GUIDE_KEY, Date.now()).then(undefined, () => {});
  log('first start: opening the setup guide');
  vscode.commands.executeCommand('videoPreviewEnhanced.openSetupGuide').then(undefined, (e) => log(`setup guide failed: ${e && e.message || e}`));
}

async function setupNext(context, id, { skipped = true } = {}) {
  if (typeof id !== 'string' || !/^[\w-]{1,40}$/.test(id)) return;
  if (id === 'ffmpeg' && skipped) {
    await globalState.update(decide.ONBOARD_KEY, decide.afterOnboard(decide.ONBOARD_BUILTIN));
  }
  await vscode.commands.executeCommand('setContext', walkthrough.doneKey(id), true);
  const steps = context.extension.packageJSON.contributes.walkthroughs[0].steps;
  const next = walkthrough.nextStep(steps, id, host().remoteName);
  if (!next) { await vscode.commands.executeCommand('workbench.action.closeActiveEditor'); return; }
  await vscode.commands.executeCommand('workbench.action.openWalkthrough',
    { category: `${EXT_ID}#${walkthrough.WALKTHROUGH_ID}`, step: next }, false);
}

async function chooseTranscode(context) {
  // contributes.configuration may be one object or a list of them
  const props = [].concat(context.extension.packageJSON.contributes.configuration)
    .reduce((all, g) => ({ ...all, ...g.properties }), {});
  const spec = props['videoPreviewEnhanced.transcode'];
  const now = vscode.workspace.getConfiguration('videoPreviewEnhanced').get('transcode', spec.default);
  const names = { auto: 'Auto (recommended)', always: 'Always', off: 'Off' };
  const pick = await vscode.window.showQuickPick(spec.enum.map((v, i) => ({
    value: v, label: names[v] || v, description: v === now ? 'current' : '', detail: spec.enumDescriptions[i],
  })), { title: 'Live transcode: when should a lighter copy be streamed?', placeHolder: `Now: ${names[now] || now}` });
  if (!pick || pick.value === now) return;
  await vscode.workspace.getConfiguration('videoPreviewEnhanced').update('transcode', pick.value, vscode.ConfigurationTarget.Global);
}

function resetLinkSimulator() {
  linkSim?.dispose();
  linkSim = linkSimulatorFromEnv(process.env, log);
}

function activate(context) {
  T_ACTIVATE = Date.now();
  out = vscode.window.createOutputChannel('Video Preview Enhanced');
  globalState = context.globalState;
  const reportFullscreen = (error) => log(`fullscreen: ${error}`);
  const workbench = new VscodeWorkbench(vscode, globalState, unifiedViewers,
    new Set([...VIEW_TYPES, COMPARE_VIEW_TYPE, URL_VIEW_TYPE, SEQUENCE_VIEW_TYPE]));
  fullscreen = new FullscreenController(workbench, reportFullscreen);
  resetLinkSimulator();
  context.subscriptions.push({ dispose: () => { linkSim?.dispose(); linkSim = null; } });
  const runner = ff.activateRunner();
  locator = createLocator(runner);
  context.subscriptions.push(runner, locator);
  hwKnown = globalState.get(host().gpuKey) || null;
  // Linux without lspci / nvidia-smi on an older detection stored no GPUs: detect again rather than wait 30 days.
  hwStale = !!(hwKnown && hwKnown.os === 'linux' && !(hwKnown.gpus || []).length);
  offers = createOffers({
    vscode, globalState, log, decide, probe, remoteff, setup, settledTools, config,
    probeRecordFor, probeRunning: () => !!probeRun, machine, runProbeUi,
    setupFfmpeg,
    downloadRemoteFfmpeg,
    openSettings: (id) => vscode.commands.executeCommand('workbench.action.openSettings', id),
    hostPlatform, hostArch, host,
    sessions: { [Symbol.iterator]: () => [...unifiedViewers].map((v) => ({
      native: v.session.clips.some((c) => v.decoderKind(c.id) === 'native'), disposed: v.disposed, post: (m) => v.post(m),
    }))[Symbol.iterator]() },
  });
  onGuessFailed(() => { hwStale = true; hwPromise = null; });
  storageDir = context.globalStorageUri.fsPath;
  extensionDir = context.extensionUri.fsPath;
  burst = createBurst({
    windowMs: Number(process.env.VPE_BURST_MS) > 0 ? Number(process.env.VPE_BURST_MS) : BURST_WINDOW_MS,
    max: maxVideos, onBurst: (b) => openBurst(context, b),
  });
  watchTabs(context);

  const provider = {
    openCustomDocument: (uri) => ({ uri, dispose() {} }),
    resolveCustomEditor: (doc, panel) => resolveVideo(context, doc.uri, panel),
  };
  for (const viewType of VIEW_TYPES) {
    context.subscriptions.push(vscode.window.registerCustomEditorProvider(viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: true,
    }));
  }
  context.subscriptions.push(
    vscode.commands.registerCommand('videoPreviewEnhanced.openWith', (uri) => {
      const target = uri || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri);
      if (target) vscode.commands.executeCommand('vscode.openWith', target, 'videoPreviewEnhanced.player');
    }),
    vscode.commands.registerCommand('videoPreviewEnhanced.openVideoFile', () => openLocalVideo('active')),
    vscode.commands.registerCommand('videoPreviewEnhanced.playToSide', (uri) => openLocalVideo('side', uri)),
    vscode.commands.registerCommand('videoPreviewEnhanced.playInNewWindow', (uri) => openLocalVideo('window', uri)),
    vscode.commands.registerCommand('videoPreviewEnhanced.playSequence', async (uri) => {
      let target = uri;
      if (!target) {
        const pick = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: true, openLabel: 'Play sequence' });
        if (!pick) return;
        target = pick[0];
      }
      await openSequence(context, target);
    }),
    vscode.commands.registerCommand('videoPreviewEnhanced.showLog', () => out.show()),
    vscode.commands.registerCommand('videoPreviewEnhanced.exitFullscreen', () => fullscreen.exit()),
    // Arguments are ignored: the URL comes from the input box only (never from a command link or a page).
    vscode.commands.registerCommand('videoPreviewEnhanced.openUrl', async () => {
      const url = await promptUrl();
      if (url) await openUrl(context, url);
    }),
    vscode.commands.registerCommand('videoPreviewEnhanced.openUrlToSide', async () => {
      const url = await promptUrl();
      if (url) await openUrl(context, url, 'side');
    }),
    vscode.commands.registerCommand('videoPreviewEnhanced.openUrlInNewWindow', async () => {
      const url = await promptUrl();
      if (url) await openUrl(context, url, 'window');
    }),
    vscode.window.registerUriHandler({ handleUri: (uri) => openLink(context, uri).catch((e) => log(`link failed: ${e && e.stack || e}`)) }),
    vscode.commands.registerCommand('videoPreviewEnhanced.setupFfmpeg', () => setupFfmpeg()),
    vscode.commands.registerCommand('videoPreviewEnhanced.retestFfmpeg', () => retestFfmpeg()),
    vscode.commands.registerCommand('videoPreviewEnhanced.makeDefault', () => makeDefault(true)),
    vscode.commands.registerCommand('videoPreviewEnhanced.undoDefault', () => undoDefault()),
    vscode.commands.registerCommand('videoPreviewEnhanced.openSetupGuide', () => vscode.commands.executeCommand('workbench.action.openWalkthrough', `${EXT_ID}#${walkthrough.WALKTHROUGH_ID}`, false)),
    vscode.commands.registerCommand('videoPreviewEnhanced.setupNext', (id) => setupNext(context, id)),
    vscode.commands.registerCommand('videoPreviewEnhanced.setupFfmpegFromGuide', async (id) => {
      await setupFfmpeg({ fromGuide: true });
      locator.refresh();
      if (await settledTools()) await setupNext(context, id, { skipped: false });
    }),
    vscode.commands.registerCommand('videoPreviewEnhanced.chooseTranscode', () => chooseTranscode(context)),
    // Types the skills.sh install command into a terminal without running it: the user sees what runs and presses Enter.
    vscode.commands.registerCommand('videoPreviewEnhanced.installAgentSkill', () => {
      const term = vscode.window.createTerminal('Install AI agent skill');
      term.show();
      term.sendText(walkthrough.SKILL_COMMAND, false);
    }),
    vscode.commands.registerCommand('videoPreviewEnhanced.copyAgentSnippet', () => {
      if (agentInstructionsPanel) {
        agentInstructionsPanel.reveal(vscode.ViewColumn.Active);
        return;
      }
      const panel = vscode.window.createWebviewPanel(
        'videoPreviewEnhanced.agentInstructions',
        'AI Tool Video-Link Instructions',
        vscode.ViewColumn.Active,
        { enableScripts: true, localResourceRoots: [] },
      );
      agentInstructionsPanel = panel;
      panel.onDidDispose(() => { if (agentInstructionsPanel === panel) agentInstructionsPanel = null; });
      const nonce = require('crypto').randomBytes(16).toString('hex');
      panel.webview.html = agentInstructions.renderHtml({
        snippet: walkthrough.AGENT_SNIPPET,
        skillCommand: walkthrough.SKILL_COMMAND,
        nonce,
      });
      panel.webview.onDidReceiveMessage(async (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'copy') {
          const text = msg.which === 'skill' ? walkthrough.SKILL_COMMAND : walkthrough.AGENT_SNIPPET;
          await vscode.env.clipboard.writeText(text);
        } else if (msg.type === 'runSkill') {
          await vscode.commands.executeCommand('videoPreviewEnhanced.installAgentSkill');
        }
      });
    }),
    vscode.commands.registerCommand('videoPreviewEnhanced.openSampleVideo', async () => {
      const sample = vscode.Uri.joinPath(context.extensionUri, 'media', 'probe', 'h264_8_1080.mkv');
      await vscode.commands.executeCommand('vscode.openWith', sample, 'videoPreviewEnhanced.player');
    }),
    vscode.commands.registerCommand('videoPreviewEnhanced.loadSubtitles', () => {
      const v = activeViewer();
      if (v) return v.session.onMessage({ type: 'loadSubs' });
      vscode.window.showInformationMessage('Video Preview: open a video first, then load subtitles for it.');
      return undefined;
    }),
    vscode.commands.registerCommand('videoPreviewEnhanced.exportRange', () => askRange('export')),
    vscode.commands.registerCommand('videoPreviewEnhanced.copyFfmpegRange', () => askRange('ffmpeg')),
    vscode.commands.registerCommand('videoPreviewEnhanced.exportVideoRange', () => askClipRange(false)),
    vscode.commands.registerCommand('videoPreviewEnhanced.exportCompareVideoRange', () => askClipRange(true)),
    vscode.commands.registerCommand('videoPreviewEnhanced.startCompare', (uri, uris) => compareSelection(context, uri, uris)),
    vscode.commands.registerCommand('videoPreviewEnhanced.addToCompare', (uri, uris) => compareSelection(context, uri, uris)),
    vscode.commands.registerCommand('videoPreviewEnhanced.compareFolder', (uri, uris) => compareSelection(context, uri, uris)),
    vscode.commands.registerCommand('videoPreviewEnhanced.compare', (uri, uris) => compareList(context, uri, uris)),
    vscode.commands.registerCommand('videoPreviewEnhanced.compareWith', (uri, opts) => compareWith(context, uri, opts)),
    vscode.commands.registerCommand('videoPreviewEnhanced.addToCompareFromPlayer', (uri) => addToCompareFromPlayer(uri)),
    vscode.commands.registerCommand('videoPreviewEnhanced.addFromExplorer', () => {
      const v = activeViewer();
      if (isFileViewer(v)) v.session.setCapture(!v.session.capture);
    }),
    vscode.commands.registerCommand('videoPreviewEnhanced.stopAddFromExplorer', () => stopCapture('stopped')),
    ...[vscode.window.onDidChangeActiveTextEditor && vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (!editor) return;
      const doc = editor.document && editor.document.uri;
      if (doc && FS_SCHEMES.has(doc.scheme) && COMPARE_VIDEO_EXT.test(doc.path) && unifiedRegistry.capturing()) return;
      stopCapture('switched editor');
    })].filter(Boolean), // (test doubles of the vscode API may lack the event)
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('videoPreviewEnhanced.ffmpegPath')) locator.refresh();
      if (e.affectsConfiguration('videoPreviewEnhanced.overrideFileIcons')) fileIcons({ force: true });
      if (e.affectsConfiguration('videoPreviewEnhanced.folderRail.layout')) {
        const layout = config().railLayout;
        for (const v of unifiedViewers) v.post({ type: 'rail', op: 'layout', layout });
      }
      if (Object.keys(PREFS).some((k) => e.affectsConfiguration(`videoPreviewEnhanced.${k}`))
        || e.affectsConfiguration('videoPreviewEnhanced.transcode')
        || e.affectsConfiguration('videoPreviewEnhanced.transcodeMaxBitrate')
        || e.affectsConfiguration('videoPreviewEnhanced.transcodeSplitBitrate')
        || e.affectsConfiguration('videoPreviewEnhanced.transcodeResolution')
        || e.affectsConfiguration('videoPreviewEnhanced.remoteStream')) {
        const c = config();
        if (e.affectsConfiguration('videoPreviewEnhanced.transcodeMaxBitrate')) {
          for (const v of unifiedViewers) {
            const streams = v.session.clips.filter((x) => v.decoderKind(x.id) === 'stream');
            const s = streams.length === 1 ? v.decoderOf(streams[0].id) : null;
            if (s && s.setMaxBitrateMbps) s.setMaxBitrateMbps(c.transcodeMaxBitrate);
          }
        }
        const msg = { type: 'prefs', prefs: prefsOf(c, false) };
        for (const v of unifiedViewers) v.post(msg);
      }
    }),
    { dispose: flushSpeeds },
    { dispose: () => {
      for (const v of [...unifiedViewers]) v.dispose();
      frameserver.stop();
    } },
    out,
  );
  autoDefault();
  fileIcons();

  unifiedDeps = {
    log, engineCfg: (w) => engineCfg(context, w), nativeFor, nativeTransport, nativeQueue, rotationOf,
    fitTiles: () => fitsView(config()),
    nativeFailed,
    libavBuild: () => libavBuild(context.extensionUri), prefs: () => prefsOf(config()), maxVideos,
    pick: (label, defaultUri, many) => pickVideos(label, defaultUri, many),
    setPlaybackPrefs: (m, from) => rememberPlaybackPrefs(m, from),
    rail: {
      cache: railMeta, probe: railProbe, prefs: railPrefs, layout: () => config().railLayout,
      caseless: process.platform === 'win32' || process.platform === 'darwin',
    },
    createStream, transcodePrefs: () => {
      const c = config();
      return { transcodeMaxBitrate: c.transcodeMaxBitrate, transcodeSplitBitrate: c.transcodeSplitBitrate };
    },
    openUrlStream: (c, io) => createUrlDecoder(c, io, urlDeps(c, io)),
    openSequence: (c, io) => createSequenceDecoder(c, io),
    findSidecars: (uri, logTo) => findSidecars(vscode, uri, logTo),
    loadSubtitles: (c, viewer) => loadSubtitles(c, viewer),
    saveFrame: (c, m, viewer) => saveFrame(c, m, viewer),
    copyLink: (c, at, viewer) => frameLink(context, c.uri, at.frame, at.t, viewer.panel.webview),
    exportAb: (kind, c, m, viewer) => exportAb(kind, c, m, viewer),
    grabExactFrame: (a) => grabExactFrame(a),
    savePos: (c, pos) => savePos(c.fsPath, pos),
    previewGpu,
    watchFile: (file, onChange, onError) => watchFile(file, onChange, onError),
    external: (c, viewer) => openExternal(c, viewer),
    openUrl: async () => { const url = await promptUrl(); if (url) await openUrl(context, url); },
    setupFfmpeg: () => setupFfmpeg(),
    setSetting: (key, value) => setSetting(key, value, vscode.ConfigurationTarget.Global),
    hideNotice: async (id) => {
      if (!NOTICE_KEYS[id]) return;
      await globalState.update(NOTICE_KEYS[id], true);
      for (const v of unifiedViewers) v.post({ type: id });
    },
    hiddenNotices: () => Object.keys(NOTICE_KEYS).filter((id) => globalState.get(NOTICE_KEYS[id])),
    ffmpegState,
    setTranscodePref: (m) => setTranscodePref(m),
    onPageMessage: (m, viewer) => onPageMessage(m, viewer),
    compareFolder: (folder, viewer) => compareFolderRow(viewer, folder),
    openFolderFile: (viewer, target, opts) => openFolderFile(viewer, target, opts),
    fullscreen: (viewer) => fullscreen.toggle(viewer),
    fullscreenAnswer: (viewer, answer) => fullscreen.confirm(viewer, answer),
    onReady: (viewer) => {
      fullscreen.sync(viewer);
      offers.maybeOnboard().catch((e) => log(`onboarding failed: ${e && e.message || e}`));
      if (host().remoteName) offers.maybeOfferRemoteFfmpeg(speedStateOf(viewer)).catch((e) => log(`remote ffmpeg offer: ${e && e.stack || e}`));
    },
    adoptMs: ADOPT_MS,
    link: (name) => (linkSim ? linkSim.wrapChannel(name) : null),
    debug: !!logFile, remote: !!host().remoteName,
  };

  createDebugCommands({
    vscode, fs, log, logFile, viewers: unifiedViewers, frameserver, remotestream, setPickHook, openUrl,
    popupShown: () => offers?.popupShown() ?? 0, onboardingDecisions: () => offers?.onboardingDecisions() ?? 0,
    onboardingPending: () => offers?.onboardingPending() ?? false, resetOffers: () => offers?.reset(),
    resetLinkSimulator, linkStats: () => linkSim?.stats() ?? null, openLink: (uri) => openLink(context, uri),
    resetTools: () => locator.refresh(),
    setCompareFiles: (files) => { testCompareFiles = files; },
    replaceClip: async (viewer, index, uri) => {
      const old = viewer.session.clips[index];
      if (!old) return false;
      const clip = await unifiedViewer.prepareClip(uri, prepDeps(viewer.session.clips.length >= 2));
      return viewer.session.replaceClip(old.id, clip);
    },
  }).install(context);
  maybeOpenSetupGuide(); // after the commands above are registered
  T_ACTIVATED = Date.now();
  if (logFile) log(`activated: module load ${T_ACTIVATE - T_LOAD} ms, activate() ${T_ACTIVATED - T_ACTIVATE} ms, pid ${process.pid}`);
}

function engineCfg(context, w) {
  const c = config();
  const build = libavBuild(context.extensionUri);
  const base = w.asWebviewUri(build.dir).toString();
  const media = (f) => w.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', f)).toString();
  return {
    workerUrl: media('decoder-worker.js'), xrayWorkerUrl: media('xray-worker.js'),
    libavBase: base, loader: `${base}/${build.loader}`, variant: build.variant,
    remote: !!remoteName(), whenSlow: c.whenSlow, fastWhenBehind: c.fastWhenBehind, debug: !!logFile,
    wcFailed: [...wcFailed],
    pool: debugPool,
    mem: memBudgets(),
    hdrOutput: c.hdrOutput,
    packetCacheMB: c.liveTranscodeCacheMB,
    hdrForce: !!logFile && process.env.VPE_HDR_FORCE === '1',
    ...(logFile && process.env.VPE_THUMB_PASS === '0' ? { thumbPass: false } : {}),
    noWebgl: !!logFile && process.env.VPE_NO_WEBGL === '1',
  };
}

async function nativeFor(file, transport, tile, o = {}) {
  const c = config();
  const remote = remoteName();
  const rawAllowed = nativeAllowedHere();
  if (c.decoder === 'builtin' || !vscode.workspace.isTrusted || (!rawAllowed && c.transcode === 'off')) return null;
  const t = await tools();
  if (!t) return null;
  const [pr] = await Promise.all([ff.probe(t, file), rawAllowed ? gpusForMethod(t, c) : null]);
  const stat = await fs.promises.stat(file);
  const failed = decide.failedBefore(globalState.get(decide.FAILED_KEY), file, stat);
  const name = path.basename(file);
  if (!failed && c.transcode !== 'off' && pr.video) {
    const remoteLink = (!!remote && remote !== 'wsl') || c.remoteStream === 'on';
    const maxStreamHeight = c.nativeMaxAuto ? (remoteLink ? 1080 : decide.FRAME_SERVER_HEIGHT) : c.nativeMaxHeight;
    const decision = transcodePolicy.shouldTranscodeOnOpen({
      mode: c.transcode, remote, video: pr.video, compare: !!(o && o.compare),
      maxBitrateMbps: c.transcodeMaxBitrate, viewHeight: tile && tile.h, toneMap: transcodeArgs.toneMapSupport(t.gpuFilters),
    });
    if (decision.action !== 'stream') log(`${name}: live transcode skipped: ${decision.reason}`);
    else {
      const stream = await transcodeOptions(t, pr, c, remoteLink, false);
      log(stream ? `[${name}] decoder: remote stream (${stream.encoder}): ${decision.reason}`
        : `[${name}] live transcode chosen (${decision.reason}) but no encoder is available: falling back`);
      if (stream) return { tools: t, probed: pr, maxHeight: maxStreamHeight, stream };
    }
  }
  if (!rawAllowed) return null;
  const messageMaxHeight = nativeHeights(c).message;
  const maxHeight = transport === 'message' ? messageMaxHeight : c.nativeMaxAuto ? decide.FRAME_SERVER_HEIGHT : c.nativeMaxHeight;
  const d = decide.decide({
    setting: c.decoder, remote, trusted: true, tools: t, video: pr.video, probe: probeRecordFor(t), hw: hwKnown,
    failed, gpu: c.gpuDecoding, maxHeight,
    transport: transport === 'message' ? 'message' : 'stream',
  });
  const forced = logFile ? process.env.VPE_NATIVE_METHOD : '';
  const method = forced && d.use === 'native' ? forced : d.method;
  log(`[${name}] decoder: ${d.use === 'native' ? `native ffmpeg (${method})` : 'built-in'}: ${d.reason}`);
  return { tools: d.use === 'native' ? t : null, probed: pr, method, methodGuessed: !!d.guessed, maxHeight, messageMaxHeight, reason: d.reason };
}

async function nativeFailed(c, error, rejectedMedia) {
  log(`[${c.label}] native ffmpeg can't play this file (${error && error.message || error}); using the built-in decoder`);
  globalState.update(TOOLS_KEY, undefined).then(undefined, () => {});
  if (rejectedMedia && c.fsPath) {
    try {
      const st = fs.statSync(c.fsPath);
      await globalState.update(decide.FAILED_KEY, decide.addFailed(globalState.get(decide.FAILED_KEY), c.fsPath, st, String(error || '')));
      return;
    } catch {}
  }
  locator.refresh();
}

function createStream(c, o) {
  const d = o.decision;
  // The GPU encoder session budget is host-wide: the setting applies to streams started from now on.
  require('./gpu-sessions').sessions.setLimit(config().gpuEncoderSessions);
  const stream = new remotestream.EncodedStream({
    ...d.stream, tools: d.tools, file: c.fsPath, probed: d.probed, hidden: o.hidden, rotation: o.rotation || 0,
    allowOverlap: false, maxHeight: o.maxHeight, maxKbps: o.maxKbps, fitView: !!o.fitView, allowLinkAdapt: !!d.stream.remote, warm: o.warm !== false,
    resolution: o.resolution !== undefined ? o.resolution : config().transcodeResolution, stats: !!logFile,
    initialLink: d.stream.remote ? sessionLink.read() : undefined,
    onLinkUpdate: (snapshot) => sessionLink.update(snapshot),
    post: o.post, log: o.log, onFail: o.onFail,
  });
  return stream;
}

async function setTranscodePref(m) {
  if (m.mode !== undefined && transcodePolicy.MODES.includes(m.mode)) await setSetting('transcode', m.mode, vscode.ConfigurationTarget.Global);
  if (m.maxBitrateMbps !== undefined) {
    await setSetting('transcodeMaxBitrate', Math.max(0, Number(m.maxBitrateMbps) || 0), vscode.ConfigurationTarget.Global);
  }
  if (m.resolution !== undefined) {
    await setSetting('transcodeResolution', transcodePolicy.resolutionOf(m.resolution), vscode.ConfigurationTarget.Global);
  }
}

async function ffmpegState() {
  const t = vscode.workspace.isTrusted ? await tools() : null;
  const h = globalState.get(decide.HINT_KEY) || {};
  return { installed: !!t, offer: !t && !host().remoteName && vscode.workspace.isTrusted && !h.never, mb: setup.downloadSizeMB() };
}

/** @param {any} c @param {any} io */
function urlDeps(c, io) {
  const url = c.source && c.source.url;
  return {
    urlsource, netOpts,
    tools: async () => {
      const cfg = config();
      return cfg.decoder !== 'builtin' && vscode.workspace.isTrusted && nativeAllowedHere() ? tools() : null;
    },
    probe: async (t, input, signal) => (await Promise.all([ff.probe(t, input, signal), gpusForMethod(t, config())]))[0],
    ffInput: (info, plan) => {
      const target = info && info.url ? info.url : url;
      const h = vscode.workspace.getConfiguration('http');
      const p = proxy.proxyFor(target, { proxy: h.get('proxy') || '', env: process.env });
      const variant = plan && plan.master && plan.variant ? { bandwidth: plan.variant.bandwidth } : undefined;
      return { url: target, proxy: p || undefined, strictSSL: h.get('proxyStrictSSL', true) !== false, variant };
    },
    decide: ({ t, pr, stream, forced }) => {
      const cfg = config();
      if (forced) return decide.decide({ setting: 'ffmpeg', trusted: true, tools: t, video: pr.video, probe: probeRecordFor(t), hw: hwKnown, gpu: cfg.gpuDecoding });
      return decide.decide({
        setting: stream && cfg.decoder === 'auto' ? 'ffmpeg' : cfg.decoder, remote: remoteName(), trusted: true, tools: t, video: pr.video,
        probe: probeRecordFor(t), hw: hwKnown, failed: false, gpu: cfg.gpuDecoding, maxHeight: nativeHeight(cfg, pr.video),
        transport: io.transport && io.transport !== 'message' ? 'stream' : 'message',
      });
    },
    openNative: ({ t, pr, d, input, io: sink, onFail }) => {
      const h = nativeHeights(config(), pr.video);
      return new NativeDecoder({
        tools: t, file: null, input, maxHeight: h.stream, messageMaxHeight: h.message, method: d.method, methodGuessed: !!d.guessed,
        probed: pr, stats: !!logFile, maxQueued: nativeQueue(), transport: sink.transport || 'message', origin: sink.origin || null,
        post: sink.post, postRaw: sink.postRaw, log: sink.log, onFail,
      });
    },
    firstBytes, planText: hlsPlanText, libavVariant: 'vpe',
    builtinOnly: () => config().decoder === 'builtin',
    why: () => {
      const remote = remoteName();
      if (!vscode.workspace.isTrusted) return 'Native ffmpeg does not run in Restricted Mode (untrusted workspaces).';
      if (remote && remote !== 'wsl') return `Native ffmpeg is not used in ${remote} windows (frames would cross the connection). Open the URL in a local window.`;
      if (config().decoder === 'builtin') return 'The decoder setting is "builtin": set videoPreviewEnhanced.decoder to "auto" to use ffmpeg.';
      return '';
    },
  };
}

async function loadSubtitles(c, viewer) {
  const kind = c ? c.kind || 'file' : 'file';
  const folder = !c ? workspaceFolder() : kind === 'sequence' ? vscode.Uri.file(c.source.dir) : kind === 'url' ? workspaceFolder() : vscode.Uri.joinPath(c.uri, '..');
  const testPicked = viewer.testPickSubtitles;
  viewer.testPickSubtitles = undefined;
  const picked = testPicked || await vscode.window.showOpenDialog({
    defaultUri: folder, canSelectMany: true, openLabel: 'Load subtitles',
    filters: { Subtitles: ['srt', 'vtt', 'ass', 'ssa'], 'All files': ['*'] },
  });
  if (!picked || viewer.disposed) return undefined;
  const files = [];
  for (const uri of picked) {
    const name = uri.path.split('/').pop();
    try {
      const st = await vscode.workspace.fs.stat(uri);
      if (st.size > MAX_SUB_BYTES) throw new Error('file is larger than 20 MB');
      files.push({ id: uri.toString(), name, data: new Uint8Array(await vscode.workspace.fs.readFile(uri)) });
    } catch (e) {
      vscode.window.showWarningMessage(`Video Preview: cannot load ${name}: ${e.message}`);
    }
  }
  return files;
}

function baseNameOf(c) {
  if (c.kind === 'sequence') return c.source.name.replace(/#+/, '').replace(/\.[^.]+$/, '');
  if (c.kind === 'url') return urlBase(c.source.url);
  return path.parse(c.fsPath).name;
}

function folderOf(c) {
  if (c.kind === 'sequence') return vscode.Uri.file(c.source.dir);
  if (c.kind === 'url') return workspaceFolder() || vscode.Uri.file(os.homedir());
  return vscode.Uri.joinPath(c.uri, '..');
}

async function saveFrame(c, m, viewer) {
  // From the page: untrusted PNG bytes and a frame index that names the default file.
  const data = m.data;
  const frame = m.frame;
  if (!(data instanceof Uint8Array) || !Number.isInteger(frame) || frame < 0) return;
  const defaultUri = vscode.Uri.joinPath(folderOf(c), `${baseNameOf(c)}_frame${String(frame + 1).padStart(5, '0')}.png`);
  const target = logFile && process.env.VPE_SAVE_DIR ? vscode.Uri.file(path.join(process.env.VPE_SAVE_DIR, path.basename(defaultUri.fsPath)))
    : await vscode.window.showSaveDialog({ defaultUri, filters: { 'PNG image': ['png'] } });
  if (!target || viewer.disposed) return;
  await vscode.workspace.fs.writeFile(target, data);
  if (viewer.disposed) return;
  const pick = await vscode.window.showInformationMessage(`Saved ${path.basename(target.fsPath)}`, 'Open');
  if (pick === 'Open' && !viewer.disposed) vscode.commands.executeCommand('vscode.open', target);
}

// checkJs: start
/** @param {string} file */
function resumeAt(file) {
  if (!globalState || !file) return null;
  const e = (globalState.get(POSITIONS_KEY) || {})[file];
  try {
    const st = fs.statSync(file);
    if (!e || e.size !== st.size || e.mtime !== st.mtimeMs) return null;
  } catch { return null; }
  return e.t > 5 && e.d - e.t > 5 ? { t: e.t, d: e.d } : null;
}

/** @param {string} file @param {{ t: number, d: number }} pos */
function savePos(file, pos) {
  if (!globalState || !file || !(pos.t >= 0)) return;
  let st;
  try { st = fs.statSync(file); } catch { return; }
  const all = { ...(globalState.get(POSITIONS_KEY) || {}) };
  all[file] = { t: pos.t, d: pos.d, size: st.size, mtime: st.mtimeMs, at: Date.now() };
  const keys = Object.keys(all).sort((x, y) => all[y].at - all[x].at);
  for (const k of keys.slice(200)) delete all[k];
  globalState.update(POSITIONS_KEY, all);
}
// checkJs: end

function openExternal(c, viewer) {
  if (!c || host().remoteName || c.kind === 'url') {
    viewer.post({ type: 'toast', text: 'The system player opens files on this computer only', ms: 3000 });
    return undefined;
  }
  if (c.kind === 'sequence') return vscode.env.openExternal(vscode.Uri.file(c.source.files[0]));
  return c.uri && c.uri.scheme === 'file' ? vscode.env.openExternal(c.uri) : undefined;
}

const exactGrabbers = new WeakMap();
async function grabExactFrame({ clip, decoder, t, isCurrent }) {
  const video = decoder && decoder.pr && decoder.pr.video;
  if (!video || !decoder.file || !decoder.tools) return { error: 'exact frames are for Live transcode or downscaled native ffmpeg of a video file' };
  let grabber = exactGrabbers.get(decoder);
  if (!grabber) {
    grabber = new ExactFrameGrabber({ log: (m) => log(`[${clip.label}] ${m}`) });
    exactGrabbers.set(decoder, grabber);
  }
  return grabber.grab({ tools: decoder.tools, file: decoder.file, t, video, rotation: clip.rotation || 0, page: 0, isCurrent: () => isCurrent() });
}

function exportAb(kind, c, m, viewer) {
  if (!c) return undefined;
  if (kind === 'exportRange') return exportRange(viewer, c, m.range);
  if (kind === 'ffmpegRange') return copyFfmpegRange(viewer, c, m.range);
  if (kind === 'clipRange') {
    if (Array.isArray(m.ranges) && viewer.session.clips.length >= 2) {
      return exportClips(viewer, c, compareClipJobs(viewer.session.clips, m.ranges, Grid.TILE_KEYS), true);
    }
    const tile = viewer.session.clips.findIndex((x) => x.id === c.id);
    return exportClips(viewer, c, m.range ? [{ uri: c.uri, range: m.range, tile: Math.max(0, tile) }] : []);
  }
  return undefined;
}

async function exportRange(viewer, c, range) {
  if (viewer.exporting) { vscode.window.showInformationMessage('Video Preview: an export is already running.'); return; }
  const problem = rangecmd.rangeProblem(range);
  if (problem) { vscode.window.showInformationMessage(`Video Preview: ${problem}`); return; }
  let stride = 1;
  if (range.stride !== undefined) {
    stride = rangecmd.parseStride(range.stride);
  } else if (!(logFile && process.env.VPE_EXPORT_DIR && process.env.VPE_EXPORT_STRIDE === undefined)) {
    const raw = logFile && process.env.VPE_EXPORT_DIR
      ? process.env.VPE_EXPORT_STRIDE
      : await vscode.window.showInputBox(rangecmd.strideInputOptions(range));
    if (viewer.disposed || raw === undefined) return;
    const strideErr = rangecmd.strideProblem(raw);
    if (strideErr) { vscode.window.showWarningMessage(`Video Preview: ${strideErr}`); return; }
    stride = rangecmd.parseStride(raw);
  }
  const count = rangecmd.rangeFrameCount(range, stride);
  if (count > rangecmd.MAX_FRAMES) {
    vscode.window.showWarningMessage(`Video Preview: A-B holds ${count} frames${stride > 1 ? ` at stride ${stride}` : ''}; export takes at most ${rangecmd.MAX_FRAMES}. Shorten the loop, or use "Copy ffmpeg Command for A–B".`);
    return;
  }
  if (count > rangecmd.CONFIRM_FRAMES) {
    const ok = await vscode.window.showWarningMessage(`Export ${count} frames as PNG? This can take a while and use a lot of disk space.`, { modal: true }, 'Export');
    if (viewer.disposed || ok !== 'Export') return;
  }
  const n = viewer.decoderOf(c.id);
  if (n && typeof n.lossy === 'function' && n.lossy()) {
    const fullResolution = 'Switch to Full Resolution (This Tab)';
    const ok = await vscode.window.showWarningMessage(
      `This video plays at ${n.w}×${n.h} (${n.deep ? 10 : 8}-bit) for smooth playback. Exported PNGs will use this reduced picture.`,
      { modal: true }, fullResolution, 'Export Anyway');
    if (viewer.disposed) return;
    if (ok === fullResolution) {
      viewer.useFullRes();
      vscode.window.showInformationMessage('Video Preview: now on the built-in decoder at full resolution. Run the export again once the video shows.');
      return;
    }
    if (ok !== 'Export Anyway') return;
  }
  const base = baseNameOf(c);
  const pick = logFile && process.env.VPE_EXPORT_DIR ? [vscode.Uri.file(process.env.VPE_EXPORT_DIR)] : await vscode.window.showOpenDialog({
    canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
    openLabel: `Export ${count} frames here`, defaultUri: folderOf(c),
  });
  if (viewer.disposed || !pick || !pick.length) return;
  const folder = pick[0];
  const where = folder.scheme === 'file' ? folder.fsPath : folder.toString();
  const caseInsensitive = folder.scheme === 'file' && (process.platform === 'win32' || process.platform === 'darwin');
  const nameKey = (x) => (caseInsensitive ? x.toLowerCase() : x);
  const hasStat = typeof vscode.workspace.fs.stat === 'function';
  const fileExists = async (uri) => {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch (e) {
      if (e && (e.code === 'FileNotFound' || e.code === 'ENOENT')) return false;
      throw e;
    }
  };
  let existingNames = null;
  const plannedCollisions = [];
  try {
    existingNames = new Set((await vscode.workspace.fs.readDirectory(folder)).map(([x]) => nameKey(x)));
    for (const k of rangecmd.rangeFrames(range, stride)) {
      const name = rangecmd.frameFileName(base, k + 1);
      if (existingNames.has(nameKey(name))) plannedCollisions.push(name);
    }
  } catch (e) {
    if (viewer.disposed) return;
    if (!hasStat) {
      vscode.window.showErrorMessage(`Video Preview: could not read ${where}: ${e && e.message ? e.message : String(e)}`);
      return;
    }
    // Directory listing failed; each destination is checked with stat before writing.
  }
  if (viewer.disposed) return;
  const approvedOverwrites = new Set();
  if (plannedCollisions.length) {
    const existing = plannedCollisions.length;
    const ok = await vscode.window.showWarningMessage(`Overwrite ${existing} existing file${existing === 1 ? '' : 's'}?`, { modal: true, detail: `${where} already holds ${existing === 1 ? 'a frame' : 'frames'} of this range.` }, 'Overwrite');
    if (ok !== 'Overwrite') return;
    for (const x of plannedCollisions) approvedOverwrites.add(nameKey(x));
  }
  if (viewer.disposed || viewer.exporting) return;
  const job = new AbortController();
  viewer.exporting = job;
  if (logFile) {
    viewer.debugExported = { done: 0, total: count };
    viewer.debugExportWaits = 0;
  }
  // The page decodes and draws only while shown: bring it to the front.
  viewer.panel.reveal(undefined, true);
  let done = 0;
  let failed = null;
  const overwrite = async (name) => {
    const ok = await vscode.window.showWarningMessage(`Overwrite existing file ${name}?`, { modal: true, detail: `${where} already holds ${name}.` }, 'Overwrite');
    return ok === 'Overwrite';
  };
  try {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Exporting frames ${range.fa + 1}–${range.fb + 1}`, cancellable: true }, async (progress, token) => {
      const work = job.signal;
      const sub = token && token.onCancellationRequested(() => job.abort());
      const closed = setInterval(() => { if (viewer.disposed) job.abort(); }, 500);
      try {
        const end = range.fa + count * stride;
        let last = -1;
        for (let k = range.fa; k <= range.fb && !work.aborted;) {
          if (!viewer.panel.visible) {
            // The page draws nothing while hidden: wait until it is shown again.
            if (logFile) {
              viewer.debugExportPaused = true;
              viewer.debugExportWaits++;
            }
            progress.report({ message: `${done} / ${count}, paused while the player is hidden` });
            await new Promise((resolve) => setTimeout(resolve, 500));
            continue;
          }
          if (logFile) viewer.debugExportPaused = false;
          const r = await viewer.grabFrame(k, work, c.id);
          if (work.aborted) break;
          if (r?.hidden) continue;
          if (!r || r.error || !r.data) { failed = r && r.error ? r.error : 'no picture'; break; }
          // VFR or gapped video: the seek can settle on a neighbour. Name the file from the frame shown; skip repeats.
          const shown = Number.isInteger(r.frame) ? r.frame : k;
          if (shown > last && shown >= range.fa && shown <= range.fb) {
            const name = rangecmd.frameFileName(base, shown + 1);
            const dest = vscode.Uri.joinPath(folder, name);
            const key = nameKey(name);
            if (!approvedOverwrites.has(key)) {
              const collides = (existingNames && existingNames.has(key)) || (hasStat && await fileExists(dest));
              if (work.aborted) break;
              if (collides) {
                if (!(await overwrite(name)) || work.aborted) { job.abort(); break; }
                approvedOverwrites.add(key);
              }
            }
            const bytes = new Uint8Array(r.data);
            let res = await exclusiveWrite.writeNew(vscode.workspace.fs, dest, bytes, { overwrite: approvedOverwrites.has(key) });
            if (res === 'exists') {
              // Appeared after the checks above (another export or program): never replace it unasked.
              if (!(await overwrite(name)) || work.aborted) { job.abort(); break; }
              approvedOverwrites.add(key);
              res = await exclusiveWrite.writeNew(vscode.workspace.fs, dest, bytes, { overwrite: true });
            }
            done++;
            if (logFile) viewer.debugExported = { done, total: count };
            last = shown;
          }
          const next = rangecmd.nextRangeFrame(k, shown, stride);
          progress.report({ increment: (100 * ((Math.min(next, end) - k) / stride)) / count, message: `${done} / ${count}` });
          k = next;
        }
      } finally {
        clearInterval(closed);
        if (sub) sub.dispose();
      }
    });
  } catch (e) {
    failed = e && e.message ? e.message : String(e);
  } finally {
    if (logFile) viewer.debugExportPaused = false;
    if (viewer.exporting === job) viewer.exporting = null;
    if (!viewer.disposed) viewer.post({ type: 'exportEnd' });
  }
  if (viewer.disposed) return;
  if (logFile) viewer.debugExported = { done, total: count };
  log(`[${c.label}] exported ${done}/${count} frames to ${folder.toString()}${failed ? ` (stopped: ${failed})` : ''}`);
  if (failed) vscode.window.showErrorMessage(`Video Preview: exported ${done} of ${count} frames, then stopped: ${failed}`);
  else vscode.window.showInformationMessage(`Video Preview: exported ${done} of ${count} frames to ${where}`);
}

async function copyFfmpegRange(viewer, c, range) {
  if (c.kind === 'url' || c.kind === 'sequence') { vscode.window.showInformationMessage('Video Preview: the ffmpeg command for A–B is for video files.'); return; }
  const problem = rangecmd.rangeProblem(range);
  if (problem) { vscode.window.showInformationMessage(`Video Preview: ${problem}`); return; }
  let cmd;
  try { cmd = rangecmd.ffmpegRange(c.fsPath, range, process.platform, vscode.env.shell); } catch (e) { vscode.window.showWarningMessage(`Video Preview: ${e.message}`); return; }
  const pick = await vscode.window.showQuickPick([
    { label: 'Exact cut (re-encode)', detail: cmd.exact, cmd: cmd.exact },
    { label: 'Fast cut (-c copy)', description: 'keyframe-aligned: starts at the keyframe at or before A', detail: cmd.copy, cmd: cmd.copy },
  ], { placeHolder: `ffmpeg command for frames ${range.fa + 1}–${range.fb + 1} (${cmd.ss} s to ${cmd.to} s)` });
  if (!pick || viewer.disposed) return;
  await vscode.env.clipboard.writeText(pick.cmd);
  if (!viewer.disposed) viewer.post({ type: 'toast', text: 'ffmpeg command copied' });
}

const speedStates = new WeakMap();
function speedStateOf(viewer) {
  let st = speedStates.get(viewer);
  if (!st) {
    st = {
      slowRun: 0,
      get name() { return viewer.session.title; },
      get disposed() { return viewer.disposed; },
      reload: (why) => viewer.reloadAll(why),
      useOriginalVideo: () => viewer.useOriginalVideo(),
    };
    speedStates.set(viewer, st);
  }
  return st;
}


function onPageMessage(m, viewer) {
  switch (m.type) {
    case 'wcFailed':
      if (typeof m.codec === 'string' && /^[\w-]{1,16}$/.test(m.codec)) { wcFailed.add(m.codec); log(`[${viewer.session.title}] WebCodecs failed for ${m.codec}: ${String(m.reason || '').slice(0, 200)}`); }
      return undefined;
    case 'decodeSpeed': return onSpeed(m, viewer);
    case 'softVideo': {
      const id = typeof m.clipId === 'string' ? m.clipId : null;
      if (host().remoteName && !(id && viewer.decoderOf(id))) offers.maybeOfferRemoteFfmpeg(speedStateOf(viewer), m).catch((e) => log(`remote ffmpeg offer: ${e && e.stack || e}`));
      return undefined;
    }
    // Jump sizes and speed step from the panels: only declared values.
    case 'pref': return PREFS[m.key] && PREFS[m.key].values.includes(m.value) ? setSetting(m.key, m.value, prefTarget(m.key)) : undefined;
    case 'compareDrop': return Array.isArray(m.uris) ? addDropped(viewer, m.uris) : undefined;
    case 'addMode': return viewer.session.setCapture(!viewer.session.capture);
    case 'stopAddMode': return viewer.session.setCapture(false);
    default: return undefined;
  }
}

function onSpeed(m, viewer) {
  if (m.remoteStream) return;
  const clip = typeof m.clipId === 'string' ? viewer.session.clipOf(m.clipId) : viewer.session.clips[0];
  if (!clip || clip.transcode || viewer.decoderKind(clip.id) === 'stream') return;
  const nd = viewer.decoderKind(clip.id) === 'native' ? viewer.decoderOf(clip.id) : null;
  const native = !!nd || !!(clip.native && clip.decision && clip.decision.tools);
  const method = nd ? nd.method : native ? clip.decision.method : '';
  if (!!m.native !== native) return;
  const sample = {
    codec: String(m.codec || ''), depth: Number(m.depth) || 8, width: Number(m.width) || 0, height: Number(m.height) || 0,
    fps: Number(m.fps) || 0, ratio: Number(m.ratio) || 0, realtime: !!m.realtime, native,
  };
  if (!sample.codec || !sample.width || !sample.height || !(sample.ratio > 0)) return;
  const st = speedStateOf(viewer);
  const was = st.slowRun;
  st.slowRun = sample.realtime ? 0 : was + 1;
  const name = viewer.session.title;
  if (native) {
    if (!sample.realtime && was === 0) log(`[${name}] native ffmpeg below real time: ${sample.ratio.toFixed(2)}x (${decide.describe(sample)}, ${method})`);
    // A transfer bottleneck (the host keeps up, the page does not) is no reason for a GPU decode test.
    const hostKeepsUp = nd && typeof nd.hostKeepsUp === 'function' ? nd.hostKeepsUp() : false;
    if (!sample.realtime && !hostKeepsUp) offers.maybeOfferProbe(st, sample).catch((e) => log(`GPU test offer failed: ${e && e.message || e}`));
    return;
  }
  recordSpeed(sample);
  if (!sample.realtime && was === 0) log(`[${name}] built-in decoder below real time: ${sample.ratio.toFixed(2)}x (${decide.describe(sample)})`);
  if (sample.realtime && was > 0) log(`[${name}] built-in decoder back to real time`);
  if (!sample.realtime) {
    offers.maybeHint(st, sample).catch((e) => log(`hint failed: ${e && e.message || e}`));
    offers.maybeOfferProbe(st, sample).catch((e) => log(`GPU test offer failed: ${e && e.message || e}`));
  }
}

function prepDeps(compare = false) {
  return { rotationOf, nativeFor, transport: nativeTransport, log, streams: true, compare };
}

function maxVideos() {
  return Grid.clampMax(vscode.workspace.getConfiguration('videoPreviewEnhanced').get('compare.maxVideos'));
}

async function framePortForPage() {
  if (remoteName() || nativeTransport() === 'message') return undefined;
  try { await frameserver.start(); return frameserver.port; }
  catch (e) { log(`frame server could not start: ${e.message}`); return undefined; }
}

function closeWatch(panel) {
  let gone = !!panelClosed.get(panel);
  if (!panelClosed.has(panel)) {
    panelClosed.set(panel, false);
    panel.onDidDispose(() => { panelClosed.set(panel, true); });
  }
  return () => gone || !!panelClosed.get(panel);
}
const panelClosed = new WeakMap();

function updateContexts() {
  const all = [...unifiedViewers];
  const set = (key, on) => {
    if (logFile && contextLogged.get(key) !== on) log(`compare: ${key}=${on}`);
    contextLogged.set(key, on);
    return Promise.resolve(vscode.commands.executeCommand('setContext', key, on)).catch(() => {});
  };
  set('videoPreviewEnhanced.compareOpen', all.some((v) => v.session.clips.length >= 2));
  set('videoPreviewEnhanced.addMode', all.some((v) => v.session.capture));
  const active = all.find((v) => !v.disposed && v.panel.active);
  const files = isFileViewer(active) ? active.session.clips.length : 0;
  set('videoPreviewEnhanced.activeSingle', files === 1);
  set('videoPreviewEnhanced.activeCompare', files >= 2);
}
/** @type {Map<string, boolean>} */
const contextLogged = new Map();

let captureWhy = '';

async function showViewer(context, panel, clip, openTarget = null, more = [], { allowDuplicate = false, join = false } = {}) {
  const before = panelShows.get(panel) || Promise.resolve();
  let done = () => {};
  const mine = new Promise((r) => { done = r; });
  panelShows.set(panel, before.then(() => mine));
  try {
    await before;
    return await showViewerNow(context, panel, clip, openTarget, more, { allowDuplicate, join });
  } finally {
    done();
  }
}
const panelShows = new WeakMap();

async function showViewerNow(context, panel, clip, openTarget, more, { allowDuplicate, join }) {
  const closed = closeWatch(panel);
  const existing = () => { const v = panelViewers.get(panel); return v && !v.disposed ? v : null; };
  const joinTo = (v) => {
    if (!join) return null;
    for (const c of [clip, ...more]) {
      if (!v.session.clips.some((x) => x.uri && c.uri && fileKey(x.uri) === fileKey(c.uri))) v.session.addClip(c, { compare: true, allowDuplicate });
    }
    return v;
  };
  if (existing()) return joinTo(existing());
  const framePort = await framePortForPage();
  if (closed()) return null;
  if (existing()) return joinTo(existing());
  remoteAuthority(panel.webview);
  const viewer = unifiedViewer.createUnifiedViewer({
    vscode, context, panel, clip, registry: unifiedRegistry, openTarget, deps: { ...unifiedDeps, framePort },
  });
  for (const c of more) viewer.session.addClip(c, { compare: true, allowDuplicate });
  unifiedViewers.add(viewer);
  panelViewers.set(panel, viewer);
  lastViewer = viewer;
  viewer.session.onChange((e) => {
    if (e === 'active' && viewer.session.active) {
      lastViewer = viewer;
      fullscreen.sync(viewer);
    }
    if (e === 'clips' || e === 'capture' || e === 'active') updateContexts();
    // VS Code replaces a preview (italic) tab on the next Explorer single-click before routeOpen() runs: pin it.
    if (((e === 'capture' && viewer.session.capture) || (e === 'clips' && viewer.session.clips.length >= 2))
      && viewer.panel && viewer.panel.active && vscode.commands && typeof vscode.commands.executeCommand === 'function') {
      Promise.resolve(vscode.commands.executeCommand('workbench.action.keepEditor')).catch(() => {});
    }
    if (e === 'capture' && logFile) {
      log(`[${viewer.session.title}] compare: add from the Explorer ${viewer.session.capture ? 'on' : 'off'}${captureWhy ? ` (${captureWhy})` : ''}`);
      captureWhy = '';
    }
  });
  viewer.onDispose = () => {
    fullscreen.viewerClosed(viewer);
    unifiedViewers.delete(viewer);
    if (lastViewer === viewer) lastViewer = null;
    updateContexts();
  };
  viewer.show();
  updateContexts();
  if (logFile) log(`[${viewer.session.title}] viewer opened (${viewer.session.clips.length} video${viewer.session.clips.length === 1 ? '' : 's'})`);
  return viewer;
}

async function resolveVideo(context, rawUri, panel) {
  if (logFile) log(`[${path.basename(rawUri.path)}] player resolve started`);
  const closed = closeWatch(panel);
  const frag = rawUri.fragment ? gotoFrom(rawUri.fragment) : null;
  const uri = rawUri.fragment ? rawUri.with({ fragment: '' }) : rawUri;
  const key = uri.toString();
  const pending = pendingGoto.get(key);
  pendingGoto.delete(key);
  const goto = (pending && pending.until >= Date.now() ? pending.g : null) || frag;
  // git:, vscode-vfs: and other virtual files: fsPath would name a different file (git: the working tree).
  if (!unifiedViewer.isViewable(uri)) {
    vscode.window.showWarningMessage(`Video Preview: can't play ${uri.scheme}: files. Open the file from the Explorer instead.`);
    setTimeout(() => panel.dispose(), 0);
    return undefined;
  }
  // A folder navigation's tab is never taken by Open Together or Compare's Add Mode.
  const handoff = railHandoffs.take(fileKey(uri), panel.viewColumn);
  panelUris.set(panel, key);
  const burstable = !goto && !handoff && noteOpen(uri, { panel });
  if (burstable && await holdOpen(uri)) return undefined;
  const taken = () => closed() || panelViewers.has(panel);
  if (taken()) return undefined;
  let clip;
  try {
    clip = await unifiedViewer.prepareClip(uri, prepDeps(false));
  } catch (e) {
    log(`cannot open ${path.basename(uri.fsPath)}: ${e && e.stack || e}`);
    vscode.window.showErrorMessage(`Video Preview: cannot open ${path.basename(uri.fsPath)}: ${e && e.code === 'ENOENT' ? 'the file does not exist' : e && e.message || e}`);
    setTimeout(() => panel.dispose(), 0);
    return undefined;
  }
  // A video can still join a burst while it is probed: that burst may be making this very tab its viewer.
  if (burstable && await burstVerdict(uri)) return undefined;
  if (taken()) return undefined;
  if (!goto && !handoff) {
    const routed = unifiedRegistry.routeOpen(clip);
    if (routed.captured) {
      log(`${clip.label} ${routed.added ? 'joined' : 'not added to'} ${routed.session.title}`);
      setTimeout(() => panel.dispose(), 0);
      return undefined;
    }
  }
  const savedPos = goto || (handoff && handoff.fromAutoNext) ? null : resumeAt(uri.fsPath);
  const openTarget = goto || savedPos || handoff ? {
    ...(goto ? { goto } : {}),
    ...(savedPos ? { savedPos } : {}),
    ...(handoff ? { railCarry: handoff.rail, railBrowse: handoff.browse, fromAutoNext: !!handoff.fromAutoNext } : {}),
  } : null;
  const viewer = await showViewer(context, panel, clip, openTarget);
  if (viewer && logFile) log(`[${clip.label}] session resolved`);
  return undefined;
}

async function openFolderFile(viewer, targetPath, { rail = null, fromAutoNext = false } = {}) {
  const f = viewer.session.clips.find((c) => c.uri && (!c.kind || c.kind === 'file'));
  const local = vscode.Uri.file(targetPath);
  const uri = f ? f.uri.with({ path: local.path, fragment: '', query: '' }) : local;
  const key = fileKey(uri);
  const column = viewer.panel.viewColumn;
  const carry = folderRail.sanitizeRailCarry(rail);
  const browse = carry.open && viewer.railDir ? viewer.railDir() : null;
  const intent = { rail: carry, fromAutoNext: !!fromAutoNext, browse };
  if (logFile) log(`[${viewer.session.title}] folder: open ${path.basename(targetPath)}${fromAutoNext ? ' (autoplay next)' : ''}`);
  const open = [...unifiedViewers].find((v) => v !== viewer && !v.disposed
    && v.session.clips.length === 1 && v.session.clips[0].uri
    && fileKey(v.session.clips[0].uri) === key && v.panel.viewColumn === column);
  if (open) {
    open.panel.reveal(column, false);
    await open.railHandoff(intent);
    if (!viewer.disposed) viewer.panel.dispose();
    return;
  }
  const token = railHandoffs.register(key, column, intent);
  try {
    await vscode.commands.executeCommand('vscode.openWith', uri, playerViewType(uri), { viewColumn: column, preview: false });
  } catch (e) {
    railHandoffs.drop(token);
    throw e;
  }
  if (!viewer.disposed) viewer.panel.dispose();
}

async function openSequence(context, target) {
  const seq = await findSequence(target.fsPath);
  if (!seq) {
    vscode.window.showWarningMessage('Video Preview: no numbered image sequence found there (needs at least two files like frame_0001.png).');
    return null;
  }
  const facts = await sequenceFacts(seq, config().sequenceFps || 30);
  log(`[${seq.name}] image sequence: ${seq.files.length} frames`);
  const panel = vscode.window.createWebviewPanel(SEQUENCE_VIEW_TYPE, seq.name, vscode.ViewColumn.Active, { retainContextWhenHidden: true });
  panel.iconPath = new vscode.ThemeIcon('device-camera-video');
  const clip = unifiedViewer.sourceClip('sequence', path.join(seq.dir, seq.name), { label: seq.name, ...facts, hasAudio: false, source: seq });
  return showViewer(context, panel, clip);
}

function openTogether() {
  return vscode.workspace.getConfiguration('videoPreviewEnhanced').get('compare.openTogether', true) !== false;
}

/** @param {any} uri @param {{ panel?: any, tab?: any, changed?: boolean }} source */
function noteOpen(uri, source) {
  if (!burst || !uri || !unifiedViewer.isViewable(uri) || !COMPARE_VIDEO_EXT.test(uri.path) || !openTogether() || unifiedRegistry.capturing()) return false;
  burst.add(uri.toString(), uri, source);
  return true;
}

// One macrotask first, so opens VS Code delivered together are all noted; gives up after 10 s.
async function holdOpen(uri) {
  if (!burst.waiting) return false;
  await new Promise((done) => setImmediate(done));
  return burstVerdict(uri);
}

async function burstVerdict(uri) {
  const held = burst ? burst.wait(uri.toString()) : false;
  if (!held) return false;
  let timer;
  const cap = new Promise((r) => { timer = setTimeout(() => r(false), 10000); });
  return Promise.race([held, cap]).finally(() => clearTimeout(timer));
}

const panelUris = new WeakMap();

const isPlayerTab = (tab) => !!(tab && tab.input && tab.input.uri && typeof tab.input.viewType === 'string'
  && tab.input.viewType.startsWith('videoPreviewEnhanced.'));

function closeTab(tab) {
  try { Promise.resolve(vscode.window.tabGroups.close(tab)).catch(() => {}); } catch {}
}

function stopCapture(why) {
  for (const v of unifiedViewers) {
    if (!v.session.capture) continue;
    captureWhy = why;
    v.session.setCapture(false);
    captureWhy = '';
  }
}

const capturedTabs = new WeakSet();

async function captureOpened(uri, tab, target) {
  let clip;
  try { clip = await unifiedViewer.prepareClip(uri, prepDeps(true)); }
  catch (e) { log(`capture: cannot open ${path.basename(uri.fsPath)}: ${e && e.message || e}`); return; }
  if (!target || target.disposed || !target.shouldCapture() || unifiedRegistry.capturing() !== target) return;
  const added = target.addClip(clip);
  log(`${clip.label} ${added ? 'joined' : 'not added to'} ${target.title} (from another editor)`);
  closeTab(tab);
}

function checkCaptureEditor() {
  const capturing = [...unifiedViewers].filter((v) => !v.disposed && v.session.capture);
  if (!capturing.length) return;
  const g = vscode.window.tabGroups;
  const group = g && g.activeTabGroup;
  const tab = group && group.activeTab;
  if (!tab || capturedTabs.has(tab)) return;
  // The viewer's own tab, by identity: its panel's `active` can lag the tab events (a captured tab just closed).
  const own = (v) => {
    if (group.viewColumn !== undefined && v.panel.viewColumn !== undefined && group.viewColumn !== v.panel.viewColumn) return false;
    const inp = tab.input || {};
    if (inp.uri) return isPlayerTab(tab) && inp.uri.toString() === panelUris.get(v.panel);
    // Compare / URL / sequence panels: a webview tab (VS Code prefixes its view type) with the panel's title.
    return typeof inp.viewType === 'string' && inp.viewType.includes('videoPreviewEnhanced.') && tab.label === v.panel.title;
  };
  for (const v of capturing) {
    if (v.panel.active || own(v)) continue;
    captureWhy = 'switched editor';
    v.session.setCapture(false);
    captureWhy = '';
  }
}
let captureCheck = null;
// Tab and webview notifications arrive in either order: a new video tab gets first refusal.
function scheduleCaptureCheck() {
  if (captureCheck) return;
  captureCheck = setImmediate(() => { captureCheck = null; checkCaptureEditor(); });
}

function watchTabs(context) {
  const groups = vscode.window.tabGroups;
  if (!groups || typeof groups.onDidChangeTabs !== 'function') return;
  const previewState = new WeakMap();
  for (const group of groups.all || []) for (const tab of group.tabs || []) if (isPlayerTab(tab)) previewState.set(tab, tab.isPreview);
  context.subscriptions.push(groups.onDidChangeTabs((e) => {
    for (const tab of e.closed || []) previewState.delete(tab);
    for (const tab of e.changed || []) {
      if (!isPlayerTab(tab)) { previewState.delete(tab); continue; }
      // Enter / Open With on a selection pins the single click's preview tab instead of opening a new one.
      if (previewState.get(tab) === true && tab.isPreview === false) noteOpen(tab.input.uri, { tab, changed: true });
      previewState.set(tab, tab.isPreview);
    }
    for (const tab of e.opened || []) {
      const uri = tab.input && tab.input.uri;
      if (!uri) continue;
      const video = FS_SCHEMES.has(uri.scheme) && COMPARE_VIDEO_EXT.test(uri.path);
      const target = video ? unifiedRegistry.capturing() : null;
      if (target) capturedTabs.add(tab);
      if (isPlayerTab(tab)) {
        previewState.set(tab, tab.isPreview);
        noteOpen(uri, { tab });
        continue;
      }
      if (target) {
        captureOpened(uri, tab, target).catch((err) => log(`capture failed: ${err && err.stack || err}`));
      }
    }
    scheduleCaptureCheck();
  }));
  if (typeof groups.onDidChangeTabGroups === 'function') context.subscriptions.push(groups.onDidChangeTabGroups(scheduleCaptureCheck));
}

function closeBurstTabs(viewer, items, viewColumn) {
  const groups = vscode.window.tabGroups;
  if (!groups) return;
  const own = panelUris.get(viewer.panel);
  const ownColumn = viewer.panel.viewColumn;
  const isOwn = (tab) => !!own && !!tab.input && !!tab.input.uri && tab.input.uri.toString() === own
    && (!tab.group || tab.group.viewColumn === undefined || ownColumn === undefined || tab.group.viewColumn === ownColumn);
  const tabs = new Set(items.flatMap((it) => it.tabs));
  for (const tab of leftoverTabs(groups.all || [], items.map((it) => it.key), viewColumn ?? ownColumn)) tabs.add(tab);
  for (const tab of tabs) if (!isOwn(tab)) closeTab(tab);
}

async function openBurst(context, { items, extra, viewColumn }) {
  const currentPanels = () => items.flatMap((it) => it.panels);
  const hostOf = () => currentPanels().map((p) => panelViewers.get(p)).find((v) => v && !v.disposed) || null;
  let host = hostOf();
  const clips = [];
  for (const it of items) {
    if (host && host.session.clips.some((c) => c.uri && c.uri.toString() === it.key)) continue;
    try { clips.push(await unifiedViewer.prepareClip(it.uri, prepDeps(true))); }
    catch (e) { log(`open together: cannot open ${path.basename(it.uri.fsPath)}: ${e && e.message || e}`); }
  }
  host = host || hostOf();
  if (!host && clips.length < 2) return false;
  if (host && (!clips.length || host.session.clips.length + clips.length > host.session.maxVideos)) return false;
  const panels = currentPanels();
  let viewer = host;
  if (viewer) {
    for (const c of clips) viewer.session.addClip(c, { compare: true });
  } else if (panels.length) {
    viewer = await showViewer(context, panels[0], clips[0], null, clips.slice(1), { join: true });
  } else {
    // Tab events can fire before VS Code resolves any custom editor (e.g. several videos dropped in the editor area).
    const panel = vscode.window.createWebviewPanel(
      COMPARE_VIEW_TYPE, clips.map((c) => c.label).join(' · '), viewColumn ?? vscode.ViewColumn.Active, { retainContextWhenHidden: true },
    );
    panel.iconPath = new vscode.ThemeIcon('split-horizontal');
    viewer = await showViewer(context, panel, clips[0], null, clips.slice(1));
  }
  if (!viewer) return false;
  for (const p of currentPanels()) if (p !== viewer.panel) { try { p.dispose(); } catch {} }
  closeBurstTabs(viewer, items, viewColumn);
  log(`${viewer.session.clips.length} videos opened together -> one compare${extra.length ? `, ${extra.length} more stay as tabs` : ''}`);
  if (extra.length) vscode.window.showWarningMessage(`Video Preview: compare shows up to ${maxVideos()} videos; the other ${extra.length} stay open as they are.`);
  return true;
}

const fileKey = (uri) => uri.with({ query: '', fragment: '' }).toString();

function viewerOf(uri) {
  const key = fileKey(uri);
  const all = [...unifiedViewers].filter((v) => !v.disposed && v.session.clips.some((c) => c.uri && fileKey(c.uri) === key));
  return all.find((v) => v.panel.active) || all.find((v) => v.panel.visible) || all[0] || null;
}

function activeVideo() {
  const v = [...unifiedViewers].find((x) => x.panel.active);
  const c = v && v.session.clips.find((x) => x.uri && (!x.kind || x.kind === 'file'));
  return c ? c.uri : null;
}

async function prepareUris(uris) {
  const out = [];
  for (const u of uris) {
    if (!unifiedViewer.isViewable(u)) continue;
    try { out.push(await unifiedViewer.prepareClip(u, prepDeps(true))); }
    catch (e) { log(`compare: cannot open ${path.basename(u.fsPath)}: ${e && e.message || e}`); }
  }
  return out;
}

function rememberRecent(uris) {
  let recent = globalState.get(RECENT_KEY) || [];
  for (const u of uris) recent = pushRecent(recent, u.toString());
  globalState.update(RECENT_KEY, recent);
}

async function openCompare(context, uris, { goto = null, allowDuplicate = false } = {}) {
  const max = maxVideos();
  if (uris.length > max) vscode.window.showWarningMessage(`Video Preview: compare shows up to ${max} videos; showing the first ${max}.`);
  const clips = await prepareUris(uris.slice(0, max));
  if (!clips.length) { vscode.window.showWarningMessage('Video Preview: none of these videos can be opened.'); return null; }
  log(`compare: ${clips.map((c) => c.label).join(' <-> ')}`);
  rememberRecent(uris.slice(0, max));
  const panel = vscode.window.createWebviewPanel(COMPARE_VIEW_TYPE, clips.map((c) => c.label).join(' · '), vscode.ViewColumn.Active, { retainContextWhenHidden: true });
  panel.iconPath = new vscode.ThemeIcon('split-horizontal');
  return showViewer(context, panel, clips[0], goto ? { goto } : null, clips.slice(1), { allowDuplicate });
}

async function addToViewer(viewer, uris) {
  const have = new Set(viewer.session.clips.filter((c) => c.uri).map((c) => fileKey(c.uri)));
  const fresh = uris.filter((u, i) => !have.has(fileKey(u)) && uris.findIndex((x) => fileKey(x) === fileKey(u)) === i);
  if (!fresh.length) { viewer.post({ type: 'toast', text: 'Already in Compare', ms: 2500 }); return viewer; }
  const room = Math.max(0, viewer.session.maxVideos - viewer.session.clips.length);
  if (fresh.length > room) {
    const skipped = fresh.length - room;
    vscode.window.showInformationMessage(`Video Preview: skipped ${skipped} video${skipped === 1 ? '' : 's'} because Compare is full.`);
    fresh.length = room;
  }
  for (const u of fresh) {
    try { await viewer.addUri(u); } catch (e) { log(`compare: cannot add ${path.basename(u.fsPath)}: ${e && e.message || e}`); }
  }
  rememberRecent(fresh);
  viewer.panel.reveal(undefined, false);
  return viewer;
}

async function selectionVideos(uri) {
  if (!(uri instanceof vscode.Uri) || !FS_SCHEMES.has(uri.scheme)) return [];
  try {
    const dir = vscode.FileType.Directory;
    const symlink = vscode.FileType.SymbolicLink ?? 64;
    const stat = await vscode.workspace.fs.stat(uri);
    if (!(stat.type & dir)) return COMPARE_VIDEO_EXT.test(uri.path) ? [uri] : [];
    return await collectFolderVideos(
      uri,
      (folder) => vscode.workspace.fs.readDirectory(folder),
      (folder, name) => vscode.Uri.joinPath(folder, name),
      {
        dir, symlink,
        stat: (u) => vscode.workspace.fs.stat(u),
        realPath: (u) => (FS_SCHEMES.has(u.scheme) && u.fsPath ? fs.promises.realpath(u.fsPath) : Promise.resolve(u.toString())),
        key: fileKey,
        log: (m) => log(`compare folder: ${m}`),
      },
    );
  } catch (e) {
    log(`compare selection ${uri.toString()}: ${e && e.message || e}`);
    return [];
  }
}

async function compareSelection(context, uri, uris) {
  const selection = compareTargets(uri, uris, vscode.window.tabGroups && vscode.window.tabGroups.all, (u) => COMPARE_VIDEO_EXT.test(u.path), fileKey);
  const videos = (await Promise.all(selection.map(selectionVideos))).flat();
  if (!videos.length) { vscode.window.showInformationMessage('Video Preview: no videos in the selection.'); return null; }
  const single = activeViewer();
  const target = recentCompare() || (single && isFileViewer(single) ? single : null);
  if (target) return addToViewer(target, videos);
  const viewer = await openCompare(context, videos);
  if (viewer && viewer.session.clips.length === 1) viewer.session.setCapture(true);
  return viewer;
}

async function compareList(context, uri, uris) {
  const list = (Array.isArray(uris) && uris.length ? uris : uri ? [uri] : []).filter((u) => COMPARE_VIDEO_EXT.test(u.path));
  if (list.length >= 2) return openCompare(context, list, { allowDuplicate: true });
  const a = list[0] || activeVideo() || (await pickVideos('Compare: video A', undefined, false) || [])[0];
  if (!a) return null;
  const b = (await pickVideos(`Compare with ${path.basename(a.fsPath)} (B)`, vscode.Uri.joinPath(a, '..'), false) || [])[0];
  return b ? openCompare(context, [a, b]) : null;
}

async function compareWith(context, uri) {
  const a = (uri instanceof vscode.Uri ? uri : null) || activeVideo() || (await pickVideos('Compare: video A', undefined, false) || [])[0];
  if (!a) return null;
  const more = await pickVideos(`Compare with ${path.basename(a.fsPath)}`, vscode.Uri.joinPath(a, '..'), true);
  const files = (more || []).filter((u) => FS_SCHEMES.has(u.scheme) && fileKey(u) !== fileKey(a));
  if (!files.length) return null;
  const v = viewerOf(a);
  return v ? addToViewer(v, files) : openCompare(context, [a, ...files]);
}

async function pickItems(a, folderUri) {
  const dir = folderUri || (a ? vscode.Uri.joinPath(a, '..') : null);
  let folder = [];
  if (dir) {
    try { folder = (await vscode.workspace.fs.readDirectory(dir)).filter(([, ty]) => ty !== 2).map(([n]) => vscode.Uri.joinPath(dir, n).toString()); } catch {}
  }
  let workspace = [];
  try {
    const found = await vscode.workspace.findFiles('**/*.{avi,mkv,mov,wmv,flv,mpg,mpeg,m2ts,mts,3gp,ogv,m4v,vob,divx,asf,mxf,y4m,mp4,webm}', '**/node_modules/**', 300);
    workspace = found.map((u) => u.toString());
  } catch {}
  return pickRows({ current: a ? a.toString() : '', folder, workspace, recent: globalState.get(RECENT_KEY) || [] }).map((r) => (
    r.kind === 'sep' ? { kind: vscode.QuickPickItemKind.Separator, label: r.label }
      : {
        label: r.kind === 'browse' ? '$(folder-opened) Browse…' : r.kind === 'explorer' ? '$(list-tree) Click videos in the Explorer…' : r.label,
        browse: r.kind === 'browse', explorer: r.kind === 'explorer', uri: r.uri,
        description: r.uri && !folder.includes(r.uri) ? vscode.workspace.asRelativePath(vscode.Uri.parse(r.uri), false) : '',
      }));
}

async function pickVideos(label, defaultUri, many) {
  const hook = getPickHook();
  if (hook) {
    const chosen = await hook(await pickItems(activeVideo(), defaultUri));
    if (chosen && chosen.uri) return [vscode.Uri.parse(chosen.uri)];
    if (!chosen || !chosen.browse) return undefined;
  }
  const files = testCompareFiles;
  testCompareFiles = undefined;
  if (files) return files;
  return vscode.window.showOpenDialog({ canSelectMany: !!many, openLabel: label, defaultUri, filters: videoPickerOptions().filters });
}

async function addToCompareFromPlayer(uri) {
  const video = (uri instanceof vscode.Uri ? uri : null) || activeVideo();
  if (!video || !FS_SCHEMES.has(video.scheme) || !COMPARE_VIDEO_EXT.test(video.path)) return null;
  const compare = recentCompare();
  return compare ? addToViewer(compare, [video]) : null;
}

function isFileViewer(v) {
  return !!v && !v.disposed && v.session.clips.length > 0 && v.session.clips.every((c) => sourceKindOf(c) === 'file' && !!c.uri);
}

function recentCompare() {
  const compares = [...unifiedViewers].filter((v) => isFileViewer(v) && v.session.clips.length >= 2);
  if (!compares.length) return null;
  const order = unifiedRegistry.sessions;
  const rank = (v) => (v.panel.active ? -1 : order.indexOf(v.session) < 0 ? order.length : order.indexOf(v.session));
  return compares.sort((a, b) => rank(a) - rank(b))[0];
}

async function compareFolderRow(viewer, folderUri) {
  if (!folderUri || !FS_SCHEMES.has(folderUri.scheme)) return;
  const videos = await selectionVideos(folderUri);
  if (viewer.disposed) return;
  const max = maxVideos();
  const comparing = viewer.session.clips.length >= 2;
  const plan = folderRail.planFolderCompare({
    videoKeys: videos.map(fileKey), compareKeys: comparing ? viewer.session.clips.filter((c) => c.uri).map((c) => fileKey(c.uri)) : null, max,
  });
  const name = path.basename(folderUri.fsPath);
  const say = (text) => viewer.post({ type: 'toast', text, ms: 3000 });
  const byKey = new Map(videos.map((u) => [fileKey(u), u]));
  const uris = plan.keys.map((k) => byKey.get(k));
  log(`compare: folder rail: ${name} (${videos.length} videos) -> ${plan.action}`);
  if (plan.action === 'open') {
    const only = viewer.session.clips[0];
    const [first, ...rest] = await prepareUris(uris);
    if (!first || viewer.disposed) return;
    if (!only || !viewer.session.replaceClip(only.id, first)) viewer.session.addClip(first, { compare: true });
    for (const c of rest) viewer.session.addClip(c, { compare: true });
    log(`compare: ${[first, ...rest].map((c) => c.label).join(' <-> ')}`);
    if (plan.skipped) say(`Compare shows up to ${max} videos: the first ${max} of ${name}`);
    return;
  }
  if (plan.action === 'add') {
    await addToViewer(viewer, uris);
    say(`Added ${uris.length} from ${name} to Compare${plan.skipped ? `; Compare is full (${max} videos)` : ''}`);
    return;
  }
  say(plan.action === 'few' ? (comparing ? `No videos in ${name}` : `${name} has fewer than 2 videos to compare`)
    : plan.action === 'full' ? `Compare is full (${max} videos)` : `The videos of ${name} are in Compare already`);
}

async function addDropped(viewer, dropped) {
  if (!isFileViewer(viewer)) return undefined;
  const authority = remoteAuthority(viewer.panel.webview);
  const files = droppedVideos(dropped.filter((x) => typeof x === 'string').slice(0, 20)).map((s) => {
    try {
      const u = vscode.Uri.parse(s);
      if (u.scheme !== 'vscode-remote') return u;
      if (authority && u.authority === authority) return u.with({ scheme: 'file', authority: '' });
    } catch {}
    return null;
  }).filter((u) => u && isLocalVideo(u, VIDEO_EXT));
  return files.length ? addToViewer(viewer, files) : undefined;
}

function resolveLinkTarget(rawTarget) {
  const target = localTarget(rawTarget);
  if (!target) {
    return { error: `Video Preview: this frame link is for ${rawTarget.authority || 'another machine'}. Open it in a window connected there.` };
  }
  // Links come from anywhere (a chat, a web page): only video files on a real file
  // system, never a share on another machine (opening \\host\share reaches out to it).
  if (!isLocalVideo(target, VIDEO_EXT)) {
    log(`link refused: ${target.toString()}`);
    return { error: 'Video Preview: frame links only open video files (no network shares or other schemes).' };
  }
  return { target };
}

async function openLink(context, link) {
  log(`link: ${link.toString(true)}`);
  if (link.path === '/compare') {
    const parsed = parseCompareLink(link.query);
    if (!parsed || parsed.targets.length < 2) {
      vscode.window.showWarningMessage('Video Preview: a compare link needs at least two video files.');
      return;
    }
    const targets = [];
    for (const raw of parsed.targets) {
      const r = resolveLinkTarget(raw);
      if (r.error) { vscode.window.showWarningMessage(r.error); return; }
      targets.push(r.target);
    }
    const goto = parsed.goto || parsed.mode ? { ...(parsed.goto || {}), ...(parsed.mode ? { mode: parsed.mode } : {}) } : null;
    const keys = targets.slice(0, maxVideos()).map(fileKey);
    const open = [...unifiedViewers].find((v) => !v.disposed && v.session.clips.length === keys.length
      && v.session.clips.every((c, i) => c.uri && fileKey(c.uri) === keys[i]));
    if (open) {
      open.panel.reveal();
      if (goto) open.goto(goto);
      return;
    }
    await openCompare(context, targets, { goto });
    return;
  }
  if (link.path !== '/open') return;
  const parsed = parseLink(link.query);
  if (!parsed) { vscode.window.showWarningMessage('Video Preview: the link names no file.'); return; }
  const { goto: g } = parsed;
  const r = resolveLinkTarget(parsed.target);
  if (r.error) { vscode.window.showWarningMessage(r.error); return; }
  const { target } = r;
  const key = target.with({ fragment: '' }).toString();
  const open = viewerOf(target);
  if (open) {
    open.panel.reveal();
    const c = open.session.clips.find((x) => x.uri && fileKey(x.uri) === fileKey(target));
    if (g) open.goto(g, c ? c.id : undefined);
    return;
  }
  const now = Date.now();
  for (const [k, p] of pendingGoto) if (p.until < now) pendingGoto.delete(k);
  // Only for the viewer this link opens: a file opened by hand later starts normally.
  if (g) pendingGoto.set(key, { g, until: now + PENDING_GOTO_MS });
  await vscode.commands.executeCommand('vscode.openWith', target, playerViewType(target));
}

async function deactivate() {
  await fullscreen?.dispose();
  for (const v of [...unifiedViewers]) v.dispose();
}

module.exports = { activate, deactivate };
