// DiscDj for Windows - Electron main process.
// Owns: window, local media protocol, library folder scanning, tag parsing,
// persistent JSON store, recordings folder, keep-screen-on.
const { app, BrowserWindow, ipcMain, dialog, session, protocol, net, powerSaveBlocker, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');

const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.oga', '.flac', '.m4a', '.aac', '.opus', '.wma', '.aiff', '.aif']);
let win = null;
let psbId = null;

// fetch()/streaming access to local audio from the renderer requires the custom
// scheme to be privileged BEFORE the app is ready - without this fetch('media://...')
// fails and tracks never load.
protocol.registerSchemesAsPrivileged([
  { scheme: 'media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }
]);

// ---- Online music (YouTube Music via youtubei.js, ESM loaded dynamically) ----
let ytm = null;
async function backend() {
  if (!ytm) ytm = await import('./src/ytm.js');
  return ytm;
}

// Stream URL cache so decks load fast.
const urlCache = new Map();
const URL_TTL = 5 * 3600 * 1000;
function cachedStream(id, quality = 'best') {
  const key = id + quality;
  const hit = urlCache.get(key);
  if (hit && Date.now() - hit.t < URL_TTL) return hit.p;
  const p = backend().then((b) => b.streamUrl(id, quality));
  urlCache.set(key, { t: Date.now(), p });
  p.catch(() => urlCache.delete(key));
  return p;
}

// Local stream proxy: the renderer fetches http://127.0.0.1:PORT/s?id=... and this
// pulls the real googlevideo URL with the right headers (UA, Origin/Referer, Range)
// and adds CORS. Direct googlevideo loads from the app often 403 without this.
const http = require('node:http');
const { Readable } = require('node:stream');
let proxyPort = 0;
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const UAS = {
  ANDROID_VR: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
  IOS: 'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)',
  ANDROID: 'com.google.android.youtube/19.44.38 (Linux; U; Android 11) gzip'
};
async function openUpstream(id, q, range) {
  const excl = [];
  const errs = [];
  for (let n = 0; n < 5; n++) {
    let info;
    try { info = n === 0 ? await cachedStream(id, q) : await (await backend()).streamUrl(id, q, excl); }
    catch (e) { errs.push(e.message); break; }
    try {
      const r = await fetch(info.url, { headers: { 'User-Agent': UAS[info.via] || WEB_UA, Range: range || 'bytes=0-', Origin: 'https://music.youtube.com', Referer: 'https://music.youtube.com/' } });
      if (r.ok || r.status === 206) { if (n > 0) urlCache.set(id + q, { t: Date.now(), p: Promise.resolve(info) }); backend().then((b) => b.setPreferred && b.setPreferred(info.via)).catch(() => {}); return { r, info }; }
      errs.push(info.via + ' HTTP ' + r.status);
    } catch (e) { errs.push(info.via + ' ' + e.message); }
    excl.push(info.via); urlCache.delete(id + q);
  }
  throw new Error(errs.join(' | ') || 'no source');
}
function startProxy() {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://x');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Range');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      if (u.pathname !== '/s') { res.writeHead(404); return res.end(); }
      const pid = u.searchParams.get('id');
      try {
        const { r } = await openUpstream(pid, u.searchParams.get('q') || 'best', req.headers.range);
        const h = { 'Accept-Ranges': 'bytes', 'Content-Type': (r.headers.get('content-type') || 'audio/mp4') };
        for (const k of ['content-length', 'content-range']) if (r.headers.get(k)) h[k] = r.headers.get(k);
        res.writeHead(r.status, h);
        const body = Readable.fromWeb(r.body);
        res.on('close', () => body.destroy());
        body.on('error', () => res.destroy());
        body.pipe(res);
      } catch (e) { res.writeHead(502); res.end(String(e.message)); }
    });
    srv.listen(0, '127.0.0.1', () => { proxyPort = srv.address().port; resolve(); });
  });
}

const userDir = () => app.getPath('userData');
const dbFile = () => path.join(userDir(), 'discdj-db.json');
const artDir = () => path.join(userDir(), 'artwork');
const recDir = () => path.join(app.getPath('music'), 'DiscDj Recordings');
const cacheDir = () => path.join(userDir(), 'online-cache');

async function ensureDirs() {
  await fsp.mkdir(artDir(), { recursive: true });
  await fsp.mkdir(recDir(), { recursive: true });
  await fsp.mkdir(cacheDir(), { recursive: true });
}

// Online track disk cache: a song that was downloaded once loads instantly next time.
const cacheFile = (id) => path.join(cacheDir(), String(id).replace(/[^\w-]/g, '') + '.m4a');
async function pruneCache() {
  try {
    const ents = (await fsp.readdir(cacheDir())).filter((f) => f.endsWith('.m4a'));
    if (ents.length <= 60) return;
    const stats = await Promise.all(ents.map(async (f) => ({ f, m: (await fsp.stat(path.join(cacheDir(), f))).mtimeMs })));
    stats.sort((a, b) => b.m - a.m);
    for (const old of stats.slice(60)) await fsp.unlink(path.join(cacheDir(), old.f)).catch(() => {});
  } catch { /* ignore */ }
}

// media://local/<url-encoded absolute path> streams local audio to the renderer,
// media://art/<file> serves saved cover artwork.
function registerMediaProtocol() {
  protocol.handle('media', async (req) => {
    try {
      const u = new URL(req.url);
      const rel = decodeURIComponent(u.pathname.replace(/^\//, ''));
      let file;
      if (u.hostname === 'art') file = path.join(artDir(), path.basename(rel));
      else file = decodeURIComponent(u.pathname);
      // Only serve audio/artwork-like files, and artwork only from artDir.
      if (u.hostname === 'art' || AUDIO_EXT.has(path.extname(file).toLowerCase()) || /\.(jpg|jpeg|png|webp)$/i.test(file)) {
        return net.fetch(pathToFileURL(file).toString(), { headers: req.headers });
      }
      return new Response('forbidden', { status: 403 });
    } catch (e) {
      return new Response('not found: ' + e.message, { status: 404 });
    }
  });
}

async function walkAudio(root, out, seen, depth) {
  if (depth > 12) return;
  let ents;
  try { ents = await fsp.readdir(root, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '$RECYCLE.BIN') continue;
    const p = path.join(root, e.name);
    if (e.isDirectory()) {
      if (seen.has(p.toLowerCase())) continue;
      seen.add(p.toLowerCase());
      await walkAudio(p, out, seen, depth + 1);
      if (win && !win.isDestroyed() && out.length % 25 === 0) win.webContents.send('scan-progress', { found: out.length, folder: root });
    } else if (AUDIO_EXT.has(path.extname(e.name).toLowerCase())) {
      try {
        const st = await fsp.stat(p);
        out.push({ path: p, size: st.size, mtime: st.mtimeMs });
      } catch { /* skip */ }
    }
  }
}

let mmMod = null;
async function musicMetadata() {
  if (!mmMod) mmMod = await import('music-metadata');
  return mmMod;
}

async function parseTags(paths) {
  const mm = await musicMetadata();
  const out = [];
  for (const p of paths) {
    try {
      const meta = await mm.parseFile(p, { duration: true, skipCovers: false });
      const c = meta.common || {};
      let art = null;
      const pic = c.picture && c.picture[0];
      if (pic && pic.data && pic.data.length) {
        const ext = (pic.format || '').includes('png') ? '.png' : '.jpg';
        const name = crypto.createHash('md5').update(p).digest('hex') + ext;
        await fsp.writeFile(path.join(artDir(), name), Buffer.from(pic.data));
        art = name;
      }
      out.push({
        path: p,
        title: c.title || path.basename(p, path.extname(p)),
        artist: c.artist || (c.artists && c.artists[0]) || 'Unknown Artist',
        album: c.album || 'Unknown Album',
        genre: (c.genre && c.genre[0]) || '',
        year: c.year || 0,
        trackNo: (c.track && c.track.no) || 0,
        duration: Math.round((meta.format && meta.format.duration) || 0),
        bpmTag: c.bpm ? Math.round(c.bpm) : 0,
        gainTag: (c.replaygain_track_gain && c.replaygain_track_gain.dB) || 0,
        art
      });
    } catch (e) {
      out.push({ path: p, title: path.basename(p, path.extname(p)), artist: 'Unknown Artist', album: '', genre: '', year: 0, trackNo: 0, duration: 0, bpmTag: 0, gainTag: 0, art: null, error: String(e.message || e) });
    }
  }
  return out;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#0a0a10',
    title: 'Moximix DJ',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.on('closed', () => { win = null; });
}

app.whenReady().then(async () => {
  await ensureDirs();
  registerMediaProtocol();
  await startProxy();

  ipcMain.handle('online-search', async (_e, query) => (await backend()).search(query));
  ipcMain.handle('online-stream', async (_e, id) => {
    // Resolve once now so failures surface here; the deck then downloads through the proxy.
    await cachedStream(id, 'best');
    return { url: `http://127.0.0.1:${proxyPort}/s?id=${encodeURIComponent(id)}&q=best` };
  });
  // Let the renderer use media devices (for headphone cue output) and autoplay audio.
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(true));

  ipcMain.handle('pick-folders', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'multiSelections'] });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('pick-audio-files', async () => {
    const r = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Audio', extensions: [...AUDIO_EXT].map((e) => e.slice(1)) }]
    });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('scan', async (_e, folders) => {
    const out = [];
    const seen = new Set();
    for (const f of folders) await walkAudio(f, out, seen, 0);
    return out;
  });
  ipcMain.handle('tags', (_e, paths) => parseTags(paths));
  ipcMain.handle('music-dir', () => app.getPath('music'));
  ipcMain.handle('rec-dir', () => recDir());
  ipcMain.handle('db-load', async () => {
    try { return await fsp.readFile(dbFile(), 'utf8'); } catch { return null; }
  });
  ipcMain.handle('db-save', async (_e, json) => {
    const tmp = dbFile() + '.tmp';
    await fsp.writeFile(tmp, json);
    await fsp.rename(tmp, dbFile());
    return true;
  });
  ipcMain.handle('save-recording', async (_e, name, buf) => {
    const safe = name.replace(/[^\w .()-]/g, '_');
    const p = path.join(recDir(), safe);
    await fsp.writeFile(p, Buffer.from(buf));
    return p;
  });
  ipcMain.handle('open-path', async (_e, p) => shell.showItemInFolder(p));
  ipcMain.handle('list-recordings', async () => {
    try {
      const ents = await fsp.readdir(recDir(), { withFileTypes: true });
      const out = [];
      for (const e of ents) {
        if (!e.isFile()) continue;
        const p = path.join(recDir(), e.name);
        const st = await fsp.stat(p);
        out.push({ name: e.name, path: p, size: st.size, mtime: st.mtimeMs });
      }
      return out.sort((a, b) => b.mtime - a.mtime);
    } catch { return []; }
  });
  ipcMain.handle('delete-recording', async (_e, p) => {
    if (path.dirname(p) !== recDir()) return false;
    try { await fsp.unlink(p); return true; } catch { return false; }
  });
  ipcMain.handle('online-prefetch', (_e, id) => { cachedStream(id, 'best').catch(() => {}); return true; });
  ipcMain.handle('online-cache-path', async (_e, id) => {
    const p = cacheFile(id);
    try { await fsp.access(p); return p; } catch { return null; }
  });
  ipcMain.handle('online-cache-save', async (_e, id, buf) => {
    const p = cacheFile(id);
    const tmp = p + '.tmp';
    await fsp.writeFile(tmp, Buffer.from(buf));
    await fsp.rename(tmp, p);
    pruneCache();
    return p;
  });
  ipcMain.handle('keep-screen-on', (_e, on) => {
    if (on && psbId === null) psbId = powerSaveBlocker.start('prevent-display-sleep');
    if (!on && psbId !== null) { powerSaveBlocker.stop(psbId); psbId = null; }
    return psbId !== null;
  });

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (psbId !== null) { powerSaveBlocker.stop(psbId); psbId = null; }
  if (process.platform !== 'darwin') app.quit();
});
