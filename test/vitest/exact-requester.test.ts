import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GIVE_UP_MS, HostExactRequester, SLOW_MS } from '../../media/page/ExactRequester';

const SLOW_TEXT = 'Fetching exact frame…';
const PICTURE = { width: 1, height: 1, close: () => {} } satisfies ImageBitmap;

function rig() {
  const toast = vi.fn<(text: string, ms?: number) => void>();
  const post = vi.fn();
  const requester = new HostExactRequester({ page: 1, post, toast, decode: () => Promise.resolve(PICTURE) });
  const reply = (reqId: number) => requester.onReply({ page: 1, reqId, png: new Uint8Array([1]) });
  return { requester, toast, post, reply };
}

describe('HostExactRequester slow-fetch toast when a foreground capture joins a silent request', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it('says so 250 ms after the foreground caller joins, and answers both from one request', async () => {
    const { requester, toast, post, reply } = rig();
    const silent = requester.grab('a', 1, { notify: false });
    vi.advanceTimersByTime(1000);
    const loud = requester.grab('a', 1);
    vi.advanceTimersByTime(SLOW_MS - 1);
    expect(toast).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(toast.mock.calls).toEqual([[SLOW_TEXT, 2000]]);
    await reply(1);
    expect(await silent).toBe(await loud);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('says it once when several foreground callers join', async () => {
    const { requester, toast, reply } = rig();
    void requester.grab('a', 1, { notify: false });
    void requester.grab('a', 1);
    vi.advanceTimersByTime(100);
    void requester.grab('a', 1);
    vi.advanceTimersByTime(GIVE_UP_MS / 2);
    void requester.grab('a', 1);
    vi.advanceTimersByTime(SLOW_MS);
    expect(toast).toHaveBeenCalledTimes(1);
    await reply(1);
  });

  it('stays quiet while only silent callers wait', async () => {
    const { requester, toast, reply } = rig();
    void requester.grab('a', 1, { notify: false });
    void requester.grab('a', 1, { notify: false });
    vi.advanceTimersByTime(SLOW_MS * 4);
    expect(toast).not.toHaveBeenCalled();
    await reply(1);
  });

  it.each([
    ['the reply', (r: ReturnType<typeof rig>) => r.reply(1)],
    ['an error reply', (r: ReturnType<typeof rig>) => r.requester.onReply({ page: 1, reqId: 1, error: 'HDR' })],
    ['invalidate', (r: ReturnType<typeof rig>) => r.requester.invalidate()],
  ])('arms no toast after %s ends the joined request', async (_name, end) => {
    const r = rig();
    const silent = r.requester.grab('a', 1, { notify: false });
    const loud = r.requester.grab('a', 1);
    await end(r);
    await Promise.all([silent, loud]);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(SLOW_MS);
    expect(r.toast).not.toHaveBeenCalled();
  });

  it('drops the joined toast when another frame supersedes the request', async () => {
    const { requester, toast, reply } = rig();
    const silent = requester.grab('a', 1, { notify: false });
    const loud = requester.grab('a', 1);
    void requester.grab('b', 2, { notify: false });
    expect(await silent).toBeNull();
    expect(await loud).toBeNull();
    vi.advanceTimersByTime(SLOW_MS);
    expect(toast).not.toHaveBeenCalled();
    await reply(2);
  });

  it('clears the joined toast when the host never answers', async () => {
    const { requester, toast } = rig();
    const silent = requester.grab('a', 1, { notify: false });
    vi.advanceTimersByTime(GIVE_UP_MS - 1);
    const loud = requester.grab('a', 1);
    vi.advanceTimersByTime(1);
    expect(await silent).toEqual({ error: 'no answer from the extension host' });
    await loud;
    vi.advanceTimersByTime(SLOW_MS);
    expect(toast).not.toHaveBeenCalled();
  });
});
