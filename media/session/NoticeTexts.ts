export interface NoticeButton {
  readonly label: string;
  /** The host action it posts, unless `run` is set. */
  readonly id?: string;
  readonly title?: string;
  /** The banner closes after the action. */
  readonly close?: boolean;
  readonly run?: () => void;
}

export interface NoticeContent {
  readonly text: string;
  readonly action?: NoticeButton | null;
  readonly settings?: NoticeButton | null;
  readonly hide?: NoticeButton | null;
}

export type SlowVariant = 'every' | 'skip' | 'autoEvery' | 'fast' | 'setupFfmpeg';

export interface SlowNoticeContent extends NoticeContent {
  /** The When slow setting its action saves (every / skip only). */
  readonly whenSlow?: 'every' | 'skip';
}

export function slowNotice(variant: SlowVariant, offerSetup = false, downloadMB = 80): SlowNoticeContent {
  const setup: NoticeButton = {
    label: 'Set up ffmpeg',
    id: 'setupFfmpeg',
    close: true,
    title: `Download optional ffmpeg for use with all videos (about ${downloadMB || 80} MB)`,
  };
  const controls = {
    settings: { label: 'Settings', id: variant === 'fast' ? 'fastPreviewSettings' : 'whenSlowSettings' },
    hide: { label: "Don't show again", id: 'hideSlowPlaybackNotice', close: true },
  };
  switch (variant) {
    case 'every':
      return {
        ...controls,
        whenSlow: 'skip',
        text: 'Playing slower than normal so every frame is shown. You can skip frames to keep real-time speed instead.',
        action: {
          label: 'Skip frames (all videos)',
          close: true,
          title: 'Skip frames to keep real-time speed; saved as your default in Settings',
        },
      };
    case 'skip':
      return {
        ...controls,
        whenSlow: 'every',
        text: 'Skipping frames to keep real-time speed with audio. You can show every frame instead, at slower playback.',
        action: {
          label: 'Show every frame (all videos)',
          close: true,
          title: 'Slow playback to show every frame; saved as your default in Settings',
        },
      };
    case 'autoEvery':
      return {
        ...controls,
        text:
          "Skipping frames couldn't keep up, so playback is slower to show every frame." +
          (offerSetup ? ' Optional ffmpeg can use your GPU for smoother playback.' : ''),
        action: offerSetup ? setup : null,
      };
    case 'fast':
      return {
        ...controls,
        text: 'Fast preview helps playback keep up. The picture may look rougher while playing. Paused and stepped frames stay exact.',
      };
    case 'setupFfmpeg':
      return { ...controls, text: 'Optional ffmpeg can use your GPU to play this video more smoothly.', action: setup };
  }
}

export interface PictureFacts {
  readonly width?: number;
  readonly height?: number;
  readonly sourceWidth?: number;
  readonly sourceHeight?: number;
  readonly pixFmt?: string;
  readonly depth?: number;
}

const size = (width: number | undefined, height: number | undefined): string =>
  width && height && width > 0 && height > 0 ? `${width}×${height}` : '';

/** `stream`: the Live transcode's facts, whose picture is `display`; otherwise the decoder's own reduced `video`. */
export function reducedResNotice(
  video: PictureFacts | null,
  stream: PictureFacts | null,
  display: PictureFacts | null,
): NoticeContent {
  const picture = (stream ? display : video) || {};
  const source = stream || video || {};
  const playbackSize = size(picture.width, picture.height);
  const originalSize = size(source.sourceWidth, source.sourceHeight);
  let text: string;
  if (stream) {
    const playback = playbackSize ? ` (${playbackSize})` : '';
    const original = originalSize ? ` ${originalSize}` : '';
    text = `Playing a Live transcode${playback} for smooth playback. 100% zoom shows the transcoded picture instead of the original${original} file.`;
  } else {
    const format = video?.pixFmt || '';
    const sourceDepth = Number(
      /(?:p|gray|gbrp|xyz)(9|10|12|14|16)(?:le|be)$/.exec(format)?.[1] ||
        /^(?:p[024]|y2|[xy]4)(10|12|16)(?:le|be)?$/.exec(format)?.[1],
    );
    const depth = ` (${video?.depth || 8}-bit)`;
    const playback = playbackSize ? `at ${playbackSize}${depth}` : `a reduced picture${depth}`;
    const original = originalSize ? ` ${originalSize}` : '';
    const originalDepth = sourceDepth > 8 ? ` (${sourceDepth}-bit)` : '';
    text = `Playing ${playback} for smooth playback. Pixel readings and saved frames use this reduced picture instead of the original${original}${originalDepth} file.`;
  }
  return {
    text,
    action: {
      label: 'Use full resolution (this tab)',
      id: 'fullRes',
      title: 'Reload this tab at full resolution (playback may be slower)',
    },
    settings: { label: 'Settings', id: stream ? 'transcodeSettings' : 'nativeResolutionSettings' },
    hide: { label: "Don't show again", id: 'hideReducedResNotice', close: true },
  };
}

/** An exact A-B clip needs the file's own picture times: Live transcode and some native ffmpeg lack them. */
export function clipRefusalNotice(transcoded: boolean): NoticeContent {
  return {
    text: transcoded
      ? 'Live transcode re-times the picture, so A and B cannot be used for an exact clip. ' +
        'Switch to the original video and set A and B again.'
      : "This ffmpeg cannot report the picture's own times, so A and B cannot be used for an exact clip. " +
        'Switch to the built-in decoder and set A and B again.',
    action: { label: transcoded ? 'Use original video' : 'Switch to built-in decoder', id: 'fullRes', close: true },
  };
}
