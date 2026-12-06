import type { ComponentChildren } from 'preact';

const ICON_BODIES = {
  back: { body: '<path d="M15 6l-6 6 6 6"></path>', size: 16, sw: 1.8 },
  chev: { body: '<path d="M9 6l6 6-6 6"></path>', size: 16, sw: 1.8 },
  plus: { body: '<path d="M12 5v14M5 12h14"/>', size: 18, sw: 1.6 },
  swap: { body: '<path d="M7 7h12l-3-3M17 17H5l3 3"/>', size: 18, sw: 1.6 },
  leave: { body: '<path d="M10 17l-5-5 5-5M5 12h11a4 4 0 0 1 4 4v3"/>', size: 18, sw: 1.6 },
  close: { body: '<path d="M6 6l12 12M18 6L6 18"/>', size: 12, sw: 2.1 },
  dismiss: { body: '<path d="M6 6l12 12M18 6L6 18"></path>', size: 16, sw: 2 },
  speed: { body: '<circle cx="12" cy="13" r="8"></circle><path d="M12 13l4-4M12 3v2"></path>', size: 18, sw: 1.6 },
  loop: { body: '<path d="M17 2l3 3-3 3M3 11V9a4 4 0 0 1 4-4h13M7 22l-3-3 3-3M21 13v2a4 4 0 0 1-4 4H4"></path>', size: 18, sw: 1.6 },
  subs: {
    body: '<rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="M10.5 10h-2A1.5 1.5 0 0 0 7 11.5v1A1.5 1.5 0 0 0 8.5 14h2M17 10h-2a1.5 1.5 0 0 0-1.5 1.5v1A1.5 1.5 0 0 0 15 14h2"></path>',
    size: 18, sw: 1.6,
  },
  audio: { body: '<path d="M4 9h4l5-4v14l-5-4H4z"></path><path d="M16.5 8.5a5 5 0 0 1 0 7"></path>', size: 18, sw: 1.6 },
  camera: {
    body: '<rect x="3" y="7" width="18" height="13" rx="2"></rect><circle cx="12" cy="13.5" r="3.5"></circle><path d="M8 7l1.5-3h5L16 7"></path>',
    size: 18, sw: 1.6,
  },
  keys: {
    body: '<rect x="2.5" y="6" width="19" height="12" rx="2"></rect><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"></path>',
    size: 18, sw: 1.6,
  },
  gear: {
    body: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"></path><circle cx="16" cy="6" r="2"></circle><circle cx="10" cy="12" r="2"></circle><circle cx="18" cy="18" r="2"></circle>',
    size: 18, sw: 1.6,
  },
  external: { body: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"></path>', size: 16, sw: 1.8 },
  globe: { body: '<circle cx="12" cy="12" r="9"></circle><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"></path>', size: 18, sw: 1.6 },
  inspect: { body: '<circle cx="11" cy="11" r="6.5"></circle><path d="M16 16l4.5 4.5M11 8v6M8 11h6"></path>', size: 18, sw: 1.6 },
  picture: { body: '<rect x="3" y="5" width="18" height="14" rx="1.5"></rect><rect x="8" y="9" width="8" height="6" rx="0.8"></rect>', size: 18, sw: 1.6 },
  quality: {
    body: '<rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="M7 15v-3M11 15V9M15 15v-5M19 15V8" stroke-width="1.4"></path>',
    size: 18, sw: 1.6,
  },
} as const;

export type IconName = keyof typeof ICON_BODIES;

export function Icon({ name }: { name: IconName }) {
  const i = ICON_BODIES[name];
  return (
    <svg
      width={i.size}
      height={i.size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width={i.sw}
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: i.body }}
    />
  );
}

export function PanelHeading({ children }: { children: ComponentChildren }) {
  return (
    <div class="phead" aria-hidden="true">
      {children}
    </div>
  );
}

export function PanelSep() {
  return <div class="sep" />;
}

export interface PanelRowProps {
  cls?: string;
  label?: ComponentChildren | null;
  onClick: () => void;
  icon?: IconName;
  lead?: ComponentChildren;
  value?: ComponentChildren;
  kbd?: string;
  chev?: boolean;
  ariaLabel?: string;
  attrs?: Record<string, string>;
  disabled?: boolean;
  children?: ComponentChildren;
}

export function PanelRow(p: PanelRowProps) {
  const extra: Record<string, string> = { ...(p.attrs || {}) };
  if (p.ariaLabel !== undefined) extra['aria-label'] = p.ariaLabel;
  if (p.kbd) extra['aria-keyshortcuts'] = p.kbd.replace('Ctrl', 'Control');
  const onClick = (e: MouseEvent) => {
    e.stopPropagation();
    p.onClick();
  };
  return (
    <button type="button" class={p.cls} data-nav={p.disabled ? undefined : "1"} disabled={p.disabled} {...extra} onClick={onClick}>
      {p.lead}
      {p.icon ? <Icon name={p.icon} /> : null}
      {p.label !== null && p.label !== undefined ? <span class="grow">{p.label}</span> : null}
      {p.value !== undefined ? <span class="val">{p.value}</span> : null}
      {p.kbd ? <kbd aria-hidden="true">{p.kbd}</kbd> : null}
      {p.chev ? <Icon name="chev" /> : null}
      {p.children}
    </button>
  );
}

export function PanelBackHead({ title, onBack }: { title: string; onBack: () => void }) {
  return <PanelRow cls="row head" label={title} onClick={onBack} icon="back" ariaLabel={`Back from ${title}`} />;
}

export interface SwitchRowProps {
  label: string;
  on: boolean;
  onToggle: () => void;
  icon?: IconName;
  kbd?: string;
}

export function SwitchRow({ label, on, onToggle, icon, kbd }: SwitchRowProps) {
  return (
    <PanelRow cls="row" label={label} onClick={onToggle} icon={icon} kbd={kbd} attrs={{ role: 'switch', 'aria-checked': String(on) }}>
      <span class={`switch${on ? ' on' : ''}`}>
        <span class="knob" />
      </span>
    </PanelRow>
  );
}

export interface SegmentedRowProps {
  label: string;
  options: ReadonlyArray<readonly [string, string]>;
  current: string;
  onPick: (value: string) => void;
  ariaLabel?: string;
  disabled?: boolean;
}

export function SegmentedRow({ label, options, current, onPick, ariaLabel, disabled }: SegmentedRowProps) {
  return (
    <div class="row static">
      <span class="grow">{label}</span>
      <div class="seg" role="group" aria-label={ariaLabel ?? label}>
        {options.map(([value, text]) => (
          <PanelRow
            key={value}
            cls="chip"
            label={text}
            disabled={disabled}
            onClick={() => onPick(value)}
            attrs={{ 'aria-pressed': String(current === value) }}
          />
        ))}
      </div>
    </div>
  );
}

export interface StepperRowProps {
  name: string;
  value: string;
  onMinus: () => void;
  onPlus: () => void;
  onReset?: () => void;
  hint?: string;
  disabled?: boolean;
  showName?: boolean;
  downLabel?: string;
  upLabel?: string;
  children?: ComponentChildren;
}

export function StepperRow(p: StepperRowProps) {
  return (
    <div class="jrow" role="group" aria-label={p.hint ? `${p.name}, ${p.hint}` : p.name}>
      {p.showName === false ? null : (
        <span class="grow" aria-hidden="true">
          {p.name}
          {p.hint ? <span class="val"> {p.hint}</span> : null}
        </span>
      )}
      <PanelRow cls="chip" label="−" onClick={p.onMinus} disabled={p.disabled} ariaLabel={p.downLabel ?? `${p.name} down`} />
      {p.onReset ? (
        <PanelRow cls="chip" label={p.value} onClick={p.onReset} disabled={p.disabled} ariaLabel={`${p.name} ${p.value}, reset`} />
      ) : (
        <span class={p.showName === false ? 'zval grow' : 'zval'}>{p.value}</span>
      )}
      <PanelRow cls="chip" label="+" onClick={p.onPlus} disabled={p.disabled} ariaLabel={p.upLabel ?? `${p.name} up`} />
      {p.children}
    </div>
  );
}

export interface RadioItem {
  key: string;
  label: string;
  detail?: string;
  checked: boolean;
}

export function RadioGroup({ name, items, onPick }: { name: string; items: readonly RadioItem[]; onPick: (key: string) => void }) {
  return (
    <div class="radios" role="radiogroup" aria-label={name}>
      {items.map((it) => (
        <PanelRow
          key={it.key}
          cls="row radio"
          label={it.label}
          value={it.detail || undefined}
          onClick={() => onPick(it.key)}
          attrs={{ role: 'radio', 'aria-checked': String(it.checked) }}
          lead={
            <span class="mark" aria-hidden="true">
              {it.checked ? '●' : ''}
            </span>
          }
        />
      ))}
    </div>
  );
}
