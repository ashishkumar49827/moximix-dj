const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('api', {
  pickFolders: () => ipcRenderer.invoke('pick-folders'),
  pickAudioFiles: () => ipcRenderer.invoke('pick-audio-files'),
  scan: (folders) => ipcRenderer.invoke('scan', folders),
  tags: (paths) => ipcRenderer.invoke('tags', paths),
  musicDir: () => ipcRenderer.invoke('music-dir'),
  recDir: () => ipcRenderer.invoke('rec-dir'),
  dbLoad: () => ipcRenderer.invoke('db-load'),
  dbSave: (json) => ipcRenderer.invoke('db-save', json),
  saveRecording: (name, buf) => ipcRenderer.invoke('save-recording', name, buf),
  openPath: (p) => ipcRenderer.invoke('open-path', p),
  listRecordings: () => ipcRenderer.invoke('list-recordings'),
  deleteRecording: (p) => ipcRenderer.invoke('delete-recording', p),
  keepScreenOn: (on) => ipcRenderer.invoke('keep-screen-on', on),
  onlineSearch: (q) => ipcRenderer.invoke('online-search', q),
  onlineStream: (id) => ipcRenderer.invoke('online-stream', id),
  onlinePrefetch: (id) => ipcRenderer.invoke('online-prefetch', id),
  onlineCachePath: (id) => ipcRenderer.invoke('online-cache-path', id),
  onlineCacheSave: (id, buf) => ipcRenderer.invoke('online-cache-save', id, buf),
  onScanProgress: (cb) => ipcRenderer.on('scan-progress', (_e, d) => cb(d))
});
