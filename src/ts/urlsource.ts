// Open Video URL: the public surface the extension, unified sources and tests load; the parts live in sources/url/.

export {
  checkUrl,
  displayName,
  isAbort,
  MAX_RECENT,
  NeedsFfmpeg,
  Protected,
  RECENT_KEY,
  recentUrls,
  redact,
  rememberUrl,
} from './sources/url/url-check';
export type { NetError, RecentStore, UrlCheck } from './sources/url/url-check';
export { describeError, fetchRange, nodeHttpClient, onAbort, open } from './sources/url/http';
export type { Fetched, HttpClient, NetOptions, Opened } from './sources/url/http';
export { dashLive, HEAD_BYTES, HttpFile, inspect, kindOf, MAX_WHOLE } from './sources/url/inspect';
export type { MediaInfo, UrlInfo, UrlKind } from './sources/url/inspect';
export { chooseVariant, parseM3u8, pickVariant } from './sources/url/m3u8';
export type {
  HlsKey,
  HlsRendition,
  HlsSegment,
  HlsVariant,
  MasterPlaylist,
  MediaPlaylist,
  Playlist,
  VariantChoice,
} from './sources/url/m3u8';
export { hlsLive, hlsOpen } from './sources/url/hls-plan';
export type { HlsPlan, PlanChoice, PlaylistSource } from './sources/url/hls-plan';
export { HlsFile } from './sources/url/hls-file';
export { hlsSubtitles, joinVtt, streamStart } from './sources/url/hls-vtt';
export type { HlsSubtitle } from './sources/url/hls-vtt';
export { LinkRateMemory, noteRate, rateFor } from './sources/url/rate-memory';
