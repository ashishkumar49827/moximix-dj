// Library: the local music database. Scans folders, reads tags, persists everything
// to discdj-db.json IMMEDIATELY on important changes (history, ratings, playlists)
// and debounced for bulk updates. Nothing lives only in memory.
'use strict';

class Library {
  constructor() {
    this.db = {
      version: 1,
      folders: [],
      tracks: {},
      playlists: [],
      queue: [],
      history: [],
      sampler: null,
      settings: {}
    };
    this.onChange = null;
    this._saveTimer = null;
  }

  async init() {
    try {
      const raw = await window.api.dbLoad();
      if (raw) {
        const parsed = JSON.parse(raw);
        this.db = Object.assign(this.db, parsed);
      }
    } catch (e) { console.warn('db load failed', e); }
    if (!this.db.folders.length) {
      const music = await window.api.musicDir();
      if (music) this.db.folders = [music];
    }
  }

  save(immediate) {
    if (immediate) {
      clearTimeout(this._saveTimer);
      window.api.dbSave(JSON.stringify(this.db));
      return;
    }
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => window.api.dbSave(JSON.stringify(this.db)), 400);
  }

  async flush() { await window.api.dbSave(JSON.stringify(this.db)); }

  get tracks() { return Object.values(this.db.tracks); }
  trackByPath(p) { return this.db.tracks[p]; }

  async addFolders() {
    const picked = await window.api.pickFolders();
    let added = 0;
    for (const f of picked) {
      if (!this.db.folders.includes(f)) { this.db.folders.push(f); added++; }
    }
    if (added) { this.save(true); this._emit(); }
    return added;
  }

  removeFolder(f) {
    this.db.folders = this.db.folders.filter((x) => x !== f);
    // Drop tracks that lived only under that folder.
    for (const p of Object.keys(this.db.tracks)) {
      if (p.startsWith(f + '\\') || p.startsWith(f + '/')) delete this.db.tracks[p];
    }
    this.save(true);
    this._emit();
  }

  async addFiles() {
    const picked = await window.api.pickAudioFiles();
    if (!picked.length) return 0;
    await this._ingest(picked.map((p) => ({ path: p, size: 0, mtime: Date.now() })));
    return picked.length;
  }

  async scan(onProgress) {
    const files = await window.api.scan(this.db.folders);
    // Remove tracks whose files disappeared.
    const found = new Set(files.map((f) => f.path));
    for (const p of Object.keys(this.db.tracks)) {
      const under = this.db.folders.some((f) => p.startsWith(f + '\\') || p.startsWith(f + '/'));
      if (under && !found.has(p)) delete this.db.tracks[p];
    }
    const fresh = files.filter((f) => {
      const t = this.db.tracks[f.path];
      return !t || (f.mtime && t.mtime && f.mtime > t.mtime) || !t.scanned;
    });
    await this._ingest(files.filter((f) => !this.db.tracks[f.path] || !this.db.tracks[f.path].scanned), onProgress);
    // Update mtimes.
    for (const f of files) if (this.db.tracks[f.path]) this.db.tracks[f.path].mtime = f.mtime;
    this.save(true);
    this._emit();
    return files.length;
  }

  async _ingest(files, onProgress) {
    const batchSize = 20;
    let done = 0;
    for (let i = 0; i < files.length; i += batchSize) {
      const batch = files.slice(i, i + batchSize);
      try {
        const metas = await window.api.tags(batch.map((f) => f.path));
        for (let j = 0; j < batch.length; j++) {
          const m = metas[j];
          const existing = this.db.tracks[m.path] || {};
          this.db.tracks[m.path] = Object.assign({
            rating: 0, plays: 0, lastPlayed: 0, cues: [null, null, null, null]
          }, existing, m, {
            bpm: existing.bpmManual || existing.bpm || m.bpmTag || 0,
            addedAt: existing.addedAt || Date.now(),
            mtime: batch[j].mtime,
            scanned: true
          });
        }
      } catch (e) { console.warn('tag batch failed', e); }
      done += batch.length;
      if (onProgress) onProgress(done, files.length);
      if (done % 60 === 0) this._emit();
    }
    this.save(true);
    this._emit();
  }

  // --- History: written the moment a track is chosen, saved immediately. ---
  addHistory(path) {
    const t = this.db.tracks[path];
    this.db.history.unshift({ path, at: Date.now(), title: t ? t.title : path });
    if (this.db.history.length > 500) this.db.history.length = 500;
    this.save(true);
    this._emit();
  }

  incrementPlays(path) {
    const t = this.db.tracks[path];
    if (!t) return;
    t.plays = (t.plays || 0) + 1;
    t.lastPlayed = Date.now();
    this.save(true);
    this._emit();
  }

  setRating(path, stars) {
    const t = this.db.tracks[path];
    if (!t) return;
    t.rating = stars;
    this.save(true);
    this._emit();
  }

  setBpm(path, bpm) {
    const t = this.db.tracks[path];
    if (!t) return;
    t.bpm = bpm;
    t.bpmManual = bpm;
    this.save(true);
  }

  saveCues(path, cues) {
    const t = this.db.tracks[path];
    if (!t) return;
    t.cues = cues.slice(0, 4);
    this.save(false);
  }

  // --- Playlists ---
  createPlaylist(name) {
    const pl = { id: 'pl' + Date.now().toString(36), name: name || 'New playlist', tracks: [] };
    this.db.playlists.push(pl);
    this.save(true);
    this._emit();
    return pl;
  }
  renamePlaylist(id, name) {
    const pl = this.db.playlists.find((p) => p.id === id);
    if (pl) { pl.name = name; this.save(true); this._emit(); }
  }
  deletePlaylist(id) {
    this.db.playlists = this.db.playlists.filter((p) => p.id !== id);
    this.save(true);
    this._emit();
  }
  playlistAdd(id, path) {
    const pl = this.db.playlists.find((p) => p.id === id);
    if (pl && !pl.tracks.includes(path)) { pl.tracks.push(path); this.save(true); this._emit(); }
  }
  playlistRemove(id, path) {
    const pl = this.db.playlists.find((p) => p.id === id);
    if (pl) { pl.tracks = pl.tracks.filter((t) => t !== path); this.save(true); this._emit(); }
  }

  // --- Queue ---
  queueAdd(path) { this.db.queue.push(path); this.save(true); this._emit(); }
  queueAddNext(path) { this.db.queue.unshift(path); this.save(true); this._emit(); }
  queueRemove(idx) { this.db.queue.splice(idx, 1); this.save(true); this._emit(); }
  queueClear() { this.db.queue = []; this.save(true); this._emit(); }
  queueShift() { const p = this.db.queue.shift(); this.save(true); this._emit(); return p; }

  // --- Views ---
  search(list, q) {
    if (!q) return list;
    q = q.toLowerCase();
    return list.filter((t) =>
      (t.title || '').toLowerCase().includes(q) ||
      (t.artist || '').toLowerCase().includes(q) ||
      (t.album || '').toLowerCase().includes(q) ||
      (t.genre || '').toLowerCase().includes(q));
  }

  sort(list, mode, reversed) {
    const cmp = {
      title: (a, b) => (a.title || '').localeCompare(b.title || ''),
      artist: (a, b) => (a.artist || '').localeCompare(b.artist || ''),
      album: (a, b) => (a.album || '').localeCompare(b.album || ''),
      duration: (a, b) => (a.duration || 0) - (b.duration || 0),
      bpm: (a, b) => (a.bpm || 0) - (b.bpm || 0),
      rating: (a, b) => (b.rating || 0) - (a.rating || 0),
      plays: (a, b) => (b.plays || 0) - (a.plays || 0),
      leastPlayed: (a, b) => (a.plays || 0) - (b.plays || 0),
      recentlyPlayed: (a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0),
      recentlyAdded: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
      dateAdded: (a, b) => (a.addedAt || 0) - (b.addedAt || 0),
      topRated: (a, b) => (b.rating || 0) - (a.rating || 0)
    }[mode] || ((a, b) => (a.title || '').localeCompare(b.title || ''));
    const out = list.slice().sort(cmp);
    return reversed ? out.reverse() : out;
  }

  groupBy(key) {
    const map = new Map();
    for (const t of this.tracks) {
      const k = t[key] || 'Unknown';
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(t);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }

  _emit() { if (this.onChange) this.onChange(this); }
}
