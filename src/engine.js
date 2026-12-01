// DiscDj audio engine: master chain, crossfader, cue/headphone bus, split audio,
// mix recording (WebM/Opus + WAV), and the master 10-band EQ.
'use strict';

class AudioEngine {
  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    const c = this.ctx;

    // Crossfader side gains (decks connect here).
    this.crossA = c.createGain();
    this.crossB = c.createGain();
    this.crossPos = 0.5;
    this.curve = 'smooth';
    this._applyCurve(true);

    // Master chain: pre gain (volume boost) -> 10-band EQ -> master volume -> limiter -> out.
    this.preGain = c.createGain();
    this.eq10 = this._buildEq10();
    this.master = c.createGain();
    this.limiter = c.createDynamicsCompressor();
    this.limiter.threshold.value = -2;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002;
    this.limiter.release.value = 0.1;
    this.out = c.createGain();
    this.masterAnalyser = c.createAnalyser();
    this.masterAnalyser.fftSize = 512;

    this.crossA.connect(this.preGain);
    this.crossB.connect(this.preGain);
    this.preGain.connect(this.eq10.input);
    this.eq10.output.connect(this.master);
    this.master.connect(this.limiter);
    this.limiter.connect(this.out);
    this.out.connect(this.masterAnalyser);

    // Normal output.
    this.out.connect(c.destination);

    // Cue bus: decks send pre-fader audio here; routed to a hidden <audio> element
    // so it can use setSinkId() to reach a second output device (headphones).
    this.cueMaster = c.createGain();
    this.cueStreamDest = c.createMediaStreamDestination();
    this.cueMaster.connect(this.cueStreamDest);
    this.cueAudio = new Audio();
    this.cueAudio.srcObject = this.cueStreamDest.stream;
    this.cueAudio.autoplay = true;
    this.cueAudio.play().catch(() => {});
    this.cueDeviceId = '';
    this.cueVolume = 1;

    // Split audio mode: master -> left channel, cue -> right channel (for splitter cables).
    this.splitMode = false;
    this.splitL = c.createStereoPanner();
    this.splitR = c.createStereoPanner();
    this.splitL.pan.value = -1;
    this.splitR.pan.value = 1;

    // Recording taps.
    this.recDest = c.createMediaStreamDestination();
    this.out.connect(this.recDest);
    this.recorder = null;
    this.recChunks = [];
    this.recording = false;
    this.recStartedAt = 0;
    this.recFormat = 'webm';
    this.recLimitMin = 0;
    this._recTimer = null;

    // WAV capture via AudioWorklet (created lazily; falls back to WebM if unavailable).
    this.wavNode = null;
    this.wavChunks = [];
    this._wavReady = false;

    this.onLevel = null; // ({master:0..1}) called by meter pump
    this._meterPump();
  }

  _buildEq10() {
    const c = this.ctx;
    const freqs = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
    let input = c.createGain();
    let node = input;
    const bands = freqs.map((f, i) => {
      const b = c.createBiquadFilter();
      b.type = i === 0 ? 'lowshelf' : i === freqs.length - 1 ? 'highshelf' : 'peaking';
      b.frequency.value = f;
      b.Q.value = 1.1;
      b.gain.value = 0;
      node.connect(b);
      node = b;
      return b;
    });
    return { input, output: node, bands, enabled: true };
  }

  setEq10Band(i, db) { this.eq10.bands[i].gain.value = db; }
  resetEq10() { this.eq10.bands.forEach((b) => (b.gain.value = 0)); }
  setEq10Enabled(on) {
    // Bypass by zeroing is clicky; instead we keep the chain and scale all gains.
    this.eq10.enabled = on;
    if (!on) this._savedEq = this.eq10.bands.map((b) => b.gain.value);
    const target = on ? (this._savedEq || []) : this.eq10.bands.map(() => 0);
    if (on && this._savedEq) this._savedEq = null;
    this.eq10.bands.forEach((b, i) => b.gain.setTargetAtTime(target[i] || 0, this.ctx.currentTime, 0.02));
  }

  setMasterVolume(v) { this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02); }
  setVolumeBoost(db) { this.preGain.gain.setTargetAtTime(Math.pow(10, db / 20), this.ctx.currentTime, 0.02); }
  setLimiterRelease(ms) { this.limiter.release.setTargetAtTime(ms / 1000, this.ctx.currentTime, 0.02); }

  setCurve(curve) { this.curve = curve; this._applyCurve(); }
  setCrossfader(x) { this.crossPos = Math.min(1, Math.max(0, x)); this._applyCurve(); }

  _applyCurve(immediate) {
    const x = this.crossPos;
    let a, b;
    if (this.curve === 'linear') { a = 1 - x; b = x; }
    else if (this.curve === 'cut') {
      // Sharp scratch curve: full until the last 15% then drops fast.
      a = x < 0.85 ? 1 : Math.max(0, 1 - (x - 0.85) / 0.15);
      b = x > 0.15 ? 1 : Math.max(0, x / 0.15);
    } else { // smooth: constant power
      a = Math.cos((x * Math.PI) / 2);
      b = Math.sin((x * Math.PI) / 2);
    }
    const t = this.ctx.currentTime;
    if (immediate) { this.crossA.gain.value = a; this.crossB.gain.value = b; }
    else {
      this.crossA.gain.setTargetAtTime(a, t, 0.008);
      this.crossB.gain.setTargetAtTime(b, t, 0.008);
    }
  }

  // Animate the crossfader over `secs` (used by automix autofade).
  autofadeTo(target, secs, done) {
    const start = this.crossPos;
    const t0 = performance.now();
    const step = () => {
      const k = Math.min(1, (performance.now() - t0) / (secs * 1000));
      this.setCrossfader(start + (target - start) * k);
      if (k < 1) requestAnimationFrame(step);
      else if (done) done();
    };
    step();
  }

  async listOutputs() {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      return devs.filter((d) => d.kind === 'audiooutput').map((d, i) => ({ id: d.deviceId, label: d.label || 'Output ' + (i + 1) }));
    } catch { return []; }
  }

  async setCueDevice(id) {
    this.cueDeviceId = id || '';
    try {
      if (this.cueAudio.setSinkId) await this.cueAudio.setSinkId(id || '');
    } catch (e) { console.warn('setSinkId failed', e); }
  }

  setCueVolume(v) { this.cueMaster.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02); }

  setSplitMode(on) {
    const c = this.ctx;
    this.splitMode = on;
    try {
      if (on) {
        this.out.disconnect(c.destination);
        this.cueMaster.disconnect(this.cueStreamDest);
        this.out.connect(this.splitL);
        this.cueMaster.connect(this.splitR);
        this.splitL.connect(c.destination);
        this.splitR.connect(c.destination);
        this.cueAudio.pause();
      } else {
        this.out.disconnect(this.splitL);
        this.cueMaster.disconnect(this.splitR);
        this.splitL.disconnect(c.destination);
        this.splitR.disconnect(c.destination);
        this.out.connect(c.destination);
        this.cueMaster.connect(this.cueStreamDest);
        this.cueAudio.play().catch(() => {});
      }
    } catch (e) { console.warn('split toggle', e); }
  }

  async startRecording(format, limitMin) {
    if (this.recording) return;
    this.recFormat = format;
    this.recLimitMin = limitMin || 0;
    this.recording = true;
    this.recStartedAt = Date.now();
    if (format === 'wav' && (await this._startWav())) {
      // WAV path active.
    } else {
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : '';
      this.recChunks = [];
      this.recorder = new MediaRecorder(this.recDest.stream, mime ? { mimeType: mime } : undefined);
      this.recorder.ondataavailable = (e) => { if (e.data.size) this.recChunks.push(e.data); };
      this.recorder.start(500);
      this.recFormat = 'webm';
    }
    if (this.recLimitMin > 0) {
      clearTimeout(this._recTimer);
      this._recTimer = setTimeout(() => this.stopRecording(), this.recLimitMin * 60000);
    }
  }

  async stopRecording() {
    if (!this.recording) return null;
    this.recording = false;
    clearTimeout(this._recTimer);
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    if (this.recFormat === 'wav' && this.wavNode) {
      const pcm = this._stopWav();
      if (pcm) {
        const blob = encodeWav(pcm, this.ctx.sampleRate);
        return { name: 'DiscDj Mix ' + stamp + '.wav', buffer: await blob.arrayBuffer() };
      }
    }
    if (this.recorder) {
      const rec = this.recorder;
      this.recorder = null;
      return new Promise((resolve) => {
        rec.onstop = async () => {
          const blob = new Blob(this.recChunks, { type: rec.mimeType || 'audio/webm' });
          this.recChunks = [];
          resolve({ name: 'DiscDj Mix ' + stamp + '.webm', buffer: await blob.arrayBuffer() });
        };
        rec.stop();
      });
    }
    return null;
  }

  async _startWav() {
    try {
      if (!this._wavReady) {
        const src = 'class R extends AudioWorkletProcessor{constructor(){super();this.on=true;this.port.onmessage=()=>{this.on=false};}' +
          'process(i){if(i[0]&&i[0][0])this.port.postMessage(i[0].map(ch=>ch.slice(0)));return this.on;}}registerProcessor("pcm-rec",R);';
        await this.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: 'application/javascript' })));
        this._wavReady = true;
      }
      this.wavChunks = [];
      this.wavNode = new AudioWorkletNode(this.ctx, 'pcm-rec', { outputChannelCount: [2] });
      this.wavNode.port.onmessage = (e) => this.wavChunks.push(e.data);
      this.out.connect(this.wavNode);
      return true;
    } catch (e) { console.warn('wav worklet failed, using webm', e); this.wavNode = null; return false; }
  }

  _stopWav() {
    if (!this.wavNode) return null;
    try { this.out.disconnect(this.wavNode); this.wavNode.port.postMessage('stop'); this.wavNode.disconnect(); } catch {}
    this.wavNode = null;
    if (!this.wavChunks.length) return null;
    const nCh = 2;
    let total = 0;
    for (const ch of this.wavChunks) total += ch[0].length;
    const out = [];
    for (let ch = 0; ch < nCh; ch++) {
      const arr = new Float32Array(total);
      let o = 0;
      for (const chunk of this.wavChunks) { arr.set(chunk[ch] || chunk[0], o); o += chunk[0].length; }
      out.push(arr);
    }
    this.wavChunks = [];
    return out;
  }

  _meterPump() {
    const buf = new Uint8Array(this.masterAnalyser.frequencyBinCount);
    const tick = () => {
      this.masterAnalyser.getByteTimeDomainData(buf);
      let peak = 0;
      for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i] - 128) / 128);
      if (this.onLevel) this.onLevel({ master: peak });
      requestAnimationFrame(tick);
    };
    tick();
  }
}

function encodeWav(channels, sampleRate) {
  const nCh = channels.length;
  const len = channels[0].length;
  const bytes = 44 + len * nCh * 2;
  const buf = new ArrayBuffer(bytes);
  const v = new DataView(buf);
  const wstr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  wstr(0, 'RIFF'); v.setUint32(4, bytes - 8, true); wstr(8, 'WAVE');
  wstr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nCh, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * nCh * 2, true);
  v.setUint16(32, nCh * 2, true); v.setUint16(34, 16, true);
  wstr(36, 'data'); v.setUint32(40, len * nCh * 2, true);
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let ch = 0; ch < nCh; ch++) {
      const s = Math.max(-1, Math.min(1, channels[ch][i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// Per-deck FX unit: selectable Echo / Flanger / Reverb with a wet-dry mix knob,
// inserted in the deck chain. Brake and reverse are transport effects handled by Deck.
class FxUnit {
  constructor(ctx) {
    this.ctx = ctx;
    this.input = ctx.createGain();
    this.dry = ctx.createGain();
    this.wet = ctx.createGain();
    this.output = ctx.createGain();
    this.input.connect(this.dry);
    this.dry.connect(this.output);
    this.wet.connect(this.output);
    this.wet.gain.value = 0;
    this.type = 'none';
    this.amount = 0.5;

    // Echo: delay with feedback through a lowpass.
    this.echoDelay = ctx.createDelay(2);
    this.echoFb = ctx.createGain();
    this.echoFilter = ctx.createBiquadFilter();
    this.echoFilter.type = 'lowpass';
    this.echoFilter.frequency.value = 4000;
    this.echoDelay.delayTime.value = 0.375;
    this.echoFb.gain.value = 0.35;

    // Flanger: short modulated delay.
    this.flDelay = ctx.createDelay(0.05);
    this.flDelay.delayTime.value = 0.005;
    this.flFb = ctx.createGain();
    this.flFb.gain.value = 0.4;
    this.flLfo = ctx.createOscillator();
    this.flLfo.frequency.value = 0.25;
    this.flLfoDepth = ctx.createGain();
    this.flLfoDepth.gain.value = 0.002;
    this.flLfo.connect(this.flLfoDepth);
    this.flLfoDepth.connect(this.flDelay.delayTime);
    this.flLfo.start();

    // Reverb: generated impulse.
    this.verb = ctx.createConvolver();
    this.verb.buffer = makeImpulse(ctx, 2.2, 2.5);
  }

  setType(type) {
    const c = this.ctx;
    try { this.input.disconnect(this.echoDelay); } catch {}
    try { this.input.disconnect(this.flDelay); } catch {}
    try { this.input.disconnect(this.verb); } catch {}
    try { this.echoDelay.disconnect(); } catch {}
    try { this.flDelay.disconnect(); } catch {}
    try { this.verb.disconnect(); } catch {}
    this.type = type;
    if (type === 'echo') {
      this.input.connect(this.echoDelay);
      this.echoDelay.connect(this.echoFilter);
      this.echoFilter.connect(this.echoFb);
      this.echoFb.connect(this.echoDelay);
      this.echoFilter.connect(this.wet);
    } else if (type === 'flanger') {
      this.input.connect(this.flDelay);
      this.flDelay.connect(this.flFb);
      this.flFb.connect(this.flDelay);
      this.flDelay.connect(this.wet);
    } else if (type === 'reverb') {
      this.input.connect(this.verb);
      this.verb.connect(this.wet);
    }
    this.setAmount(this.amount);
  }

  setEchoBeats(beats, bpm) {
    if (bpm > 0) this.echoDelay.delayTime.setTargetAtTime((60 / bpm) * beats, this.ctx.currentTime, 0.02);
  }

  setAmount(a) {
    this.amount = a;
    const on = this.type !== 'none';
    const t = this.ctx.currentTime;
    this.wet.gain.setTargetAtTime(on ? a : 0, t, 0.02);
    this.dry.gain.setTargetAtTime(on ? 1 - a * 0.6 : 1, t, 0.02);
  }
}

function makeImpulse(ctx, seconds, decay) {
  const rate = ctx.sampleRate;
  const len = Math.floor(rate * seconds);
  const buf = ctx.createBuffer(2, len, rate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  return buf;
}
