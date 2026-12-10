export type OpenTarget = 'active' | 'side' | 'window';

export interface FileUri {
  readonly scheme: string;
  readonly path: string;
  toString(): string;
}

export interface EditorColumns {
  readonly Active: number;
  readonly Beside: number;
}

export interface VideoPickerOptions {
  readonly canSelectFiles: boolean;
  readonly canSelectFolders: boolean;
  readonly canSelectMany: boolean;
  readonly openLabel: string;
  readonly filters: Record<string, string[]>;
}

export type PlayerViewType = 'videoPreviewEnhanced.player' | 'videoPreviewEnhanced.playerOptional';

const optionalExtensions = ['mp4', 'webm'];
const videoExtensions = [
  'avi',
  'mkv',
  'mov',
  'wmv',
  'flv',
  'mpg',
  'mpeg',
  'm2ts',
  'mts',
  '3gp',
  'ogv',
  'm4v',
  'vob',
  'divx',
  'asf',
  'mxf',
  'y4m',
  ...optionalExtensions,
];
export const VIDEO_EXT = new RegExp('\\.(' + videoExtensions.join('|') + ')$', 'i');
const optionalVideo = new RegExp('\\.(' + optionalExtensions.join('|') + ')$', 'i');
export const MOVE_TO_NEW_WINDOW = 'workbench.action.moveEditorToNewWindow';

export function videoPickerOptions(): VideoPickerOptions {
  return {
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    openLabel: 'Open Video File',
    filters: { 'Video Files': [...videoExtensions], 'All Files': ['*'] },
  };
}

export function isLocalFile(uri: unknown): uri is FileUri {
  return (
    !!uri &&
    typeof uri === 'object' &&
    'scheme' in uri &&
    uri.scheme === 'file' &&
    'path' in uri &&
    typeof uri.path === 'string' &&
    uri.path.length > 0
  );
}

export function videoColumn(where: OpenTarget, columns: EditorColumns): number {
  return where === 'side' ? columns.Beside : columns.Active;
}

export function localVideoTarget(where: OpenTarget, clicked: unknown, active: unknown): unknown {
  if (where === 'active') return undefined;
  if (clicked !== undefined) return clicked;
  return isLocalFile(active) && VIDEO_EXT.test(active.path) ? active : undefined;
}

export function playerViewType(uri: FileUri): PlayerViewType {
  return optionalVideo.test(uri.path) ? 'videoPreviewEnhanced.playerOptional' : 'videoPreviewEnhanced.player';
}
