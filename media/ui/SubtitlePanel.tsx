// The Subtitles popover (the CC button) and the ⚙ › Subtitles page: the tracks, loading a file, and the look and
// delay. A pure view of media/session/subtitles/SubtitleSession.ts's state; the actions go back to the session.
import { render } from 'preact';
import type { SubtitleBackground } from '../session/subtitles/SubtitleSettings';
import type { SubtitleViewModel } from '../session/subtitles/SubtitleSession';
import { PanelBackHead, PanelRow, PanelSep, RadioGroup, SegmentedRow, StepperRow } from './PanelPrimitives';

export interface SubtitlePanelProps {
  /** popover: above the CC button, no title row; page: a ⚙ sub-page with its back row. */
  mode: 'popover' | 'page';
  view: SubtitleViewModel;
  onBack: () => void;
  onSelect: (key: string | null) => void;
  onLoad: () => void;
  onSize: (steps: number) => void;
  onSizeReset: () => void;
  onBackground: (background: SubtitleBackground) => void;
  onDelay: (steps: number) => void;
  onDelayReset: () => void;
}

const OFF = 'off';
const BACKGROUNDS: ReadonlyArray<readonly [SubtitleBackground, string]> = [['outline', 'Outline'], ['box', 'Box']];

export function SubtitlePanel(p: SubtitlePanelProps) {
  const v = p.view;
  const head = p.mode === 'page' ? <PanelBackHead title="Subtitles" onBack={p.onBack} /> : null;
  if (p.mode === 'page' && !v.tracks.length) {
    return (
      <>
        {head}
        <div class="ptext">This file has no subtitle tracks, and there is no .srt, .vtt or .ass file with the same name next to it.</div>
        <PanelRow cls="primary vpe-btn vpe-btn-main" label="Load subtitle file…" onClick={p.onLoad} />
      </>
    );
  }
  const items = [
    { key: OFF, label: 'Off', checked: v.selectedKey === null },
    ...v.tracks.map((t) => ({ key: t.key, label: t.main, detail: t.detail, checked: t.key === v.selectedKey })),
  ];
  const delay = `${v.delayMs > 0 ? '+' : ''}${v.delayMs} ms`;
  return (
    <>
      {head}
      <RadioGroup name="Subtitles" items={items} onPick={(k) => p.onSelect(k === OFF ? null : k)} />
      <PanelRow cls="row" label="Load subtitle file…" onClick={p.onLoad} />
      <PanelSep />
      <StepperRow
        name="Size"
        value={`${v.sizePct}%`}
        onMinus={() => p.onSize(-1)}
        onPlus={() => p.onSize(1)}
        onReset={p.onSizeReset}
        disabled={v.isBitmap}
      />
      <SegmentedRow
        label="Background"
        options={BACKGROUNDS}
        current={v.background}
        onPick={(b) => p.onBackground(b === 'box' ? 'box' : 'outline')}
        disabled={v.isBitmap}
      />
      {v.isBitmap ? <div class="pnote">{'Size & background are not available for picture subtitles.'}</div> : null}
      <StepperRow
        name="Delay"
        hint="this video"
        value={delay}
        onMinus={() => p.onDelay(-1)}
        onPlus={() => p.onDelay(1)}
        onReset={p.onDelayReset}
      />
    </>
  );
}

export function renderSubtitlePanel(container: Element, props: SubtitlePanelProps): void {
  render(<SubtitlePanel {...props} />, container);
}
