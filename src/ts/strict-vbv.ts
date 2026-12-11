export const STRICT_VBV_KBPS = 450;
const VBV_TARGET_SHARE = 0.85;

// Quality modes ignore -maxrate; OpenH264 enforces it only by skipping frames, which frame-exact stepping forbids.
export function strictVbvArgs(enc: string, maxKbps: number | null | undefined, g: string): string[] | null {
  if (maxKbps == null || !(maxKbps > 0) || Math.round(maxKbps) > STRICT_VBV_KBPS) return null;
  const capKbps = Math.round(maxKbps);
  const cap = `${capKbps}k`;
  const target = `${Math.round(capKbps * VBV_TARGET_SHARE)}k`;
  const tail = ['-bf', '0', '-g', g, '-profile:v', 'high'];
  const rate = ['-b:v', target, '-maxrate', cap, '-bufsize', `${Math.max(1, capKbps)}k`];
  switch (enc) {
    case 'h264_vaapi':
      return ['-c:v', 'h264_vaapi', '-rc_mode', 'VBR', ...rate, ...tail];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-look_ahead', '0', '-async_depth', '1', ...rate, ...tail];
    case 'h264_mf':
      return ['-c:v', 'h264_mf', '-hw_encoding', '1', '-rate_control', 'pc_vbr', ...rate, ...tail];
    case 'h264_videotoolbox':
      return ['-c:v', 'h264_videotoolbox', '-realtime', 'true', ...rate, ...tail];
    case 'libopenh264':
      return [
        ...['-c:v', 'libopenh264', '-rc_mode', 'bitrate', '-b:v', target, '-maxrate', cap],
        ...['-allow_skip_frames', '0', '-threads', '4', '-slices', '4', '-g', g, '-profile:v', 'high'],
      ];
    default:
      return null;
  }
}
