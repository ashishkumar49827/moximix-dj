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

const userDir = () => app.getPath('userData');
const dbFile = () => path.join(userDir(), 'discdj-db.json');
const artDir = () => path.join(userDir(), 'artwork');
const recDir = () => path.join(app.getPath('music'), 'DiscDj Recordings');

async function ensureDirs() {
  await fsp.mkdir(artDir(), { recursive: true });
  await fsp.mkdir(recDir(), { recursive: true });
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
    title: 'DiscDj',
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
