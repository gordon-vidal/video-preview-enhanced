import * as vscode from 'vscode';
import { activateExtension, type Activation } from './activation/compose';
import { readLoadTimeEnv } from './activation/debug-switches';
import { nodeLazyModules } from './activation/lazy-modules';

// Read once at module load, like the extension host does: a later change to process.env needs a reload.
const env = readLoadTimeEnv(process.env, Date.now());
let current: Activation | null = null;

export function activate(context: vscode.ExtensionContext): void {
  current = activateExtension({ vscode, context, modules: nodeLazyModules(), env });
}

export async function deactivate(): Promise<void> {
  const ending = current;
  current = null;
  await ending?.deactivate();
}
