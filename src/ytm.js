// Online music backend for Moximix DJ: search YouTube Music and resolve
// stream URLs via InnerTube (youtubei.js), with yt-dlp and Piped as fallback.
// No API key, no account, no paid service.
import { Innertube, UniversalCache } from 'youtubei.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

let ytPromise = null;

function yt() {
  if (!ytPromise) {
    ytPromise = Innertube.create({
      cache: new UniversalCache(false),
      generate_session_locally: true,
      lang: 'en',
      location: 'IN'
    });
  }
  return ytPromise;
}

const txt = (x) => (x && (x.text ?? (typeof x === 'string' ? x : ''))) || '';

function mapSong(s) {
  const thumbs = s.thumbnail?.contents || s.thumbnails || [];
  const t = Array.isArray(thumbs) ? thumbs : [];
  return {
    id: s.id || s.video_id,
    title: txt(s.title) || s.name || '',
    artist: (s.artists || s.authors || []).map((a) => a.name).filter(Boolean).join(', ') || txt(s.author) || '',
    album: s.album?.name || '',
    duration: s.duration?.seconds || 0,
    thumb: t.length ? t[t.length - 1].url.replace(/=w\d+-h\d+/, '=w400-h400') : ''
  };
}

export async function search(query) {
  const y = await yt();
  const res = await y.music.search(query, { type: 'song' });
  const list = res.songs?.contents || res.contents?.[0]?.contents || [];
  return list.filter((s) => s.id || s.video_id).map(mapSong);
}

function ytdlpUrl(videoId) {
  return new Promise((resolve, reject) => {
    const bundled = process.resourcesPath ? path.join(process.resourcesPath, 'yt-dlp.exe') : '';
    const bin = bundled && fs.existsSync(bundled) ? bundled : 'yt-dlp';
    execFile(bin, ['--no-warnings', '--no-playlist', '-f', 'bestaudio[ext=m4a]/bestaudio', '-g', `https://music.youtube.com/watch?v=${videoId}`],
      { timeout: 30000 }, (err, stdout) => {
        if (err) return reject(err);
        const u = stdout.trim().split('\n')[0];
        u ? resolve(u) : reject(new Error('yt-dlp returned nothing'));
      });
  });
}

// Try several InnerTube clients, then yt-dlp (if present), then public Piped instances.
let preferred = '';
export function setPreferred(v) { preferred = v || ''; }
export async function streamUrl(videoId, quality = 'best', exclude = []) {
  const y = await yt();
  const errors = [];
  if (preferred === 'yt-dlp' && !exclude.includes('yt-dlp')) {
    try { return { url: await ytdlpUrl(videoId), via: 'yt-dlp', mime: 'audio/mp4' }; } catch (e) { errors.push('yt-dlp: ' + String(e.message).slice(0, 80)); }
  }
  const order = ['ANDROID_VR', 'IOS', 'TV', 'ANDROID', 'YTMUSIC', 'WEB'];
  if (order.includes(preferred)) order.unshift(...order.splice(order.indexOf(preferred), 1));
  for (const client of order) {
    if (exclude.includes(client)) continue;
    try {
      const info = await y.getBasicInfo(videoId, { client });
      const f = info.chooseFormat({ type: 'audio', quality: quality === 'low' ? 'bestefficiency' : 'best' });
      const url = f.url || (await f.decipher(y.session.player));
      if (url) return { url, via: client, mime: f.mime_type };
    } catch (e) { errors.push(`${client}: ${e.message}`); }
  }
  if (!exclude.includes('yt-dlp')) {
    try { return { url: await ytdlpUrl(videoId), via: 'yt-dlp', mime: 'audio/mp4' }; }
    catch (e) { errors.push(`yt-dlp: ${String(e.message).replace(/\s+/g, ' ').slice(0, 120)}`); }
  }
  if (!exclude.includes('piped')) {
    for (const base of ['https://pipedapi.kavin.rocks', 'https://pipedapi.adminforge.de', 'https://api.piped.private.coffee']) {
      try {
        const r = await fetch(`${base}/streams/${videoId}`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) { errors.push(`piped ${new URL(base).host}: HTTP ${r.status}`); continue; }
        const j = await r.json();
        const a = (j.audioStreams || []).filter((s) => s.url && !/webm/.test(s.mimeType || '')).sort((x, z) => z.bitrate - x.bitrate)[0] || (j.audioStreams || [])[0];
        if (a) return { url: a.url, via: 'piped', mime: a.mimeType || 'audio/mp4' };
      } catch (e) { errors.push(`piped: ${String(e.message).slice(0, 40)}`); }
    }
  }
  throw new Error('Could not get a stream. ' + errors.join(' | '));
}
