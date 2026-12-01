// Deck: one turntable. Owns the full per-deck Web Audio chain and transport:
// source -> trim -> 3-band EQ -> LP/HP filter -> FX -> volume -> fader -> crossfader side
//                                                        \-> cue send (pre-fader)
// Transport supports: play/pause, cue (hold-to-preview), 4 hot cues, manual and
// beat loops, pitch slider + bend, sync, vinyl scratch, brake, reverse.
'use strict';

class Deck {
  constructor(engine, side, id) {
    this.engine = engine;
    this.ctx = engine.ctx;
    this.side = side; // 'A' or 'B' - which crossfader side we feed
    this.id = id;
    const c = this.ctx;

    // Node chain.
    this.trim = c.createGain();
    this.eqLow = c.createBiquadFilter(); this.eqLow.type = 'lowshelf'; this.eqLow.frequency.value = 250;
    this.eqMid = c.createBiquadFilter(); this.eqMid.type = 'peaking'; this.eqMid.frequency.value = 1000; this.eqMid.Q.value = 0.9;
    this.eqHigh = c.createBiquadFilter(); this.eqHigh.type = 'highshelf'; this.eqHigh.frequency.value = 4000;
    this.lp1 = c.createBiquadFilter(); this.lp1.type = 'lowpass'; this.lp1.frequency.value = 20000; this.lp1.Q.value = 0.7;
    this.lp2 = c.createBiquadFilter(); this.lp2.type = 'lowpass'; this.lp2.frequency.value = 20000; this.lp2.Q.value = 0.7;
    this.hp1 = c.createBiquadFilter(); this.hp1.type = 'highpass'; this.hp1.frequency.value = 20; this.hp1.Q.value = 0.7;
    this.hp2 = c.createBiquadFilter(); this.hp2.type = 'highpass'; this.hp2.frequency.value = 20; this.hp2.Q.value = 0.7;
    this.fx = new FxUnit(c);
    this.volume = c.createGain();
    this.fader = c.createGain();
    this.cueSend = c.createGain(); this.cueSend.gain.value = 0;
    this.analyser = c.createAnalyser(); this.analyser.fftSize = 256;

    this.trim.connect(this.eqLow);
    this.eqLow.connect(this.eqMid);
    this.eqMid.connect(this.eqHigh);
    this.eqHigh.connect(this.lp1);
    this.lp1.connect(this.lp2);
    this.lp2.connect(this.hp1);
    this.hp1.connect(this.hp2);
    this.hp2.connect(this.fx.input);
    this.fx.output.connect(this.volume);
    this.volume.connect(this.fader);
    this.fader.connect(side === 'A' ? engine.crossA : engine.crossB);
    this.fader.connect(this.analyser);
    this.volume.connect(this.cueSend); // pre-fader
    this.cueSend.connect(engine.cueMaster);

    // State.
    this.buffer = null;
    this.revBuffer = null;
    this.source = null;
    this.track = null; // library track object
    this.duration = 0;
    this.bpm = 0;
    this.bpmManual = 0; // user override, wins over detected
    this.offset = 0; // position (s) when (re)started
    this.startStamp = 0;
    this.rate = 1; // current actual rate
    this.pitch = 0; // slider -1..1
    this.tempoRange = 0.08;
    this.bendMul = 1; // temporary pitch bend factor
    this.playing = false;
    this.reverse = false;
    this.cuePoint = 0;
    this.hotCues = [null, null, null, null];
    this.loop = { active: false, start: 0, end: 0 };
    this.jogMode = 'vinyl'; // vinyl | bend | seek
    this.filterResonance = 0.7;
    this.filterOrder = 2;
    this.gainDb = 0;
    this.replayGainOn = false;
    this.peaks = null;
    this.loading = false;
    this.onState = null; // UI callback
    this.onEnded = null;
    this._jog = null;
    this._endedFired = false;

    this.volume.gain.value = 0.9;
    this.fader.gain.value = 1;
  }

  async load(track, arrayBuffer, peaks) {
    this._stopSource();
    this.loading = true;
    this._emit();
    try {
      this.buffer = await this.ctx.decodeAudioData(arrayBuffer.slice(0));
    } catch (e) {
      this.loading = false;
      this._emit();
      throw new Error('Cannot decode this file');
    }
    this.revBuffer = null;
    this.track = track;
    this.duration = this.buffer.duration;
    this.peaks = peaks || computePeaks(this.buffer, 1600);
    this.offset = 0;
    this.rate = this._targetRate();
    this.playing = false;
    this.reverse = false;
    this.cuePoint = 0;
    this.hotCues = (track.cues || [null, null, null, null]).slice(0, 4);
    this.loop = { active: false, start: 0, end: 0 };
    this._endedFired = false;
    // BPM: manual tag > detected.
    this.bpm = this.bpmManual || track.bpm || 0;
    if (!this.bpm) {
      const det = detectBpm(this.buffer);
      if (det && det.bpm) { this.bpm = det.bpm; this.bpmConfidence = det.confidence; }
    }
    // Replay gain.
    if (this.replayGainOn && track.gainTag) {
      this.trim.gain.setTargetAtTime(Math.pow(10, Math.max(-15, Math.min(12, track.gainTag)) / 20) * Math.pow(10, this.gainDb / 20), this.ctx.currentTime, 0.05);
    }
    this.loading = false;
    this._emit();
    return this.bpm;
  }

  unload() {
    this._stopSource();
    this.buffer = null;
    this.revBuffer = null;
    this.track = null;
    this.playing = false;
    this.duration = 0;
    this.bpm = 0;
    this.peaks = null;
    this.loop = { active: false, start: 0, end: 0 };
    this._emit();
  }

  _stopSource() {
    this._brake = null;
    if (this.source) {
      const s = this.source;
      this.source = null;
      s.onended = null;
      try { s.stop(); } catch {}
      try { s.disconnect(); } catch {}
    }
  }

  _targetRate() {
    const r = (1 + this.pitch * this.tempoRange) * this.bendMul;
    return Math.max(0.05, r);
  }

  _startAt(pos) {
    this._stopSource();
    this._brake = null;
    const c = this.ctx;
    const buf = this.reverse ? this._getRevBuffer() : this.buffer;
    const s = c.createBufferSource();
    s.buffer = buf;
    s.playbackRate.value = this.rate;
    s.connect(this.trim);
    if (this.loop.active && !this.reverse) {
      s.loop = true;
      s.loopStart = this.loop.start;
      s.loopEnd = this.loop.end;
    }
    const startPos = this.reverse ? buf.duration - pos : pos;
    s.start(0, Math.max(0, Math.min(buf.duration - 0.01, startPos)));
    s.onended = () => {
      if (this.source === s && this.playing && !this.loop.active) {
        this.playing = false;
        this.offset = 0;
        this._emit();
        if (this.onEnded) this.onEnded(this);
      }
    };
    this.source = s;
    this.startStamp = c.currentTime;
    this.offset = pos;
  }

  _getRevBuffer() {
    if (!this.revBuffer && this.buffer) {
      const c = this.ctx;
      const rb = c.createBuffer(this.buffer.numberOfChannels, this.buffer.length, this.buffer.sampleRate);
      for (let ch = 0; ch < this.buffer.numberOfChannels; ch++) {
        const src = this.buffer.getChannelData(ch);
        const dst = rb.getChannelData(ch);
        for (let i = 0, j = src.length - 1; j >= 0; i++, j--) dst[i] = src[j];
      }
      this.revBuffer = rb;
    }
    return this.revBuffer;
  }

  position() {
    if (!this.buffer) return 0;
    let p;
    if (this._brake) {
      const { r0, t0, T, startOffset } = this._brake;
      const e = Math.min(T, this.ctx.currentTime - t0);
      const dist = r0 * (e - (e * e) / (2 * T)); // integral of linear ramp r0 -> 0
      p = this.reverse ? startOffset - dist : startOffset + dist;
    } else if (this.playing && this.source) {
      const elapsed = (this.ctx.currentTime - this.startStamp) * this.rate;
      p = this.reverse ? this.offset - elapsed : this.offset + elapsed;
    } else {
      p = this.offset;
    }
    if (this.loop.active && !this.reverse && p >= this.loop.end) {
      const len = this.loop.end - this.loop.start;
      p = this.loop.start + ((p - this.loop.start) % len);
    }
    return Math.max(0, Math.min(this.duration, p));
  }

  remaining() { return Math.max(0, this.duration - this.position()); }

  play() {
    if (!this.buffer || this.playing) return;
    this._startAt(this.offset);
    this.playing = true;
    this._endedFired = false;
    this._emit();
  }

  pause() {
    if (!this.playing) return;
    this.offset = this.position();
    this._stopSource();
    this.playing = false;
    this._emit();
  }

  togglePlay() { this.playing ? this.pause() : this.play(); }

  seek(pos) {
    pos = Math.max(0, Math.min(this.duration, pos));
    if (this.loop.active && (pos < this.loop.start || pos > this.loop.end)) this.setLoop(false);
    if (this.playing) this._startAt(pos);
    else this.offset = pos;
    this._emit();
  }

  // --- CUE ---
  cuePress() {
    if (!this.buffer) return;
    if (this.playing) {
      // Return to cue point and pause.
      this.pause();
      this.offset = this.cuePoint;
      this._emit();
    } else {
      // Hold-to-preview from cue point.
      this._startAt(this.cuePoint);
      this.playing = true;
      this._cuePreview = true;
      this._emit();
    }
  }

  cueRelease() {
    if (this._cuePreview) {
      this._cuePreview = false;
      this.pause();
      this.offset = this.cuePoint;
      this._emit();
    }
  }

  setCueHere() {
    this.cuePoint = this.position();
    this._emit();
  }

  // --- Hot cues ---
  hotCue(i) {
    if (!this.buffer) return;
    if (this.hotCues[i] == null) {
      this.hotCues[i] = this.position();
    } else if (this.playing) {
      this._startAt(this.hotCues[i]);
    } else {
      this.offset = this.hotCues[i];
      this._startAt(this.offset);
      this.playing = true;
      this._cuePreview = false;
    }
    this._emit();
  }

  hotCueDelete(i) {
    this.hotCues[i] = null;
    this._emit();
  }

  // --- Loops ---
  setLoop(on, beats) {
    if (!this.buffer) return;
    if (on) {
      const pos = this.position();
      let len;
      if (beats && this.effectiveBaseBpm() > 0) len = beats * (60 / this.effectiveBaseBpm());
      else if (this.loop.end > this.loop.start) len = this.loop.end - this.loop.start;
      else len = this.effectiveBaseBpm() > 0 ? 4 * (60 / this.effectiveBaseBpm()) : 2;
      this.loop = { active: true, start: pos, end: Math.min(this.duration, pos + len) };
      if (this.source && !this.reverse) {
        this.source.loop = true;
        this.source.loopStart = this.loop.start;
        this.source.loopEnd = this.loop.end;
      }
    } else {
      this.loop.active = false;
      if (this.source) this.source.loop = false;
    }
    this._emit();
  }

  loopIn() { this.loop.start = this.position(); this._emit(); }
  loopOut() {
    this.loop.end = this.position();
    if (this.loop.end > this.loop.start) this.setLoop(true);
  }
  halveLoop() {
    if (this.loop.active) {
      this.loop.end = this.loop.start + (this.loop.end - this.loop.start) / 2;
      this._applyLoopToSource();
      this._emit();
    }
  }
  doubleLoop() {
    if (this.loop.active) {
      this.loop.end = Math.min(this.duration, this.loop.start + (this.loop.end - this.loop.start) * 2);
      this._applyLoopToSource();
      this._emit();
    }
  }
  _applyLoopToSource() {
    if (this.source && !this.reverse) {
      this.source.loopStart = this.loop.start;
      this.source.loopEnd = this.loop.end;
    }
  }

  // --- Pitch / tempo ---
  setPitch(p) {
    this.pitch = Math.max(-1, Math.min(1, p));
    this._applyRate();
    this._emit();
  }

  setTempoRange(range) {
    // Keep effective BPM stable-ish by rescaling slider.
    const eff = 1 + this.pitch * this.tempoRange;
    this.tempoRange = range;
    this.pitch = Math.max(-1, Math.min(1, (eff - 1) / range));
    this._applyRate();
    this._emit();
  }

  bendStart(dir) { // dir +1 or -1
    this.bendMul = dir > 0 ? 1.06 : 1 / 1.06;
    this._applyRate();
  }
  bendEnd() {
    this.bendMul = 1;
    this._applyRate();
  }

  pitchReset() {
    this.pitch = 0;
    this._applyRate();
    this._emit();
  }

  _applyRate() {
    const target = this._targetRate();
    this.setRate(target, 0.05);
  }

  // All rate changes funnel here so position tracking stays correct.
  setRate(r, ramp) {
    if (!this.source || !this.playing) { this.rate = r; return; }
    const now = this.ctx.currentTime;
    this.offset = this.position();
    this.startStamp = now;
    this.rate = r;
    if (ramp && ramp > 0) this.source.playbackRate.setTargetAtTime(r, now, ramp);
    else this.source.playbackRate.value = r;
  }

  syncTo(other) {
    const myBpm = this.effectiveBaseBpm();
    const otherEff = other.effectiveBpm();
    if (!myBpm || !otherEff) return false;
    const need = otherEff / myBpm; // required rate
    const p = (need - 1) / this.tempoRange;
    if (p < -1 || p > 1) return false; // out of range
    this.setPitch(p);
    return true;
  }

  effectiveBaseBpm() { return this.bpmManual || this.bpm || 0; }
  effectiveBpm() { return this.effectiveBaseBpm() * this.rate; }

  setBpm(bpm) { this.bpmManual = bpm; this.bpm = bpm; this._emit(); }

  // --- Transport effects ---
  brake(secs) {
    if (!this.playing) return;
    const r0 = this.rate;
    const now = this.ctx.currentTime;
    // Integrate the linear rate ramp r0 -> 0 so position tracking stays exact.
    this._brake = { r0, t0: now, T: secs, startOffset: this.position() };
    this.source.playbackRate.cancelScheduledValues(now);
    this.source.playbackRate.setValueAtTime(r0, now);
    this.source.playbackRate.linearRampToValueAtTime(0.0001, now + secs);
    setTimeout(() => {
      if (!this._brake || !this.playing) return;
      this._brake = null;
      this.offset = this.position();
      this._stopSource();
      this.playing = false;
      this.rate = this._targetRate();
      this._emit();
    }, secs * 1000);
  }

  spinup(secs) {
    if (this.playing || !this.buffer) return;
    this._startAt(this.offset);
    this.playing = true;
    const now = this.ctx.currentTime;
    const target = this._targetRate();
    this.source.playbackRate.setValueAtTime(0.05, now);
    this.source.playbackRate.exponentialRampToValueAtTime(target, now + secs);
    this.rate = target;
    this._emit();
  }

  setReverse(on) {
    if (!this.buffer || on === this.reverse) return;
    const pos = this.position();
    this.reverse = on;
    if (this.playing) this._startAt(pos);
    else this.offset = pos;
    this._emit();
  }

  // --- Jog wheel ---
  jogStart() {
    if (!this.buffer) return;
    this._jog = { wasPlaying: this.playing, lastT: performance.now(), idleTimer: null, baseRate: this.rate };
    if (this.jogMode === 'vinyl' || this.jogMode === 'seek') {
      if (!this.playing) { this._startAt(this.offset); this.playing = true; }
    }
  }

  jogMove(deltaDeg) {
    if (!this._jog || !this.buffer) return;
    const now = performance.now();
    const dt = Math.max(8, now - this._jog.lastT) / 1000;
    this._jog.lastT = now;
    const degPerSec = deltaDeg / dt;
    if (this.jogMode === 'bend') {
      // Temporary nudge proportional to drag speed.
      const factor = 1 + Math.max(-0.25, Math.min(0.25, degPerSec / 2000));
      this.setRate(this._targetRate() * factor, 0.05);
      clearTimeout(this._jog.idleTimer);
      this._jog.idleTimer = setTimeout(() => this.setRate(this._targetRate(), 0.1), 120);
    } else {
      // Vinyl / seek: playback rate follows the hand. 180 deg/s ~ normal speed.
      let r = degPerSec / 180;
      r = Math.max(-6, Math.min(6, r));
      if (Math.abs(r) < 0.02) r = 0.0001;
      this.setRate(r, 0.03);
      clearTimeout(this._jog.idleTimer);
      this._jog.idleTimer = setTimeout(() => {
        if (this._jog) this.setRate(this._jog.wasPlaying ? this._targetRate() : 0.0001, 0.06);
      }, 90);
    }
  }

  jogEnd() {
    if (!this._jog) return;
    clearTimeout(this._jog.idleTimer);
    const wasPlaying = this._jog.wasPlaying;
    this._jog = null;
    if (this.jogMode === 'bend') {
      this.setRate(this._targetRate(), 0.1);
    } else if (wasPlaying) {
      this.setRate(this._targetRate(), 0.08);
    } else {
      this.offset = this.position();
      this._stopSource();
      this.playing = false;
      this.rate = this._targetRate();
    }
    this._emit();
  }

  // --- Mixer controls ---
  setVolume(v) { this.volume.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02); }
  setFader(v) { this.fader.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02); }
  setCue(on) { this.cueSend.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, 0.02); }
  setEq(band, db) {
    const node = band === 'low' ? this.eqLow : band === 'mid' ? this.eqMid : this.eqHigh;
    node.gain.setTargetAtTime(db, this.ctx.currentTime, 0.02);
  }
  setGainDb(db) {
    this.gainDb = db;
    const rg = this.replayGainOn && this.track && this.track.gainTag ? this.track.gainTag : 0;
    this.trim.gain.setTargetAtTime(Math.pow(10, (db + Math.max(-15, Math.min(12, rg))) / 20), this.ctx.currentTime, 0.02);
  }

  // value -1..1: <0 low-pass sweep, >0 high-pass sweep, 0 bypass.
  setFilter(v) {
    const t = this.ctx.currentTime;
    const q = this.filterResonance;
    if (Math.abs(v) < 0.04) {
      this.lp1.frequency.setTargetAtTime(20000, t, 0.02); this.lp2.frequency.setTargetAtTime(20000, t, 0.02);
      this.hp1.frequency.setTargetAtTime(20, t, 0.02); this.hp2.frequency.setTargetAtTime(20, t, 0.02);
      return;
    }
    const order2 = this.filterOrder === 4;
    if (v < 0) {
      const f = 20000 * Math.pow(200 / 20000, -v); // 20000 -> 200
      this.lp1.frequency.setTargetAtTime(f, t, 0.015);
      this.lp1.Q.setTargetAtTime(q, t, 0.02);
      this.lp2.frequency.setTargetAtTime(order2 ? f : 20000, t, 0.015);
      this.lp2.Q.setTargetAtTime(order2 ? q : 0.7, t, 0.02);
      this.hp1.frequency.setTargetAtTime(20, t, 0.02); this.hp2.frequency.setTargetAtTime(20, t, 0.02);
    } else {
      const f = 20 * Math.pow(8000 / 20, v); // 20 -> 8000
      this.hp1.frequency.setTargetAtTime(f, t, 0.015);
      this.hp1.Q.setTargetAtTime(q, t, 0.02);
      this.hp2.frequency.setTargetAtTime(order2 ? f : 20, t, 0.015);
      this.hp2.Q.setTargetAtTime(order2 ? q : 0.7, t, 0.02);
      this.lp1.frequency.setTargetAtTime(20000, t, 0.02); this.lp2.frequency.setTargetAtTime(20000, t, 0.02);
    }
  }

  level() {
    const buf = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteTimeDomainData(buf);
    let peak = 0;
    for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i] - 128) / 128);
    return peak;
  }

  _emit() { if (this.onState) this.onState(this); }
}
