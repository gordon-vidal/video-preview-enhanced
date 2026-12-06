'use strict';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { VscodeWorkbench } = require('../../src/vscode-workbench');

const group = { viewColumn: 1, activeTab: { input: { viewType: 'mainThreadWebview-videoPreviewEnhanced.compare' } } };
const vscode = { window: { tabGroups: { activeTabGroup: group } } };
const viewer = { panel: { active: true, viewColumn: 1, viewType: 'videoPreviewEnhanced.compare' } };
const adapter = new VscodeWorkbench(vscode, {}, new Set([viewer]), new Set(['videoPreviewEnhanced.player']));
assert.equal(adapter.activeViewer(), viewer, 'recognizes the registered Compare panel');
viewer.panel.active = false;
assert.equal(adapter.activeViewer(), undefined, 'waits for view state when the video panel activates');
group.activeTab.input.viewType = 'mainThreadWebview-other.extension';
assert.equal(adapter.activeViewer(), null, 'unrelated webview exits Theater');
group.activeTab.input = {};
viewer.panel.active = true;
assert.equal(adapter.activeViewer(), null, 'text editor exits even while panel activity is stale');
finish('vscode workbench: ok');
