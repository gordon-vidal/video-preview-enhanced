(() => {
  const st = window.__stage;
  const { W, H, WIN, ui, $, el, WIDE, lerp, at, span, path, focus, setCam, caption, cmp, scenario, play, rename } = st;
  const SCOPES = { s: 1.9, x: W * 0.83, y: H * 0.7 }, XRAY = { s: 2.2, x: W * 0.62, y: H * 0.85 };
  const file = (f) => document.querySelector('#side .it[data-f="' + f + '"]');
  const SRC = 'tears_of_steel.mkv', ENC = 'tos_150k.mp4';
  st.end.innerHTML = '<div class="t">…and much more</div><div class="u">Free · MIT · no telemetry</div>';

  const FMTS = ['MKV', 'MOV', 'MXF', 'AVI', 'WebM', 'HEVC', 'ProRes', 'AV1', 'DNxHR'];
  at(0, () => {
    setCam({ ...WIDE });
    st.setupClips();
    scenario('single');
    $('latencySel').value = '0';
    rename(SRC);
    const p = ui.getPrefs && ui.getPrefs();
    if (p && !p.muted) $('mute').click();
    $('wb').style.visibility = 'hidden';
    st.mouse = st.P(0.6, 0.55);
  });
  span(0, 2.9, (t) => {
    const pills = FMTS.map((n, i) => {
      const k = Math.max(0, Math.min(1, (t - 0.1 - i * 0.06) / 0.18));
      return '<span style="opacity:' + k + ';transform:translateY(' + (8 * (1 - k)) + 'px)">' + n + '</span>';
    }).join('');
    st.captionHtml('<div class="m">Any video, with sound</div><div class="pills">' + pills + '</div>');
  });
  path(0.1, 0.6, () => st.mouse, () => el(file(SRC), 0.4, 0.5));
  focus(0.1, 1.5);
  focus(1.0, 1);
  at(0.7, () => { st.down(); st.ripple(); st.up(false); });
  at(0.82, () => {
    st.down(); st.ripple(); st.up(false);
    file(SRC).classList.add('sel');
    $('wb').style.visibility = 'visible';
    ui.dispatch('seek', 0);
    play(true);
  });
  path(1.2, 1.75, () => st.mouse, () => el('#mute'));
  focus(1.3, 1.8);
  at(1.85, () => { st.down(); st.ripple(); });
  at(1.93, () => { st.up(); st.waves(); });
  focus(2.75, 1);

  at(2.9, () => caption('Instant seek <small>with previews</small>'));
  path(2.9, 3.3, () => st.mouse, () => el('#seek', 0.2, 0.5));
  focus(3.0, 1.55);
  path(3.35, 4.35, () => el('#seek', 0.2, 0.5), () => el('#seek', 0.72, 0.5));
  at(4.45, () => { st.down(); st.ripple(); });
  at(4.53, () => st.up());
  focus(4.75, 1);

  at(5.1, () => { play(false); $('time').click(); $('time').click(); caption('Frame-exact stepping <small>( , / . )</small>'); });
  path(5.1, 5.45, () => st.mouse, () => el('#prev'));
  focus(5.15, 2.0);
  const clickAt = (t, sel, key) => {
    at(t, () => { st.down(); st.ripple(); st.chip(key, el(sel, 0.5, -1.0)); st.highlightTime(); });
    at(t + 0.08, () => st.up());
  };
  clickAt(5.55, '#prev', ',');
  clickAt(5.9, '#prev', ',');
  path(6.05, 6.25, () => el('#prev'), () => el('#next'));
  clickAt(6.4, '#next', '.');
  clickAt(6.75, '#next', '.');
  focus(7.05, 1);

  const MENU = ['Open to the Side', 'Open in New Window', '-', 'Start Compare', '-', 'Copy Path', 'Reveal in File Explorer'];
  at(7.3, () => { $('time').click(); caption('Compare up to 16 videos', 'select, right-click, Start Compare'); });
  path(7.3, 7.75, () => st.mouse, () => el(file(ENC), 0.4, 0.5));
  focus(7.35, 1.6);
  at(7.85, () => { st.down(); st.ripple(); st.up(false); st.chip('Ctrl', el(file(ENC), 0.4, -0.6)); file(ENC).classList.add('sel'); });
  at(8.15, () => { st.ripple(); st.menu(MENU, { x: st.mouse.x + 4, y: st.mouse.y + 4 }); });
  path(8.25, 8.6, () => st.mouse, () => el('#ctx div:nth-of-type(3)', 0.35, 0.5));
  at(8.6, () => document.querySelector('#ctx div:nth-of-type(3)').classList.add('on'));
  at(8.75, () => { st.down(); st.ripple(); st.up(false); });
  at(8.85, () => {
    st.menu(null);
    rename(SRC);
    cmp({ tiles: ['clip-0', 'clip-1'], layout: 'split' });
    ui.dispatch('seek', 60);
    play(false);
    caption('Compare up to 16 videos', 'side by side, grid or Split Wipe');
  });
  path(8.9, 9.2, () => st.mouse, () => el('#divider', 0.5, 0.45));
  focus(8.95, 1.45);
  at(9.25, () => { st.down(); st.ripple(); });
  path(9.3, 9.75, () => el('#divider', 0.5, 0.45), () => st.P(0.3, 0.45));
  path(9.75, 10.25, () => st.mouse, () => st.P(0.7, 0.45));
  at(10.3, () => st.up(false));
  focus(10.15, 1);

  const TR = [
    ['Scopes', 'real/scopes.jpg', SCOPES],
    ['Codec X-ray', 'real/xray.jpg', XRAY],
    ['Subtitles', null, 'subs'],
    ['Remote-SSH', null, 'remote'],
  ];
  const T0 = 10.5, D = 0.55;
  const { shot, flash } = st;
  TR.forEach(([label, img, how], i) => {
    const a = T0 + i * D, b = a + D;
    at(a, () => {
      flash.style.opacity = '0.55';
      caption(label, how === 'remote' ? 'Streams from the remote host' : '');
      st.mouse = { x: W + 60, y: H + 60 };
      if (img) { shot.style.display = 'block'; shot.firstChild.src = img; return; }
      shot.style.display = 'none';
      if (how === 'subs') { scenario('subtitles'); ui.dispatch('seek', 30); play(true); }
      if (how === 'remote') {
        scenario('single');
        ui.dispatch('seek', 200);
        play(true);
        rename('tears_of_steel.mp4', 'tears_of_steel.mp4 [SSH: render-box]');
        st.remoteBox.innerHTML = '&#x276F;&#x276E;&nbsp; SSH: render-box';
      }
    });
    span(a, b, (t) => {
      const k = (t - a) / D;
      flash.style.opacity = String(Math.max(0, 0.55 - k * 3));
      if (img) {
        const s = lerp(how.s, how.s * 1.1, k);
        const tx = Math.min(0, Math.max(W - W * s, how.x - how.x * s)), ty = Math.min(0, Math.max(H - H * s, how.y - how.y * s));
        shot.firstChild.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + s + ')';
      } else {
        setCam(how === 'remote' ? { s: lerp(1.9, 2.05, k), x: WIN.x + 40, y: H } : { s: lerp(1.2, 1.32, k), x: W * 0.6, y: H * 0.6 });
      }
    });
  });
  const TE = T0 + TR.length * D;
  at(TE, () => { shot.style.display = 'none'; setCam({ ...WIDE }); st.end.style.display = 'grid'; caption(''); flash.style.opacity = '0.5'; });
  span(TE, TE + 0.3, (t) => { flash.style.opacity = String(Math.max(0, 0.5 - (t - TE) * 2)); });
  st.duration = TE + 0.9;
})();
