// Moximix DJ - UI controller. Decks, mixer, library browser, sampler,
// recording, automix (AUTO FADE), settings, themes, views.
'use strict';

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => [...(root || document).querySelectorAll(sel)];

function fmtTime(s) {
  if (!isFinite(s) || s < 0) s = 0;
  return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
}
function fmtAgo(ts) {
  const d = new Date(ts);
  return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function toast(msg, ms) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => (t.hidden = true), ms || 2600);
}
function rel(path) { return 'media://local/' + encodeURIComponent(path); }

// ---------- boot ----------
const engine = new AudioEngine();
const deckA = new Deck(engine, 'A', 'A');
const deckB = new Deck(engine, 'B', 'B');
const sampler = new Sampler(engine);
const library = new Library();
window.addEventListener('pointerdown', () => engine.ctx.resume(), { once: true });

// Clone deck A markup into deck B (mirrored via CSS).
$('#deckB').innerHTML = $('#deckA').innerHTML;

// ---------- rotary knob ----------
function makeKnob(el, onChange) {
  const min = parseFloat(el.dataset.min), max = parseFloat(el.dataset.max);
  const def = parseFloat(el.dataset.value);
  let value = def;
  const dial = $('.knob-dial', el);
  // Skin art points straight up at value 0; anchor the sweep there.
  const zeroFrac = Math.min(1, Math.max(0, (0 - min) / (max - min)));
  const render = () => {
    const frac = (value - min) / (max - min);
    const rot = frac >= zeroFrac
      ? ((frac - zeroFrac) / (1 - zeroFrac || 1)) * 135
      : ((frac - zeroFrac) / (zeroFrac || 1)) * 135;
    dial.style.setProperty('--rot', rot + 'deg');
    dial.style.setProperty('--arc', (frac * 270) + 'deg');
  };
  render();
  onChange(value);
  let drag = null;
  el.addEventListener('pointerdown', (e) => { drag = { y: e.clientY, v: value }; el.setPointerCapture(e.pointerId); });
  el.addEventListener('pointermove', (e) => {
    if (!drag) return;
    value = Math.min(max, Math.max(min, drag.v + ((drag.y - e.clientY) / 140) * (max - min)));
    render();
    onChange(value);
  });
  el.addEventListener('pointerup', () => (drag = null));
  el.addEventListener('dblclick', () => { value = def; render(); onChange(value); });
  return { get value() { return value; }, set(v) { value = v; render(); onChange(v); } };
}

// ---------- views ----------
const VIEWS = ['mixer', 'library', 'effects', 'record', 'settings'];
function switchView(name) {
  VIEWS.forEach((v) => { $('#view-' + v).hidden = v !== name; });
  $$('#viewTabs .vtab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
  if (name === 'library') {
    // Maximize the browser: move the library row into the library view.
    $('#view-library').appendChild($('#librow'));
    $('#librow').classList.add('full');
    $('#miniPlayer').style.display = 'none';
  } else {
    $('#view-mixer').appendChild($('#librow'));
    $('#librow').classList.remove('full');
    $('#miniPlayer').style.display = '';
  }
  if (name === 'record') renderRecordings();
  if (name === 'settings') renderSettingsView();
  if (name === 'effects') buildEqView();
}
$$('#viewTabs .vtab').forEach((t) => t.addEventListener('click', () => switchView(t.dataset.view)));
$('#mxLibrary').addEventListener('click', () => switchView('library'));
$('#mxEffects').addEventListener('click', () => switchView('effects'));
$('#mxRecord').addEventListener('click', () => switchView('record'));

// ---------- deck view ----------
class DeckView {
  constructor(deck, root, other) {
    this.deck = deck;
    this.other = other;
    this.root = root;
    this.tap = new TapTempo();
    this.el = {
      title: $('.lcd-title', root), total: $('.t-total', root), elapsed: $('.t-elapsed', root),
      bpm: $('.bpm-val', root), bpmBox: $('.bpm-box', root), pitch: $('.pitch-val', root),
      play: $('.play', root), cue: $('.cue', root), sync: $('.sync', root),
      rev: $('.rev', root), brake: $('.brake', root),
      overview: $('.wave-overview', root),
      platter: $('.platter', root), disc: $('.platter-disc', root),
      pitchSlider: $('input.pitch', root),
      cueBtn: $('.cuebtn', root),
      fxbtn: $('.fxbtn', root),
      beatloops: $$('.beatloop', root)
    };
    this._bind();
    deck.onState = () => this.syncState();
  }

  _bind() {
    const d = this.deck, el = this.el, root = this.root;

    el.play.addEventListener('click', () => d.togglePlay());
    el.cue.addEventListener('pointerdown', (e) => { e.preventDefault(); d.cuePress(); });
    el.cue.addEventListener('pointerup', () => d.cueRelease());
    el.cue.addEventListener('pointerleave', () => d.cueRelease());
    el.sync.addEventListener('click', () => {
      if (!d.syncTo(this.other)) toast('Sync out of range - set BPM by tapping the BPM box first');
    });
    el.rev.addEventListener('click', () => d.setReverse(!d.reverse));
    el.brake.addEventListener('click', () => (d.playing ? d.brake(0.8) : d.spinup(0.8)));

    $('.loop-in', root).addEventListener('click', () => { d.loopIn(); $('.loop-in', root).classList.add('on'); });
    $('.loop-out', root).addEventListener('click', () => { d.loopOut(); });
    $('.reloop', root).addEventListener('click', () => d.setLoop(!d.loop.active));
    el.beatloops.forEach((b) => b.addEventListener('click', () => d.setLoop(true, parseFloat(b.dataset.beats))));

    $('.bendplus', root).addEventListener('pointerdown', () => d.bendStart(1));
    $('.bendplus', root).addEventListener('pointerup', () => d.bendEnd());
    $('.bendminus', root).addEventListener('pointerdown', () => d.bendStart(-1));
    $('.bendminus', root).addEventListener('pointerup', () => d.bendEnd());

    $('.keylock', root).addEventListener('click', () => toast('Key lock is coming in a later update'));
    $('.samplerbtn', root).addEventListener('click', () => { const p = $('#samplerPanel'); p.hidden = !p.hidden; });

    // FX: click toggles on/off; right-click picks the effect and amount.
    el.fxbtn.addEventListener('click', () => {
      const on = el.fxbtn.classList.toggle('on');
      if (on && d.fx.type === 'none') d.fx.setType('echo');
      d.fx.setAmount(on ? (this.fxAmount || 0.5) : 0);
      if (on) d.fx.setEchoBeats(0.75, d.effectiveBpm() || 120);
    });
    el.fxbtn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [
        { label: 'Effect: Echo', fn: () => { d.fx.setType('echo'); d.fx.setEchoBeats(0.75, d.effectiveBpm() || 120); } },
        { label: 'Effect: Flanger', fn: () => d.fx.setType('flanger') },
        { label: 'Effect: Reverb', fn: () => d.fx.setType('reverb') },
        { hr: true },
        { label: 'FX mix 25%', fn: () => { this.fxAmount = 0.25; if (el.fxbtn.classList.contains('on')) d.fx.setAmount(0.25); } },
        { label: 'FX mix 50%', fn: () => { this.fxAmount = 0.5; if (el.fxbtn.classList.contains('on')) d.fx.setAmount(0.5); } },
        { label: 'FX mix 75%', fn: () => { this.fxAmount = 0.75; if (el.fxbtn.classList.contains('on')) d.fx.setAmount(0.75); } }
      ]);
    });

    el.cueBtn.addEventListener('click', () => {
      const on = !el.cueBtn.classList.contains('on');
      el.cueBtn.classList.toggle('on', on);
      d.setCue(on);
    });
    $('.unload', root).addEventListener('click', () => {
      if (d.track) library.saveCues(d.track.path, d.hotCues);
      d.unload();
    });

    // Tempo: slider + click "TEMPO" label to cycle +-8/16/50%.
    el.pitchSlider.addEventListener('input', () => d.setPitch(parseFloat(el.pitchSlider.value)));
    $('.tempo-label', root).addEventListener('click', () => {
      const ranges = [0.08, 0.16, 0.5];
      const next = ranges[(ranges.indexOf(d.tempoRange) + 1) % ranges.length];
      d.setTempoRange(next);
      $$('.range-pct', root).forEach((s) => (s.textContent = Math.round(next * 100)));
      $$('.range-pct2', root).forEach((s) => (s.textContent = Math.round(next * 100)));
      toast('Tempo range ±' + Math.round(next * 100) + '%');
    });

    // Tap tempo on the BPM box.
    el.bpmBox.addEventListener('click', () => {
      const bpm = this.tap.tap();
      if (bpm) {
        d.setBpm(bpm);
        if (d.track) library.setBpm(d.track.path, bpm);
        toast('Deck ' + d.side + ' BPM tapped: ' + bpm);
      }
    });

    // Platter jog (vinyl scratch).
    let jogAngle = null;
    const angleOf = (e) => {
      const r = el.platter.getBoundingClientRect();
      return (Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2)) * 180) / Math.PI;
    };
    el.platter.addEventListener('pointerdown', (e) => { el.platter.setPointerCapture(e.pointerId); jogAngle = angleOf(e); d.jogStart(); });
    el.platter.addEventListener('pointermove', (e) => {
      if (jogAngle === null) return;
      const a = angleOf(e);
      let delta = a - jogAngle;
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      jogAngle = a;
      d.jogMove(delta);
    });
    const jogStop = () => { if (jogAngle !== null) { jogAngle = null; d.jogEnd(); } };
    el.platter.addEventListener('pointerup', jogStop);
    el.platter.addEventListener('pointercancel', jogStop);

    // Overview waveform seek.
    const ov = el.overview;
    const seekEvent = (e) => {
      if (!d.duration) return;
      const r = ov.getBoundingClientRect();
      d.seek(((e.clientX - r.left) / r.width) * d.duration);
    };
    let ovDrag = false;
    ov.addEventListener('pointerdown', (e) => { ovDrag = true; ov.setPointerCapture(e.pointerId); seekEvent(e); });
    ov.addEventListener('pointermove', (e) => ovDrag && seekEvent(e));
    ov.addEventListener('pointerup', () => (ovDrag = false));

    // Drop target.
    root.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/track-path')) { e.preventDefault(); root.classList.add('droptarget'); } });
    root.addEventListener('dragleave', () => root.classList.remove('droptarget'));
    root.addEventListener('drop', (e) => {
      e.preventDefault();
      root.classList.remove('droptarget');
      const t = library.trackByPath(e.dataTransfer.getData('text/track-path'));
      if (t) loadToDeck(this, t);
    });
  }

  syncState() {
    const d = this.deck, el = this.el;
    el.title.textContent = d.track ? d.track.title : '— load a track —';
    el.total.textContent = fmtTime(d.duration);
    el.bpm.textContent = d.effectiveBaseBpm() ? d.effectiveBpm().toFixed(0) : '---';
    el.play.classList.toggle('on', d.playing);
    el.play.innerHTML = d.playing ? '&#10074;&#10074;' : '&#9658;';
    el.play.classList.toggle('loading', d.loading);
    el.rev.classList.toggle('on', d.reverse);
    $('.reloop', this.root).classList.toggle('on', d.loop.active);
    this.root.classList.toggle('playing', d.playing);
    el.beatloops.forEach((b) => {
      b.classList.remove('on');
      if (d.loop.active && d.effectiveBaseBpm()) {
        const beats = Math.round((d.loop.end - d.loop.start) / (60 / d.effectiveBaseBpm()));
        if (parseFloat(b.dataset.beats) === beats) b.classList.add('on');
      }
    });
    renderMp();
  }

  update() {
    const d = this.deck, el = this.el;
    el.elapsed.textContent = fmtTime(d.position());
    const pct = (d.rate - 1) * 100;
    el.pitch.textContent = (pct >= 0 ? '+' : '') + pct.toFixed(1) + '%';
    el.disc.style.transform = 'rotate(' + (((d.position() / 1.8) * 360) % 360) + 'deg)';
    this.drawOverview();
  }

  drawOverview() {
    const d = this.deck, cv = this.el.overview, ctx = cv.getContext('2d');
    const w = (cv.width = cv.clientWidth), h = (cv.height = cv.clientHeight);
    ctx.clearRect(0, 0, w, h);
    if (!d.buffer || !d.peaks) {
      ctx.fillStyle = 'rgba(255,255,255,0.15)';
      ctx.fillRect(0, h / 2 - 1, w, 2);
      return;
    }
    const accent = getComputedStyle(this.root).getPropertyValue('--wave').trim() || getComputedStyle(document.body).getPropertyValue('--accent').trim();
    const N = d.peaks.length;
    const pos = d.position();
    if (d.loop.active) {
      ctx.fillStyle = 'rgba(255,225,77,0.18)';
      ctx.fillRect((d.loop.start / d.duration) * w, 0, ((d.loop.end - d.loop.start) / d.duration) * w, h);
    }
    for (let x = 0; x < w; x += 2) {
      const t = (x / w) * d.duration;
      const pk = d.peaks[Math.min(N - 1, Math.floor((t / d.duration) * N))];
      const bh = Math.max(1, pk * (h - 4));
      ctx.fillStyle = t < pos ? accent : 'rgba(230,230,240,0.5)';
      ctx.fillRect(x, (h - bh) / 2, 2, bh);
    }
    // Beat grid.
    const bpm = d.effectiveBaseBpm();
    if (bpm > 0) {
      const spb = 60 / bpm;
      ctx.fillStyle = 'rgba(255,255,255,0.25)';
      for (let t = 0; t < d.duration; t += spb * 4) ctx.fillRect((t / d.duration) * w, 0, 1, h);
    }
    ctx.fillStyle = '#00ff66';
    ctx.fillRect((d.cuePoint / d.duration) * w, 0, 2, h);
    ctx.fillStyle = '#ffcc00';
    d.hotCues.forEach((hc) => { if (hc != null) ctx.fillRect((hc / d.duration) * w, 0, 2, h); });
    ctx.fillStyle = '#ff2222';
    ctx.fillRect((pos / d.duration) * w - 1, 0, 2, h);
  }
}

const viewA = new DeckView(deckA, $('#deckA'), deckB);
const viewB = new DeckView(deckB, $('#deckB'), deckA);

// Mixer knobs: EQ/filter columns per deck, GAIN pair in the center (own data-deck).
$$('#mixer .knob').forEach((k) => {
  const side = k.dataset.deck || (k.closest('.mk-col') && k.closest('.mk-col').dataset.deck);
  if (!side) return;
  const d = side === 'A' ? deckA : deckB;
  const param = k.dataset.param;
  makeKnob(k, (v) => {
    if (param === 'gain') d.setGainDb(v);
    else if (param === 'high' || param === 'mid' || param === 'low') d.setEq(param, v);
    else if (param === 'filter') d.setFilter(v);
  });
});

// ---------- loading tracks ----------
async function loadToDeck(view, track, autoplay) {
  const d = view.deck;
  if (d.loading) return;
  if (d.track) library.saveCues(d.track.path, d.hotCues);
  d.loading = true;
  view.syncState();
  try {
    let ab;
    if (track.path.startsWith('yt:')) {
      const id = track.path.slice(3);
      const cached = await window.api.onlineCachePath(id);
      if (cached) {
        const res = await fetch(rel(cached));
        if (!res.ok) throw new Error('read failed');
        ab = await res.arrayBuffer();
      } else {
        const s = await window.api.onlineStream(id);
        const res = await fetch(s.url);
        if (!res.ok) throw new Error('read failed');
        // Download with a live % on the deck LCD, then keep it in the disk cache.
        const total = parseInt(res.headers.get('content-length') || '0', 10);
        const chunks = [];
        let got = 0;
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          got += value.length;
          if (total) $('.lcd-title', view.root).textContent = 'Downloading ' + Math.round((got / total) * 100) + '% - ' + track.title;
        }
        const buf = new Uint8Array(got);
        let off = 0;
        for (const c of chunks) { buf.set(c, off); off += c.length; }
        ab = buf.buffer;
        window.api.onlineCacheSave(id, ab.slice(0)).catch(() => {});
      }
    } else {
      const res = await fetch(rel(track.path));
      if (!res.ok) throw new Error('read failed');
      ab = await res.arrayBuffer();
    }
    const bpm = await d.load(track, ab);
    library.addHistory(track.path);
    if (bpm && !track.bpm) { track.bpm = bpm; library.save(false); }
    if (!track.key) {
      try {
        const key = detectKey(d.buffer);
        if (key) { track.key = key; library.save(false); renderBrowserSoft(); }
      } catch {}
    }
    d._counted = false;
    if (autoplay) d.play();
    toast('Deck ' + d.side + ' ' + track.title);
  } catch (e) {
    console.warn(e);
    toast('Could not load ' + track.title + ' (unsupported or missing file)');
    d.unload();
  }
}

[deckA, deckB].forEach((d) => {
  const origEmit = d._emit.bind(d);
  d._emit = () => {
    if (d.playing && d.track && !d._counted) {
      d._counted = true;
      library.incrementPlays(d.track.path);
    }
    if (d.track) library.saveCues(d.track.path, d.hotCues);
    origEmit();
  };
});

// ---------- focused deck transport (mixer + mini player) ----------
let lastDeckView = viewA;
$('#deckA').addEventListener('pointerdown', () => { lastDeckView = viewA; renderMp(); }, true);
$('#deckB').addEventListener('pointerdown', () => { lastDeckView = viewB; renderMp(); }, true);

function focusedDeck() { return lastDeckView.deck; }
function playNextTrack(deck) {
  const list = currentList.length ? currentList : library.sort(library.tracks, 'title', false);
  if (!list.length || !deck.track) return;
  const idx = list.findIndex((t) => t.path === deck.track.path);
  const next = list[idx + 1] || list[0];
  loadToDeck(deck.side === 'A' ? viewA : viewB, next, true);
}
$('#mxPlay').addEventListener('click', () => focusedDeck().togglePlay());
// Center |< button = CUE: playing -> stop and return to cue point; paused -> hold to preview.
const mxPrevBtn = $('#mxPrev');
mxPrevBtn.title = 'Cue (hold to preview)';
mxPrevBtn.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  mxPrevBtn.classList.add('on');
  focusedDeck().cuePress();
});
const mxPrevOff = () => { mxPrevBtn.classList.remove('on'); focusedDeck().cueRelease(); };
mxPrevBtn.addEventListener('pointerup', mxPrevOff);
mxPrevBtn.addEventListener('pointerleave', mxPrevOff);
$('#mxNext').addEventListener('click', () => playNextTrack(focusedDeck()));
$('#mpPlay').addEventListener('click', () => focusedDeck().togglePlay());
$('#mpPrev').addEventListener('click', () => focusedDeck().seek(0));
$('#mpNext').addEventListener('click', () => playNextTrack(focusedDeck()));
function deckPath(d) { return d.track ? d.track.path : ''; }

function renderMp() {
  const d = focusedDeck();
  $('#mpTitle').textContent = d.track ? d.track.title + ' — ' + d.track.artist : '-';
  $('#mpPlay').innerHTML = d.playing ? '&#10074;&#10074;' : '&#9658;';
  $('#mxPlay').innerHTML = d.playing ? '&#10074;&#10074;' : '&#9658;';
  $('#mxPlay').classList.toggle('on', d.playing);
}

// Mini player animated bars.
(function buildMpBars() {
  const wrap = $('#mpBars');
  for (let i = 0; i < 9; i++) {
    const b = document.createElement('i');
    b.style.animationDelay = (i * 0.09) + 's';
    b.style.animationDuration = (0.7 + (i % 4) * 0.13) + 's';
    wrap.appendChild(b);
  }
})();

// ---------- mixer ----------
$('#masterVol').addEventListener('input', (e) => engine.setMasterVolume(parseFloat(e.target.value)));
$('#xfader').addEventListener('input', (e) => engine.setCrossfader(parseFloat(e.target.value)));
$('#xcurve').addEventListener('change', (e) => { engine.setCurve(e.target.value); settings.curve = e.target.value; saveSettings(); });

const CUE_VOLS = [0.5, 1, 1.5];
let cueVolIdx = 1;
$('#btnCueMaster').addEventListener('click', () => {
  cueVolIdx = (cueVolIdx + 1) % CUE_VOLS.length;
  engine.setCueVolume(CUE_VOLS[cueVolIdx]);
  toast('Cue volume ' + Math.round(CUE_VOLS[cueVolIdx] * 100) + '%');
});

function drawVu(canvas, level) {
  const ctx = canvas.getContext('2d');
  const w = (canvas.width = canvas.clientWidth || 13), h = (canvas.height = canvas.clientHeight || 86);
  ctx.clearRect(0, 0, w, h);
  const bars = 10, seg = 6, gap = 2.4;
  const lit = Math.round(level * bars);
  for (let i = 0; i < bars; i++) {
    const y = h - (i + 1) * (seg + gap) + gap;
    ctx.fillStyle = i < lit ? (i >= 8 ? '#d81e1e' : i >= 6 ? '#f5a400' : '#2fd42f') : 'rgba(255,255,255,.07)';
    ctx.fillRect(0.5, y, w - 1, seg);
  }
}

// ---------- recording ----------
let recInterval = null;
async function toggleRecording() {
  const on = !engine.recording;
  if (on) {
    await engine.startRecording(settings.recFmt || 'webm', settings.recLimit || 0);
    toast('Recording the mix...');
  } else {
    const rec = await engine.stopRecording();
    if (rec) {
      const p = await window.api.saveRecording(rec.name, rec.buffer);
      toast('Mix saved: ' + p, 5000);
    }
    renderRecordings();
  }
  syncRecUi();
}
function syncRecUi() {
  const on = engine.recording;
  $('#btnRec').classList.toggle('on', on);
  $('#btnRec2').classList.toggle('on', on);
  $('#btnRec2').textContent = on ? '■ STOP RECORDING' : '● START RECORDING';
  $('#recTime').hidden = !on;
  $('#recTime2').hidden = !on;
  clearInterval(recInterval);
  if (on) {
    recInterval = setInterval(() => {
      const t = fmtTime((Date.now() - engine.recStartedAt) / 1000);
      $('#recTime').textContent = t;
      $('#recTime2').textContent = t;
    }, 500);
  }
}
$('#btnRec').addEventListener('click', toggleRecording);
$('#btnRec2').addEventListener('click', toggleRecording);
$('#btnOpenRec').addEventListener('click', async () => window.api.openPath(await window.api.recDir()));

async function renderRecordings() {
  const list = await window.api.listRecordings();
  const host = $('#recordingsList');
  if (!list.length) { host.innerHTML = '<p class="dim">No mixes recorded yet.</p>'; return; }
  const table = document.createElement('table');
  table.innerHTML = '<thead><tr><th>File</th><th>Size</th><th>When</th><th></th></tr></thead>';
  const tb = document.createElement('tbody');
  list.forEach((r) => {
    const tr = document.createElement('tr');
    const play = document.createElement('button'); play.className = 'tiny'; play.textContent = '▶';
    play.title = 'Preview on Deck A';
    play.addEventListener('click', () => loadToDeck(viewA, { path: r.path, title: r.name, artist: 'Recording', album: '', duration: 0 }));
    const open = document.createElement('button'); open.className = 'tiny'; open.textContent = 'FOLDER';
    open.addEventListener('click', () => window.api.openPath(r.path));
    const del = document.createElement('button'); del.className = 'tiny danger'; del.textContent = '✕';
    del.addEventListener('click', async () => { if (confirm('Delete ' + r.name + '?')) { await window.api.deleteRecording(r.path); renderRecordings(); } });
    const td = document.createElement('td');
    td.append(play, ' ', open, ' ', del);
    tr.innerHTML = '<td></td><td>' + (r.size / 1048576).toFixed(1) + ' MB</td><td class="dim">' + fmtAgo(r.mtime) + '</td>';
    tr.children[0].textContent = r.name;
    tr.appendChild(td);
    tb.appendChild(tr);
  });
  table.appendChild(tb);
  host.innerHTML = '';
  host.appendChild(table);
}

// ---------- automix (AUTO FADE) ----------
let autofading = false;
engine.automix = false;
$('#chkAutofade').addEventListener('change', (e) => {
  engine.automix = e.target.checked;
  settings.automix = engine.automix;
  saveSettings();
  toast(engine.automix ? 'Auto Fade ON - mixes to the next track automatically' : 'Auto Fade OFF');
});
$('#autofadeSecs').addEventListener('change', (e) => { settings.autofade = parseFloat(e.target.value); saveSettings(); });

async function automixNext(fromDeck) {
  if (autofading) return;
  const target = fromDeck === deckA ? deckB : deckA;
  const targetView = fromDeck === deckA ? viewB : viewA;
  if (target.playing || target.loading) return;
  let nextPath = library.db.queue.length ? library.queueShift() : null;
  if (!nextPath) {
    const list = currentList.length ? currentList : library.sort(library.tracks, 'title', false);
    if (!list.length) return;
    const idx = fromDeck.track ? list.findIndex((t) => t.path === fromDeck.track.path) : -1;
    nextPath = (list[idx + 1] || list[0]).path;
  }
  const track = library.trackByPath(nextPath);
  if (!track) return;
  autofading = true;
  await loadToDeck(targetView, track, true);
  engine.autofadeTo(target.side === 'A' ? 0 : 1, settings.autofade || 5, () => { autofading = false; });
  $('#xfader').value = target.side === 'A' ? 0 : 1;
}
[deckA, deckB].forEach((d) => {
  d.onEnded = (deck) => { if (engine.automix) automixNext(deck); renderMp(); };
});

// ---------- theme ----------
const THEMES = ['orange', 'aqua', 'lime', 'pink', 'purple'];
const THEME_COLORS = { orange: '#ff7a00', aqua: '#00ccff', lime: '#00e000', pink: '#ff0099', purple: '#a64dff' };
function applyTheme(name) {
  document.body.dataset.theme = name;
  $$('#themeDots .dot, #themeDots2 .dot').forEach((d) => d.classList.toggle('sel', d.dataset.theme === name));
  settings.theme = name;
  saveSettings();
}
THEMES.forEach((t) => {
  for (const hostId of ['#themeDots', '#themeDots2']) {
    const dot = document.createElement('div');
    dot.className = 'dot';
    dot.dataset.theme = t;
    dot.style.background = THEME_COLORS[t];
    dot.title = t;
    dot.addEventListener('click', () => applyTheme(t));
    $(hostId).appendChild(dot);
  }
});

// ---------- settings ----------
let settings = {};
function saveSettings() { library.db.settings = settings; library.save(false); }
function applySettings() {
  engine.setCurve(settings.curve || 'smooth');
  engine.setVolumeBoost(settings.boost || 0);
  engine.setLimiterRelease(settings.limiterRel || 100);
  [deckA, deckB].forEach((d) => {
    d.filterResonance = settings.resonance != null ? settings.resonance : 0.7;
    d.filterOrder = settings.order || 2;
    d.replayGainOn = !!settings.replayGain;
    d.setTempoRange(settings.tempoRange || 0.5);
  });
  if (settings.cueDevice) engine.setCueDevice(settings.cueDevice);
  if (settings.split) { engine.setSplitMode(true); $('#setSplit').checked = true; }
  if (settings.eqBands) settings.eqBands.forEach((v, i) => engine.setEq10Band(i, v));
  if (settings.eqOn === false) engine.setEq10Enabled(false);
  window.api.keepScreenOn(!!settings.keepScreen);
  applyTheme(settings.theme || 'orange');
  if (settings.automix) { engine.automix = true; $('#chkAutofade').checked = true; }
  $('#autofadeSecs').value = String(settings.autofade || 5);
}

async function renderSettingsView() {
  const ul = $('#folderList');
  ul.innerHTML = '';
  for (const f of library.db.folders) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = f;
    const x = document.createElement('span');
    x.className = 'x';
    x.textContent = 'remove';
    x.addEventListener('click', () => { library.removeFolder(f); renderSettingsView(); });
    li.append(name, x);
    ul.appendChild(li);
  }
  try { await navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => s.getTracks().forEach((t) => t.stop())); } catch {}
  const outs = await engine.listOutputs();
  const sel = $('#cueDevice');
  sel.innerHTML = '<option value="">Same as speakers</option>';
  outs.forEach((o) => {
    const opt = document.createElement('option');
    opt.value = o.id;
    opt.textContent = o.label;
    sel.appendChild(opt);
  });
  sel.value = settings.cueDevice || '';
  $('#setSplit').checked = !!settings.split;
}

$('#setAddFolder').addEventListener('click', async () => { if (await library.addFolders()) { rescan(); renderSettingsView(); } });
$('#setRescan').addEventListener('click', () => rescan());
$('#setReso').addEventListener('input', (e) => { settings.resonance = parseFloat(e.target.value); $('#setResoVal').textContent = settings.resonance.toFixed(1); [deckA, deckB].forEach((d) => (d.filterResonance = settings.resonance)); saveSettings(); });
$('#setOrder').addEventListener('change', (e) => { settings.order = parseInt(e.target.value); [deckA, deckB].forEach((d) => (d.filterOrder = settings.order)); saveSettings(); });
$('#setBoost').addEventListener('input', (e) => { settings.boost = parseFloat(e.target.value); $('#setBoostVal').textContent = settings.boost.toFixed(1) + ' dB'; engine.setVolumeBoost(settings.boost); saveSettings(); });
$('#setLimitRel').addEventListener('input', (e) => { settings.limiterRel = parseInt(e.target.value); $('#setLimitRelVal').textContent = settings.limiterRel + ' ms'; engine.setLimiterRelease(settings.limiterRel); saveSettings(); });
$('#setReplayGain').addEventListener('change', (e) => { settings.replayGain = e.target.checked; [deckA, deckB].forEach((d) => { d.replayGainOn = settings.replayGain; d.setGainDb(d.gainDb); }); saveSettings(); });
$('#setRecFmt').addEventListener('change', (e) => { settings.recFmt = e.target.value; saveSettings(); });
$('#setRecLimit').addEventListener('change', (e) => { settings.recLimit = parseInt(e.target.value) || 0; saveSettings(); });
$('#setKeepScreen').addEventListener('change', (e) => { settings.keepScreen = e.target.checked; window.api.keepScreenOn(settings.keepScreen); saveSettings(); });
$('#setSplit').addEventListener('change', (e) => { settings.split = e.target.checked; engine.setSplitMode(settings.split); saveSettings(); toast(settings.split ? 'Split: master LEFT, cue RIGHT' : 'Split off'); });
$('#cueDevice').addEventListener('change', (e) => { settings.cueDevice = e.target.value; engine.setCueDevice(e.target.value); saveSettings(); });
$('#setCueVol').addEventListener('input', (e) => engine.setCueVolume(parseFloat(e.target.value)));
$('#btnResetData').addEventListener('click', async () => {
  if (!confirm('Delete the whole Moximix DJ database (ratings, playlists, history)? Music files stay.')) return;
  library.db = { version: 1, folders: library.db.folders, tracks: {}, playlists: [], queue: [], history: [], sampler: null, settings: {} };
  await library.flush();
  location.reload();
});

async function rescan() {
  const st = $('#scanStatus');
  st.textContent = 'Scanning...';
  const total = await library.scan((done, of) => { st.textContent = 'Reading tags ' + done + '/' + of; });
  st.textContent = 'Scan complete: ' + total + ' audio files';
  renderBrowser();
}

// ---------- 10-band EQ (effects view) ----------
const EQ_FREQS = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
const EQ_PRESETS = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass: [7, 6, 5, 3, 1, 0, 0, 0, 0, 0],
  vocal: [-2, -3, -1, 1, 3, 4, 4, 2, 0, 1],
  dance: [5, 4, 2, 0, -1, -1, 1, 3, 4, 4],
  rock: [4, 3, 1, -1, -2, 0, 2, 4, 5, 5],
  treble: [0, 0, 0, 0, 0, 1, 3, 5, 6, 7]
};
function buildEqView() {
  const wrap = $('#eqBands');
  wrap.innerHTML = '';
  EQ_FREQS.forEach((f, i) => {
    const div = document.createElement('div');
    div.className = 'eq-band';
    const val = document.createElement('span');
    val.className = 'bval';
    val.textContent = (settings.eqBands && settings.eqBands[i]) || 0;
    const input = document.createElement('input');
    input.type = 'range';
    input.min = -12; input.max = 12; input.step = 0.5;
    input.value = (settings.eqBands && settings.eqBands[i]) || 0;
    input.addEventListener('input', () => {
      val.textContent = input.value;
      engine.setEq10Band(i, parseFloat(input.value));
      settings.eqBands = $$('#eqBands input').map((x) => parseFloat(x.value));
      $('#eqPreset').value = '';
      saveSettings();
    });
    const lab = document.createElement('span');
    lab.className = 'blabel';
    lab.textContent = f;
    div.append(val, input, lab);
    wrap.appendChild(div);
  });
  $('#eqOn').checked = settings.eqOn !== false;
}
$('#eqOn').addEventListener('change', (e) => { settings.eqOn = e.target.checked; engine.setEq10Enabled(settings.eqOn); saveSettings(); });
$('#eqReset').addEventListener('click', () => { engine.resetEq10(); settings.eqBands = null; buildEqView(); saveSettings(); });
$('#eqPreset').addEventListener('change', (e) => {
  const p = EQ_PRESETS[e.target.value];
  if (!p) return;
  p.forEach((v, i) => engine.setEq10Band(i, v));
  settings.eqBands = p.slice();
  buildEqView();
  $('#eqPreset').value = e.target.value;
  saveSettings();
});

// ---------- sampler UI ----------
function buildSampler() {
  const wrap = $('#pads');
  wrap.innerHTML = '';
  sampler.pads.forEach((p, i) => {
    const el = document.createElement('div');
    el.className = 'pad';
    el.dataset.i = i;
    el.innerHTML = '<span class="pname">PAD ' + (i + 1) + '</span><span class="pmode"></span>';
    el.addEventListener('pointerdown', () => sampler.padDown(i));
    el.addEventListener('pointerup', () => sampler.padUp(i));
    el.addEventListener('pointerleave', () => sampler.padUp(i));
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); padMenu(e, i); });
    wrap.appendChild(el);
  });
  sampler.onState = syncSampler;
  syncSampler();
}
function syncSampler() {
  $$('#pads .pad').forEach((el) => {
    const p = sampler.pads[parseInt(el.dataset.i)];
    el.classList.toggle('loaded', !!p.buffer);
    el.classList.toggle('playing', p.playing);
    el.classList.toggle('recording', sampler.recording && sampler.recordingPad === p.i);
    $('.pname', el).textContent = p.name || 'PAD ' + (p.i + 1);
    $('.pmode', el).textContent = p.buffer ? p.mode.toUpperCase() : 'empty';
  });
  library.db.sampler = sampler.serialize();
  library.save(false);
}
function padMenu(e, i) {
  const p = sampler.pads[i];
  showMenu(e.clientX, e.clientY, [
    { label: 'Load sample file...', fn: async () => { const files = await window.api.pickAudioFiles(); if (files[0]) sampler.loadFile(i, files[0]); } },
    sampler.recording && sampler.recordingPad === i
      ? { label: 'Stop recording to pad', fn: () => sampler.stopRecordToPad() }
      : { label: 'Record from mix', fn: () => { sampler.recordToPad(i); toast('Recording the mix into pad ' + (i + 1) + ' - right-click the pad to stop'); } },
    { hr: true },
    { label: 'Mode: trigger (choke)', fn: () => sampler.setMode(i, 'trigger') },
    { label: 'Mode: loop', fn: () => sampler.setMode(i, 'loop') },
    { label: 'Mode: gate (hold)', fn: () => sampler.setMode(i, 'gate') },
    { hr: true },
    { label: 'Trim...', fn: () => openPadTrim(i), disabled: !p.buffer },
    { label: 'Clear pad', fn: () => sampler.clearPad(i), disabled: !p.buffer }
  ]);
}
let trimPad = -1;
function openPadTrim(i) {
  trimPad = i;
  const p = sampler.pads[i];
  $('#padTrim').hidden = false;
  $('#padTrimName').textContent = p.name;
  $('#trimStart').value = p.trimStart;
  $('#trimEnd').value = p.trimEnd;
}
$('#trimStart').addEventListener('input', () => { if (trimPad >= 0) sampler.setTrim(trimPad, parseFloat($('#trimStart').value), parseFloat($('#trimEnd').value)); });
$('#trimEnd').addEventListener('input', () => { if (trimPad >= 0) sampler.setTrim(trimPad, parseFloat($('#trimStart').value), parseFloat($('#trimEnd').value)); });
$('#trimClose').addEventListener('click', () => { $('#padTrim').hidden = true; trimPad = -1; library.save(true); });
$('#btnSamplerStop').addEventListener('click', () => sampler.stopAll());
$('#samplerVol').addEventListener('input', (e) => sampler.setMasterVolume(parseFloat(e.target.value)));

// ---------- context menu ----------
function showMenu(x, y, items) {
  const m = $('#contextMenu');
  m.innerHTML = '';
  items.forEach((it) => {
    if (it.hr) { m.appendChild(document.createElement('hr')); return; }
    const d = document.createElement('div');
    d.className = 'mi';
    d.textContent = it.label;
    if (it.disabled) d.style.opacity = 0.4;
    else d.addEventListener('click', () => { m.hidden = true; it.fn(); });
    m.appendChild(d);
  });
  m.hidden = false;
  requestAnimationFrame(() => {
    const r = m.getBoundingClientRect();
    m.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
    m.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
  });
}
document.addEventListener('click', (e) => { if (!$('#contextMenu').contains(e.target)) $('#contextMenu').hidden = true; });

function trackMenu(e, track, view) {
  const items = [
    { label: 'Load on Deck A', fn: () => loadToDeck(viewA, track) },
    { label: 'Load on Deck B', fn: () => loadToDeck(viewB, track) },
    { label: 'Play next', fn: () => library.queueAddNext(track.path) },
    { label: 'Add to queue', fn: () => library.queueAdd(track.path) },
    (track.rating || 0) >= 4
      ? { label: 'Remove from favorites', fn: () => library.setRating(track.path, 0) }
      : { label: 'Add to favorites', fn: () => library.setRating(track.path, 5) },
    { hr: true }
  ];
  library.db.playlists.forEach((pl) => {
    items.push({ label: 'Add to "' + pl.name + '"', fn: () => library.playlistAdd(pl.id, track.path) });
  });
  items.push({ label: 'New playlist with this', fn: () => { const pl = library.createPlaylist(track.title); library.playlistAdd(pl.id, track.path); } });
  if (view === 'playlist' && browserState.playlistId) {
    items.push({ hr: true });
    items.push({ label: 'Remove from this playlist', fn: () => library.playlistRemove(browserState.playlistId, track.path) });
  }
  items.push({ hr: true });
  items.push({ label: 'Show in folder', fn: () => window.api.openPath(track.path) });
  showMenu(e.clientX, e.clientY, items);
}

// ---------- online music ----------
const onlineState = { query: '', results: [], searching: false };

function onlineTrack(item) {
  // Persist an online result as a library track keyed by yt:<videoId>.
  const p = 'yt:' + item.id;
  if (!library.db.tracks[p]) {
    library.db.tracks[p] = {
      path: p, ytId: item.id, source: 'online', title: item.title, artist: item.artist || 'Unknown Artist',
      album: item.album || '', genre: '', year: 0, trackNo: 0, duration: item.duration || 0,
      bpm: 0, key: '', rating: 0, plays: 0, addedAt: Date.now(), scanned: true
    };
    library.save(false);
  }
  return library.db.tracks[p];
}

async function runOnlineSearch() {
  const q = $('#searchBox').value.trim();
  if (!q || onlineState.searching) return;
  onlineState.query = q;
  onlineState.searching = true;
  renderBrowser();
  try {
    onlineState.results = await window.api.onlineSearch(q);
    // Speed: fully download the top 3 in the background; resolve URLs for the rest.
    onlineState.results.slice(0, 3).forEach((r) => prefetchOnline(r.id));
    onlineState.results.slice(3).forEach((r) => window.api.onlinePrefetch(r.id));
  } catch (e) {
    console.warn(e);
    onlineState.results = [];
    toast('Online search failed - check internet connection');
  }
  onlineState.searching = false;
  renderBrowser();
}

// Online results render inside the same library table, below the local matches.
function onlineSection() {
  const wrap = document.createElement('div');
  const sep = document.createElement('table');
  sep.className = 'tracks';
  sep.innerHTML = '<tbody><tr class="online-sep"><td colspan="7">&#9729; ONLINE - YouTube Music' + (onlineState.searching ? ' <span class="online-spin"></span>' : onlineState.results.length ? '' : ' - no results') + '</td></tr></tbody>';
  wrap.appendChild(sep);
  if (!onlineState.results.length) return wrap;
  const table = document.createElement('table');
  table.className = 'tracks';
  const tb = document.createElement('tbody');
  onlineState.results.forEach((r, i) => {
    const tr = document.createElement('tr');
    tr.className = 'online-row';
    const cells = ['\u2601', r.title, r.artist, '', fmtTime(r.duration), '', ''];
    cells.forEach((c) => { const td = document.createElement('td'); td.textContent = c; tr.appendChild(td); });
    const loadTd = tr.lastChild;
    const a = document.createElement('button'); a.className = 'loadbtn a'; a.textContent = 'A'; a.title = 'Load on Deck A';
    a.addEventListener('click', (e) => { e.stopPropagation(); loadToDeck(viewA, onlineTrack(r)); });
    const b = document.createElement('button'); b.className = 'loadbtn b'; b.textContent = 'B'; b.title = 'Load on Deck B';
    b.addEventListener('click', (e) => { e.stopPropagation(); loadToDeck(viewB, onlineTrack(r)); });
    loadTd.append(a, ' ', b);
    tr.addEventListener('dblclick', () => loadToDeck(lastDeckView, onlineTrack(r)));
    tr.addEventListener('contextmenu', (e) => { e.preventDefault(); trackMenu(e, onlineTrack(r), 'online'); });
    tb.appendChild(tr);
  });
  table.appendChild(tb);
  wrap.appendChild(table);
  return wrap;
}

// Background full-download of one online track into the disk cache.
async function prefetchOnline(id) {
  try {
    if (await window.api.onlineCachePath(id)) return;
    const s = await window.api.onlineStream(id);
    const res = await fetch(s.url);
    if (!res.ok) return;
    const ab = await res.arrayBuffer();
    await window.api.onlineCacheSave(id, ab);
  } catch { /* prefetch is best-effort */ }
}

// ---------- browser ----------
const browserState = { cat: 'all', sort: 'title', reverse: false, search: '', groupValue: null, folderPrefix: null, playlistId: null };
let currentList = [];
let selectedTrack = null;

$$('#libSide .side-cat').forEach((t) => t.addEventListener('click', () => {
  const cat = t.dataset.cat;
  if (cat === 'recordings') { switchView('record'); return; }
  browserState.cat = cat;
  browserState.groupValue = null;
  browserState.folderPrefix = null;
  browserState.playlistId = null;
  $$('#libSide .side-cat').forEach((x) => x.classList.toggle('active', x === t));
  renderBrowser();
}));
$('#searchBox').addEventListener('input', (e) => { browserState.search = e.target.value; renderBrowserSoft(); });
$('#searchBox').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); runOnlineSearch(); }
  if (e.key === 'Escape') {
    e.target.value = ''; browserState.search = ''; renderBrowserSoft(); e.target.blur();
  }
});

// The search box floats over the table and appears only while searching.
function updateSearchVis() {
  const show = document.activeElement === $('#searchBox') || !!$('#searchBox').value || onlineState.searching || onlineState.results.length > 0;
  $('#searchFloat').hidden = !show;
  $('#browserContent').classList.toggle('with-search', !!show);
}
['focus', 'blur'].forEach((ev) => $('#searchBox').addEventListener(ev, () => setTimeout(updateSearchVis, 0)));
// Typing anywhere jumps into search (capture phase, so deck hotkeys yield); Escape leaves it.
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target.tagName || '').toUpperCase();
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(tag)) return;
  if (e.key.length === 1 && /[a-z0-9 ]/i.test(e.key)) {
    e.stopImmediatePropagation();
    // Unhide first: a display:none input cannot take focus.
    $('#searchFloat').hidden = false;
    $('#browserContent').classList.add('with-search');
    $('#searchBox').focus();
  }
}, true);
$('#sortSel').addEventListener('change', (e) => { browserState.sort = e.target.value; renderBrowser(); });
$('#btnAddFolder').addEventListener('click', async () => { if (await library.addFolders()) rescan(); });
$('#btnRescan').addEventListener('click', () => rescan());

async function playAll(shuffle) {
  const list = shuffle ? currentList.slice().sort(() => Math.random() - 0.5) : currentList;
  if (!list.length) return;
  library.db.queue = list.slice(1).map((t) => t.path);
  library.save(true);
  await loadToDeck(viewA, list[0], true);
  toast((shuffle ? 'Shuffle all: ' : 'Play all: ') + list.length + ' tracks queued');
}

function starRow(track) {
  const span = document.createElement('span');
  span.className = 'stars';
  const r = track.rating || 0;
  for (let i = 1; i <= 5; i++) {
    const s = document.createElement('span');
    s.textContent = i <= r ? '★' : '☆';
    s.addEventListener('click', (e) => { e.stopPropagation(); library.setRating(track.path, i === r ? 0 : i); });
    span.appendChild(s);
  }
  return span;
}

function trackTable(list, view) {
  currentList = list;
  const wrap = document.createElement('div');
  if (!list.length) {
    wrap.innerHTML = '<p class="dim" style="padding:20px">Nothing here yet. Add a folder with your music (top right), then RESCAN.</p>';
    return wrap;
  }
  const table = document.createElement('table');
  table.className = 'tracks';

  const tb = document.createElement('tbody');
  const cap = Math.min(list.length, 800);
  for (let i = 0; i < cap; i++) {
    const t = list[i];
    const tr = document.createElement('tr');
    tr.draggable = true;
    tr.classList.add('track-row');
    if ((deckA.track && deckA.track.path === t.path) || (deckB.track && deckB.track.path === t.path)) tr.classList.add('ondeck');
    const cells = [i + 1, t.title, t.artist, t.bpm ? Math.round(t.bpm) : '', fmtTime(t.duration), t.key || '', t.genre || ''];
    cells.forEach((c) => { const td = document.createElement('td'); td.textContent = c == null ? '' : c; tr.appendChild(td); });
    const loadTd = tr.lastChild;
    const a = document.createElement('button'); a.className = 'loadbtn a'; a.textContent = 'A'; a.title = 'Load on Deck A';
    a.addEventListener('click', (e) => { e.stopPropagation(); loadToDeck(viewA, t); });
    const b = document.createElement('button'); b.className = 'loadbtn b'; b.textContent = 'B'; b.title = 'Load on Deck B';
    b.addEventListener('click', (e) => { e.stopPropagation(); loadToDeck(viewB, t); });
    loadTd.append(a, ' ', b);
    tr.addEventListener('dblclick', () => loadToDeck(lastDeckView, t));
    tr.addEventListener('click', () => { $$('#browserContent tr.selected').forEach((x) => x.classList.remove('selected')); tr.classList.add('selected'); selectedTrack = t; });
    tr.addEventListener('contextmenu', (e) => { e.preventDefault(); selectedTrack = t; trackMenu(e, t, view); });
    tr.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/track-path', t.path));
    tb.appendChild(tr);
  }
  if (list.length > cap) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td colspan="7" class="dim">... and ' + (list.length - cap) + ' more (use search)</td>';
    tb.appendChild(tr);
  }
  table.appendChild(tb);
  wrap.appendChild(table);
  return wrap;
}

function groupCards(pairs, onPick) {
  const grid = document.createElement('div');
  grid.className = 'group-grid';
  pairs.forEach(([name, tracks]) => {
    const card = document.createElement('div');
    card.className = 'group-card';
    const gn = document.createElement('div'); gn.className = 'gname'; gn.textContent = name;
    const gs = document.createElement('div'); gs.className = 'gsub'; gs.textContent = tracks.length + ' songs';
    card.append(gn, gs);
    card.addEventListener('click', () => onPick(name));
    grid.appendChild(card);
  });
  return grid;
}

function crumb(text, fn) {
  const c = document.createElement('a');
  c.className = 'crumb';
  c.textContent = '‹ ' + text;
  c.addEventListener('click', fn);
  return c;
}

function applyView(list) {
  return library.sort(library.search(list, browserState.search), browserState.sort, browserState.reverse);
}

function renderBrowser() {
  renderBrowserInner();
  updateSearchVis();
}

function renderBrowserInner() {
  const host = $('#browserContent');
  host.innerHTML = '';
  const st = browserState;
  $('#libStats').textContent = library.tracks.length + ' songs';
  $('#allCount').textContent = library.tracks.length;

  if (st.cat === 'all') {
    host.appendChild(trackTable(applyView(library.tracks), 'songs'));
    if (onlineState.searching || onlineState.results.length) {
      host.appendChild(onlineSection());
    } else {
      const tip = document.createElement('p');
      tip.className = 'dim';
      tip.style.cssText = 'padding:6px 10px;font-size:10.5px';
      tip.innerHTML = '&#9729; Tip: type any song name above and press Enter - online results appear right here and load straight onto the decks.';
      host.appendChild(tip);
    }
  } else if (st.cat === 'favorites') {
    host.appendChild(trackTable(applyView(library.tracks.filter((t) => (t.rating || 0) >= 4)), 'songs'));
  } else if (st.cat === 'recent') {
    const paths = [...new Set(library.db.history.map((h) => h.path))];
    const list = paths.map((p) => library.trackByPath(p)).filter(Boolean);
    host.appendChild(trackTable(library.search(list, st.search), 'songs'));
  } else if (st.cat === 'most') {
    const list = library.tracks.filter((t) => (t.plays || 0) > 0);
    host.appendChild(trackTable(library.search(list.sort((a, b) => (b.plays || 0) - (a.plays || 0)), st.search), 'songs'));
  } else if (st.cat === 'playlists') {
    if (!st.playlistId) {
      const grid = document.createElement('div');
      grid.className = 'group-grid';
      library.db.playlists.forEach((pl) => {
        const card = document.createElement('div');
        card.className = 'group-card';
        const gn = document.createElement('div'); gn.className = 'gname'; gn.textContent = pl.name;
        const gs = document.createElement('div'); gs.className = 'gsub'; gs.textContent = pl.tracks.length + ' songs';
        card.append(gn, gs);
        card.addEventListener('click', () => { st.playlistId = pl.id; renderBrowser(); });
        card.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          showMenu(e.clientX, e.clientY, [
            { label: 'Rename', fn: () => { const n = prompt('Playlist name', pl.name); if (n) library.renamePlaylist(pl.id, n); } },
            { label: 'Delete playlist', fn: () => { if (confirm('Delete playlist "' + pl.name + '"?')) library.deletePlaylist(pl.id); } }
          ]);
        });
        grid.appendChild(card);
      });
      const add = document.createElement('div');
      add.className = 'group-card';
      add.innerHTML = '<div class="gname">+ New playlist</div>';
      add.addEventListener('click', () => { const n = prompt('Playlist name', 'My Playlist'); if (n !== null) library.createPlaylist(n); });
      grid.appendChild(add);
      host.appendChild(grid);
      return;
    }
    const pl = library.db.playlists.find((p) => p.id === st.playlistId);
    host.appendChild(crumb('playlists / ' + (pl ? pl.name : '?'), () => { st.playlistId = null; renderBrowser(); }));
    const list = (pl ? pl.tracks : []).map((p) => library.trackByPath(p)).filter(Boolean);
    host.appendChild(trackTable(applyView(list), 'playlist'));
  } else if (st.cat === 'folders') {
    if (!st.folderPrefix) {
      const byDir = new Map();
      library.tracks.forEach((t) => {
        const dir = t.path.replace(/[\\/][^\\/]+$/, '');
        if (!byDir.has(dir)) byDir.set(dir, []);
        byDir.get(dir).push(t);
      });
      host.appendChild(groupCards([...byDir.entries()].sort((a, b) => a[0].localeCompare(b[0])), (name) => { st.folderPrefix = name; renderBrowser(); }));
      return;
    }
    host.appendChild(crumb('folders / ' + st.folderPrefix, () => { st.folderPrefix = null; renderBrowser(); }));
    host.appendChild(trackTable(applyView(library.tracks.filter((t) => t.path.startsWith(st.folderPrefix))), 'songs'));
  } else if (st.cat === 'queue') {
    const bar = document.createElement('div');
    bar.style.padding = '8px';
    const clear = document.createElement('button');
    clear.className = 'tiny';
    clear.textContent = 'CLEAR QUEUE';
    clear.addEventListener('click', () => library.queueClear());
    bar.appendChild(clear);
    host.appendChild(bar);
    const list = library.db.queue.map((p) => library.trackByPath(p)).filter(Boolean);
    const tbl = trackTable(list, 'queue');
    host.appendChild(tbl);
  }
}

// Soft re-render used while typing in search: keeps scroll position.
let renderQueued = false;
function renderBrowserSoft() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderBrowser(); });
}

library.onChange = () => renderBrowserSoft();

// ---------- keyboard ----------
document.addEventListener('keydown', (e) => {
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
  const k = e.key.toLowerCase();
  if (k === 'q') deckA.cuePress();
  else if (k === 'w') deckA.togglePlay();
  else if (k === 'e') deckA.syncTo(deckB) || toast('Sync out of range');
  else if (k === 'o') deckB.cuePress();
  else if (k === 'p') deckB.togglePlay();
  else if (k === '[') deckB.syncTo(deckA) || toast('Sync out of range');
  else if (k === 'arrowleft') { engine.setCrossfader(Math.max(0, engine.crossPos - 0.05)); $('#xfader').value = engine.crossPos; }
  else if (k === 'arrowright') { engine.setCrossfader(Math.min(1, engine.crossPos + 0.05)); $('#xfader').value = engine.crossPos; }
  else if (k === '1' && selectedTrack) loadToDeck(viewA, selectedTrack);
  else if (k === '2' && selectedTrack) loadToDeck(viewB, selectedTrack);
  else if (k >= '3' && k <= '9' && !$('#samplerPanel').hidden) sampler.padDown(parseInt(k) - 1);
  else if (k === '0' && !$('#samplerPanel').hidden) sampler.padDown(7);
  else if (k === 'b') { deckA.pause(); deckB.pause(); }
});
document.addEventListener('keyup', (e) => {
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
  const k = e.key.toLowerCase();
  if (k === 'q') deckA.cueRelease();
  else if (k === 'o') deckB.cueRelease();
  else if (k >= '3' && k <= '9' && !$('#samplerPanel').hidden) sampler.padUp(parseInt(k) - 1);
  else if (k === '0' && !$('#samplerPanel').hidden) sampler.padUp(7);
});

// ---------- main loop ----------
let lastAutoCheck = 0;
function frame() {
  viewA.update();
  viewB.update();
  drawVu($('#vuA'), deckA.level());
  drawVu($('#vuB'), deckB.level());
  const now = performance.now();
  if (engine.automix && !autofading && now - lastAutoCheck > 500) {
    lastAutoCheck = now;
    [deckA, deckB].forEach((d) => {
      if (d.playing && d.remaining() < (settings.autofade || 5) && !d.loop.active) automixNext(d);
    });
  }
  requestAnimationFrame(frame);
}
engine.onLevel = ({ master }) => drawVu($('#vuMaster'), master);

// ---------- stage fit: scale the 1280x720 skin to the window ----------
function fitStage() {
  const s = Math.min(window.innerWidth / 1280, window.innerHeight / 720);
  const st = $('#stage');
  st.style.transform = 'scale(' + s + ')';
  st.style.left = Math.max(0, (window.innerWidth - 1280 * s) / 2) + 'px';
  st.style.top = Math.max(0, (window.innerHeight - 720 * s) / 2) + 'px';
}
window.addEventListener('resize', fitStage);

// ---------- init ----------
(async function init() {
  fitStage();
  await library.init();
  settings = library.db.settings || {};
  applySettings();
  $('#setReso').value = settings.resonance != null ? settings.resonance : 0.7;
  $('#setOrder').value = String(settings.order || 2);
  $('#setBoost').value = settings.boost || 0;
  $('#setLimitRel').value = settings.limiterRel || 100;
  $('#setReplayGain').checked = !!settings.replayGain;
  $('#setRecFmt').value = settings.recFmt || 'webm';
  $('#setRecLimit').value = settings.recLimit || 0;
  $('#setKeepScreen').checked = !!settings.keepScreen;
  $('#xcurve').value = settings.curve || 'smooth';
  buildSampler();
  if (library.db.sampler) sampler.restore(library.db.sampler);
  renderBrowser();
  renderMp();
  frame();
  // Warm the online cache for tracks already in the queue from last session.
  [...library.db.queue].filter((p) => p.startsWith('yt:')).slice(0, 3).forEach((p) => prefetchOnline(p.slice(3)));
  if (!Object.keys(library.db.tracks).length) {
    toast('Scanning your Music folder...');
    rescan();
  }
})();

// Persist on close/hide - history and library must never be lost.
window.addEventListener('beforeunload', () => { library.save(true); });
document.addEventListener('visibilitychange', () => { if (document.hidden) library.save(true); });
