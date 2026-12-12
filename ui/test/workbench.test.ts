import { afterEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import libraryCss from '../src/styles/theme.css?inline';
import Workbench from '../src/workbench/Workbench.svelte';

describe('Workbench', () => {
  afterEach(() => {
    document.body.querySelectorAll('[data-vpe-message-stack="fallback"]').forEach((n) => n.remove());
    delete document.body.dataset['initialScenario'];
    delete document.body.dataset['initialTheme'];
  });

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
    await click('16-up Sync');
    await expect.poll(() => frame().querySelectorAll('[data-tile-offset]').length).toBe(16);
    await expect.element(page.getByRole('group', { name: 'Offset of B' }).getByRole('status')).toHaveTextContent('+3f');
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

  it('keeps a clip after removing the clock tile and exiting Compare', async () => {
    const screen = await render(Workbench);
    const stage = () => screen.container.querySelector<HTMLElement>('[data-stage]')!;
    await screen
      .getByRole('navigation', { name: 'Scenarios' })
      .getByRole('button', { name: '3-up Grid', exact: true })
      .click();
    await screen.getByRole('button', { name: 'Remove A from compare' }).click();
    await expect.poll(() => stage().querySelectorAll('[data-tile]').length).toBe(2);
    expect(stage().querySelectorAll('[data-tile-primary]')).toHaveLength(1);
    expect(stage().querySelectorAll('button[aria-label="Mute A"][aria-pressed="true"]')).toHaveLength(1);
    await screen.getByRole('button', { name: 'Compare options' }).click();
    await screen.getByRole('button', { name: 'Exit compare' }).click();
    await expect.poll(() => stage().dataset['stage']).toBe('single');
    expect(stage().querySelectorAll('[data-tile]')).toHaveLength(1);
    screen.unmount();
  });

  it('opens the scenario and theme named by the body data attributes, else the defaults', async () => {
    document.body.dataset['initialScenario'] = 'spotlight';
    document.body.dataset['initialTheme'] = 'vscode-light';
    const named = await render(Workbench);
    await expect.element(page.getByRole('separator', { name: 'Spotlight size' })).toBeVisible();
    expect(named.container.querySelector('[data-vpe-overlay-root]')?.closest('.vpe-theme-vscode-light')).not.toBeNull();
    named.unmount();

    document.body.dataset['initialScenario'] = 'no-such-scenario';
    document.body.dataset['initialTheme'] = 'no-such-theme';
    const fallback = await render(Workbench);
    await expect
      .poll(() => fallback.container.querySelector('[data-stage]')?.getAttribute('data-stage'))
      .toBe('single');
    expect(
      fallback.container.querySelector('[data-vpe-overlay-root]')?.closest('.vpe-theme-vscode-dark'),
    ).not.toBeNull();
    fallback.unmount();
  });

  it('keeps workbench-only utilities out of the library stylesheet', () => {
    expect(libraryCss).toContain('size-full');
    expect(libraryCss).not.toContain('620px');
    expect(libraryCss).not.toContain(['min-h', 'screen'].join('-'));
  });
});
