'use strict';

const { SAVED } = require('./fullscreen-controller');

class VscodeWorkbench {
  constructor(vscode, state, viewers, viewTypes) {
    this.vscode = vscode;
    this.state = state;
    this.viewers = viewers;
    this.viewTypes = viewTypes;
  }

  activeViewer() {
    const group = this.vscode.window.tabGroups?.activeTabGroup;
    if (!group) return [...this.viewers].find((viewer) => !viewer.disposed && viewer.panel.active) ?? null;
    const type = group.activeTab?.input?.viewType;
    if (typeof type !== 'string') return null;
    const panelType = type.replace(/^mainThreadWebview-/, '');
    if (!this.viewTypes.has(panelType) && ![...this.viewers].some((viewer) => viewer.panel.viewType === panelType)) return null;
    return [...this.viewers].find((viewer) => !viewer.disposed && viewer.panel.active
      && group.viewColumn === viewer.panel.viewColumn && viewer.panel.viewType === panelType);
  }

  onChange(listener) {
    const groups = this.vscode.window.tabGroups;
    const tabs = groups?.onDidChangeTabs?.(() => listener());
    const layout = groups?.onDidChangeTabGroups?.(() => listener());
    return { dispose() { tabs?.dispose(); layout?.dispose(); } };
  }

  onSavedChange(listener) {
    return this.vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(SAVED)) return listener();
      return undefined;
    });
  }

  getGlobal(key) {
    return this.vscode.workspace.getConfiguration().inspect(key)?.globalValue;
  }

  updateGlobal(key, value) {
    return this.vscode.workspace.getConfiguration().update(key, value, this.vscode.ConfigurationTarget.Global);
  }

  executeCommand(command) {
    return this.vscode.commands.executeCommand(command);
  }

  warn(text) { this.vscode.window.showWarningMessage(text); }

  getState(key) { return this.state.get(key); }
  updateState(key, value) { return this.state.update(key, value); }
}

module.exports = { VscodeWorkbench };
