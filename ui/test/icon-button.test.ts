import { createRawSnippet } from 'svelte';
import { describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import IconButton from '../src/primitives/IconButton.svelte';
import IconButtonHarness from './fixtures/IconButtonHarness.svelte';

const glyph = createRawSnippet(() => ({
  render: () => '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"></circle></svg>',
}));

const style = (el: Element): CSSStyleDeclaration => getComputedStyle(el);

describe('IconButton', () => {
  it('renders exactly 30px tall with a 16px icon', async () => {
    const screen = await render(IconButtonHarness, {});
    const button = screen.getByRole('button', { name: 'Play' }).element();
    expect(button.getBoundingClientRect().height).toBe(30);
    const icon = button.querySelector('svg');
    expect(icon?.getBoundingClientRect().width).toBe(16);
    expect(icon?.getBoundingClientRect().height).toBe(16);
  });

  it('has no pressed state and no dot unless asked', async () => {
    const screen = await render(IconButtonHarness, {});
    const button = screen.getByRole('button', { name: 'Play' }).element();
    expect(button.hasAttribute('aria-pressed')).toBe(false);
    expect(button.querySelector('[data-dot]')).toBeNull();
    expect(style(button).backgroundColor).toBe('rgba(0, 0, 0, 0)');
  });

  it('shows the pressed state as a monochrome hover fill and divider border', async () => {
    const screen = await render(IconButtonHarness, { pressed: true });
    const button = screen.getByRole('button', { name: 'Play', pressed: true }).element();
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(style(button).backgroundColor).toBe(style(screen.getByTestId('probe-hover').element()).backgroundColor);
    expect(style(button).borderTopColor).toBe(style(screen.getByTestId('probe-divider').element()).borderTopColor);
  });

  it('reports pressed=false as aria-pressed="false"', async () => {
    const screen = await render(IconButtonHarness, { pressed: false });
    await expect.element(screen.getByRole('button', { name: 'Play', pressed: false })).toBeInTheDocument();
  });

  it('marks a mode with a 7px focus-coloured dot', async () => {
    const screen = await render(IconButtonHarness, { dot: true });
    const dot = screen.getByRole('button', { name: 'Play' }).element().querySelector('[data-dot]');
    expect(dot).not.toBeNull();
    const rect = dot!.getBoundingClientRect();
    expect([rect.width, rect.height]).toEqual([7, 7]);
    expect(style(dot!).backgroundColor).toBe(style(screen.getByTestId('probe-focus').element()).backgroundColor);
  });

  it('shows a 1px focus ring on keyboard focus', async () => {
    const screen = await render(IconButtonHarness, {});
    const button = screen.getByRole('button', { name: 'Play' }).element();
    await userEvent.tab();
    expect(document.activeElement).toBe(button);
    expect(style(button).outlineStyle).toBe('solid');
    expect(style(button).outlineWidth).toBe('1px');
    expect(style(button).outlineColor).toBe(style(screen.getByTestId('probe-focus').element()).backgroundColor);
  });

  it.each([
    ['md', 30, 16],
    ['sm', 24, 16],
    ['xs', 20, 12],
  ] as const)('sizes %s at %ipx with a %ipx icon, whatever class it is given', async (size, px, icon) => {
    const screen = await render(IconButton, { label: 'Spotlight', size, class: 'rounded-full', children: glyph });
    const button = screen.getByRole('button', { name: 'Spotlight' }).element();
    expect(button.getBoundingClientRect().height).toBe(px);
    expect(button.getBoundingClientRect().width).toBeGreaterThanOrEqual(px);
    expect(button.querySelector('svg')?.getBoundingClientRect().width).toBe(icon);
  });
});
