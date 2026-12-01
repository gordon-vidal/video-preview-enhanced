'use strict';
// Never run or loaded: `npm run typecheck` compiles it to hold each module to media/unified-contracts.d.ts.

const ProdEngine = require('../media/player-engine-adapter.js');
const PlayerUi = require('../media/player-ui.js');
const Unified = require('../media/player-unified.js');
const Session = require('../src/unified-session.js');
const FakeEngine = require('./mockup/fake-engine.js');
const FakeHost = require('./mockup/fake-host.js');
const FakePlatform = require('./mockup/fake-platform.js');

/**
 * @typedef {import('../media/unified-contracts').EngineAdapter} EngineAdapter
 * @typedef {import('../media/unified-contracts').HostAdapter} HostAdapter
 * @typedef {import('../media/unified-contracts').UnifiedControllerApi} UnifiedControllerApi
 * @typedef {import('../media/unified-contracts').PageToHostMessage} PageToHostMessage
 * @typedef {import('../media/unified-contracts').HostToPageMessage} HostToPageMessage
 * @typedef {import('../media/unified-contracts').PageToHostType} PageToHostType
 * @typedef {import('../media/unified-contracts').HostToPageType} HostToPageType
 * @typedef {import('../media/unified-contracts').ClipDescriptor} ClipDescriptor
 * @typedef {import('../media/unified-contracts').TileSizePayload} TileSizePayload
 * @typedef {import('../media/session/contracts').IPagePlatform} IPagePlatform
 */

const value = /** @type {any} */ (null);

/** @type {EngineAdapter} */
const prodEngine = /** @type {ReturnType<typeof ProdEngine.create>} */ (value);
/** @type {EngineAdapter} */
const fakeEngine = /** @type {ReturnType<typeof FakeEngine.createFakeEngine>} */ (value);

// The port hands on what src/ sent unchecked (WireMessage): the page validates each field itself.
/** @type {Omit<HostAdapter, 'connect'> & { connect(listener: (m: import('../media/session/VsCodeHostAdapter').WireMessage) => void): void }} */
const prodHost = /** @type {import('../media/session/VsCodeWebviewPort').VsCodeWebviewPort} */ (value);
/** @type {HostAdapter} */
const fakeHost = /** @type {ReturnType<typeof FakeHost.createFakeHost>} */ (value);

/** @type {IPagePlatform} */
const prodPlatform = /** @type {import('../media/session/VsCodePagePlatform').VsCodePagePlatform} */ (value);
/** @type {IPagePlatform} */
const fakePlatform = /** @type {ReturnType<typeof FakePlatform.createFakePlatform>} */ (value);
/** @type {Array<typeof env.platform>} */
const platforms = [prodPlatform, fakePlatform];

/** @type {UnifiedControllerApi} */
const controller = /** @type {ReturnType<typeof PlayerUi.create>} */ (value);
/** @type {NonNullable<Parameters<typeof PlayerUi.create>[0]>} */
const env = value;
/** @type {Array<typeof env.engine>} */
const engines = [prodEngine, fakeEngine];
/** @type {Array<typeof env.host>} */
const hosts = [fakeHost];
/** @type {NonNullable<typeof env.onIntent>} */
const onIntent = /** @type {import('../media/playback/player').Player} */ (value).setIntent;

const session = /** @type {ReturnType<typeof Session.createUnifiedSession>} */ (value);
/** @type {(m: PageToHostMessage) => unknown} */
const hostReads = session.onMessage;
/** @type {HostToPageMessage} */
const hostPosts = /** @type {Parameters<typeof session.post>[0]} */ (value);
/** @type {ClipDescriptor} */
const descriptor = /** @type {ReturnType<typeof Session.clipDescriptor>} */ (value);
/** @type {(m: HostToPageMessage) => void} */
const pageReads = /** @type {ReturnType<typeof Unified.boot>} */ (value).onHostMessage;
/** @type {(m: HostToPageMessage) => void} */
const controllerReads = controller.onHostMessage;
/** @type {PageToHostType} */
const hostCommand = /** @type {typeof PlayerUi.HOST_COMMANDS[number]} */ (value);
/** @type {HostToPageType} */
const decoderType = /** @type {typeof Unified.DECODER_TYPES[number]} */ (value);
/** @type {TileSizePayload | null} */
const tileSize = session.lastTileSize;

/** @type {import('../media/session/contracts').EndReason} */
const sessionEndReason = /** @type {import('../media/playback/transport').EndReason} */ (value);
/** @type {import('../media/playback/transport').EndReason} */
const engineEndReason = /** @type {import('../media/session/contracts').EndReason} */ (value);

module.exports = {
  prodEngine, fakeEngine, prodHost, fakeHost, prodPlatform, fakePlatform, platforms, controller, engines, hosts, onIntent,
  hostReads,
  hostPosts, descriptor, pageReads, controllerReads, hostCommand, decoderType, tileSize, sessionEndReason, engineEndReason,
};
