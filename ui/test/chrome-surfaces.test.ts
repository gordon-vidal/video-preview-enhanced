import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import NoticeBanner from '../src/features/NoticeBanner.svelte';
import Toast from '../src/features/Toast.svelte';
import ButtonHarness from './fixtures/ButtonHarness.svelte';
import ChromeHarness from './fixtures/ChromeHarness.svelte';
import { fakeSession, type FakeOptions } from './fixtures/fakeSession';
import { bindPlayerKeys, type KeyRouting } from './fixtures/keyRouting';

const NOTICE = {
  id: 'ffmpeg',
  priority: 'warning' as const,
  text: 'This video needs ffmpeg to play.',
  actions: [
    { id: 'setup', label: 'Set up ffmpeg' },
    { id: 'settings', label: 'Settings' },
  ],
  dismissible: true,
  revision: 3,
};

async function mountChrome(options: FakeOptions, extra: Record<string, unknown> = {}) {
  const session = fakeSession(options);
  const screen = await render(ChromeHarness, { session, ...extra });
  return { session, screen };
}

describe('Button', () => {
  let keys: KeyRouting;
  beforeEach(() => {
    keys = bindPlayerKeys();
  });
  afterEach(() => keys.dispose());

  it('is 24px on the picture and 28px in panels, with 4px corners and 12px text', async () => {
    const screen = await render(ButtonHarness, {});
    const height = (name: string) => screen.getByRole('button', { name }).element().getBoundingClientRect().height;
    expect(height('Set up ffmpeg')).toBe(24);
    expect(height('Later')).toBe(24);
    expect(height('Exit compare')).toBe(28);
    const style = getComputedStyle(screen.getByRole('button', { name: 'Later' }).element());
    expect(style.borderTopLeftRadius).toBe('4px');
    expect(style.fontSize).toBe('12px');
  });

  it('fills only the primary button with the VS Code button colour', async () => {
    const screen = await render(ButtonHarness, {});
    const blue = getComputedStyle(screen.getByTestId('button-probe').element()).backgroundColor;
    const blueFg = getComputedStyle(screen.getByTestId('button-fg-probe').element()).backgroundColor;
    const main = getComputedStyle(screen.getByRole('button', { name: 'Set up ffmpeg' }).element());
    const later = getComputedStyle(screen.getByRole('button', { name: 'Later' }).element());
    expect(main.backgroundColor).toBe(blue);
    expect(main.color).toBe(blueFg);
    expect(later.backgroundColor).not.toBe(blue);
    expect(later.backgroundColor).toBe('rgba(0, 0, 0, 0)');
    expect(later.borderTopWidth).toBe('1px');
  });

  it('shows a 1px focus-colour ring on keyboard focus', async () => {
    const screen = await render(ButtonHarness, {});
    await userEvent.tab();
    const main = screen.getByRole('button', { name: 'Set up ffmpeg' });
    await expect.element(main).toHaveFocus();
    const style = getComputedStyle(main.element());
    expect(style.outlineStyle).toBe('solid');
    expect(style.outlineWidth).toBe('1px');
  });

  it('keeps Space and Enter local: they press the button and never reach the player', async () => {
    const onPress = vi.fn();
    const screen = await render(ButtonHarness, { onPress });
    (screen.getByRole('button', { name: 'Later' }).element() as HTMLElement).focus();
    await userEvent.keyboard('{Enter}{Space}');
    expect(onPress.mock.calls).toEqual([['later'], ['later']]);
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
    await userEvent.keyboard('m');
    expect(keys.dispatched).toEqual(['mute']);
  });
});

describe('NoticeBanner', () => {
  it('renders nothing without a notice', async () => {
    const { screen } = await mountChrome({});
    expect(screen.container.querySelector('[data-notice]')).toBeNull();
  });

  it('shows the text, a filled main action, outlined others and × that dismisses', async () => {
    const { session, screen } = await mountChrome({ notices: [NOTICE] });
    const card = screen.container.querySelector<HTMLElement>('[data-notice="ffmpeg"]')!;
    await expect.element(screen.getByText(NOTICE.text)).toBeVisible();
    const style = getComputedStyle(card);
    expect(style.fontSize).toBe('12px');
    expect(style.lineHeight).toBe(`${12 * 1.45}px`);
    expect(style.boxShadow).toContain('16px');
    expect(card.querySelector('svg:not(button svg)')).toBeNull();
    const main = screen.getByRole('button', { name: 'Set up ffmpeg' });
    const second = screen.getByRole('button', { name: 'Settings' });
    await expect.element(main).toHaveAttribute('data-variant', 'primary');
    await expect.element(second).toHaveAttribute('data-variant', 'secondary');
    expect(main.element().getBoundingClientRect().height).toBe(24);

    const revision = session.chrome.value.notices[0]!.revision;
    await second.click();
    expect(session.commands).toEqual([{ type: 'noticeAction', id: 'ffmpeg', actionId: 'settings', revision }]);
    await expect.poll(() => screen.container.querySelector('[data-notice]')).toBeNull();
  });

  it('dismisses through the session with ×', async () => {
    const { session, screen } = await mountChrome({ notices: [NOTICE] });
    await screen.getByRole('button', { name: 'Dismiss' }).click();
    expect(session.commands).toEqual([{ type: 'dismissNotice', id: 'ffmpeg' }]);
  });

  it('has no × when the notice is not dismissible, and no filled button without a main action', async () => {
    const { screen } = await mountChrome({ notices: [{ ...NOTICE, dismissible: false }] }, { mainAction: false });
    expect(screen.container.querySelector('[aria-label="Dismiss"]')).toBeNull();
    await expect
      .element(screen.getByRole('button', { name: 'Set up ffmpeg' }))
      .toHaveAttribute('data-variant', 'secondary');
  });

  it('keeps clicks on the card from reaching the stage while its buttons still work', async () => {
    const { session, screen } = await mountChrome({ notices: [NOTICE] });
    const stage = vi.fn();
    document.body.addEventListener('click', stage);
    try {
      const revision = session.chrome.value.notices[0]!.revision;
      await screen.getByText(NOTICE.text).click();
      await screen.getByRole('button', { name: 'Set up ffmpeg' }).click();
      expect(stage).not.toHaveBeenCalled();
      expect(session.commands).toEqual([{ type: 'noticeAction', id: 'ffmpeg', actionId: 'setup', revision }]);
    } finally {
      document.body.removeEventListener('click', stage);
    }
  });
});

describe('NoticeBanner page notices', () => {
  const FULLSCREEN = {
    kind: 'fullscreen',
    text: 'Theater hides tabs and the status bar in all VS Code windows.',
    action: { label: 'Enter fullscreen', title: 'Enter fullscreen and remember this choice' },
    settings: { label: 'Once', title: 'Enter fullscreen this time' },
    hide: null,
  };

  function pageSource(initial: typeof FULLSCREEN | null) {
    const current = signal<typeof FULLSCREEN | null>(initial);
    const pressed: string[] = [];
    let closed = 0;
    return {
      current,
      pressed,
      closes: () => closed,
      press: (b: { label: string }) => {
        pressed.push(b.label);
        current.value = null;
      },
      closeByUser: () => {
        closed += 1;
        current.value = null;
        return true;
      },
    };
  }

  it('shows the page notice above the session one: main action filled, Once outlined, titles kept', async () => {
    const page = pageSource(FULLSCREEN);
    const session = fakeSession({ notices: [NOTICE] });
    const screen = await render(NoticeBanner, { session, page });
    const cards = [...screen.container.ownerDocument.querySelectorAll<HTMLElement>('[data-notice]')];
    expect(cards.map((c) => c.dataset['notice'])).toEqual(['page:fullscreen', 'ffmpeg']);
    const main = screen.getByRole('button', { name: 'Enter fullscreen' });
    await expect.element(main).toHaveAttribute('data-variant', 'primary');
    await expect.element(main).toHaveAttribute('title', 'Enter fullscreen and remember this choice');
    await expect.element(screen.getByRole('button', { name: 'Once' })).toHaveAttribute('data-variant', 'secondary');
    await screen.getByRole('button', { name: 'Once' }).click();
    expect(page.pressed).toEqual(['Once']);
    await expect.poll(() => document.querySelector('[data-notice="page:fullscreen"]')).toBeNull();
    expect(session.commands).toEqual([]);
  });

  it('closes the page notice with ×, its own answer, and follows the source as it changes', async () => {
    const page = pageSource(null);
    const session = fakeSession({});
    const screen = await render(NoticeBanner, { session, page });
    expect(document.querySelector('[data-notice]')).toBeNull();
    page.current.value = FULLSCREEN;
    await tick();
    await screen.getByRole('button', { name: 'Dismiss' }).click();
    expect(page.closes()).toBe(1);
    await expect.poll(() => document.querySelector('[data-notice]')).toBeNull();
  });
});

describe('Toast', () => {
  it('is a polite status card that ignores the pointer', async () => {
    const { screen, session } = await mountChrome({ toast: 'Loop on' });
    const status = screen.getByRole('status').filter({ hasText: 'Loop on' });
    await expect.element(status).toHaveAttribute('aria-live', 'polite');
    const card = status.element().querySelector<HTMLElement>('[data-toast]')!;
    expect(getComputedStyle(status.element()).pointerEvents).toBe('none');
    expect(getComputedStyle(card).fontSize).toBe('12px');
    expect(getComputedStyle(card).boxShadow).toContain('16px');

    session.apply({ type: 'dismissToast' });
    await tick();
    expect(screen.container.querySelector('[data-toast]')).toBeNull();
  });

  it('takes its text as a prop without a session', async () => {
    const screen = await render(Toast, { text: 'Copied' });
    await expect.element(screen.getByRole('status')).toHaveTextContent('Copied');
    await screen.rerender({ text: null });
    expect(document.querySelector('[data-toast]')).toBeNull();
  });

  it.each(['notice-first', 'toast-first'] as const)(
    'stacks standalone notice above toast at z 12 without OverlayRoot (%s)',
    async (order) => {
      const wrapped = {
        ...NOTICE,
        text: 'This is a long wrapped notice explaining why a decoder fallback is active across multiple lines of text.',
      };
      const session = fakeSession({ notices: [wrapped], toast: 'Loop on' });
      if (order === 'notice-first') {
        await render(NoticeBanner, { session });
        await render(Toast, { session });
      } else {
        await render(Toast, { session });
        await render(NoticeBanner, { session });
      }
      const stack = document.querySelector<HTMLElement>('[data-vpe-message-stack="fallback"]')!;
      expect(stack).not.toBeNull();
      expect(getComputedStyle(stack).zIndex).toBe('12');
      const noticeRect = document.querySelector<HTMLElement>('[data-notice]')!.getBoundingClientRect();
      const toastRect = document.querySelector<HTMLElement>('[data-toast]')!.getBoundingClientRect();
      expect(toastRect.top).toBeGreaterThanOrEqual(noticeRect.bottom);
    },
  );
});

describe('LifecycleOverlay', () => {
  it('shows a quiet loading ring with the status line while the session loads', async () => {
    const { screen, session } = await mountChrome({ loading: true });
    const loading = screen.container.querySelector<HTMLElement>('[data-lifecycle="loading"]')!;
    expect(loading).not.toBeNull();
    expect(loading.getAttribute('aria-label')).toBe('Opening clip-0.mp4');
    expect(getComputedStyle(loading).pointerEvents).toBe('none');
    session.handlePlaybackEvent({ type: 'waiting', clipIds: [] });
    await tick();
    expect(screen.container.querySelector('[data-lifecycle]')).toBeNull();
  });

  it('hides the ring only once every waiting tile shows a quick preview of its target', async () => {
    const { screen, session } = await mountChrome({ tiles: 2 });
    const ring = () => screen.container.querySelector('[data-lifecycle="loading"]');
    const wait = (previewed: readonly string[]) => {
      session.handlePlaybackEvent({ type: 'waiting', clipIds: ['clip-0', 'clip-1'], previewed });
      session.flushTimers();
    };
    wait([]);
    await tick();
    expect(ring(), 'a cold load or a seek on a stale picture').not.toBeNull();
    wait(['clip-0']);
    await tick();
    expect(ring(), 'A previewed, B still stale: the stage is not on target').not.toBeNull();
    wait(['clip-0', 'clip-1']);
    await tick();
    expect(ring(), 'both tiles show their target').toBeNull();
    expect(session.transport.peek().loading, 'the exact frames are still owed').toEqual(['clip-0', 'clip-1']);
    wait(['clip-1']);
    await tick();
    expect(ring(), 'a new seek drops the preview of A').not.toBeNull();
  });

  it('hides the single-video ring once a quick preview of the target is on stage', async () => {
    const { screen, session } = await mountChrome({ tiles: 1 });
    const ring = () => screen.container.querySelector('[data-lifecycle="loading"]');
    session.handlePlaybackEvent({ type: 'waiting', clipIds: ['clip-0'], previewed: [] });
    session.flushTimers();
    await tick();
    expect(ring()).not.toBeNull();
    session.handlePlaybackEvent({ type: 'waiting', clipIds: ['clip-0'], previewed: ['clip-0'] });
    session.flushTimers();
    await tick();
    expect(ring()).toBeNull();
  });

  it.each(['grid', 'spotlight'] as const)(
    'leaves %s loading to the tiles and still shows the error card',
    async (layout) => {
      const { screen, session } = await mountChrome({ tiles: 3, layout: 'grid' });
      if (layout === 'spotlight') session.execute({ type: 'toggleEnlarge', clipId: 'clip-1' });
      session.handlePlaybackEvent({ type: 'waiting', clipIds: ['clip-0', 'clip-1'], previewed: [] });
      session.flushTimers();
      await tick();
      expect(session.transport.peek().loading).toEqual(['clip-0', 'clip-1']);
      expect(
        screen.container.querySelector('[data-lifecycle="loading"]'),
        'no stage-wide ring over the tiles',
      ).toBeNull();
      await screen.rerender({ error: { message: 'This video cannot play here.' } });
      expect(screen.container.querySelector('[data-lifecycle="error"]')).not.toBeNull();
    },
  );

  it('keeps the error card over a waiting tile with or without a preview', async () => {
    const error = { message: 'This video cannot play here.' };
    const { screen, session } = await mountChrome({ loading: true }, { error });
    session.handlePlaybackEvent({ type: 'waiting', clipIds: ['clip-0'], previewed: [] });
    await tick();
    expect(screen.container.querySelector('[data-lifecycle="loading"]')).toBeNull();
    expect(screen.container.querySelector('[data-lifecycle="error"]')).not.toBeNull();
  });

  it('replaces loading with a centred error card and one main action', async () => {
    const onAction = vi.fn();
    const error = {
      message: 'This video cannot play here.',
      detail: 'HEVC needs ffmpeg.',
      action: { id: 'setupFfmpeg', label: 'Set up ffmpeg' },
      secondary: [{ id: 'reopen', label: 'Open with…' }],
    };
    const { screen } = await mountChrome({ loading: true }, { error, onAction });
    expect(screen.container.querySelector('[data-lifecycle="loading"]')).toBeNull();
    const card = screen.getByRole('alert');
    const text = card.element().textContent ?? '';
    expect(text).toContain('This video cannot play here.');
    expect(text).toContain('HEVC needs ffmpeg.');
    expect(getComputedStyle(card.element()).boxShadow).toContain('30px');
    const player = screen.getByTestId('player').element().getBoundingClientRect();
    const box = card.element().getBoundingClientRect();
    expect(Math.abs((box.left + box.right) / 2 - (player.left + player.right) / 2)).toBeLessThan(1);
    expect(Math.abs((box.top + box.bottom) / 2 - (player.top + player.bottom) / 2)).toBeLessThan(1);

    const main = screen.getByRole('button', { name: 'Set up ffmpeg' });
    await expect.element(main).toHaveAttribute('data-variant', 'primary');
    await expect
      .element(screen.getByRole('button', { name: 'Open with…' }))
      .toHaveAttribute('data-variant', 'secondary');
    await main.click();
    await expect.element(main).toBeDisabled();
    await main.click({ force: true });
    await screen.getByRole('button', { name: 'Open with…' }).click();
    expect(onAction.mock.calls).toEqual([['setupFfmpeg'], ['reopen']]);
  });
});

describe('review fixes', () => {
  let keys: KeyRouting;
  beforeEach(() => {
    keys = bindPlayerKeys();
  });
  afterEach(() => keys.dispose());

  const E = { message: 'This video cannot play here.', action: { id: 'setupFfmpeg', label: 'Set up ffmpeg' } };

  it('re-enables the main action when the same error is shown again after it cleared', async () => {
    const onAction = vi.fn();
    const session = fakeSession({});
    const screen = await render(ChromeHarness, { session, error: E, onAction });
    const main = screen.getByRole('button', { name: 'Set up ffmpeg' });
    await main.click();
    await expect.element(main).toBeDisabled();
    await screen.rerender({ error: null });
    await screen.rerender({ error: E });
    await expect.element(main).toBeEnabled();
    await main.click();
    expect(onAction.mock.calls).toEqual([['setupFfmpeg'], ['setupFfmpeg']]);
  });

  it('re-enables the main action when a new error replaces the pressed one', async () => {
    const onAction = vi.fn();
    const session = fakeSession({});
    const screen = await render(ChromeHarness, { session, error: E, onAction });
    const main = screen.getByRole('button', { name: 'Set up ffmpeg' });
    await main.click();
    await expect.element(main).toBeDisabled();
    await screen.rerender({ error: { ...E } });
    await expect.element(main).toBeEnabled();
  });

  it('dismisses the notice with Space on × without the player hearing it', async () => {
    const { session, screen } = await mountChrome({ notices: [NOTICE] });
    (screen.getByRole('button', { name: 'Dismiss' }).element() as HTMLElement).focus();
    await userEvent.keyboard('{Space}');
    expect(session.commands).toEqual([{ type: 'dismissNotice', id: 'ffmpeg' }]);
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
  });

  it('puts the toast under a wrapped notice with no overlap', async () => {
    const long = { ...NOTICE, text: 'This video needs ffmpeg to play. '.repeat(6) };
    const { screen } = await mountChrome({ notices: [long], toast: 'Loop on' });
    const notice = screen.container.querySelector<HTMLElement>('[data-notice]')!;
    const toast = screen.container.querySelector<HTMLElement>('[data-toast]')!;
    expect(notice.getBoundingClientRect().height).toBeGreaterThan(60);
    expect(toast.getBoundingClientRect().top).toBeGreaterThanOrEqual(notice.getBoundingClientRect().bottom);
    const player = screen.getByTestId('player').element().getBoundingClientRect();
    expect(toast.getBoundingClientRect().bottom).toBeLessThanOrEqual(player.bottom);
  });
});
