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

  it('draws the Vision QA detections in lockstep: B is offset and turned, and its log has a gap', async () => {
    document.body.dataset['initialScenario'] = 'vision-qa';
    const screen = await render(Workbench);
    const layer = (id: string) => screen.container.querySelector<HTMLCanvasElement>(`[data-overlay-layer="${id}"]`)!;
    const drawn = (id: string): boolean => {
      const { width, height } = layer(id);
      const px = layer(id).getContext('2d')!.getImageData(0, 0, width, height).data;
      return px.some((v) => v !== 0);
    };
    const frames = () => [...screen.container.querySelectorAll('[data-tile-frame]')].map((el) => el.textContent);
    const step = (name: string) => screen.getByRole('button', { name, exact: true }).click();
    await expect.poll(() => [drawn('clip-0'), drawn('clip-1')]).toEqual([true, true]);
    expect(frames()).toEqual(['144', '150']);
    const picture = screen.container.querySelector<HTMLCanvasElement>(
      '[data-tile="clip-1"] [data-canvas-slot] canvas',
    )!;
    expect([picture.width, picture.height]).toEqual([360, 640]);

    for (let i = 0; i < 6; i++) await step('Next frame');
    await expect.poll(frames).toEqual(['150', '156']);
    await expect.poll(() => [drawn('clip-0'), drawn('clip-1')]).toEqual([true, false]);
    await step('Previous frame');
    await expect.poll(() => [drawn('clip-0'), drawn('clip-1')]).toEqual([true, true]);

    const badges = () => screen.container.querySelectorAll('[data-overlay-approximate]').length;
    expect(badges()).toBe(0);
    await screen.getByRole('radio', { name: 'Live transcode timing' }).click();
    await expect.poll(badges).toBe(2);
    await screen
      .getByRole('navigation', { name: 'Scenarios' })
      .getByRole('button', { name: '2-up Split', exact: true })
      .click();
    await expect.poll(() => screen.container.querySelectorAll('[data-overlay-layer]').length).toBe(0);
    expect([picture.width, picture.height]).toEqual([640, 360]);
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

  it('opens the web pages on a chosen device, on the web colours of the theme picked', async () => {
    const screen = await render(Workbench);
    const web = () => screen.container.querySelector<HTMLElement>('[data-web-page]');
    const scenarios = screen.getByRole('navigation', { name: 'Scenarios' });
    await scenarios.getByRole('button', { name: 'Web mobile' }).click();
    await expect.poll(() => web()?.dataset['webPage']).toBe('player');
    expect(web()!.closest('.vpe-theme-web-dark')).not.toBeNull();
    await scenarios.getByRole('button', { name: 'Web compare' }).click();
    await screen.getByRole('radio', { name: '812×375' }).click();
    await expect
      .poll(() => [web()?.dataset['webPage'], web()?.clientWidth, web()?.clientHeight])
      .toEqual(['compare', 812, 375]);
    await screen.getByRole('radio', { name: 'VS Code Light' }).click();
    expect(web()!.closest('.vpe-theme-web-light')).not.toBeNull();
    await scenarios.getByRole('button', { name: 'Single clip' }).click();
    await expect.poll(web).toBeNull();
    screen.unmount();
  });

  it('keeps workbench-only utilities out of the library stylesheet', () => {
    expect(libraryCss).toContain('size-full');
    expect(libraryCss).not.toContain('620px');
    expect(libraryCss).not.toContain(['min-h', 'screen'].join('-'));
  });
});
