// DSP helpers: waveform peaks and BPM detection (energy-onset autocorrelation).
'use strict';

// Compute `n` peak buckets (0..1) from an AudioBuffer, mono-mixed.
function computePeaks(buffer, n) {
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;
  const len = ch0.length;
  const per = Math.max(1, Math.floor(len / n));
  const peaks = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const start = i * per;
    const end = Math.min(len, start + per);
    let p = 0;
    const step = Math.max(1, Math.floor((end - start) / 200));
    for (let j = start; j < end; j += step) {
      const a = Math.abs(ch0[j]) + Math.abs(ch1[j]);
      if (a > p) p = a;
    }
    peaks[i] = Math.min(1, p / 2);
  }
  return peaks;
}

// Detect BPM via autocorrelation of the onset-strength envelope.
// Returns { bpm, confidence } or null.
function detectBpm(buffer) {
  try {
    const ch0 = buffer.getChannelData(0);
    const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;
    const rate = buffer.sampleRate;
    const hop = 512;
    const frame = 1024;
    const nFrames = Math.floor((ch0.length - frame) / hop);
    if (nFrames < 200) return null;

    // Energy envelope (with a rough low-frequency weight via abs diff of smoothed signal).
    const energy = new Float32Array(nFrames);
    let prev = 0;
    for (let i = 0; i < nFrames; i++) {
      const off = i * hop;
      let e = 0;
      for (let j = 0; j < frame; j += 4) {
        const s = (ch0[off + j] + ch1[off + j]) * 0.5;
        e += s * s;
      }
      e = Math.sqrt(e);
      energy[i] = Math.max(0, e - prev * 0.95); // onset emphasis
      prev = e;
    }
    // Normalize.
    let mean = 0;
    for (let i = 0; i < nFrames; i++) mean += energy[i];
    mean /= nFrames;
    for (let i = 0; i < nFrames; i++) energy[i] -= mean;

    const envRate = rate / hop; // frames per second
    const minBpm = 60, maxBpm = 200;
    const minLag = Math.floor((60 / maxBpm) * envRate);
    const maxLag = Math.min(Math.floor((60 / minBpm) * envRate), Math.floor(nFrames / 2));
    let bestLag = 0, bestVal = -Infinity;
    const vals = new Float32Array(maxLag + 1);
    for (let lag = minLag; lag <= maxLag; lag++) {
      let v = 0;
      const lim = nFrames - lag;
      for (let i = 0; i < lim; i += 2) v += energy[i] * energy[i + lag];
      vals[lag] = v;
      if (v > bestVal) { bestVal = v; bestLag = lag; }
    }
    if (!bestLag || bestVal <= 0) return null;

    // Parabolic refinement around the peak.
    const y0 = vals[bestLag - 1] || bestVal, y1 = bestVal, y2 = vals[bestLag + 1] || bestVal;
    const denom = y0 - 2 * y1 + y2;
    const shift = denom !== 0 ? 0.5 * (y0 - y2) / denom : 0;
    let bpm = 60 / ((bestLag + shift) / envRate);

    // Snap to common multiples (autocorrelation often lands on half/double).
    while (bpm < 80) bpm *= 2;
    while (bpm > 180) bpm /= 2;
    bpm = Math.round(bpm * 100) / 100;

    // Confidence: peak sharpness relative to mean correlation.
    let m = 0, cnt = 0;
    for (let lag = minLag; lag <= maxLag; lag++) { m += vals[lag]; cnt++; }
    const conf = cnt ? Math.min(1, Math.max(0, (bestVal / (m / cnt) - 1) / 4)) : 0;
    return { bpm, confidence: conf };
  } catch (e) {
    return null;
  }
}

// Musical key detection: chroma vector averaged over a window, matched against
// Krumhansl-Schmuckler profiles. Approximate - fine for a DJ key column.
const KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
function detectKey(buffer) {
  try {
    const rate = buffer.sampleRate;
    const start = Math.floor(buffer.length * 0.25);
    const len = Math.min(buffer.length - start, rate * 30);
    if (len < rate * 5) return '';
    const ch0 = buffer.getChannelData(0);
    const N = 4096;
    const chroma = new Float64Array(12);
    // Goertzel per MIDI note across a few octaves, cheap and dependency-free.
    const notes = [];
    for (let midi = 36; midi <= 96; midi++) notes.push(440 * Math.pow(2, (midi - 69) / 12));
    for (let off = start; off < start + len - N; off += N * 4) {
      for (const f of notes) {
        const k = Math.round((N * f) / rate);
        const w = (2 * Math.PI * k) / N;
        const cw = 2 * Math.cos(w);
        let s0 = 0, s1 = 0, s2 = 0;
        for (let i = 0; i < N; i++) {
          s0 = ch0[off + i] + cw * s1 - s2;
          s2 = s1; s1 = s0;
        }
        const power = s1 * s1 + s2 * s2 - cw * s1 * s2;
        const pc = Math.round(12 * Math.log2(f / 440) + 69) % 12;
        chroma[(pc + 12) % 12] += Math.sqrt(Math.max(0, power));
      }
    }
    let best = { score: -Infinity, name: '' };
    for (let root = 0; root < 12; root++) {
      for (const [profile, suffix] of [[KS_MAJOR, ''], [KS_MINOR, 'm']]) {
        let num = 0, d1 = 0, d2 = 0;
        for (let i = 0; i < 12; i++) {
          const c = chroma[(root + i) % 12];
          num += c * profile[i];
          d1 += c * c;
          d2 += profile[i] * profile[i];
        }
        const score = num / (Math.sqrt(d1 * d2) || 1);
        if (score > best.score) best = { score, name: KEY_NAMES[root] + suffix };
      }
    }
    return best.score > 0.55 ? best.name : '';
  } catch { return ''; }
}

// Tap-tempo helper.
class TapTempo {
  constructor() { this.times = []; }
  tap() {
    const now = performance.now();
    if (this.times.length && now - this.times[this.times.length - 1] > 2500) this.times = [];
    this.times.push(now);
    if (this.times.length > 8) this.times.shift();
    if (this.times.length < 2) return null;
    const gaps = [];
    for (let i = 1; i < this.times.length; i++) gaps.push(this.times[i] - this.times[i - 1]);
    const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    return Math.round(60000 / avg * 100) / 100;
  }
}
