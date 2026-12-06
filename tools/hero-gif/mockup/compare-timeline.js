(() => {
  const st = window.__stage;
  const { ui, $, el, WIDE, at, span, path, focus, setCam, caption, cmp, play } = st;
  const tile = (id) => '#cells .cell[data-clip="' + id + '"]';
  const ALL = ['clip-0', 'clip-1', 'clip-2', 'clip-3'];

  at(0, () => {
    setCam({ ...WIDE });
    st.setupClips();
    $('latencySel').value = '0';
    cmp({ tiles: ALL, layout: 'grid' });
    ui.dispatch('seek', 0);
    play(true);
    st.mouse = st.P(0.6, 0.45);
    caption('Compare up to 16 videos', 'one timeline, frame-locked');
  });

  at(1.7, () => {
    cmp({ tiles: ALL, layout: 'spotlight', spotlightId: 'clip-0' });
    play(true);
    caption('Spotlight any video', 'drag a tile to the big view');
  });
  path(1.75, 2.15, () => st.mouse, () => el(tile('clip-1'), 0.5, 0.5));
  focus(1.8, 1.3);
  at(2.2, () => { st.down(); st.ripple(); });
  path(2.25, 2.85, () => el(tile('clip-1'), 0.5, 0.5), () => st.P(0.4, 0.35));
  at(2.9, () => { st.up(false); cmp({ tiles: ALL, layout: 'spotlight', spotlightId: 'clip-1' }); play(true); });
  focus(2.9, 1);

  at(3.6, () => {
    cmp({ tiles: ['clip-0', 'clip-1'], layout: 'split' });
    ui.dispatch('seek', 60);
    play(false);
    caption('Wipe between two', 'drag the divider');
  });
  path(3.6, 3.9, () => st.mouse, () => el('#divider', 0.5, 0.45));
  at(3.95, () => { st.down(); st.ripple(); });
  path(4.0, 4.45, () => el('#divider', 0.5, 0.45), () => st.P(0.3, 0.45));
  path(4.45, 4.9, () => st.mouse, () => st.P(0.62, 0.45));
  at(4.95, () => st.up(false));

  at(5.2, () => caption('Zoom in together', 'Ctrl + scroll'));
  path(5.2, 5.5, () => st.mouse, () => st.P(0.55, 0.42));
  [5.6, 5.8, 6.0].forEach((t) => at(t, () => st.fire('wheel', { ctrlKey: true, deltaY: -120, deltaMode: 0 })));

  at(6.6, () => { caption('Step frame by frame, in sync', '( , / . )'); $('time').click(); $('time').click(); });
  path(6.6, 6.95, () => st.mouse, () => el('#next'));
  st.look(6.7, 1.15, () => ({ x: st.W / 2, y: st.H }));
  const stepAt = (t) => {
    at(t, () => { st.down(); st.ripple(); st.chip('.', el('#next', 0.5, -1.0)); st.highlightTime(); });
    at(t + 0.08, () => st.up());
  };
  stepAt(7.1);
  stepAt(7.45);
  stepAt(7.8);
  focus(8.1, 1);
  span(8.1, 9.0, () => {});
  at(8.6, () => $('time').click());
  st.duration = 9.0;
})();
