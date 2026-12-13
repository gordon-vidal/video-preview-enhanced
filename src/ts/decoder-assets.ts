import * as fs from 'node:fs';
import * as path from 'node:path';

/** The WebAssembly decoder build's folder under media/. */
export const LIBAV_DIR = 'libav-vpe';
export const LIBAV_VARIANT = 'vpe';
export type LibavVariant = typeof LIBAV_VARIANT;
const LOADER = /^libav-[\d.]+-vpe\.js$/;

/** Under media/: the worker the page starts and the siblings media/engine.js and media/xray.js derive from its URL. */
export const DECODER_WORKER = 'decoder-worker.js';
export const THUMBS_WORKER = 'thumbs-worker.js';
export const XRAY_WORKER = 'xray-worker.js';
export const DECODER_WORKERS: readonly string[] = [DECODER_WORKER, THUMBS_WORKER, XRAY_WORKER];
/** Under media/libav-vpe/: the LGPL notice, full licence and build definition that go wherever the decoder goes. */
export const DECODER_NOTICES: readonly string[] = ['LICENSE-NOTE.md', 'LICENSE-full.txt', 'vpe-fragments.json'];

/** The page-facing decoder fields of the engine config; every shell resolves them with its own URL scheme. */
export interface DecoderUrls {
  readonly workerUrl: string;
  readonly xrayWorkerUrl: string;
  readonly libavBase: string;
  readonly loader: string;
  readonly variant: LibavVariant;
}

export interface DecoderUrlInput {
  /** The URL of a file under media/. */
  readonly media: (file: string) => string;
  /** The URL of media/libav-vpe. */
  readonly base: string;
  readonly loader: string;
}

export function findLoader(names: readonly string[]): string | undefined {
  return names.find((n) => LOADER.test(n));
}

export function loaderIn(libavDir: string): string | undefined {
  return findLoader(fs.readdirSync(libavDir));
}

/** What the loader imports, beside it: its Emscripten glue and its WebAssembly. Works on a file name or a URL. */
export function companionsOf(loader: string): readonly [string, string] {
  const stem = loader.replace(/\.js$/, '');
  return [`${stem}.wasm.js`, `${stem}.wasm.wasm`];
}

/** The decoder's files the page loads, relative to media/: the workers, the loader and its companions. */
export function decoderFiles(loader: string): string[] {
  return [...DECODER_WORKERS, ...[loader, ...companionsOf(loader)].map((f) => path.posix.join(LIBAV_DIR, f))];
}

export function decoderNoticeFiles(): string[] {
  return DECODER_NOTICES.map((f) => path.posix.join(LIBAV_DIR, f));
}

export function decoderUrls({ media, base, loader }: DecoderUrlInput): DecoderUrls {
  return {
    workerUrl: media(DECODER_WORKER),
    xrayWorkerUrl: media(XRAY_WORKER),
    libavBase: base,
    loader: `${base}/${loader}`,
    variant: LIBAV_VARIANT,
  };
}

/** What the page's head fetches before any script runs (src/page-assets.js earlyFetchScript), in this order. */
export function earlyFetchUrls(urls: Pick<DecoderUrls, 'workerUrl' | 'loader'>): string[] {
  return [urls.workerUrl, urls.loader, ...companionsOf(urls.loader)];
}
