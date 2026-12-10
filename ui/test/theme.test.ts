import { describe, expect, it } from 'vitest';
import themeCss from '../src/styles/theme.css?raw';
import { render } from 'vitest-browser-svelte';
import ThemeProbe from './fixtures/ThemeProbe.svelte';

const themes = [
  { theme: 'vpe-theme-vscode-dark', fg: 'rgb(204, 204, 204)', border: 'rgb(69, 69, 69)', focus: 'rgb(0, 120, 212)' },
  { theme: 'vpe-theme-vscode-light', fg: 'rgb(59, 59, 59)', border: 'rgb(206, 206, 206)', focus: 'rgb(0, 95, 184)' },
  { theme: 'vpe-theme-vscode-hc', fg: 'rgb(255, 255, 255)', border: 'rgb(111, 195, 223)', focus: 'rgb(243, 133, 24)' },
  { theme: 'vpe-theme-web-dark', fg: 'rgb(230, 230, 230)', border: 'rgb(52, 52, 58)', focus: 'rgb(124, 183, 255)' },
  { theme: 'vpe-theme-web-light', fg: 'rgb(31, 31, 35)', border: 'rgb(216, 216, 222)', focus: 'rgb(11, 98, 214)' },
] as const;

describe('theme tokens', () => {
  it.each(themes)('$theme drives the utilities and the card through --vpe-*', async ({ theme, fg, border, focus }) => {
    const screen = await render(ThemeProbe, { theme });
    const card = getComputedStyle(screen.getByTestId('card').element());
    expect(card.color).toBe(fg);
    expect(card.borderTopColor).toBe(border);
    expect(getComputedStyle(screen.getByTestId('focus').element()).backgroundColor).toBe(focus);
  });

  it.each([
    ['vpe-theme-vscode-dark', 'vpe-theme-vscode-light'],
    ['vpe-theme-web-dark', 'vpe-theme-web-light'],
  ])('%s and %s give the card different backgrounds', async (dark, light) => {
    const background = async (theme: string): Promise<string> => {
      const screen = await render(ThemeProbe, { theme });
      const value = getComputedStyle(screen.getByTestId('card').element()).backgroundColor;
      await screen.unmount();
      return value;
    };
    expect(await background(dark)).not.toBe(await background(light));
  });

  it('switches a mounted subtree when its theme class changes', async () => {
    const screen = await render(ThemeProbe, { theme: 'vpe-theme-vscode-dark' });
    const card = screen.getByTestId('card').element();
    expect(getComputedStyle(card).color).toBe('rgb(204, 204, 204)');
    await screen.rerender({ theme: 'vpe-theme-web-light' });
    expect(getComputedStyle(card).color).toBe('rgb(31, 31, 35)');
  });
});

describe('z-index tokens', () => {
  const layers = [
    'stage-layer',
    'divider',
    'tile-chrome',
    'drop-target',
    'lifecycle',
    'rail-tab',
    'panel',
    'inspect',
    'seek-preview',
    'messages',
    'modal',
    'rail-scrim',
    'rail',
    'context-menu',
    'reflow-ghost',
    'reflow-target',
    'palette',
    'drag-ghost',
  ];
  const zOf = (layer: string): number =>
    Number(getComputedStyle(document.documentElement).getPropertyValue(`--vpe-z-${layer}`));

  it('defines every layer once, bottom to top', () => {
    const values = layers.map(zOf);
    expect(values.every(Number.isInteger)).toBe(true);
    expect(values).toEqual([...values].sort((a, b) => a - b));
    expect(new Set(values).size).toBe(values.length);
  });

  it('keeps the theme and the utilities in step with the tokens', () => {
    const declared = [...themeCss.matchAll(/^\s*--vpe-z-([a-z-]+):/gm)].map((m) => m[1]);
    expect(declared).toEqual(layers);
    for (const layer of layers) {
      expect(themeCss).toContain(`--z-index-${layer}: var(--vpe-z-${layer});`);
    }
  });
});
