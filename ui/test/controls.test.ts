import { describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import SegmentedControl from '../src/primitives/SegmentedControl.svelte';
import Slider from '../src/primitives/Slider.svelte';
import Switch from '../src/primitives/Switch.svelte';

const options = [
  { value: 'fit', label: 'Fit' },
  { value: 'fill', label: 'Fill' },
  { value: 'actual', label: '1:1' },
] as const;

describe('SegmentedControl', () => {
  it('selects one segment on click and keeps it when pressed again', async () => {
    const onChange = vi.fn();
    const screen = await render(SegmentedControl, { value: 'fit', options, label: 'Zoom', onChange });
    await expect.element(screen.getByRole('group', { name: 'Zoom' })).toBeInTheDocument();
    const fill = screen.getByRole('radio', { name: 'Fill' });
    await fill.click();
    expect(onChange).toHaveBeenLastCalledWith('fill');
    await expect.element(fill).toHaveAttribute('aria-checked', 'true');
    await expect.element(screen.getByRole('radio', { name: 'Fit' })).toHaveAttribute('aria-checked', 'false');
    await fill.click();
    expect(onChange).toHaveBeenCalledTimes(1);
    await expect.element(fill).toHaveAttribute('aria-checked', 'true');
  });

  it('moves with the arrow keys and selects with Space', async () => {
    const onChange = vi.fn();
    const screen = await render(SegmentedControl, { value: 'fit', options, label: 'Zoom', onChange });
    await userEvent.tab();
    await expect.element(screen.getByRole('radio', { name: 'Fit' })).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}{ArrowRight}');
    await expect.element(screen.getByRole('radio', { name: '1:1' })).toHaveFocus();
    await userEvent.keyboard(' ');
    expect(onChange).toHaveBeenLastCalledWith('actual');
    await expect.element(screen.getByRole('radio', { name: '1:1' })).toHaveAttribute('aria-checked', 'true');
  });

  it('draws inactive segments without the native button face', async () => {
    const screen = await render(SegmentedControl, { value: 'fit', options, label: 'Zoom' });
    const css = getComputedStyle(screen.getByRole('radio', { name: 'Fill' }).element());
    expect(css.backgroundColor).toBe('rgba(0, 0, 0, 0)');
    expect(css.borderTopWidth).toBe('0px');
    expect(css.paddingTop).toBe('0px');
    expect(css.appearance).toBe('none');
  });

  it('keeps every segment at the same height', async () => {
    const screen = await render(SegmentedControl, { value: 'fit', options, label: 'Zoom' });
    const group = screen.getByRole('group', { name: 'Zoom' }).element();
    expect(group.getBoundingClientRect().height).toBe(30);
    const heights = options.map(
      (o) => screen.getByRole('radio', { name: o.label }).element().getBoundingClientRect().height,
    );
    expect(new Set(heights).size).toBe(1);
  });
});

describe('Switch', () => {
  it('toggles on click, label click and Space, and reports each change', async () => {
    const onChange = vi.fn();
    const screen = await render(Switch, { label: 'Loop', description: 'Start over at the end', onChange });
    const control = screen.getByRole('switch', { name: 'Loop' });
    await expect.element(control).toHaveAttribute('aria-checked', 'false');
    await control.click();
    await expect.element(control).toHaveAttribute('aria-checked', 'true');
    expect(onChange).toHaveBeenLastCalledWith(true);
    await screen.getByText('Loop', { exact: true }).click();
    await expect.element(control).toHaveAttribute('aria-checked', 'false');
    await expect.element(control).toHaveFocus();
    await userEvent.keyboard(' ');
    await expect.element(control).toHaveAttribute('aria-checked', 'true');
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it('draws the switch from tokens, not the native button face, in a 30px hit row', async () => {
    const screen = await render(Switch, { label: 'Loop' });
    const control = screen.getByRole('switch', { name: 'Loop' }).element();
    const css = getComputedStyle(control);
    expect(css.paddingTop).toBe('0px');
    expect(css.paddingLeft).toBe('0px');
    expect(css.appearance).toBe('none');
    expect(css.borderTopWidth).toBe('1px');
    expect(css.backgroundColor).toBe('color(srgb 0.8 0.8 0.8 / 0.06)');
  });

  it('toggles from anywhere in its 30px row, including just above the track', async () => {
    const onChange = vi.fn();
    const screen = await render(Switch, { label: 'Loop', onChange });
    const control = screen.getByRole('switch', { name: 'Loop' });
    const row = control.element().closest('label')!;
    expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(30);
    const track = control.element().getBoundingClientRect();
    const top = row.getBoundingClientRect().top;
    await userEvent.click(row, { position: { x: track.width / 2, y: (track.top - top) / 2 } });
    await expect.element(control).toHaveAttribute('aria-checked', 'true');
    expect(onChange).toHaveBeenCalledTimes(1);
    await expect.poll(() => getComputedStyle(control.element()).backgroundColor).toBe('color(srgb 0.8 0.8 0.8 / 0.52)');
  });

  it('is described by its description', async () => {
    const screen = await render(Switch, { label: 'Loop', description: 'Start over at the end' });
    await expect
      .element(screen.getByRole('switch', { name: 'Loop' }))
      .toHaveAccessibleDescription('Start over at the end');
  });

  it('ignores input while disabled', async () => {
    const onChange = vi.fn();
    const screen = await render(Switch, { label: 'Loop', disabled: true, onChange });
    await screen.getByRole('switch', { name: 'Loop' }).click({ force: true });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('Slider', () => {
  it('steps with the keyboard and reports values', async () => {
    const onChange = vi.fn();
    const screen = await render(Slider, { label: 'Volume', value: 50, onChange });
    const thumb = screen.getByRole('slider', { name: 'Volume' });
    await expect.element(thumb).toHaveAttribute('aria-valuenow', '50');
    await userEvent.tab();
    await expect.element(thumb).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(thumb).toHaveAttribute('aria-valuenow', '51');
    await userEvent.keyboard('{End}');
    await expect.element(thumb).toHaveAttribute('aria-valuenow', '100');
    await userEvent.keyboard('{Home}');
    await expect.element(thumb).toHaveAttribute('aria-valuenow', '0');
    expect(onChange).toHaveBeenLastCalledWith(0);
  });

  it('starts at min when no value is given', async () => {
    const screen = await render(Slider, { label: 'Volume', min: 10, max: 20 });
    const thumb = screen.getByRole('slider', { name: 'Volume' });
    await expect.element(thumb).toHaveAttribute('aria-valuemin', '10');
    await expect.element(thumb).toHaveAttribute('aria-valuenow', '10');
  });

  it('shows a focus ring 2px away from the thumb', async () => {
    const screen = await render(Slider, { label: 'Volume', value: 50 });
    await userEvent.tab();
    const css = getComputedStyle(screen.getByRole('slider', { name: 'Volume' }).element());
    expect(css.outlineStyle).toBe('solid');
    expect(css.outlineWidth).toBe('1px');
    expect(css.outlineOffset).toBe('2px');
  });

  it('jumps to the pointer position on the track', async () => {
    const screen = await render(Slider, { label: 'Volume', value: 50 });
    const root = screen.container.querySelector<HTMLElement>('[data-slider-root]')!;
    const width = root.getBoundingClientRect().width;
    await userEvent.click(root, { position: { x: width * 0.25, y: 10 } });
    const now = Number(screen.getByRole('slider', { name: 'Volume' }).element().getAttribute('aria-valuenow'));
    expect(now).toBeGreaterThanOrEqual(22);
    expect(now).toBeLessThanOrEqual(28);
  });
});
