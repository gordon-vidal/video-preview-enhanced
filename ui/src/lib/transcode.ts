export type { TranscodeControls, TranscodeStatus } from '../../../media/session/HostPorts';

export const TRANSCODE_RESOLUTIONS = [0, 2160, 1440, 1080, 720, 480, 360, 240, 144] as const;
export const TRANSCODE_SLIDER_MIN = 1;
export const TRANSCODE_SLIDER_MAX = 60;
