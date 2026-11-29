'use strict';

class VscodeWorkbench {
  constructor(vscode, state, viewers, viewTypes) {
    this.vscode = vscode;
    this.state = state;
    this.viewers = viewers;
    this.viewTypes = viewTypes;
  }

  activeViewer() {
    const group = this.vscode.window.tabGroups?.activeTabGroup;
    if (group && !this.viewTypes.has(group.activeTab?.input?.viewType)) return null;
    return [...this.viewers].find((viewer) => !viewer.disposed && viewer.panel.active
      && (!group || group.viewColumn === viewer.panel.viewColumn)) ?? (group ? undefined : null);
  }

  activeTab() {
    return this.vscode.window.tabGroups?.activeTabGroup.activeTab;
  }

  onChange(listener) {
    const groups = this.vscode.window.tabGroups;
    const tabs = groups?.onDidChangeTabs?.(({ closed }) => listener(closed));
    const layout = groups?.onDidChangeTabGroups?.(() => listener());
    return { dispose() { tabs?.dispose(); layout?.dispose(); } };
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

  getState(key) { return this.state.get(key); }
  updateState(key, value) { return this.state.update(key, value); }
}

module.exports = { VscodeWorkbench };
