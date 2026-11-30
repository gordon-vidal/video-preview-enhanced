import type { ComponentChildren } from 'preact';

const ICON_BODIES = {
  back: { body: '<path d="M15 6l-6 6 6 6"></path>', size: 16, sw: 1.8 },
  chev: { body: '<path d="M9 6l6 6-6 6"></path>', size: 16, sw: 1.8 },
  plus: { body: '<path d="M12 5v14M5 12h14"/>', size: 18, sw: 1.6 },
  swap: { body: '<path d="M7 7h12l-3-3M17 17H5l3 3"/>', size: 18, sw: 1.6 },
  leave: { body: '<path d="M10 17l-5-5 5-5M5 12h11a4 4 0 0 1 4 4v3"/>', size: 18, sw: 1.6 },
  close: { body: '<path d="M6 6l12 12M18 6L6 18"/>', size: 12, sw: 2.1 },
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
  cls: string;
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
}

export function StepperRow(p: StepperRowProps) {
  return (
    <div class="jrow" role="group" aria-label={p.hint ? `${p.name}, ${p.hint}` : p.name}>
      <span class="grow" aria-hidden="true">
        {p.name}
        {p.hint ? <span class="val"> {p.hint}</span> : null}
      </span>
      <PanelRow cls="chip" label="−" onClick={p.onMinus} disabled={p.disabled} ariaLabel={`${p.name} down`} />
      {p.onReset ? (
        <PanelRow cls="chip" label={p.value} onClick={p.onReset} disabled={p.disabled} ariaLabel={`${p.name} ${p.value}, reset`} />
      ) : (
        <span class="zval">{p.value}</span>
      )}
      <PanelRow cls="chip" label="+" onClick={p.onPlus} disabled={p.disabled} ariaLabel={`${p.name} up`} />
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
