// Sampler: 8 performance pads. Each pad holds a short sample with a mode:
//   trigger - play once, chokes other trigger pads (playcut)
//   loop    - toggles a loop
//   gate    - plays while the pad is held
// Pads can be loaded from files, from the library, or recorded from the master mix.
'use strict';

class Sampler {
  constructor(engine) {
    this.engine = engine;
    this.ctx = engine.ctx;
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.9;
    this.master.connect(engine.preGain); // sampler goes through master EQ + limiter
    this.pads = [];
    for (let i = 0; i < 8; i++) {
      this.pads.push({
        i,
        name: '',
        buffer: null,
        path: null,
        mode: 'trigger', // trigger | loop | gate
        volume: 1,
        trimStart: 0, // 0..1 fraction
        trimEnd: 1,
        source: null,
        playing: false
      });
    }
    this.onState = null;
    this._recorder = null;
    this._recChunks = [];
    this._recPad = -1;
  }

  async loadFile(pad, filePath) {
    try {
      const res = await fetch('media://local/' + encodeURIComponent(filePath));
      const ab = await res.arrayBuffer();
      const buf = await this.ctx.decodeAudioData(ab);
      const p = this.pads[pad];
      this._stopPad(p);
      p.buffer = buf;
      p.path = filePath;
      p.name = filePath.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
      p.trimStart = 0;
      p.trimEnd = 1;
      this._emit();
      return true;
    } catch (e) {
      console.warn('pad load failed', e);
      return false;
    }
  }

  async recordToPad(pad) {
    if (this._recorder) return false; // already recording
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
    this._recChunks = [];
    this._recPad = pad;
    this._recorder = new MediaRecorder(this.engine.recDest.stream, mime ? { mimeType: mime } : undefined);
    this._recorder.ondataavailable = (e) => { if (e.data.size) this._recChunks.push(e.data); };
    this._recorder.start(250);
    this._emit();
    return true;
  }

  async stopRecordToPad() {
    if (!this._recorder) return;
    const rec = this._recorder;
    const pad = this._recPad;
    this._recorder = null;
    this._recPad = -1;
    await new Promise((resolve) => { rec.onstop = resolve; rec.stop(); });
    try {
      const blob = new Blob(this._recChunks, { type: rec.mimeType || 'audio/webm' });
      const ab = await blob.arrayBuffer();
      const buf = await this.ctx.decodeAudioData(ab);
      const p = this.pads[pad];
      this._stopPad(p);
      p.buffer = buf;
      p.path = null;
      p.name = 'REC ' + (pad + 1);
      p.trimStart = 0;
      p.trimEnd = 1;
    } catch (e) { console.warn('pad record decode failed', e); }
    this._emit();
  }

  get recording() { return this._recorder !== null; }
  get recordingPad() { return this._recPad; }

  padDown(i) {
    const p = this.pads[i];
    if (!p.buffer) return;
    if (p.mode === 'loop') {
      if (p.playing) this._stopPad(p);
      else this._playPad(p, true);
    } else if (p.mode === 'trigger') {
      // Playcut: choke other trigger pads, restart this one.
      for (const q of this.pads) if (q !== p && q.mode === 'trigger') this._stopPad(q);
      this._stopPad(p);
      this._playPad(p, false);
    } else { // gate
      this._stopPad(p);
      this._playPad(p, false);
    }
    this._emit();
  }

  padUp(i) {
    const p = this.pads[i];
    if (p.mode === 'gate' && p.playing) { this._stopPad(p); this._emit(); }
  }

  _playPad(p, loop) {
    const s = this.ctx.createBufferSource();
    s.buffer = p.buffer;
    s.loop = loop;
    const g = this.ctx.createGain();
    g.gain.value = p.volume;
    s.connect(g);
    g.connect(this.master);
    const start = p.trimStart * p.buffer.duration;
    const dur = (p.trimEnd - p.trimStart) * p.buffer.duration;
    s.start(0, start, loop ? undefined : Math.max(0.01, dur));
    if (loop) { s.loopStart = start; s.loopEnd = start + Math.max(0.01, dur); }
    p.source = s;
    p.gainNode = g;
    p.playing = true;
    s.onended = () => { if (p.source === s) { p.playing = false; p.source = null; this._emit(); } };
  }

  _stopPad(p) {
    if (p.source) {
      const s = p.source;
      p.source = null;
      s.onended = null;
      try { s.stop(); } catch {}
      try { s.disconnect(); } catch {}
    }
    p.playing = false;
  }

  stopAll() { this.pads.forEach((p) => this._stopPad(p)); this._emit(); }

  setMode(i, mode) { this.pads[i].mode = mode; if (mode !== 'loop') this._stopPad(this.pads[i]); this._emit(); }
  setVolume(i, v) {
    this.pads[i].volume = v;
    if (this.pads[i].gainNode) this.pads[i].gainNode.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
    this._emit();
  }
  setTrim(i, start, end) { this.pads[i].trimStart = start; this.pads[i].trimEnd = Math.max(start + 0.01, end); this._emit(); }
  clearPad(i) { this._stopPad(this.pads[i]); const p = this.pads[i]; p.buffer = null; p.path = null; p.name = ''; this._emit(); }
  setMasterVolume(v) { this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02); }

  // Serializable pad config (paths only; REC pads are session-only).
  serialize() {
    return this.pads.map((p) => ({ name: p.name, path: p.path, mode: p.mode, volume: p.volume, trimStart: p.trimStart, trimEnd: p.trimEnd }));
  }

  async restore(list) {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < Math.min(8, list.length); i++) {
      const s = list[i];
      if (!s) continue;
      this.pads[i].mode = s.mode || 'trigger';
      this.pads[i].volume = s.volume != null ? s.volume : 1;
      if (s.path) {
        const ok = await this.loadFile(i, s.path);
        if (ok) {
          this.pads[i].trimStart = s.trimStart || 0;
          this.pads[i].trimEnd = s.trimEnd != null ? s.trimEnd : 1;
          this.pads[i].mode = s.mode || 'trigger';
          this.pads[i].volume = s.volume != null ? s.volume : 1;
        }
      }
    }
    this._emit();
  }

  _emit() { if (this.onState) this.onState(this); }
}
