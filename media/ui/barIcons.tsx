import type { ComponentChildren } from 'preact';

interface SvgProps {
  readonly cls?: string;
  readonly size?: number;
  readonly sw?: string;
  readonly children: ComponentChildren;
}

export function Svg({ cls, size = 18, sw = '1.6', children }: SvgProps) {
  return (
    <svg class={cls} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width={sw}
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

const Frame = () => <rect x="2.5" y="4.5" width="19" height="15" rx="1.5" />;

export const PrevIcon = () => <Svg><path d="M5 4.8v14.4M19 4.8v14.4L8.8 12Z" /></Svg>;
export const NextIcon = () => <Svg><path d="M19 4.8v14.4M5 4.8v14.4L15.2 12Z" /></Svg>;
export const PlayIcon = () => <Svg cls="i-play"><path d="M7 4.8v14.4L19 12Z" /></Svg>;
export const PauseIcon = () => (
  <Svg cls="i-pause">
    <rect x="5.5" y="4.8" width="4.2" height="14.4" rx="1.2" />
    <rect x="14.3" y="4.8" width="4.2" height="14.4" rx="1.2" />
  </Svg>
);
export const SoundIcon = () => <Svg cls="i-sound"><path d="M3.5 9.5H7l5-4v13l-5-4H3.5ZM15.5 9a4.2 4.2 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11" /></Svg>;
export const MutedIcon = () => <Svg cls="i-muted"><path d="M3.5 9.5H7l5-4v13l-5-4H3.5ZM15.5 9.5l5 5m0-5-5 5" /></Svg>;
export const CcIcon = () => (
  <Svg>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="M10.5 10h-2a1.5 1.5 0 0 0-1.5 1.5v1A1.5 1.5 0 0 0 8.5 14h2m6.5-4h-2a1.5 1.5 0 0 0-1.5 1.5v1A1.5 1.5 0 0 0 15 14h2" />
  </Svg>
);
export const CompareIcon = ({ size }: { size?: number }) => <Svg size={size}><Frame /><path d="M12 4.5v15" /></Svg>;
export const AboutIcon = () => <Svg><circle cx="12" cy="12" r="9" /><path d="M12 11v6m0-9.5v.01" /></Svg>;
export const SettingsIcon = () => (
  <Svg>
    <circle cx="12" cy="12" r="3" />
    <path
      d="M10 3h4l.7 2.6 2.1 1.2 2.6-.7 2 3.5-1.9 1.9v2.4l1.9 1.9-2 3.5-2.6-.7-2.1 1.2L14 22h-4l-.7-2.2-2.1-1.2-2.6.7-2-3.5 1.9-1.9v-2.4L2.6 9.6l2-3.5 2.6.7 2.1-1.2Z"
      transform="translate(0 -.5)"
    />
  </Svg>
);
export const FullscreenIcon = () => <Svg><path d="M4 9V4h5m11 5V4h-5M4 15v5h5m11-5v5h-5" /></Svg>;
export const PictureIcons = () => (
  <>
    <Svg cls="i-fit"><Frame /><rect x="8" y="8" width="8" height="8" rx="1" /></Svg>
    <Svg cls="i-fill"><rect x="2.5" y="4.5" width="19" height="15" rx="1.5" fill="currentColor" fill-opacity="0.3" /></Svg>
    <Svg cls="i-stretch"><Frame /><path d="M7 12h10m-7.8-2.2L7 12l2.2 2.2m5.6-4.4L17 12l-2.2 2.2" /></Svg>
    <Svg cls="i-actual"><Frame /><path d="M9 9h6v6H9Zm3 0v6m-3-3h6" /></Svg>
  </>
);
export const ResetSpeedIcon = () => (
  <Svg size={9} sw="3"><path d="M4 12a8 8 0 1 0 2.5-5.8" /><path d="M4 3.5V9h5.5" /></Svg>
);
export const ChevronIcon = ({ d }: { d: string }) => <Svg size={14}><path d={d} /></Svg>;

export const SpotlightIcon = () => (
  <Svg>
    <rect x="3" y="4" width="18" height="10" rx="1.4" />
    <rect x="3" y="16" width="5" height="4" rx="0.8" />
    <rect x="9.5" y="16" width="5" height="4" rx="0.8" />
    <rect x="16" y="16" width="5" height="4" rx="0.8" />
  </Svg>
);
export const GridIcon = () => (
  <Svg>
    <rect x="3.5" y="4" width="7.5" height="7" rx="1.2" />
    <rect x="13" y="4" width="7.5" height="7" rx="1.2" />
    <rect x="3.5" y="13" width="7.5" height="7" rx="1.2" />
    <rect x="13" y="13" width="7.5" height="7" rx="1.2" />
  </Svg>
);
export const SplitIcon = () => <Svg><rect x="4" y="5" width="16" height="14" rx="1.6" /><path d="M12 3v18" /></Svg>;
export const SwapIcon = () => <Svg><path d="M7 7h12l-3-3M17 17H5l3 3" /></Svg>;
export const SyncIcon = () => (
  <Svg>
    <rect x="4" y="6" width="11.5" height="4.2" rx="1.1" />
    <rect x="8.5" y="13.8" width="11.5" height="4.2" rx="1.1" />
    <path d="M12 3.5v17" stroke-dasharray="1.8 2.2" />
  </Svg>
);
export const ComparePanelIcon = () => (
  <Svg>
    <path d="M9.5 6.5h10M9.5 12h10M9.5 17.5h10" />
    <circle cx="5.2" cy="6.5" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="5.2" cy="12" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="5.2" cy="17.5" r="0.9" fill="currentColor" stroke="none" />
  </Svg>
);
