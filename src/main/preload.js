const { contextBridge, ipcRenderer, webUtils } = require('electron');

const listen = (channel) => (handler) => {
  const wrapped = (_, payload) => handler(payload);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
};

contextBridge.exposeInMainWorld('cuts', {
  openDialog: () => ipcRenderer.invoke('open-dialog'),
  about: () => ipcRenderer.invoke('about'),
  openNotices: () => ipcRenderer.invoke('open-notices'),
  loadFile: (file) => ipcRenderer.invoke('load-file', file),
  closeFile: (id) => ipcRenderer.invoke('close-file', id),
  setLanguage: (code) => ipcRenderer.invoke('set-language', code),
  systemLanguage: () => ipcRenderer.invoke('system-language'),
  pickFolder: (current) => ipcRenderer.invoke('pick-folder', current),
  thumbnails: (id) => ipcRenderer.invoke('thumbnails', id),
  lanes: (id) => ipcRenderer.invoke('lanes', id),
  analyze: (id) => ipcRenderer.invoke('analyze', id),
  cancelAnalyze: () => ipcRenderer.invoke('cancel-analyze'),
  cachedSuggestions: (id) => ipcRenderer.invoke('cached-suggestions', id),
  exportProblem: (job) => ipcRenderer.invoke('export-problem', job),
  splitPoints: (job) => ipcRenderer.invoke('split-points', job),
  saveSession: (state) => ipcRenderer.invoke('session-save', state),
  pendingSession: () => ipcRenderer.invoke('session-pending'),
  makeProxy: (id) => ipcRenderer.invoke('make-proxy', id),
  exportClips: (job) => ipcRenderer.invoke('export', job),
  cancelExport: () => ipcRenderer.invoke('cancel-export'),
  reveal: (file) => ipcRenderer.invoke('reveal', file),
  pathForFile: (file) => webUtils.getPathForFile(file),
  onLoadProgress: listen('load-progress'),
  onProxyProgress: listen('proxy-progress'),
  onExportProgress: listen('export-progress'),
  onOpenPaths: listen('open-paths'),
  onThumb: listen('thumb'),
  onKeyframes: listen('keyframes'),
  onMotion: listen('motion'),
  onWave: listen('wave'),
  onAnalyzeProgress: listen('analyze-progress'),
});
