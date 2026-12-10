// The URL only comes from VS Code's input box (or its recent list): never from file contents or a webview message.
// Only http: and https:; the URL is never passed to a shell.

export const MAX_URL = 4096;
export const RECENT_KEY = 'videoPreviewEnhanced.recentUrls';
export const MAX_RECENT = 10;

export type UrlCheck =
  | { readonly url: string; readonly error?: undefined }
  | { readonly url?: undefined; readonly error: string };

/** The slice of a VS Code Memento the recent-URL list needs. */
export interface RecentStore {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** An error with an HTTP status (from httpError) or a Node error code. */
export interface NetError extends Error {
  status?: number;
  code?: string;
}

export class NeedsFfmpeg extends Error {
  readonly why: string;
  readonly needsFfmpeg = true;

  constructor(why: string) {
    super(`${why} needs native ffmpeg`);
    this.why = why;
  }
}

export class Protected extends Error {
  readonly why: string;
  readonly protected = true;

  constructor(name: string) {
    super(`This stream is protected (${name})`);
    this.why = `This stream is protected (${name})`;
  }
}

// No user:password@: it would be logged and shown.
export function checkUrl(text: unknown): UrlCheck {
  const s = String(text == null ? '' : text).trim();
  if (!s) return { error: 'Enter a URL that starts with https:// or http://' };
  if (s.length > MAX_URL) return { error: `The URL is longer than ${MAX_URL} characters` };
  if (/[\s\u0000-\u001f\u007f]/.test(s)) return { error: 'The URL contains spaces or control characters' };
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { error: 'Not a valid URL (it should look like https://example.com/video.mp4)' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    return { error: `Only http:// and https:// URLs can be opened (not ${u.protocol.replace(/:$/, '')}:)` };
  if (!u.hostname) return { error: 'The URL has no host name' };
  if (u.username || u.password)
    return { error: 'URLs with a user name or password (user:pass@host) are not supported' };
  u.hash = '';
  return { url: u.href };
}

// No query string: signed URLs carry tokens there.
export function redact(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}${u.search ? '?…' : ''}`;
  } catch {
    return '(bad URL)';
  }
}

export function displayName(url: string): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop();
    let name = last ? decodeURIComponent(last) : u.host;
    if (name.length > 60) name = `${name.slice(0, 57)}…`;
    return name || u.host;
  } catch {
    return 'video';
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

export function recentUrls(state: RecentStore | null | undefined): string[] {
  const list = state && state.get(RECENT_KEY);
  return Array.isArray(list)
    ? list.filter((x): x is string => typeof x === 'string' && !checkUrl(x).error).slice(0, MAX_RECENT)
    : [];
}

export function rememberUrl(state: RecentStore | null | undefined, url: string): PromiseLike<void> {
  if (!state) return Promise.resolve();
  const list = [url, ...recentUrls(state).filter((x) => x !== url)].slice(0, MAX_RECENT);
  return state.update(RECENT_KEY, list);
}

/** The error a cancelled request rejects with (name AbortError, like fetch). */
export function abortError(): NetError {
  const e: NetError = new Error('aborted');
  e.name = 'AbortError';
  e.code = 'ABORT_ERR';
  return e;
}

export function isAbort(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const x = e as { name?: unknown; code?: unknown };
  return x.name === 'AbortError' || x.code === 'ABORT_ERR';
}

export function closedError(): NetError {
  const e: NetError = new Error('the file was closed');
  e.code = 'CLOSED';
  return e;
}

export function httpError(status: number, url: string): NetError {
  const why =
    status === 404
      ? 'not found'
      : status === 410
        ? 'gone'
        : status === 401 || status === 403
          ? 'access denied: the link may have expired or need a login'
          : status === 416
            ? 'range not satisfiable'
            : status === 429
              ? 'too many requests'
              : status >= 500
                ? 'server error'
                : 'unexpected answer';
  const e: NetError = new Error(`${redact(url)}: ${why} (HTTP ${status})`);
  e.status = status;
  return e;
}

/** The HTTP status an error carries, 0 if none. */
export function statusOf(e: unknown): number {
  const s = e && typeof e === 'object' ? (e as { status?: unknown }).status : undefined;
  return typeof s === 'number' ? s : 0;
}
