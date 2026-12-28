// Electron preload script — exposes only scoped IPC methods (no raw Node fs/path)
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  selectFiles: () => ipcRenderer.invoke('select-files'),
  resolvePairedMp4s: (filePaths) => ipcRenderer.invoke('resolve-paired-mp4s', filePaths),
  getFileTimestamps: (filePaths) => ipcRenderer.invoke('get-file-timestamps', filePaths),
  mergeSrtOnly: (mp4Paths) => ipcRenderer.invoke('merge-srt-only', mp4Paths),
  processFiles: (filePaths) => ipcRenderer.invoke('process-files', filePaths),
  saveSRT: (srtContent, defaultName) => ipcRenderer.invoke('save-srt', srtContent, defaultName),
  getOutputDir: () => ipcRenderer.invoke('get-output-dir'),
  selectOutputDir: () => ipcRenderer.invoke('select-output-dir'),
  mergeVideos: (options) => ipcRenderer.invoke('merge-videos', options),
  sortFilesByDate: (filePaths) => ipcRenderer.invoke('sort-files-by-date', filePaths),
  checkNominatim: () => ipcRenderer.invoke('check-nominatim'),
  startNominatim: () => ipcRenderer.invoke('start-nominatim'),
  stopNominatim: () => ipcRenderer.invoke('stop-nominatim'),
  getNominatimLogs: () => ipcRenderer.invoke('get-nominatim-logs'),
  onProgress: (callback) => {
    ipcRenderer.on('progress', (event, data) => callback(data));
  },
  onMergeProgress: (callback) => {
    ipcRenderer.on('merge-progress', (event, data) => callback(data));
  },
  // ===== Dashcam Merger =====
  dashcamPickFolder: () => ipcRenderer.invoke('dashcam:pick-folder'),
  dashcamPickOutput: () => ipcRenderer.invoke('dashcam:pick-output'),
  dashcamScanFolder: (folder) => ipcRenderer.invoke('dashcam:scan-folder', folder),
  dashcamProbe: (filePath) => ipcRenderer.invoke('dashcam:probe', filePath),
  dashcamMerge: (options) => ipcRenderer.invoke('dashcam:merge', options),
  dashcamCancel: () => ipcRenderer.invoke('dashcam:cancel'),
  dashcamReveal: (filePath) => ipcRenderer.invoke('dashcam:reveal', filePath),
  dashcamDetectResume: (options) => ipcRenderer.invoke('dashcam:detect-resume', options),
  dashcamDiscardResume: (options) => ipcRenderer.invoke('dashcam:discard-resume', options),
  dashcamSplit: (options) => ipcRenderer.invoke('dashcam:split', options),
  dashcamPickSplitFolder: () => ipcRenderer.invoke('dashcam:pick-folder'),
  dashcamPickSplitFiles: () => ipcRenderer.invoke('dashcam:pick-split-files'),
  dashcamGetEncoder: () => ipcRenderer.invoke('dashcam:get-encoder'),
  dashcamListEncoders: () => ipcRenderer.invoke('dashcam:list-encoders'),
  dashcamSetEncoder: (choice) => ipcRenderer.invoke('dashcam:set-encoder', choice),
  onEncoderStatus: (callback) => {
    ipcRenderer.on('encoder-status', (event, status) => callback(status));
  },
  onDashcamProgress: (callback) => {
    ipcRenderer.on('dashcam:progress', (event, data) => callback(data));
  }
});
