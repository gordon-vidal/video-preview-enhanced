(() => {
  const st = window.__stage;
  const { ui, engine, $, el, WIDE, at, span, path, focus, setCam, caption, play, rename } = st;
  const FILE = 'tears_of_steel_4k.mov';
  const HOST = 'render-box';

  engine.transcodeInfo = () => ({ stream: { linkAdaptive: true }, transcode: { h: 1080, maxKbps: 20000, label: 'Live transcode on ' + HOST } });
  const baseFacts = engine.facts.bind(engine);
  engine.facts = (id) => id !== 'clip-0' ? baseFacts(id) : {
    ...baseFacts(id),
    title: FILE,
    sub: '2.4 GB · 12:14',
    rows: [
      ['Picture', '4096 × 1714 (4K), 24 fps'],
      ['Quality', 'standard range (SDR), 10-bit colour'],
      ['Video', 'HEVC (H.265), 26 Mb/s'],
      ['Played by', 'ffmpeg on the remote machine, sent as H.264 to your GPU'],
    ],
  };
  const stb = st.win.querySelector('#stb');
  stb.querySelectorAll('.i')[0].textContent = '4096 × 1714';
  st.remoteBox.innerHTML = '&#x276F;&#x276E;&nbsp; SSH: ' + HOST;

  const sideItem = () => document.querySelector('#side .it[data-f="' + FILE + '"]');
  at(0, () => {
    setCam({ ...WIDE });
    st.setupClips();
    st.scenario('single');
    $('latencySel').value = '0';
    rename(FILE, FILE + ' [SSH: ' + HOST + ']');
    const p = ui.getPrefs && ui.getPrefs();
    if (p && p.muted) $('mute').click();
    $('wb').style.visibility = 'hidden';
    st.mouse = st.P(0.55, 0.45);
    caption('Video on a remote machine?', 'Remote-SSH · WSL · Dev Containers');
    st.highlight('#side .sec', 1.0, true);
    st.highlight('#stb .r', 1.0, true);
  });
  path(0.3, 1.2, () => st.mouse, () => el(sideItem(), 0.35, 0.5));
  focus(0.35, 1.45);
  at(1.3, () => { st.down(); st.ripple(); st.up(false); });
  at(1.45, () => {
    st.down(); st.ripple(); st.up(false);
    sideItem().classList.add('sel');
    $('wb').style.visibility = 'visible';
    ui.dispatch('seek', 0);
    play(true);
    caption('Plays at once', 'no download, no copy');
  });
  focus(1.6, 1);
  st.shift(0.45);

  at(2.2, () => { caption('4K HEVC, streamed live', 'decoded on the server, sized to your link'); ui.render && ui.render(); });
  path(2.2, 2.75, () => st.mouse, () => el('#remoteLiveBtn', 0.5, 0.7));
  st.look(2.3, 1.35, () => ({ x: (el('#stb .r').x + el('#remoteLiveBtn').x) / 2, y: el('#remoteLiveBtn').y }));
  at(2.8, () => { st.highlight('#remoteLiveBtn', 1.1, true); st.highlight('#stb .r', 1.1, true); });

  at(4.0, () => caption('4K HEVC, streamed live', 'the real file: 4096 × 1714, 10-bit'));
  path(4.0, 4.4, () => st.mouse, () => el('#infoBtn'));
  focus(4.0, 1.25);
  at(4.5, () => { st.down(); st.ripple(); st.up(); });
  path(4.7, 5.1, () => st.mouse, () => el('#panel', 0.35, 0.45));
  focus(4.7, 1.7);
  at(5.2, () => st.highlight('#panel', 0.7, true));

  at(5.9, () => { st.$('infoBtn').click(); caption('Seeks feel local', '64 MB cache, warm standby encoder'); });
  focus(5.9, 1);
  path(5.95, 6.35, () => st.mouse, () => el('#seek', 0.25, 0.5));
  focus(6.1, 1.5);
  path(6.4, 7.2, () => el('#seek', 0.25, 0.5), () => el('#seek', 0.8, 0.5));
  at(7.3, () => { st.down(); st.ripple(); });
  at(7.38, () => st.up());
  focus(7.6, 1);
  span(7.6, 8.4, () => {});
  st.duration = 8.85;
})();
