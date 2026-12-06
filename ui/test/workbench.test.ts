import { afterEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import Workbench from '../src/workbench/Workbench.svelte';

describe('Workbench', () => {
  afterEach(() => document.body.querySelectorAll('[data-vpe-message-stack="fallback"]').forEach((n) => n.remove()));

  it('mounts the real player and walks every scenario, theme and width', async () => {
    const screen = await render(Workbench);
    const frame = () => screen.container.querySelector<HTMLElement>('[data-vpe-overlay-root]')!;
    await expect.element(page.getByRole('region', { name: 'Commands' })).toBeInTheDocument();
    expect(frame()).not.toBeNull();

    const click = (name: string) =>
      screen.getByRole('navigation', { name: 'Scenarios' }).getByRole('button', { name, exact: true }).click();

    await click('2-up Split');
    await expect.poll(() => frame().querySelector('[data-stage]')?.getAttribute('data-stage')).toBe('split');
    await click('3-up Grid');
    await expect.poll(() => frame().querySelector('[data-stage]')?.getAttribute('data-stage')).toBe('grid');
    await click('Spotlight');
    await expect.element(page.getByRole('separator', { name: 'Spotlight size' })).toBeVisible();
    await click('Shortcuts');
    await expect.element(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
    await click('Settings');
    await expect.element(page.getByRole('dialog', { name: 'Player settings' })).toBeVisible();
    await click('FolderRail');
    await expect.element(page.getByRole('complementary', { name: 'Folder' })).toBeVisible();
    await click('Error card');
    await expect.element(page.getByText('This video could not be opened.')).toBeVisible();
    await click('Single clip');
    await expect.poll(() => frame().querySelector('[data-stage]')?.getAttribute('data-stage')).toBe('single');
    expect(page.getByText('This video could not be opened.').query()).toBeNull();

    await screen.getByRole('radio', { name: 'VS Code Light' }).click();
    expect(frame().closest('.vpe-theme-vscode-light')).not.toBeNull();
    await screen.getByRole('radio', { name: '480px' }).click();
    const box = frame().closest<HTMLElement>('.vpe-theme-vscode-light')!;
    expect(box.getBoundingClientRect().height).toBeCloseTo(300, 0);
    await screen.getByRole('radio', { name: '1100px' }).click();
    expect(box.getBoundingClientRect().height).toBeCloseTo(620, 0);
    screen.unmount();
  });
});
