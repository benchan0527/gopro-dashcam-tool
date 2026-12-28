let selectedFiles = [];
let processedResults = [];
let currentSRTContent = '';
let currentFileName = '';

const DEFAULT_MAX_SEGMENT_GB = 128;
const DEFAULT_MAX_SEGMENT_HOURS = 12;

// Debug: log when renderer loads
console.log('[Renderer] Loading...');

// Initialize with null checks - don't crash if electronAPI is not available
if (!electronAPI) {
  console.error('[Renderer] ERROR: electronAPI is not available!');
  document.addEventListener('DOMContentLoaded', () => {
    const statusDiv = document.createElement('div');
    statusDiv.style.cssText = 'position:fixed;top:0;left:0;right:0;background:#ff4444;color:white;padding:10px;text-align:center;z-index:9999;';
    statusDiv.textContent = 'Error: electronAPI not available!';
    document.body.prepend(statusDiv);
  });
}

// ===== Encoder status badge / dropdown =====
// Query main process for the detected HW encoder and display it. The probe
// runs in the background at startup; the renderer also subscribes to live
// updates. The dropdown lets the user override the auto-detect.
(function initEncoderBadge() {
  if (!electronAPI) return;

  const select   = document.getElementById('dc-encoder-select');
  const statusEl = document.getElementById('dc-encoder-status');
  const badge    = document.getElementById('dc-encoder-badge');
  if (!select || !statusEl || !badge) return;

  // Populate dropdown from main process.
  const populate = async () => {
    let choices;
    try { choices = await electronAPI.dashcamListEncoders(); }
    catch (e) { choices = { working: [], failed: [], override: null, probed: false }; }
    select.innerHTML = '';
    const opt0 = document.createElement('option');
    opt0.value = 'auto';
    opt0.textContent = 'Auto (use best available)';
    select.appendChild(opt0);
    for (const enc of (choices.working || [])) {
      const o = document.createElement('option');
      o.value = enc.name;
      o.textContent = `${enc.name} — ${enc.hwaccel}`;
      select.appendChild(o);
    }
    const cpu = document.createElement('option');
    cpu.value = 'cpu';
    cpu.textContent = 'CPU libx264 (force)';
    select.appendChild(cpu);
    select.disabled = !(choices.probed);
    select.value = choices.override || 'auto';
    if (choices.failed && choices.failed.length) {
      const detail = choices.failed.map(f => f.name).join(', ');
      badge.title = 'Failed probes: ' + detail;
    }
  };

  // Update status line + tooltip from a status object.
  const apply = (status) => {
    if (!status) return;
    statusEl.textContent = (status.label || '').replace(/ — auto$/, '').replace(/ — manual$/, '');
    if (status.ok === true) {
      statusEl.style.color = '#6f6';   // green = HW encoder
      badge.title = `Auto-detected: ${status.name} (${status.hwaccel})`;
    } else if (status.ok === false) {
      statusEl.style.color = '#fc6';   // amber = CPU fallback
      if (status.reason) badge.title = `Last probe failure: ${status.reason}`;
    } else {
      statusEl.style.color = '#9bd';
    }
  };

  // On change, push override to main and let the broadcast come back.
  select.addEventListener('change', async () => {
    const v = select.value;
    statusEl.textContent = 'switching…';
    statusEl.style.color = '#9bd';
    try {
      const r = await electronAPI.dashcamSetEncoder(v);
      if (!r || !r.ok) {
        statusEl.textContent = 'failed to switch';
        statusEl.style.color = '#f66';
      }
    } catch (e) {
      statusEl.textContent = 'failed to switch';
      statusEl.style.color = '#f66';
    }
  });

  populate();
  electronAPI.dashcamGetEncoder().then(apply).catch(() => {});
  if (typeof electronAPI.onEncoderStatus === 'function') {
    electronAPI.onEncoderStatus(apply);
  }
})();
// Scoped IPC only — no direct Node fs/path access in renderer

const dropZone = document.getElementById('dropZone');
const selectedFilesDiv = document.getElementById('selectedFiles');
const fileList = document.getElementById('fileList');
const processBtn = document.getElementById('processBtn');
const clearBtn = document.getElementById('clearBtn');
const sortByDateBtn = document.getElementById('sortByDateBtn');
const mergeBtn = document.getElementById('mergeBtn');
const mergeSRTOnlyBtn = document.getElementById('mergeSRTOnlyBtn');
const mergeSRTCheckbox = document.getElementById('mergeSRT');
const mergeSection = document.getElementById('mergeSection');
const progressSection = document.getElementById('progressSection');
const progressBar = document.getElementById('progressBar');
const progressText = document.getElementById('progressText');
const statusMessage = document.getElementById('statusMessage');
const previewSection = document.getElementById('previewSection');
const previewContent = document.getElementById('previewContent');
const copyBtn = document.getElementById('copyBtn');
const saveBtn = document.getElementById('saveBtn');

// Merge UI elements
const outputDirInput = document.getElementById('outputDir');
const selectOutputBtn = document.getElementById('selectOutputBtn');
const sortByDateCheck = document.getElementById('sortByDate');
const addSubtitlesCheck = document.getElementById('addSubtitles');
const startMergeBtn = document.getElementById('startMergeBtn');
const mergeProgressBar = document.getElementById('mergeProgressBar');
const mergeProgressText = document.getElementById('mergeProgressText');
const mergeStatus = document.getElementById('mergeStatus');

dropZone.addEventListener('click', async () => {
  if (!electronAPI) {
    alert('Error: electronAPI not available.');
    return;
  }
  const result = await electronAPI.selectFiles();
  if (!result.canceled && result.files.length > 0) {
    addFiles(result.files);
  }
});

dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('dragover');
});

dropZone.addEventListener('dragleave', () => {
  dropZone.classList.remove('dragover');
});

dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  
  // Accept MP4, LRV and SRT files
  const files = Array.from(e.dataTransfer.files)
    .map(f => f.path)
    .filter(f => f.toLowerCase().endsWith('.mp4') || f.toLowerCase().endsWith('.lrv') || f.toLowerCase().endsWith('.srt'));
  
  if (files.length > 0) {
    addFiles(files);
  }
});

async function addFiles(files) {
  if (!files || !files.length) return;
  let resolved = files;
  if (electronAPI && typeof electronAPI.resolvePairedMp4s === 'function') {
    try {
      resolved = await electronAPI.resolvePairedMp4s(files);
    } catch (e) {
      console.warn('[Renderer] resolvePairedMp4s failed:', e);
    }
  }
  for (const file of resolved) {
    if (!selectedFiles.includes(file)) {
      selectedFiles.push(file);
    }
  }
  renderFileList();
}

function renderFileList() {
  if (selectedFiles.length > 0) {
    selectedFilesDiv.classList.remove('hidden');
    fileList.innerHTML = '';
    
    for (let i = 0; i < selectedFiles.length; i++) {
      const file = selectedFiles[i];
      const fileName = file.split(/[\\/]/).pop();
      const result = processedResults.find(r => r.file === fileName);
      
      let statusHtml = '<span class="file-status">Pending</span>';
      if (result) {
        if (result.success) {
          statusHtml = '<span class="file-status success">Completed</span>';
        } else {
          statusHtml = `<span class="file-status error">${result.error}</span>`;
        }
      }
      
      const fileItem = document.createElement('div');
      fileItem.className = 'file-item';
      fileItem.draggable = true;
      fileItem.dataset.index = i;
      fileItem.innerHTML = `
        <span class="drag-handle" title="Drag to reorder">☰</span>
        <span class="file-number">${i + 1}.</span>
        <span class="file-name">${fileName}</span>
        ${statusHtml}
      `;
      
      // Drag events for reordering
      fileItem.addEventListener('dragstart', handleDragStart);
      fileItem.addEventListener('dragover', handleDragOver);
      fileItem.addEventListener('drop', handleDrop);
      fileItem.addEventListener('dragend', handleDragEnd);
      
      fileList.appendChild(fileItem);
    }
  } else {
    selectedFilesDiv.classList.add('hidden');
  }
}

let draggedItem = null;

function handleDragStart(e) {
  draggedItem = this;
  this.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
}

function handleDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
}

function handleDrop(e) {
  e.preventDefault();
  if (draggedItem !== this) {
    const fromIndex = parseInt(draggedItem.dataset.index);
    const toIndex = parseInt(this.dataset.index);
    
    // Reorder array
    const [movedFile] = selectedFiles.splice(fromIndex, 1);
    selectedFiles.splice(toIndex, 0, movedFile);
    
    // Also reorder processed results if they exist
    if (processedResults.length > 0) {
      const movedResult = processedResults.splice(fromIndex, 1);
      processedResults.splice(toIndex, 0, movedResult[0]);
    }
    
    renderFileList();
  }
}

function handleDragEnd() {
  this.classList.remove('dragging');
  draggedItem = null;
}

// Merge multiple SRT contents into one, renumbering subtitles, with time adjustment
function mergeSRTContents(srtContents) {
  let merged = '';
  let subtitleIndex = 1;
  let timeOffset = 0;
  
  for (const srtContent of srtContents) {
    // Calculate duration of this SRT
    let maxEndTime = 0;
    const timeRegex = /(\d{2}:\d{2}:\d{2}[,.]\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}[,.]\d{3})/g;
    let match;
    while ((match = timeRegex.exec(srtContent)) !== null) {
      const endTime = parseSRTTime(match[2]);
      if (endTime > maxEndTime) {
        maxEndTime = endTime;
      }
    }
    
    // Reset regex for second pass
    timeRegex.lastIndex = 0;
    
    const lines = srtContent.split('\n');
    let inSubtitle = false;
    
    for (const line of lines) {
      const trimmed = line.trim();
      
      // Check if this is a subtitle number
      if (/^\d+$/.test(trimmed)) {
        inSubtitle = true;
        merged += subtitleIndex + '\n';
        subtitleIndex++;
        continue;
      }
      
      // Check if this is a timecode line - adjust time with offset
      if (trimmed.includes('-->')) {
        const parts = trimmed.split('-->');
        const startTime = parseSRTTime(parts[0].trim());
        const endTime = parseSRTTime(parts[1].trim());
        
        const newStartTime = msToSRTTime(startTime + timeOffset);
        const newEndTime = msToSRTTime(endTime + timeOffset);
        
        merged += `${newStartTime} --> ${newEndTime}\n`;
        continue;
      }
      
      // Skip empty lines that are not between subtitles
      if (trimmed === '' && inSubtitle) {
        merged += '\n';
        inSubtitle = false;
        continue;
      }
      
      // Add the text content
      if (trimmed !== '') {
        merged += trimmed + '\n';
      }
    }
    
    // Add offset for next file (continuous, no gap)
    timeOffset += maxEndTime;
  }
  
  return merged;
}

processBtn.addEventListener('click', async () => {
  if (selectedFiles.length === 0) return;
  
  const mergeSRT = mergeSRTCheckbox?.checked || false;
  
  // If merge SRT option is selected and multiple files, sort by file timestamp via IPC
  let filesToProcess = [...selectedFiles];
  if (mergeSRT && selectedFiles.length > 1 && electronAPI?.getFileTimestamps) {
    const timestamps = await electronAPI.getFileTimestamps(filesToProcess);
    filesToProcess.sort((a, b) => (timestamps[a] || 0) - (timestamps[b] || 0));
  }
  
  progressSection.classList.add('active');
  processBtn.disabled = true;
  statusMessage.className = 'status-message';
  statusMessage.textContent = '';
  previewSection.classList.remove('active');
  
  try {
    const results = await electronAPI.processFiles(filesToProcess);
    processedResults = results;
    
    const successful = results.filter(r => r.success);
    const failed = results.filter(r => !r.success);
    
    if (successful.length > 0) {
      // If merge SRT option is selected, merge all SRT contents
      if (mergeSRT && successful.length > 1) {
        currentSRTContent = mergeSRTContents(successful.map(r => r.srtContent));
        currentFileName = 'merged_' + new Date().toISOString().slice(0,10) + '.srt';
      } else {
        const firstResult = successful[0];
        currentSRTContent = firstResult.srtContent;
        currentFileName = firstResult.file.replace(/\.[^.]+$/, '') + '.srt';
      }
      
      previewContent.textContent = currentSRTContent;
      previewSection.classList.add('active');
      
      statusMessage.className = 'status-message success';
      statusMessage.textContent = `Successfully processed ${successful.length} file(s)`;
    } else {
      statusMessage.className = 'status-message error';
      statusMessage.textContent = `Failed to process files: ${failed[0]?.error || 'Unknown error'}`;
    }
    
    renderFileList();
  } catch (error) {
    statusMessage.className = 'status-message error';
    statusMessage.textContent = `Error: ${error.message}`;
  } finally {
    progressSection.classList.remove('active');
    processBtn.disabled = false;
  }
});

clearBtn.addEventListener('click', () => {
  selectedFiles = [];
  processedResults = [];
  currentSRTContent = '';
  previewSection.classList.remove('active');
  statusMessage.className = 'status-message';
  renderFileList();
});

// Sort files by date (earliest first)
sortByDateBtn.addEventListener('click', async () => {
  if (selectedFiles.length === 0) return;

  if (!electronAPI) {
    alert('electronAPI not available for sorting');
    return;
  }

  // Use FFprobe-based sorting for accurate video date sorting
  sortByDateBtn.disabled = true;
  sortByDateBtn.textContent = 'Sorting...';

  try {
    const result = await electronAPI.sortFilesByDate(selectedFiles);

    if (result.success) {
      const sortedPaths = result.files.map((f) => (typeof f === 'string' ? f : f.path));
      selectedFiles = sortedPaths;
      renderFileList();
      updateMergeStatus(`Sorted ${sortedPaths.length} files by video date (earliest first)`);
    } else {
      alert('Sorting failed: ' + result.error);
    }
  } catch (error) {
    alert('Error sorting: ' + error.message);
  } finally {
    sortByDateBtn.disabled = false;
    sortByDateBtn.textContent = 'Sort by Date (Earliest First)';
  }
});

copyBtn.addEventListener('click', async () => {
  if (currentSRTContent) {
    try {
      await navigator.clipboard.writeText(currentSRTContent);
      const originalText = copyBtn.textContent;
      copyBtn.textContent = 'Copied!';
      setTimeout(() => copyBtn.textContent = originalText, 2000);
    } catch (err) {
      console.error('Failed to copy:', err);
    }
  }
});

saveBtn.addEventListener('click', async () => {
  if (currentSRTContent) {
    const result = await electronAPI.saveSRT(currentSRTContent, currentFileName);
    if (!result.canceled && !result.error) {
      statusMessage.className = 'status-message success';
      statusMessage.textContent = `Saved to ${result.filePath}`;
    } else if (result.error) {
      statusMessage.className = 'status-message error';
      statusMessage.textContent = `Error saving: ${result.error}`;
    }
  }
});

if (electronAPI) {
  electronAPI.onProgress((data) => {
    const percent = (data.current / data.total) * 100;
    progressBar.style.width = percent + '%';
    progressText.textContent = `Processing ${data.file} (${data.current}/${data.total})`;
  });
} else {
  console.warn('[Renderer] electronAPI not available, progress updates disabled');
}

// Merge button click handler
mergeBtn.addEventListener('click', () => {
  if (selectedFiles.length > 0) {
    mergeSection.style.display = 'block';
    updateMergeStatus(`Loaded ${selectedFiles.length} videos for merging`);
    startMergeBtn.disabled = false;
  } else {
    updateMergeStatus('Please add videos first using the drop zone above');
  }
});

// Merge SRT only button - directly merge SRT files via main-process IPC
mergeSRTOnlyBtn.addEventListener('click', async () => {
  if (selectedFiles.length === 0) {
    alert('Please drag files first');
    return;
  }

  const res = await electronAPI.mergeSrtOnly(selectedFiles);
  if (!res || !res.success) {
    alert(res?.error || 'No SRT files found for the selected videos');
    return;
  }

  // Save merged SRT
  currentSRTContent = res.srtContent;
  currentFileName = 'merged_' + new Date().toISOString().slice(0, 10) + '.srt';

  previewContent.textContent = currentSRTContent;
  previewSection.classList.add('active');

  // Auto save
  const saveResult = await electronAPI.saveSRT(currentSRTContent, currentFileName);
  if (!saveResult.canceled) {
    statusMessage.className = 'status-message success';
    statusMessage.textContent = `Merged ${res.count} SRT files and saved to ${saveResult.filePath || currentFileName}`;
  }
});

// Parse time string to milliseconds (format: HH:MM:SS,mmm)
function parseSRTTime(timeStr) {
  const match = timeStr.match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/);
  if (!match) return 0;
  
  const hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const seconds = parseInt(match[3], 10);
  const ms = parseInt(match[4], 10);
  
  return hours * 3600000 + minutes * 60000 + seconds * 1000 + ms;
}

// Convert milliseconds to SRT time format
function msToSRTTime(ms) {
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const milliseconds = ms % 1000;
  
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(milliseconds).padStart(3, '0')}`;
}

// (SRT file merging now runs in main process via electronAPI.mergeSrtOnly)

// Select output directory
selectOutputBtn.addEventListener('click', async () => {
  const result = await electronAPI.selectOutputDir();
  if (!result.canceled && result.filePath) {
    outputDirInput.value = result.filePath;
    updateMergeStatus(`Output directory: ${result.filePath}`);
  }
});

// Start merge button
startMergeBtn.addEventListener('click', async () => {
  if (selectedFiles.length === 0) {
    updateMergeStatus('No videos selected!');
    return;
  }

  const outputDir = outputDirInput.value || '';
  const sortByDate = sortByDateCheck.checked;
  const addSubtitles = addSubtitlesCheck.checked;

  startMergeBtn.disabled = true;
  mergeProgressBar.style.width = '0%';
  mergeProgressText.textContent = 'Starting merge...';
  updateMergeStatus('Starting merge process...');

  try {
    const result = await electronAPI.mergeVideos({
      files: selectedFiles,
      outputDir: outputDir,
      sortByDate: sortByDate,
      addSubtitles: addSubtitles
    });

    if (result.success) {
      mergeProgressBar.style.width = '100%';
      mergeProgressText.textContent = 'Merge completed!';
      updateMergeStatus(`Merge completed successfully!\nOutput: ${result.outputPath}\nSize: ${result.fileSize}`);
    } else {
      updateMergeStatus(`Merge failed: ${result.error}`);
      mergeProgressText.textContent = 'Merge failed';
    }
  } catch (error) {
    updateMergeStatus(`Error: ${error.message}`);
    mergeProgressText.textContent = 'Error occurred';
  } finally {
    startMergeBtn.disabled = false;
  }
});

// Update merge status display
function updateMergeStatus(message) {
  const timestamp = new Date().toLocaleTimeString();
  mergeStatus.textContent = `[${timestamp}] ${message}`;
}

// Listen for merge progress updates
if (electronAPI) {
  electronAPI.onMergeProgress((data) => {
    if (data.progress !== undefined) {
      mergeProgressBar.style.width = data.progress + '%';
    }
    if (data.message) {
      updateMergeStatus(data.message);
    }
    if (data.stage) {
      mergeProgressText.textContent = data.stage;
    }
  });
}

// Nominatim controls
const startNominatimBtn = document.getElementById('startNominatimBtn');
const stopNominatimBtn = document.getElementById('stopNominatimBtn');
const checkNominatimBtn = document.getElementById('checkNominatimBtn');
const viewLogsBtn = document.getElementById('viewLogsBtn');
const nominatimStatus = document.getElementById('nominatimStatus');
const nominatimConsole = document.getElementById('nominatimConsole');

function logNominatim(msg) {
  if (nominatimConsole) {
    const time = new Date().toLocaleTimeString();
    nominatimConsole.textContent = `[${time}] ${msg}\n` + nominatimConsole.textContent;
  }
  console.log('[Nominatim]', msg);
}

function updateNominatimStatus(running, message) {
  if (nominatimStatus) {
    nominatimStatus.textContent = message;
    nominatimStatus.className = 'nominatim-status ' + (running ? 'running' : 'stopped');
  }
  if (startNominatimBtn) startNominatimBtn.disabled = running;
  if (stopNominatimBtn) stopNominatimBtn.disabled = !running;
}

if (startNominatimBtn) {
  startNominatimBtn.addEventListener('click', async () => {
    if (!electronAPI) {
      alert('electronAPI not available');
      return;
    }
    logNominatim('Starting Nominatim...');
    if (nominatimStatus) {
      nominatimStatus.textContent = 'Starting...';
      nominatimStatus.className = 'nominatim-status checking';
    }
    try {
      const result = await electronAPI.startNominatim();
      logNominatim(result.message || result.success ? 'Started' : 'Failed');
      if (result.success) {
        setTimeout(async () => {
          const status = await electronAPI.checkNominatim();
          updateNominatimStatus(status.running, status.message);
          logNominatim(status.message);
        }, 3000);
      } else {
        updateNominatimStatus(false, result.message);
      }
    } catch (e) {
      logNominatim('Error: ' + e.message);
      updateNominatimStatus(false, 'Error: ' + e.message);
    }
  });
}

if (stopNominatimBtn) {
  stopNominatimBtn.addEventListener('click', async () => {
    if (!electronAPI) return;
    logNominatim('Stopping Nominatim...');
    if (nominatimStatus) {
      nominatimStatus.textContent = 'Stopping...';
      nominatimStatus.className = 'nominatim-status checking';
    }
    try {
      const result = await electronAPI.stopNominatim();
      logNominatim(result.message || 'Stopped');
      updateNominatimStatus(false, result.message || 'Stopped');
    } catch (e) {
      logNominatim('Error: ' + e.message);
      updateNominatimStatus(false, 'Error: ' + e.message);
    }
  });
}

if (checkNominatimBtn) {
  checkNominatimBtn.addEventListener('click', async () => {
    if (!electronAPI) return;
    logNominatim('Checking status...');
    if (nominatimStatus) {
      nominatimStatus.textContent = 'Checking...';
      nominatimStatus.className = 'nominatim-status checking';
    }
    try {
      const result = await electronAPI.checkNominatim();
      updateNominatimStatus(result.running, result.message);
      logNominatim(result.message);
    } catch (e) {
      logNominatim('Error: ' + e.message);
      updateNominatimStatus(false, 'Error: ' + e.message);
    }
  });
}

if (viewLogsBtn) {
  viewLogsBtn.addEventListener('click', async () => {
    if (!electronAPI) return;
    logNominatim('Fetching container logs...');
    try {
      const result = await electronAPI.getNominatimLogs();
      if (result.success) {
        nominatimConsole.textContent = result.logs;
        logNominatim('Logs updated');
      } else {
        logNominatim('Error: ' + result.message);
      }
    } catch (e) {
      logNominatim('Error: ' + e.message);
    }
  });
}

// ===== Dashcam Merger UI =====
const dc = {
  files: [],          // [{path, name, size, mtime, duration, codec, selected}]
  probedCache: new Map(),
  scanning: false,
  merging: false,
  scanStartTime: 0,

  $(id) { return document.getElementById(id); },

  fmtBytes(b) {
    if (b == null) return '';
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB';
    return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  },

  fmtDate(d) {
    if (!d) return '-';
    const dt = (d instanceof Date) ? d : new Date(d);
    if (isNaN(dt.getTime())) return '-';
    const y = dt.getFullYear();
    const mo = String(dt.getMonth() + 1).padStart(2, '0');
    const da = String(dt.getDate()).padStart(2, '0');
    const h = String(dt.getHours()).padStart(2, '0');
    const mi = String(dt.getMinutes()).padStart(2, '0');
    return `${y}-${mo}-${da} ${h}:${mi}`;
  },

  fmtDuration(s) {
    if (!s || isNaN(s)) return '-';
    s = Math.round(s);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`;
    return `${m}:${String(sec).padStart(2,'0')}`;
  },

  fmtEta(ms) {
    if (ms == null || isNaN(ms) || ms < 0) return '-';
    if (ms < 1000) return '<1s';
    const s = Math.round(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    const rs = s % 60;
    if (m < 60) return `${m}m${rs}s`;
    const h = Math.floor(m / 60);
    const rm = m % 60;
    return `${h}h${rm}m`;
  },

  async pickFolder() {
    const r = await electronAPI.dashcamPickFolder();
    if (r.canceled) return;
    this.$('dc-source-folder').value = r.folder;
    this.$('dc-rescan').disabled = false;
    if (!this.$('dc-output-folder').value) {
      this.$('dc-output-folder').value = r.folder + '_merged';
    }
    await this.scan(r.folder);
  },

  async scan(folder) {
    if (this.scanning) return;
    this.scanning = true;
    this.scanStartTime = Date.now();
    this.files = [];
    this.probedCache.clear();
    this.$('dc-file-list').innerHTML = '<div class="hint" style="padding:14px">Scanning...</div>';
    this.$('dc-folder-summary').textContent = '';
    this.$('dc-list-summary').textContent = '';

    const r = await electronAPI.dashcamScanFolder(folder);
    if (!r.success) {
      this.$('dc-file-list').innerHTML = `<div class="hint" style="padding:14px;color:#f88">Error: ${r.error}</div>`;
      this.scanning = false;
      return;
    }

    this.files = r.files.map((f) => ({
      path: f.path,
      name: f.name,
      size: f.size,
      mtime: f.mtime,
      date: null,
      duration: 0,
      codec: '',
      width: 0,
      height: 0,
      selected: true
    }));

    this.$('dc-folder-summary').textContent =
      `Found ${this.files.length} video(s) in ${Date.now() - this.scanStartTime}ms.`;

    this.applySort();
    this.renderList();
    this.scanning = false;

    // Probe in background (don't block UI)
    this.probeAllInBackground();
  },

  async probeAllInBackground() {
    const concurrency = 4;
    let idx = 0;
    const total = this.files.length;
    const update = () => this.renderList();

    const worker = async () => {
      while (idx < total) {
        const i = idx++;
        const f = this.files[i];
        if (this.probedCache.has(f.path)) {
          const p = this.probedCache.get(f.path);
          f.duration = p.duration; f.codec = p.codec;
          f.width = p.width; f.height = p.height;
          f.date = p.creationTime;
        } else {
          const r = await electronAPI.dashcamProbe(f.path);
          if (r.success) {
            this.probedCache.set(f.path, r);
            f.duration = r.duration; f.codec = r.codec;
            f.width = r.width; f.height = r.height;
            f.date = r.creationTime;
          }
        }
        if (i % 8 === 0) update();
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    update();
    this.updateSummary();
  },

  applySort() {
    const mode = this.$('dc-sort').value;
    const arr = this.files;
    switch (mode) {
      case 'name-asc':    arr.sort((a, b) => a.name.localeCompare(b.name)); break;
      case 'name-desc':   arr.sort((a, b) => b.name.localeCompare(a.name)); break;
      case 'date-asc':    arr.sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0)); break;
      case 'date-desc':   arr.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0)); break;
      case 'size-asc':    arr.sort((a, b) => a.size - b.size); break;
      case 'size-desc':   arr.sort((a, b) => b.size - a.size); break;
      case 'mtime-asc':   arr.sort((a, b) => a.mtime - b.mtime); break;
      case 'mtime-desc':  arr.sort((a, b) => b.mtime - a.mtime); break;
    }
  },

  renderList() {
    const list = this.$('dc-file-list');
    if (this.files.length === 0) {
      list.innerHTML = '<div class="hint" style="padding:14px">No videos found.</div>';
      return;
    }
    const rows = this.files.map((f, i) => {
      const dim = (f.width && f.height) ? `${f.width}x${f.height}` : '';
      const codec = f.codec ? `${f.codec}${dim ? ' ' + dim : ''}` : '';
      const sel = f.selected ? 'selected' : '';
      const dateStr = f.date ? this.fmtDate(f.date) : (f.mtime ? this.fmtDate(new Date(f.mtime)) : '-');
      const dateTitle = f.date ? (f.date instanceof Date ? f.date.toISOString() : String(f.date)) : '';
      return `
        <div class="file-row ${sel}" data-idx="${i}">
          <input type="checkbox" data-idx="${i}" ${f.selected ? 'checked' : ''}>
          <span class="fname" title="${f.path}">${f.name}</span>
          <span class="fdate" title="${dateTitle}">${dateStr}</span>
          <span class="fsize">${this.fmtBytes(f.size)}</span>
          <span class="fdur">${this.fmtDuration(f.duration)}</span>
          <span class="fcodec">${codec || '-'}</span>
        </div>`;
    }).join('');
    list.innerHTML = rows;

    list.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener('change', (e) => {
        const i = parseInt(e.target.dataset.idx);
        this.files[i].selected = e.target.checked;
        e.target.closest('.file-row').classList.toggle('selected', e.target.checked);
        this.updateSummary();
      });
    });
    this.updateSummary();
  },

  updateSummary() {
    const sel = this.files.filter((f) => f.selected);
    const totalSize = sel.reduce((a, b) => a + b.size, 0);
    const totalDur  = sel.reduce((a, b) => a + (b.duration || 0), 0);
    this.$('dc-list-summary').textContent =
      `${sel.length} of ${this.files.length} selected — ${this.fmtBytes(totalSize)}, total ${this.fmtDuration(totalDur)}`;
    this.$('dc-start-merge').disabled = sel.length < 2 || this.merging;
    this.updateSplitPreview();
  },

  // Compute split preview from selected files and current limit inputs.
  // Returns null when no preview can be shown (not enough data).
  computeSplitPreviewData() {
    const sel = this.files.filter((f) => f.selected);
    if (sel.length === 0) return null;

    const totalBytes = sel.reduce((a, b) => a + b.size, 0);
    const totalSec   = sel.reduce((a, b) => a + (b.duration || 0), 0);
    if (totalSec === 0) return null; // no duration data yet

    const maxGB     = Math.max(1, parseInt(this.$('dc-max-gb').value, 10) || DEFAULT_MAX_SEGMENT_GB);
    const maxHours  = Math.max(1, parseInt(this.$('dc-max-hours').value, 10) || DEFAULT_MAX_SEGMENT_HOURS);
    const maxBytes  = maxGB * 1024 * 1024 * 1024;
    const maxSecs   = maxHours * 3600;
    const estimated = Math.ceil(totalBytes * 0.93);

    const bytesLimit   = Math.ceil(estimated / maxBytes);
    const timeLimit    = Math.ceil(totalSec  / maxSecs);
    const segmentCount = Math.max(bytesLimit, timeLimit);
    const needsSplit   = segmentCount > 1;

    return {
      totalBytes, totalSec, estimated,
      maxGB, maxHours, maxBytes, maxSecs,
      bytesLimit, timeLimit, segmentCount, needsSplit,
      avgPerPart: needsSplit ? +(estimated / segmentCount / 1024 / 1024 / 1024).toFixed(2) : null,
      avgDurPerPart: needsSplit ? (totalSec / segmentCount) : null
    };
  },

  updateSplitPreview() {
    const el = this.$('dc-split-preview');
    const data = this.computeSplitPreviewData();
    if (!data) {
      el.style.display = 'none';
      return;
    }
    el.style.display = 'block';
    const { totalBytes, totalSec, estimated, maxGB, maxHours,
            bytesLimit, timeLimit, segmentCount, needsSplit,
            avgPerPart, avgDurPerPart } = data;

    const fmtGB = (b) => (b / 1024 / 1024 / 1024).toFixed(2);
    const fmtH  = (s) => s >= 3600 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 60)}m`;

    const limitInfo = needsSplit
      ? `<div class="preview-row">
           <span class="preview-label">Parts</span>
           <span class="preview-warn">${segmentCount} parts</span>
         </div>
         <div class="preview-row">
           <span class="preview-label">Avg per part</span>
           <span class="preview-warn">${avgPerPart} GB / ${fmtH(avgDurPerPart)}</span>
         </div>
         <div class="preview-row">
           <span class="preview-label">Limits</span>
           <span class="preview-value">≤ ${maxGB} GB or ≤ ${maxHours}h</span>
         </div>
         <div class="preview-row">
           <span class="preview-label">Bytes triggers</span>
           <span class="preview-value">${bytesLimit} part(s)</span>
         </div>
         <div class="preview-row">
           <span class="preview-label">Time triggers</span>
           <span class="preview-value">${timeLimit} part(s)</span>
         </div>
         <div class="preview-parts">Note: actual part count is exact (ffmpeg segment muxer cuts at the target duration; may shift a few seconds to next keyframe but won't add extra parts).</div>`
      : `<div class="preview-row">
           <span class="preview-label">Status</span>
           <span class="preview-ok">Single output — within limits</span>
         </div>
         <div class="preview-row">
           <span class="preview-label">Limits</span>
           <span class="preview-value">≤ ${maxGB} GB and ≤ ${maxHours}h</span>
         </div>`;

    el.innerHTML = `
      <div class="preview-row">
        <span class="preview-label">Total input</span>
        <span class="preview-value">${fmtGB(totalBytes)} GB / ${fmtH(totalSec)}</span>
      </div>
      <div class="preview-row">
        <span class="preview-label">Est. output</span>
        <span class="preview-value">${fmtGB(estimated)} GB</span>
      </div>
      <hr class="preview-divider">
      ${limitInfo}
    `;
  },

  selectAll(v) { this.files.forEach((f) => f.selected = v); this.renderList(); },
  invert() { this.files.forEach((f) => f.selected = !f.selected); this.renderList(); },

  async pickOutput() {
    const r = await electronAPI.dashcamPickOutput();
    if (r.canceled) return;
    this.$('dc-output-folder').value = r.folder;
    await this.detectResume();
  },

  async pickTemp() {
    const r = await electronAPI.dashcamPickOutput();
    if (r.canceled) return;
    this.$('dc-temp-folder').value = r.folder;
    await this.detectResume();
  },

  // ===== Resume mode =====
  // Scans outputDir for an orphaned filelist_*.txt + .ts files from a previous
  // crashed/cancelled merge. If found, shows the resume banner with details.
  async detectResume() {
    this._resumeState = null;
    const banner = this.$('dc-resume-banner');
    if (banner) banner.style.display = 'none';

    const outDir = this.$('dc-output-folder').value.trim();
    if (!outDir) return;

    try {
      const state = await electronAPI.dashcamDetectResume({ outputDir: outDir });
      if (!state || state.tsFilesPresent === 0) return;
      this._resumeState = state;
      this.renderResumeBanner(state);
    } catch (e) {
      // Silent — detection is best-effort
      console.warn('Resume detection failed:', e);
    }
  },

  renderResumeBanner(state) {
    const banner = this.$('dc-resume-banner');
    const summary = this.$('dc-resume-summary');
    if (!banner || !summary) return;

    const dt = new Date(state.fileListMtime);
    const dateStr = dt.toLocaleString();
    const fileListName = state.fileListPath.split(/[\\/]/).pop();
    const outName = state.originalFinalName
      ? `${state.originalFinalName}.mp4`
      : '(output)';
    const needsSplit = state.needsSplit;
    const segmentCount = state.segmentCount;

    let html = `
      <div><span class="hint-inline">Session:</span> ${fileListName}</div>
      <div><span class="hint-inline">Started:</span> ${dateStr}</div>
      <div><span class="hint-inline">TS segments:</span>
        ${state.tsFilesPresent}/${state.tsFilesCount} present
        (${state.tsGB} GB)
        ${state.tsFilesMissing > 0 ? `<span class="warn">— ${state.tsFilesMissing} missing</span>` : ''}
      </div>
      <div><span class="hint-inline">Output:</span> ${outName}
        ≈ ${state.estimatedFinalGB} GB
        ${needsSplit ? ` -> ${segmentCount} parts`
          + ` (<= ${(state.maxSegmentBytes / 1024 / 1024 / 1024).toFixed(0)} GB`
          + ` or <= ${Math.floor((state.maxSegmentSeconds || 43200) / 3600)} h each)` : ''}
      </div>
    `;
    if (state.partialOutputPath) {
      const partialMB = (state.partialOutputSize / 1024 / 1024).toFixed(0);
      html += `<div class="warn">⚠ Partial output exists: ${state.partialOutputPath} (${partialMB} MB) — will be removed on resume</div>`;
    }

    summary.innerHTML = html;
    banner.style.display = 'block';
  },

  dismissResume() {
    const banner = this.$('dc-resume-banner');
    if (banner) banner.style.display = 'none';
    this._resumeState = null;
  },

  async discardResume() {
    if (!this._resumeState) return;
    const state = this._resumeState;
    const tsGB = state.tsGB;
    const ok = confirm(
      `Discard previous session?\n\n` +
      `This deletes:\n` +
      `  • ${state.tsFilesCount} .ts files (${tsGB} GB)\n` +
      `  • filelist file\n` +
      `  • partial output (if any)\n\n` +
      `Continue?`
    );
    if (!ok) return;

    const r = await electronAPI.dashcamDiscardResume({
      fileListPath: state.fileListPath,
      tsFiles: state.tsFiles,
      partialOutputPath: state.partialOutputPath
    });
    if (r && r.success) {
      alert(`Removed: ${r.removed.ts} .ts, ${r.removed.list} filelist, ${r.removed.output} output`);
    } else if (r && r.error) {
      alert(`Discard failed: ${r.error}`);
    }
    this.dismissResume();
  },

  async startMerge() {
    const sel = this.files.filter((f) => f.selected);
    if (sel.length < 2) return;
    const outDir = this.$('dc-output-folder').value.trim();
    if (!outDir) {
      alert('Please choose an output folder.');
      return;
    }
    this.merging = true;
    this._intotal = sel.reduce((a, b) => a + (b.size || 0), 0);
    this.resetInfoPanel();
    this.setInfo('intotal', this.fmtBytes(this._intotal));
    this.$('dc-start-merge').disabled = true;
    this.$('dc-cancel').disabled = false;
    this.$('dc-result').style.display = 'none';
    this.$('dc-progress-text').textContent = 'Starting...';
    this.$('dc-progress-bar').style.width = '0%';
    this.$('dc-eta').textContent = '';
    this.$('dc-current-file').textContent = '';
    this.setInfo('stage', 'Starting');

    const options = {
      files: sel.map((f) => f.path),
      fileDurations: sel.map((f) => f.duration || 0),
      outputDir: outDir,
      outputName: this.$('dc-output-name').value.trim(),
      tempDir: this.$('dc-temp-folder').value.trim() || null,
      cleanupTs: this.$('dc-cleanup-ts').checked,
      rotate180: this.$('dc-rotate-180').checked,
      rotateMode: this.$('dc-rotate-mode') ? this.$('dc-rotate-mode').value : 'reencode',
      maxSegmentBytes: this.$('dc-enable-split').checked
        ? Math.max(1, parseInt(this.$('dc-max-gb').value, 10) || DEFAULT_MAX_SEGMENT_GB) * 1024 * 1024 * 1024
        : Infinity,           // effectively disable splitting
      maxSegmentSeconds: this.$('dc-enable-split').checked
        ? Math.max(1, parseInt(this.$('dc-max-hours').value, 10) || DEFAULT_MAX_SEGMENT_HOURS) * 3600
        : Infinity
    };

    // If resume state is detected and selected file count matches, attach resumeFrom
    if (this._resumeState &&
        this._resumeState.tsFilesPresent === sel.length &&
        this._resumeState.tsFilesCount === sel.length) {
      options.resumeFrom = {
        fileListPath: this._resumeState.fileListPath,
        tsFiles: this._resumeState.tsFiles,
        originalFinalName: this._resumeState.originalFinalName,
        needsSplit: this._resumeState.needsSplit,
        // Override defaults if splitting is still enabled; otherwise let merge
        // recompute needsSplit=false from its Infinity defaults.
        ...(this.$('dc-enable-split').checked ? {
          maxSegmentBytes: options.maxSegmentBytes,
          maxSegmentSeconds: options.maxSegmentSeconds
        } : {})
      };
      if (!options.outputName && this._resumeState.originalFinalName) {
        options.outputName = `${this._resumeState.originalFinalName}_resumed`;
      }
      this.dismissResume();
    }

    const r = await electronAPI.dashcamMerge(options);
    this.merging = false;
    this.$('dc-cancel').disabled = true;
    this.updateSummary();

    const result = this.$('dc-result');
    result.style.display = 'block';
    if (r.success) {
      result.classList.remove('error');
      if (r.split && r.outputPaths && r.outputPaths.length > 0) {
        // Multi-segment output
        const rows = r.outputPaths.map((o, i) =>
          `<div style="margin-top:4px;font-size:0.9rem">
             <span style="color:#8899aa">Part ${i + 1}:</span>
             ${o.path} <span style="color:#8899aa">(${this.fmtBytes(o.size)})</span>
           </div>`
        ).join('');
        result.innerHTML = `
          <div><strong style="color:#00ff88">Merge complete (${r.outputPaths.length} parts)</strong></div>
          <div style="margin-top:6px;color:#8899aa">Total: ${this.fmtBytes(r.size)}</div>
          ${rows}
          <button class="btn btn-secondary" id="dc-reveal" style="margin-top:8px">Show first in Explorer</button>
          <button class="btn btn-secondary" id="dc-reveal-dir" style="margin-top:8px">Show folder</button>`;
        const revealDirPath = r.outputPaths[0].path.replace(/[^\\\/]+$/, '');
        this.$('dc-reveal').addEventListener('click', () => electronAPI.dashcamReveal(r.outputPaths[0].path));
        this.$('dc-reveal-dir').addEventListener('click', () => electronAPI.dashcamReveal(revealDirPath));
      } else {
        result.innerHTML = `
          <div><strong style="color:#00ff88">Merge complete</strong></div>
          <div style="margin-top:6px">${r.outputPath}</div>
          <div style="margin-top:4px;color:#8899aa">Size: ${this.fmtBytes(r.size)}</div>
          <button class="btn btn-secondary" id="dc-reveal">Show in Explorer</button>`;
        this.$('dc-reveal').addEventListener('click', () => electronAPI.dashcamReveal(r.outputPath));
      }
    } else if (r.cancelled) {
      result.classList.add('error');
      result.innerHTML = `<strong>Cancelled.</strong> ${r.error || ''}`;
    } else {
      result.classList.add('error');
      result.innerHTML = `<strong>Failed.</strong> ${r.error || 'Unknown error'}`;
    }
  },

  async cancel() {
    if (!this.merging) return;
    this.$('dc-cancel').disabled = true;
    this.$('dc-progress-text').textContent = 'Cancelling...';
    await electronAPI.dashcamCancel();
  },

  initProgress() {
    electronAPI.onDashcamProgress((p) => {
      const bar = this.$('dc-progress-bar');
      const text = this.$('dc-progress-text');
      const eta = this.$('dc-eta');
      const cur = this.$('dc-current-file');

      if (p.phase === 'preflight') {
        // Disk preflight: show temp dir + disk status
        this.setInfo('stage', 'Checking disk space');
        text.textContent = p.message || 'Checking disk space...';
        if (p.needsSplit) {
          this.setInfo('stage', `Will split into ${p.segmentCount} parts`);
        }
        if (p.level === 'warn') {
          console.warn('[preflight]', p.message);
        } else if (p.tempDir) {
          console.log('[preflight] using temp dir:', p.tempDir, '(' + p.tempDirSource + ')');
        }
      } else if (p.phase === 'convert') {
        const ov = p.overallTotalBytes > 0
          ? Math.min(100, (p.overallDoneBytes || 0) / p.overallTotalBytes * 100)
          : 0;
        bar.style.width = ov.toFixed(2) + '%';
        cur.textContent = '';
        eta.textContent = '';
        text.textContent = p.message || `Converting ${p.tsIndex}/${p.tsTotal}`;

        if (p.stage === 'skipped') {
          this.setInfo('stage', `Skipped ${p.tsIndex}/${p.tsTotal}`, false, true);
        } else if (p.stage === 'progress') {
          const filePct = p.fileSize > 0 && p.currentFileDone != null
            ? Math.round((p.currentFileDone / p.fileSize) * 100)
            : null;
          const stageLabel = (p.message && p.message.includes('Rotat'))
            ? 'Phase 1 · Rotating'
            : 'Phase 1 · Converting';
          this.setInfo('stage',
            `${stageLabel}` + (filePct != null ? ` (${filePct}%)` : ''),
            false, false);
        } else {
          this.setInfo('stage', 'Phase 1 · Converting');
        }
        this.setInfo('current', p.file || '-');
        this.setInfo('speed', p.mbPerSec != null ? `${p.mbPerSec} MB/s` : '-');
        this.setInfo('eta', p.etaMs != null ? this.fmtEta(p.etaMs) : '-');
        this.setInfo('elapsed', p.elapsedMs != null ? this.fmtEta(p.elapsedMs) : '-');
        this.setInfo('outsize', '-');
        this.setInfo('intotal', this.fmtBytes(this._intotal || 0));
        this.setInfo('ts', p.workerCount ? `${p.tsIndex}/${p.tsTotal} (${p.workerCount}w)` : `${p.tsIndex}/${p.tsTotal}`);
        this.applyMergerPhases(p);
      } else if (p.phase === 'concat') {
        cur.textContent = '';
        eta.textContent = '';
        const isDirect = Boolean(p.directConcat);
        if (p.stage === 'starting') {
          const ov = p.overallTotalBytes > 0
            ? Math.min(100, (p.overallDoneBytes || 0) / p.overallTotalBytes * 100)
            : 0;
          bar.style.width = ov.toFixed(2) + '%';
          text.textContent = p.message || 'Concatenating...';
          this.setInfo('stage', isDirect ? 'Direct Concat' : 'Phase 2 · Concat');
          this.setInfo('current', p.totalSeconds
            ? `0:00 / ${this.fmtDuration(p.totalSeconds)}`
            : '-');
          this.setInfo('eta', p.etaMs != null ? this.fmtEta(p.etaMs) : '-');
          this.setInfo('speed', '-');
          this.setInfo('outsize', '-');
          this.setInfo('ts', p.tsTotal ? `${p.tsTotal} files` : '-');
          this.applyMergerPhases(p);
        } else {
          // progress stage
          const ov = p.overallTotalBytes > 0
            ? Math.min(100, (p.overallDoneBytes || 0) / p.overallTotalBytes * 100)
            : 0;
          bar.style.width = ov.toFixed(2) + '%';
          text.textContent = p.message || 'Concatenating...';

          this.setInfo('stage', isDirect ? 'Direct Concat' : 'Phase 2 · Concat');
          this.setInfo('current', `${this.fmtDuration(p.currentSeconds || 0)} / ${this.fmtDuration(p.totalSeconds || 0)}`);
          const speedParts = [];
          if (p.mbPerSec != null && p.mbPerSec > 0) speedParts.push(`${p.mbPerSec} MB/s`);
          if (p.ffmpegFps) speedParts.push(p.ffmpegFps);
          this.setInfo('speed', speedParts.length ? speedParts.join(' · ') : '-');
          this.setInfo('eta', p.etaMs != null ? this.fmtEta(p.etaMs) : '-');
          this.setInfo('elapsed', p.elapsedMs != null ? this.fmtEta(p.elapsedMs) : '-');
          this.setInfo('outsize', p.outputBytes != null ? this.fmtBytes(p.outputBytes) : '-');
          this.setInfo('ts', (p.tsTotal || this._tsTotal) ? `${p.tsTotal || this._tsTotal} files` : '-');
          this.applyMergerPhases(p);
        }
      } else if (p.phase === 'stats') {
        if (p.etaMs != null) this.setInfo('eta', this.fmtEta(p.etaMs));
        if (p.elapsedMs != null) this.setInfo('elapsed', this.fmtEta(p.elapsedMs));
        if (p.tsTotal) this._tsTotal = p.tsTotal;
        this.setInfo('cpu', `${p.cpuPct.toFixed(0)}%`, p.cpuPct > 80);
        this.setInfo('mem', `${p.memMB} MB`);
        this.setInfo('disk', p.diskFreeGB != null ? `${p.diskFreeGB} GB` : '-',
                     p.diskFreeGB != null && p.diskFreeGB < 5);
        this.setInfo('outsize', p.outputBytes != null ? this.fmtBytes(p.outputBytes) : '-');
        this.setInfo('intotal', this.fmtBytes(p.totalInputBytes));
      } else if (p.phase === 'done') {
        bar.style.width = '100%';
        let doneMsg = p.directConcat
          ? `Done — ${this.fmtBytes(p.size)} in ${this.fmtEta(p.phase2Ms)}`
          : `Done — ${this.fmtBytes(p.size)}, phase1 ${this.fmtEta(p.phase1Ms)}, phase2 ${this.fmtEta(p.phase2Ms)}`;
        if (p.skippedCount > 0) {
          const names = (p.skippedInputs || []).map((s) => s.file).join(', ');
          doneMsg += ` — ${p.skippedCount} skipped (corrupt): ${names}`;
        }
        text.textContent = doneMsg;
        eta.textContent = '';
        cur.textContent = '';
        this.setInfo('stage', p.skippedCount > 0 ? 'Complete (with skips)' : 'Complete', true);
        this.setInfo('current', '-');
        this.setInfo('speed', p.avgSpeedMBps != null ? `${p.avgSpeedMBps} MB/s avg` : '-');
        this.setInfo('outsize', this.fmtBytes(p.size), true);
        this.setInfo('eta', '-');
        this.setInfo('elapsed', this.fmtEta((p.phase1Ms || 0) + (p.phase2Ms || 0)));
        this.applyMergerPhases(p);
      } else if (p.phase === 'cancelled') {
        text.textContent = 'Cancelled';
        eta.textContent = '';
        this.setInfo('stage', 'Cancelled', false, true);
      } else if (p.phase === 'error') {
        text.textContent = 'Error';
        eta.textContent = '';
        this.setInfo('stage', 'Error', false, true);
      }
    });
  },

  setInfo(key, value, highlight = false, warn = false) {
    const el = this.$('dc-info-' + key);
    if (!el) return;
    el.textContent = value;
    el.classList.toggle('highlight', highlight);
    el.classList.toggle('warn', warn);
  },

  resetInfoPanel() {
    ['stage', 'current', 'speed', 'eta', 'elapsed', 'outsize', 'intotal', 'disk',
     'cpu', 'mem', 'ts', 'overall'].forEach((k) => this.setInfo(k, '-'));
    this._intotal = 0;
    this._tsTotal = 0;
  },

  applyMergerPhases(p) {
    const o = p && p.overallTotalBytes > 0
      ? Math.min(100, (p.overallDoneBytes || 0) / p.overallTotalBytes * 100)
      : null;
    if (o != null) {
      const pctStr = o < 10 ? o.toFixed(1) : o.toFixed(0);
      this.setInfo('overall',
        p.overallDoneBytes != null && p.overallTotalBytes > 0
          ? `${pctStr}% (${this.fmtBytes(p.overallDoneBytes)} / ${this.fmtBytes(p.overallTotalBytes)})`
          : `${pctStr}%`);
    }
  }
};

dc.initProgress();
dc.$('dc-pick-folder').addEventListener('click', () => dc.pickFolder());
dc.$('dc-rescan').addEventListener('click', () => {
  const f = dc.$('dc-source-folder').value;
  if (f) dc.scan(f);
});
dc.$('dc-sort-apply').addEventListener('click', () => { dc.applySort(); dc.renderList(); });
dc.$('dc-sort').addEventListener('change', () => { dc.applySort(); dc.renderList(); });
dc.$('dc-sel-all').addEventListener('click', () => dc.selectAll(true));
dc.$('dc-sel-none').addEventListener('click', () => dc.selectAll(false));
dc.$('dc-sel-invert').addEventListener('click', () => dc.invert());
dc.$('dc-pick-output').addEventListener('click', () => dc.pickOutput());
dc.$('dc-pick-temp').addEventListener('click', () => dc.pickTemp());
dc.$('dc-start-merge').addEventListener('click', () => dc.startMerge());
dc.$('dc-cancel').addEventListener('click', () => dc.cancel());
dc.$('dc-resume-go').addEventListener('click', () => dc.startMerge());
dc.$('dc-resume-discard').addEventListener('click', () => dc.discardResume());
dc.$('dc-resume-dismiss').addEventListener('click', () => dc.dismissResume());

// Toggle split options visibility
dc.$('dc-enable-split').addEventListener('change', (e) => {
  const visible = e.target.checked;
  dc.$('dc-split-options').style.display = visible ? '' : 'none';
  dc.$('dc-split-preview').style.display = visible ? '' : 'none';
  if (visible) dc.updateSplitPreview();
});
// Initial visibility (checked = show options)
dc.$('dc-split-options').style.display = dc.$('dc-enable-split').checked ? '' : 'none';

// Toggle 180° rotation mode selector
if (dc.$('dc-rotate-180') && dc.$('dc-rotate-mode')) {
  dc.$('dc-rotate-180').addEventListener('change', (e) => {
    dc.$('dc-rotate-mode').style.display = e.target.checked ? '' : 'none';
  });
  dc.$('dc-rotate-mode').style.display = dc.$('dc-rotate-180').checked ? '' : 'none';
}

// Live update split preview when limits change
['dc-max-gb', 'dc-max-hours'].forEach((id) => {
  dc.$(id).addEventListener('input', () => dc.updateSplitPreview());
});

// Re-detect resume state when output-name changes (cheap scan)
dc.$('dc-output-name').addEventListener('change', () => dc.detectResume());

// Auto-detect resume on startup if output folder is pre-filled
if (dc.$('dc-output-folder').value.trim()) {
  setTimeout(() => dc.detectResume(), 500);
}

// =============================================================================
//  Video Splitter tab controller
// =============================================================================
const splitter = {
  files: [],   // [{ path, name, size }]
  splitting: false,

  $(id) { return document.getElementById(id); },

  fmtBytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i >= 2 ? 2 : 1)} ${u[i]}`;
  },

  fmtDuration(sec) {
    sec = Math.round(sec);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h) return `${h}h${m}m`;
    if (m) return `${m}m${s}s`;
    return `${s}s`;
  },

  fmtEta(ms) {
    if (ms == null || ms < 0) return '-';
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    return `${m}m${s % 60}s`;
  },

  // Compute overall job progress in bytes: prior files fully done + current file's portion.
  // Falls back to per-file pct if total bytes aren't known yet.
  computeOverallPct(p) {
    const total = p && p.totalBytes > 0 ? p.totalBytes : 0;
    if (!total) return { pct: (p && p.pct) || 0, done: 0, total: 0 };
    const done = (p.processedBytes || 0) +
      (p.fileSize && p.totalSec > 0 && p.processedSec != null
        ? Math.round(p.fileSize * Math.min(1, p.processedSec / p.totalSec))
        : 0);
    return {
      pct: Math.min(100, (done / total) * 100),
      done,
      total
    };
  },

  addPickedFiles(picked) {
    if (!picked || !picked.length) return;
    const newlyAdded = [];
    for (const f of picked) {
      // Avoid duplicates by full path
      if (!this.files.some((x) => x.path === f.path)) {
        this.files.push(f);
        newlyAdded.push(f);
      }
    }
    this.renderFiles();
    this.updateStartBtn();
    if (newlyAdded.length) this.probeAddedFiles(newlyAdded);
  },

  async probeAddedFiles(targets) {
    const concurrency = 4;
    let idx = 0;
    const worker = async () => {
      while (idx < targets.length) {
        const f = targets[idx++];
        try {
          const r = await electronAPI.dashcamProbe(f.path);
          if (r && r.success && r.duration) {
            f.duration = r.duration;
            this.updateSpSplitPreview();
          }
        } catch (e) {}
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  },

  async pickFiles() {
    const r = await electronAPI.dashcamPickSplitFiles();
    if (r.canceled) return;
    this.addPickedFiles(r.files);
  },

  clearFiles() {
    this.files = [];
    this.renderFiles();
    this.updateStartBtn();
  },

  removeFile(path) {
    this.files = this.files.filter((f) => f.path !== path);
    this.renderFiles();
    this.updateStartBtn();
  },

  renderFiles() {
    const list = this.$('sp-files-list');
    if (!list) return;
    if (!this.files.length) {
      list.innerHTML = '';
      this.$('sp-files-display').value = '';
      this.$('sp-files-summary').textContent = '';
      return;
    }
    this.$('sp-files-display').value = `${this.files.length} file(s) selected`;
    const totalSize = this.files.reduce((a, b) => a + (b.size || 0), 0);
    this.$('sp-files-summary').textContent =
      `Total: ${this.files.length} file(s), ${this.fmtBytes(totalSize)}`;

    list.innerHTML = this.files.map((f) => {
      const fileName = (f.name || '').replace(/[<>&"']/g, (c) => ({
        '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;'
      }[c]));
      return `<div class="sp-file-row" data-path="${(f.path || '').replace(/"/g, '&quot;')}" style="display:flex;align-items:center;gap:8px;padding:4px 8px;border-bottom:1px solid rgba(255,255,255,0.06);">
        <span style="flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${fileName}">${fileName}</span>
        <span style="flex:0 0 90px;text-align:right;color:#9ab;font-size:0.85em">${this.fmtBytes(f.size)}</span>
        <button class="btn btn-secondary sp-remove" data-path="${(f.path || '').replace(/"/g, '&quot;')}" style="padding:2px 8px;font-size:0.85em">Remove</button>
      </div>`;
    }).join('');
    list.querySelectorAll('.sp-remove').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        this.removeFile(btn.dataset.path);
      });
    });
    this.updateSpSplitPreview();
  },

  // Compute per-file split preview for the Splitter tab.
  computeSpSplitPreviewData(file) {
    if (!file.duration) return null;
    const maxGB    = Math.max(1, parseInt(this.$('sp-max-gb').value, 10) || DEFAULT_MAX_SEGMENT_GB);
    const maxHours = Math.max(1, parseInt(this.$('sp-max-hours').value, 10) || DEFAULT_MAX_SEGMENT_HOURS);
    const maxBytes = maxGB * 1024 * 1024 * 1024;
    const maxSecs  = maxHours * 3600;

    const bytesLimit   = Math.ceil(file.size / maxBytes);
    const timeLimit    = Math.ceil(file.duration / maxSecs);
    const segmentCount = Math.max(bytesLimit, timeLimit);
    const needsSplit  = segmentCount > 1;
    return {
      bytesLimit, timeLimit, segmentCount, needsSplit,
      avgPerPart: needsSplit ? +(file.size / segmentCount / 1024 / 1024 / 1024).toFixed(2) : null,
      avgDurPerPart: needsSplit ? file.duration / segmentCount : null,
      maxGB, maxHours
    };
  },

  updateSpSplitPreview() {
    const el = this.$('sp-split-preview');
    if (!el) return;
    const files = this.files.filter((f) => f.size);
    if (files.length === 0) {
      el.style.display = 'none';
      return;
    }
    el.style.display = 'block';

    const fmtGB = (b) => (b / 1024 / 1024 / 1024).toFixed(2);
    const fmtH  = (s) => s >= 3600 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 60)}m`;

    const rows = files.map((f) => {
      const data = this.computeSpSplitPreviewData(f);
      const totalGB = fmtGB(f.size);
      if (!data) {
        return `<div class="preview-row">
          <span class="preview-label">${f.name || 'file'}</span>
          <span class="preview-value">${totalGB} GB (probing...)</span>
        </div>`;
      }
      const { bytesLimit, timeLimit, segmentCount, needsSplit, avgPerPart, avgDurPerPart, maxGB, maxHours } = data;
      if (!needsSplit) {
        return `<div class="preview-row">
          <span class="preview-label">${f.name || 'file'}</span>
          <span class="preview-ok">${totalGB} GB / ${fmtH(f.duration)} — 1 output</span>
        </div>`;
      }
      return `<div class="preview-row">
        <span class="preview-label">${f.name || 'file'}</span>
        <span class="preview-warn">→ ${segmentCount} parts (${avgPerPart} GB / ${fmtH(avgDurPerPart)} each)</span>
      </div>
      <div class="preview-row" style="font-size:0.8rem;color:#8899aa;margin-left:20px">
        <span>Limits: ≤ ${maxGB} GB or ≤ ${maxHours}h | Size→${bytesLimit} parts, Time→${timeLimit} parts</span>
      </div>`;
    });

    el.innerHTML = `<div style="margin-bottom:4px;font-weight:600;color:#445">Split preview:</div>${rows.join('')}`;
  },

  async pickOutput() {
    const r = await electronAPI.dashcamPickOutput();
    if (r.canceled) return;
    this.$('sp-output-folder').value = r.folder;
    this.updateStartBtn();
  },

  updateStartBtn() {
    const ok = this.files.length > 0
      && (this.$('sp-output-folder').value || '').trim()
      && !this.splitting;
    this.$('sp-start').disabled = !ok;
    this.$('sp-clear-files').disabled = this.files.length === 0;
  },

  setInfo(key, value, highlight = false, warn = false) {
    const el = this.$('sp-info-' + key);
    if (!el) return;
    el.textContent = value;
    el.classList.remove('warn', 'highlight');
    if (warn) el.classList.add('warn');
    else if (highlight) el.classList.add('highlight');
  },

  resetProgress() {
    this.$('sp-progress-bar').style.width = '0%';
    this.$('sp-progress-text').textContent = 'Starting...';
    this.$('sp-eta').textContent = '';
    this.$('sp-current-file').textContent = '';
    this.setInfo('stage', 'Starting');
    this.setInfo('current', '-');
    this.setInfo('progress', '0%');
    this.setInfo('overall', '0% (0 B / 0 B)');
    this.setInfo('speed', '-');
    this.setInfo('parts', '0');
    this.setInfo('eta', '-');
    this.setInfo('elapsed', '-');
  },

  async startSplit() {
    if (this.splitting) return;
    if (!this.files.length) return;
    const outDir = (this.$('sp-output-folder').value || '').trim();
    if (!outDir) return;

    this.splitting = true;
    this.$('sp-start').disabled = true;
    this.$('sp-cancel').disabled = false;
    this.$('sp-result').style.display = 'none';
    this.resetProgress();

    const options = {
      files: this.files.map((f) => f.path),
      outputDir: outDir,
      outputName: this.$('sp-output-name').value.trim(),
      maxSegmentBytes: Math.max(1, parseInt(this.$('sp-max-gb').value, 10) || DEFAULT_MAX_SEGMENT_GB) * 1024 * 1024 * 1024,
      maxSegmentSeconds: Math.max(1, parseInt(this.$('sp-max-hours').value, 10) || DEFAULT_MAX_SEGMENT_HOURS) * 3600
    };

    const r = await electronAPI.dashcamSplit(options);
    this.splitting = false;
    this.$('sp-cancel').disabled = true;
    this.updateStartBtn();

    if (r.cancelled) {
      this.$('sp-result').style.display = 'block';
      this.$('sp-result').className = 'result-box warn';
      this.$('sp-result').textContent = 'Cancelled.';
      return;
    }
    if (!r.success) {
      this.$('sp-result').style.display = 'block';
      this.$('sp-result').className = 'result-box error';
      this.$('sp-result').textContent = `Failed: ${r.error || 'Unknown error'}`;
      return;
    }

    // Success — show result
    const out = r.outputPaths || [];
    const totalSize = out.reduce((a, b) => a + (b.size || 0), 0);
    const totalGB = (totalSize / 1024 / 1024 / 1024).toFixed(2);
    this.$('sp-progress-bar').style.width = '100%';
    let msg = `Done - ${out.length} part${out.length === 1 ? '' : 's'}, ${totalGB} GB`;
    if (r.skippedCount > 0) {
      const names = (r.skippedInputs || []).map((s) => s.file).join(', ');
      msg += ` - ${r.skippedCount} skipped: ${names}`;
    }
    this.$('sp-progress-text').textContent = msg;
    this.$('sp-eta').textContent = '';

    this.$('sp-result').style.display = 'block';
    this.$('sp-result').className = 'result-box';

    const revealDir = out.length ? out[0].path.split(/[\\/]/).slice(0, -1).join('\\') : '';
    let revealBtn = '';
    if (out.length) {
      const firstPath = out[0].path;
      revealBtn =
        `<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn btn-primary" id="sp-reveal-first">Reveal first part</button>
          <button class="btn btn-secondary" id="sp-reveal-dir">Open output folder</button>
        </div>`;
      setTimeout(() => {
        const r1 = this.$('sp-reveal-first');
        const r2 = this.$('sp-reveal-dir');
        if (r1) r1.addEventListener('click', () => electronAPI.dashcamReveal(firstPath));
        if (r2) r2.addEventListener('click', () => electronAPI.dashcamReveal(revealDir || firstPath));
      }, 0);
    }

    const list = out.map((p) =>
      `<li style="margin:2px 0"><code>${p.path.split(/[\\/]/).pop()}</code> - ${this.fmtBytes(p.size)}</li>`
    ).join('');
    const skip = (r.skippedInputs && r.skippedInputs.length)
      ? `<div class="warn" style="margin-top:8px">Skipped ${r.skippedInputs.length}:<br>${
          r.skippedInputs.map((s) => `&bull; ${s.file} <em>(${s.reason})</em>`).join('<br>')
        }</div>` : '';

    this.$('sp-result').innerHTML = `
      <strong>Split complete:</strong> ${out.length} part${out.length === 1 ? '' : 's'}, ${totalGB} GB total.
      <ul style="margin-top:6px;padding-left:18px">${list}</ul>
      ${skip}
      ${revealBtn}
    `;
  },

  async cancelSplit() {
    await electronAPI.dashcamCancel();
  },

  init() {
    this.$('sp-add-files').addEventListener('click', () => this.pickFiles());
    this.$('sp-clear-files').addEventListener('click', () => this.clearFiles());
    this.$('sp-pick-output').addEventListener('click', () => this.pickOutput());
    this.$('sp-start').addEventListener('click', () => this.startSplit());
    this.$('sp-cancel').addEventListener('click', () => this.cancelSplit());

    // Live update split preview when limits change
    ['sp-max-gb', 'sp-max-hours'].forEach((id) => {
      this.$(id).addEventListener('input', () => this.updateSpSplitPreview());
    });

    // Listen ONLY to splitter-tagged events (phase:split or terminal cancelled/error)
    electronAPI.onDashcamProgress((p) => {
      if (p.phase !== 'split' && p.phase !== 'cancelled' && p.phase !== 'error') return;

      const bar = this.$('sp-progress-bar');
      const text = this.$('sp-progress-text');
      const eta = this.$('sp-eta');
      const cur = this.$('sp-current-file');

      if (p.phase === 'error') {
        text.textContent = 'Error';
        eta.textContent = '';
        this.setInfo('stage', 'Error', false, true);
        return;
      }
      if (p.phase === 'cancelled') {
        text.textContent = 'Cancelled.';
        eta.textContent = '';
        this.setInfo('stage', 'Cancelled', false, true);
        return;
      }
      if (p.phase !== 'split') return;

      if (p.stage === 'probing') {
        text.textContent = p.message || 'Probing...';
        this.setInfo('stage', 'Probing');
        this.setInfo('current', p.file || '-');
        cur.textContent = p.file || '';
      } else if (p.stage === 'starting') {
        text.textContent = p.message || `Splitting ${p.file}`;
        this.setInfo('stage', 'Splitting');
        this.setInfo('current', p.file || '-');
        this.setInfo('progress', '0%');
        cur.textContent = p.file || '';
      } else if (p.stage === 'progress') {
        // Per-file progress bar (current file)
        bar.style.width = (p.pct != null ? p.pct.toFixed(0) : '0') + '%';
        text.textContent = p.message || `Splitting (${p.pct || 0}%)`;
        eta.textContent = p.etaMs != null ? `ETA: ${this.fmtEta(p.etaMs)}` : '';
        // Job-wide bytes progress: prior files fully done + this file's portion so far
        const overall = this.computeOverallPct(p);
        this.setInfo('progress', `${(p.pct || 0).toFixed(0)}%`);
        this.setInfo('overall', `${overall.pct.toFixed(0)}% (${this.fmtBytes(overall.done)}/${this.fmtBytes(overall.total)})`);
        this.setInfo('eta', p.etaMs != null ? this.fmtEta(p.etaMs) : '-');
        this.setInfo('elapsed', p.elapsedMs != null ? this.fmtEta(p.elapsedMs) : '-');
        if (p.speedup != null) {
          this.setInfo('speed', `${p.speedup.toFixed(2)}× realtime`);
        }
      } else if (p.stage === 'fileDone') {
        cur.textContent = '';
        text.textContent = p.message || `File done`;
        this.setInfo('stage', `Next file (${p.fileIndex}/${p.fileTotal})`);
        // After file done: jump overall bar to reflect fully-completed bytes
        const overall = this.computeOverallPct({
          processedBytes: p.processedBytes,
          totalBytes: p.totalBytes,
          fileSize: 0,
          processedSec: 0,
          totalSec: 0
        });
        this.setInfo('progress', '-');
        this.setInfo('overall', `${overall.pct.toFixed(0)}% (${this.fmtBytes(overall.done)}/${this.fmtBytes(overall.total)})`);
        this.setInfo('eta', p.etaMs != null ? this.fmtEta(p.etaMs) : '-');
      } else if (p.stage === 'skipped') {
        text.textContent = p.message || `Skipped ${p.file}`;
        this.setInfo('stage', `Skipped`, false, true);
      } else if (p.stage === 'done') {
        bar.style.width = '100%';
        text.textContent = p.message || 'Done';
        eta.textContent = '';
        this.setInfo('stage', 'Complete', true);
        this.setInfo('current', '-');
        this.setInfo('progress', '100%', true);
        this.setInfo('eta', '-');
        const parts = p.totalParts || (this._parts || 0);
        this.setInfo('parts', String(parts), true);
        this.setInfo('elapsed', p.elapsedMs != null ? this.fmtEta(p.elapsedMs) : '-');
      }
    });
  }
};
splitter.init();
