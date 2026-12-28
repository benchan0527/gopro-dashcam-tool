const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { processPair } = require('../extract.js');
const { spawn, exec } = require('child_process');

let mainWindow;
let activeMerger = null; // { proc, cancelled }
let activeSplitter = null; // { proc, cancelled }

// Cached HW encoder for rotation: { name: 'hevc_nvenc' | 'h264_nvenc' | 'hevc_qsv' | 'h264_qsv' | 'hevc_amf' | 'h264_amf', hwaccel: 'cuda' | 'qsv' | 'd3d11va' } | null
// Detected once per session via `ffmpeg -hide_banner -encoders`. This avoids probing
// per-file and lets the worker count adjust up-front (1 worker for GPU, 2 for CPU).
//
// Encoder priority order (1.1.4 — performance rebuild):
//   1. HEVC HW encoders first — GoPro records HEVC, so HEVC→HEVC skips codec
//      transcode overhead. Quality stays identical to source.
//   2. H.264 HW encoders fall back — still GPU-fast, but pays the HEVC→H.264
//      transcode cost (slower + lossy).
//   3. libx264 CPU ultrafast + `-tune zerolatency` final fallback.
//
// Each candidate also runs a real encode test before being accepted, so a
// missing GPU driver or broken ffmpeg build never silently picks a broken encoder.
let hwEncoderCache = null;
let hwEncoderProbed = false;

// Resolve bundled ffmpeg / ffprobe binaries.
// - In dev (running `electron .`): look in repo's `resources/` next to package.json
// - Packaged (electron-builder NSIS): `extraResources` copies them to `process.resourcesPath/`
// If a system-installed ffmpeg/ffprobe is on PATH, that wins (lets power users override).
function resolveTool(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const inRepo = path.join(__dirname, '..', 'resources', exe);
  const inPackaged = process.resourcesPath ? path.join(process.resourcesPath, exe) : null;
  const candidates = [];
  if (app.isPackaged && inPackaged) candidates.push(inPackaged);
  candidates.push(inRepo);
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  // Fall back to PATH lookup (system-installed binary)
  return exe;
}

// Probe ffmpeg for a hardware encoder. Cached after first call.
// Prefers HEVC HW (GoPro records HEVC) then H.264 HW, then CPU fallback.
// Each candidate also tries a real encode so we don't trust a stale `encoders` list
// (e.g. ffmpeg built without NVENC but with the symbol present).
//
// Side-effects: populates `hwEncoderProbedList` (every candidate probed,
// with ok/fail + reason) so the UI dropdown can show the full menu.
async function detectHwEncoder() {
  if (hwEncoderProbed) return hwEncoderCache;
  hwEncoderProbed = true;
  hwEncoderProbedList = [];

  const candidates = [
    // HEVC first — GoPro records HEVC, so HEVC→HEVC skips codec transcode
    // overhead and preserves source quality.
    { name: 'hevc_nvenc', hwaccel: 'cuda',     extraArgs: ['-rc', 'constqp', '-qp', '23'] },
    { name: 'hevc_qsv',   hwaccel: 'qsv',      extraArgs: ['-preset', 'veryfast'] },
    { name: 'hevc_amf',   hwaccel: 'd3d11va',  extraArgs: ['-rc', 'cqp', '-qp_i', '23', '-qp_p', '23'] },
    // H.264 fallbacks — still GPU-fast, but pays HEVC→H.264 transcode cost.
    { name: 'h264_nvenc', hwaccel: 'cuda',     extraArgs: ['-rc', 'constqp', '-qp', '23'] },
    { name: 'h264_qsv',   hwaccel: 'qsv',      extraArgs: ['-preset', 'fast'] },
    { name: 'h264_amf',   hwaccel: 'd3d11va',  extraArgs: ['-rc', 'cqp', '-qp_i', '23', '-qp_p', '23'] }
  ];

  // First, get the list of compiled-in encoders once.
  let listed;
  try {
    listed = await new Promise((resolve) => {
      const proc = spawn(resolveTool('ffmpeg'), ['-hide_banner', '-encoders'], { windowsHide: true });
      let out = '';
      proc.stdout.on('data', (d) => { out += d.toString(); });
      proc.on('close', () => resolve(out));
      proc.on('error', () => resolve(''));
      setTimeout(() => { try { proc.kill(); } catch (e) {} resolve(out); }, 5000);
    });
  } catch (e) {
    listed = '';
  }

  for (const c of candidates) {
    // Check the encoder is compiled in.
    const listedRe = new RegExp(`V[\\.\\w]*\\s+${c.name}\\b`);
    if (!listedRe.test(listed)) continue;

    // Verify the encoder actually accepts a tiny encode job. Some ffmpeg builds
    // list the encoder but it fails at runtime (no compatible GPU driver).
    // 64x64 is too small for NVENC (driver minimum ~128x128), so use 256x256.
    const probeResult = await new Promise((resolve) => {
      try {
        const proc = spawn(resolveTool('ffmpeg'), [
          '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'color=size=256x256:rate=25:duration=1:color=black',
          '-frames:v', '25',
          '-c:v', c.name, ...c.extraArgs,
          '-f', 'null', '-'
        ], { windowsHide: true });
        let stderr = '';
        proc.stderr.on('data', (d) => { stderr += d.toString(); });
        proc.on('close', (code) => resolve({ ok: code === 0, stderr: stderr.trim().split(/\r?\n/).slice(-2).join(' | ').slice(0, 240) }));
        proc.on('error', (e) => resolve({ ok: false, stderr: 'spawn error: ' + e.message }));
        setTimeout(() => { try { proc.kill(); } catch (e) {} resolve({ ok: false, stderr: 'probe timeout (8s)' }); }, 8000);
      } catch (e) {
        resolve({ ok: false, stderr: 'exception: ' + e.message });
      }
    });

    if (probeResult.ok) {
      if (!hwEncoderCache) {
        hwEncoderCache = { name: c.name, hwaccel: c.hwaccel, lastError: null };
      }
      hwEncoderProbedList.push({ ...c, ok: true, reason: null });
    } else {
      // Remember the last failure so the badge can explain why.
      if (!hwEncoderCache) {
        hwEncoderLastError = `${c.name}: ${probeResult.stderr || 'unknown'}`;
      }
      hwEncoderProbedList.push({ ...c, ok: false, reason: probeResult.stderr || 'unknown' });
    }
  }

  return hwEncoderCache;
}

// Track the last probe failure so the UI can show *why* NVENC was rejected
// instead of silently falling back to CPU.
let hwEncoderLastError = null;

// Full list of probed candidates (working + failed). Populated by detectHwEncoder.
let hwEncoderProbedList = [];

// User-selected encoder override. null = use auto-detect (hwEncoderCache).
// Persisted to userData so the choice survives restarts.
let hwEncoderOverride = null;

const PREFS_FILE = () => path.join(app.getPath('userData') || os.tmpdir(), 'dashcam-prefs.json');

function loadPrefs() {
  try {
    const p = PREFS_FILE();
    if (fs.existsSync(p)) {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (data && typeof data === 'object') return data;
    }
  } catch (_) {}
  return {};
}

function savePrefs(prefs) {
  try {
    fs.writeFileSync(PREFS_FILE(), JSON.stringify(prefs, null, 2));
  } catch (_) {}
}

// Load override on startup (before any encode can run).
const _startupPrefs = loadPrefs();
if (_startupPrefs.encoderOverride) hwEncoderOverride = _startupPrefs.encoderOverride;

// Return the encoder to actually use, respecting user override.
// Returns the same shape as `hwEncoderCache` ({name, hwaccel, extraArgs?})
// or null for CPU fallback.
function getEffectiveEncoder() {
  if (hwEncoderOverride) {
    if (hwEncoderOverride === 'cpu') return null; // user forced CPU
    const override = hwEncoderProbedList.find(c => c.name === hwEncoderOverride && c.ok);
    if (override) {
      return { name: override.name, hwaccel: override.hwaccel };
    }
    // override points at a broken encoder — fall through to auto-detect
  }
  return hwEncoderCache;
}

// Quick (cached) lookup used by the renderer to display the encoder
// status badge at startup. Runs the full probe in the background so
// the badge updates from "not yet probed" → actual encoder within ~2s
// of app start. Returns an object so the renderer can show why a
// fallback was chosen.
function getEncoderStatus() {
  const eff = getEffectiveEncoder();
  if (eff) {
    const isOverride = hwEncoderOverride && hwEncoderOverride === eff.name;
    return {
      ok: true,
      name: eff.name,
      hwaccel: eff.hwaccel,
      label: `${eff.name} (${eff.hwaccel} hwaccel)${isOverride ? ' — manual' : ' — auto'}`,
      effective: eff.name
    };
  }
  if (hwEncoderOverride === 'cpu') {
    return { ok: false, label: 'CPU libx264 (forced)', effective: 'cpu' };
  }
  if (hwEncoderProbed) {
    return { ok: false, label: 'CPU libx264 (no HW encoder worked)', reason: hwEncoderLastError || 'all probes failed', effective: 'cpu' };
  }
  return { ok: null, label: 'probing…' };
}

// Snapshot of all probed candidates for the renderer's dropdown menu.
function listEncoderChoices() {
  return {
    working: (hwEncoderProbedList || []).filter(c => c.ok).map(c => ({ name: c.name, hwaccel: c.hwaccel })),
    failed:  (hwEncoderProbedList || []).filter(c => !c.ok).map(c => ({ name: c.name, reason: c.reason })),
    override: hwEncoderOverride || null,
    probed: hwEncoderProbed
  };
}
(async function probeEncoderOnStartup() {
  try { await detectHwEncoder(); } catch (_) { /* probe errors are non-fatal */ }
  // Notify renderer (if it's loaded) so the badge updates in real time.
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('encoder-status', getEncoderStatus());
  }
})();

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 780,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    },
    title: 'GoPro Telemetry & Video Merger'
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  // DevTools no longer opens by default — this is a release build, not a
  // debugging session. Uncomment the next line if you need to inspect the
  // renderer console during development:
  // mainWindow.webContents.openDevTools();

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

ipcMain.handle('select-files', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'GoPro Videos', extensions: ['MP4', 'LRV', 'mp4', 'lrv'] }
    ]
  });
  
  if (result.canceled) {
    return { canceled: true, files: [] };
  }
  
  return { canceled: false, files: result.filePaths };
});

ipcMain.handle('process-files', async (event, filePaths) => {
  const results = [];
  let nominatimWasRunning = false;
  
  // Start Nominatim before processing if not running
  // Only try once, don't keep checking
  try {
    nominatimWasRunning = await isNominatimRunning();
    if (!nominatimWasRunning) {
      mainWindow.webContents.send('progress', {
        current: 0,
        total: filePaths.length,
        file: 'Starting Nominatim...',
        status: 'processing'
      });
      await ensureNominatimRunning();
    }
  } catch (error) {
    console.error('Failed to start Nominatim:', error);
    // Continue without Nominatim - GPS will be skipped
    mainWindow.webContents.send('progress', {
      current: 0,
      total: filePaths.length,
      file: 'Nominatim not available, skipping GPS...',
      status: 'processing'
    });
  }
  
  for (let i = 0; i < filePaths.length; i++) {
    const filePath = filePaths[i];
    const fileName = path.basename(filePath);
    
    mainWindow.webContents.send('progress', {
      current: i + 1,
      total: filePaths.length,
      file: fileName,
      status: 'processing'
    });
    
    try {
      let pair;
      
      if (filePath.toLowerCase().endsWith('.mp4')) {
        const baseName = path.basename(filePath, path.extname(filePath));
        const dir = path.dirname(filePath);
        const lrvPath = path.join(dir, baseName.replace('GX', 'GL') + '.LRV');
        const lrvExists = fs.existsSync(lrvPath);
        
        pair = {
          baseName: baseName,
          mp4: filePath,
          lrv: lrvExists ? lrvPath : null
        };
      } else {
        const baseName = path.basename(filePath, path.extname(filePath)).replace('GL', 'GX');
        const dir = path.dirname(filePath);
        const mp4Path = path.join(dir, baseName + '.MP4');
        
        pair = {
          baseName: baseName,
          mp4: fs.existsSync(mp4Path) ? mp4Path : null,
          lrv: filePath
        };
      }
      
      if (!pair.mp4 && !pair.lrv) {
        results.push({
          success: false,
          file: fileName,
          error: 'No valid MP4 or LRV file found'
        });
        continue;
      }
      
      const result = await processPair(pair);
      
      if (result.success) {
        const srtContent = fs.readFileSync(result.outputFile, 'utf8');
        results.push({
          success: true,
          file: fileName,
          outputFile: result.outputFile,
          srtContent: srtContent,
          preview: srtContent.substring(0, 500)
        });
      } else {
        results.push({
          success: false,
          file: fileName,
          error: result.error
        });
      }
    } catch (error) {
      results.push({
        success: false,
        file: fileName,
        error: error.message
      });
    }
    
    mainWindow.webContents.send('progress', {
      current: i + 1,
      total: filePaths.length,
      file: fileName,
      status: 'completed'
    });
  }
  
  // Stop Nominatim if it was not running before
  if (!nominatimWasRunning) {
    try {
      await runCommand('docker stop nominatim-web nominatim-db');
      console.log('Nominatim stopped');
    } catch (error) {
      console.error('Failed to stop Nominatim:', error);
    }
  }
  
  return results;
});

ipcMain.handle('save-srt', async (event, srtContent, defaultName) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: defaultName,
    filters: [
      { name: 'SRT Subtitle', extensions: ['srt'] }
    ]
  });
  
  if (result.canceled) {
    return { canceled: true };
  }
  
  try {
    fs.writeFileSync(result.filePath, srtContent, 'utf8');
    return { canceled: false, filePath: result.filePath };
  } catch (error) {
    return { canceled: false, error: error.message };
  }
});

ipcMain.handle('get-output-dir', () => {
  return path.join(__dirname, '..', 'output');
});

// Scoped IPC helpers so renderer never needs direct Node fs/path access
ipcMain.handle('resolve-paired-mp4s', async (event, filePaths) => {
  if (!Array.isArray(filePaths)) return [];
  const resolved = [];
  for (const file of filePaths) {
    if (typeof file !== 'string') continue;
    const lower = file.toLowerCase();
    if (lower.endsWith('.srt')) {
      const baseName = path.basename(file, path.extname(file));
      const dir = path.dirname(file);
      const mp4Upper = path.join(dir, baseName + '.MP4');
      const mp4Lower = path.join(dir, baseName + '.mp4');
      const actual = fs.existsSync(mp4Upper) ? mp4Upper : (fs.existsSync(mp4Lower) ? mp4Lower : null);
      if (actual && !resolved.includes(actual)) resolved.push(actual);
    } else if (lower.endsWith('.lrv')) {
      const baseName = path.basename(file, path.extname(file)).replace(/^GL/i, 'GX');
      const dir = path.dirname(file);
      const mp4Upper = path.join(dir, baseName + '.MP4');
      const mp4Lower = path.join(dir, baseName + '.mp4');
      const actual = fs.existsSync(mp4Upper) ? mp4Upper : (fs.existsSync(mp4Lower) ? mp4Lower : null);
      if (actual && !resolved.includes(actual)) resolved.push(actual);
    } else {
      if (!resolved.includes(file)) resolved.push(file);
    }
  }
  return resolved;
});

ipcMain.handle('get-file-timestamps', async (event, filePaths) => {
  const out = {};
  if (!Array.isArray(filePaths)) return out;
  for (const fp of filePaths) {
    try {
      const st = fs.statSync(fp);
      out[fp] = st.ctimeMs || st.mtimeMs || 0;
    } catch (e) {
      out[fp] = 0;
    }
  }
  return out;
});

ipcMain.handle('merge-srt-only', async (event, mp4Paths) => {
  if (!Array.isArray(mp4Paths) || mp4Paths.length === 0) {
    return { success: false, error: 'No files selected' };
  }
  const srtFiles = [];
  for (const mp4File of mp4Paths) {
    const dir = path.dirname(mp4File);
    const baseName = path.basename(mp4File, path.extname(mp4File));
    const srtLower = path.join(dir, baseName + '.srt');
    const srtUpper = path.join(dir, baseName + '.SRT');
    let srtPath = null;
    if (fs.existsSync(srtLower)) srtPath = srtLower;
    else if (fs.existsSync(srtUpper)) srtPath = srtUpper;
    if (srtPath) {
      let ts = 0;
      try {
        const st = fs.statSync(mp4File);
        ts = st.ctimeMs || st.mtimeMs || 0;
      } catch (e) {}
      srtFiles.push({ path: srtPath, mp4: mp4File, ts });
    }
  }
  if (srtFiles.length === 0) {
    return { success: false, error: 'No SRT files found for the selected videos' };
  }
  srtFiles.sort((a, b) => a.ts - b.ts);

  let cumulativeOffset = 0;
  let globalIndex = 1;
  let mergedSrt = '';
  for (const item of srtFiles) {
    const entries = parseSrt(item.path);
    let maxEnd = 0;
    for (const entry of entries) {
      if (entry.endTime > maxEnd) maxEnd = entry.endTime;
      mergedSrt += `${globalIndex++}\n`;
      mergedSrt += `${formatSrtTime(entry.startTime + cumulativeOffset)} --> ${formatSrtTime(entry.endTime + cumulativeOffset)}\n`;
      mergedSrt += `${entry.text}\n\n`;
    }
    cumulativeOffset += maxEnd;
  }
  return { success: true, count: srtFiles.length, srtContent: mergedSrt };
});

// Helper function to get video creation date
async function getVideoCreationDate(filePath) {
  return new Promise((resolve) => {
    // Use ffprobe to get video creation time
    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      filePath
    ];
    
    const ffprobe = spawn(resolveTool('ffprobe'), args);
    let output = '';
    
    ffprobe.stdout.on('data', (data) => {
      output += data.toString();
    });
    
    ffprobe.on('close', (code) => {
      if (code === 0) {
        try {
          const info = JSON.parse(output);
          // Try to get creation_time from format
          if (info.format && info.format.tags && info.format.tags.creation_time) {
            resolve(new Date(info.format.tags.creation_time));
            return;
          }
        } catch (e) {
          // Ignore parse errors
        }
      }
      // Fallback: use file modification time
      const stats = fs.statSync(filePath);
      resolve(stats.mtime);
    });
    
    ffprobe.on('error', () => {
      // Fallback: use file modification time
      const stats = fs.statSync(filePath);
      resolve(stats.mtime);
    });
  });
}

// Run async mapper over items with bounded concurrency (preserves order).
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < items.length) {
      const i = nextIdx++;
      results[i] = await fn(items[i], i);
    }
  };
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

// Helper function to sort videos by date (earliest first)
// Single ffprobe call per file + bounded concurrency (6) instead of 2 sequential probes per file.
async function sortVideosByDate(filePaths) {
  const filesWithDates = await mapWithConcurrency(filePaths, 6, async (filePath) => {
    const [probe, stats] = await Promise.all([
      ffprobeJson(filePath),
      new Promise((resolve) => fs.stat(filePath, (err, s) => resolve(err ? null : s)))
    ]);
    const creationTag = probe && probe.format && probe.format.tags && probe.format.tags.creation_time;
    const parsedDate = creationTag ? new Date(creationTag) : null;
    const date = (parsedDate && !isNaN(parsedDate.getTime()))
      ? parsedDate
      : (stats ? stats.mtime : new Date(0));
    const vStream = (probe && probe.streams || []).find((s) => s.codec_type === 'video') || {};
    const aStream = (probe && probe.streams || []).find((s) => s.codec_type === 'audio') || {};
    return {
      name: path.basename(filePath),
      path: filePath,
      size: stats ? stats.size : 0,
      mtime: stats ? stats.mtimeMs : 0,
      date: date,
      duration: probe && probe.format ? parseFloat(probe.format.duration) || 0 : 0,
      codec: vStream.codec_name || '',
      width: vStream.width || 0,
      height: vStream.height || 0,
      audioCodec: aStream.codec_name || null
    };
  });

  // Sort by date (earliest first)
  filesWithDates.sort((a, b) => a.date - b.date);
  return filesWithDates;
}

// Parse SRT file and return all subtitle entries
function parseSrt(srtPath) {
  const content = fs.readFileSync(srtPath, 'utf-8');
  const entries = [];
  
  const blocks = content.trim().split(/\n\n+/);
  
  for (const block of blocks) {
    const lines = block.split('\n');
    if (lines.length < 3) continue;
    
    const index = parseInt(lines[0]);
    const timeLine = lines[1];
    const textLines = lines.slice(2);
    
    const timeMatch = timeLine.match(/(\d{2}):(\d{2}):(\d{2}),(\d{3}) --> (\d{2}):(\d{2}):(\d{2}),(\d{3})/);
    if (!timeMatch) continue;
    
    const startTime = (
      parseInt(timeMatch[1]) * 3600000 +
      parseInt(timeMatch[2]) * 60000 +
      parseInt(timeMatch[3]) * 1000 +
      parseInt(timeMatch[4])
    );
    
    const endTime = (
      parseInt(timeMatch[5]) * 3600000 +
      parseInt(timeMatch[6]) * 60000 +
      parseInt(timeMatch[7]) * 1000 +
      parseInt(timeMatch[8])
    );
    
    entries.push({
      index,
      startTime,
      endTime,
      text: textLines.join('\n')
    });
  }
  
  return entries;
}

// Convert milliseconds to SRT timestamp format
function formatSrtTime(ms) {
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const milliseconds = ms % 1000;
  
  return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')},${milliseconds.toString().padStart(3, '0')}`;
}

// Merge SRT files with adjusted timestamps
async function mergeSrtFiles(sortedFiles, sortedSrtFiles, outputPath) {
  console.log('\n=== Merging SRT files ===');
  
  let cumulativeOffset = 0;
  const adjustedEntries = [];
  let globalIndex = 1;
  
  for (let i = 0; i < sortedSrtFiles.length; i++) {
    const srtPath = sortedSrtFiles[i];
    const videoPath = sortedFiles[i];
    const baseName = path.basename(srtPath, '.srt');
    
    console.log(`Processing: ${baseName}`);
    
    if (!fs.existsSync(srtPath)) {
      console.log(`  SRT not found, skipping`);
      continue;
    }
    
    // Get video duration asynchronously (non-blocking)
    let fileDuration = 0;
    try {
      const probe = await ffprobeJson(videoPath);
      const durSec = probe && probe.format ? parseFloat(probe.format.duration) : 0;
      if (Number.isFinite(durSec) && durSec > 0) {
        fileDuration = Math.round(durSec * 1000);
        console.log(`  Duration: ${(fileDuration / 1000).toFixed(1)}s`);
      }
    } catch (err) {
      console.log(`  Could not get duration, using SRT duration`);
    }
    
    // Parse and adjust timestamps
    const entries = parseSrt(srtPath);
    
    if (fileDuration === 0 && entries.length > 0) {
      fileDuration = entries[entries.length - 1].endTime;
    }
    
    for (const entry of entries) {
      adjustedEntries.push({
        index: globalIndex++,
        startTime: entry.startTime + cumulativeOffset,
        endTime: entry.endTime + cumulativeOffset,
        text: entry.text
      });
    }
    
    cumulativeOffset += fileDuration;
  }
  
  // Generate merged SRT content
  let srtContent = '';
  for (const entry of adjustedEntries) {
    srtContent += `${entry.index}\n`;
    srtContent += `${formatSrtTime(entry.startTime)} --> ${formatSrtTime(entry.endTime)}\n`;
    srtContent += `${entry.text}\n\n`;
  }
  
  const mergedSrtPath = path.join(outputPath, 'merged.srt');
  fs.writeFileSync(mergedSrtPath, srtContent);
  console.log(`\n✓ Saved merged SRT: ${mergedSrtPath}`);
  console.log(`  Total duration: ${formatSrtTime(cumulativeOffset)}`);
  console.log(`  Total entries: ${adjustedEntries.length}`);
}

// IPC handler to select output directory
ipcMain.handle('select-output-dir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Select Output Directory'
  });
  
  if (result.canceled) {
    return { canceled: true, filePath: null };
  }
  
  return { canceled: false, filePath: result.filePaths[0] };
});

// IPC handler to merge videos
ipcMain.handle('merge-videos', async (event, options) => {
  const { files, outputDir, sortByDate, addSubtitles } = options;
  
  try {
    // Sort videos by date if requested
    let sortedFiles = files;
    if (sortByDate) {
      mainWindow.webContents.send('merge-progress', {
        stage: 'Sorting videos by date...',
        message: 'Reading video timestamps...'
      });
      const sortedObjects = await sortVideosByDate(files);
      sortedFiles = sortedObjects.map((f) => f.path);
    }
    
    const outputPath = outputDir || path.join(__dirname, '..', 'merged');
    
    // Ensure output directory exists
    if (!fs.existsSync(outputPath)) {
      fs.mkdirSync(outputPath, { recursive: true });
    }
    
    mainWindow.webContents.send('merge-progress', {
      progress: 10,
      stage: 'Creating filelist...',
      message: `Found ${sortedFiles.length} videos to merge`
    });
    
    // Create filelist for FFmpeg concat (quoted absolute paths handle spaces safely)
    const filelistPath = path.join(outputPath, 'filelist.txt');
    const filelistContent = sortedFiles
      .map(f => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
      .join('\n') + '\n';
    fs.writeFileSync(filelistPath, filelistContent, 'utf8');
    
    mainWindow.webContents.send('merge-progress', {
      progress: 20,
      stage: 'Merging videos...',
      message: `Running FFmpeg merge (fast copy mode)...\nFiles: ${sortedFiles.length}`
    });

    const mergedPath = path.join(outputPath, 'merged_final.mp4');
    
    // Merge using FFmpeg concat with fast copy
    let ffmpegError = '';
    
    await new Promise((resolve, reject) => {
      const args = [
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', filelistPath,
        '-c', 'copy',
        '-fflags', '+genpts',
        mergedPath
      ];
      
      const ffmpeg = spawn(resolveTool('ffmpeg'), args, { windowsHide: true });
      
      ffmpeg.stderr.on('data', (data) => {
        ffmpegError += data.toString();
        const output = data.toString();
        // Try to extract progress
        const timeMatch = output.match(/time=(\d{2}):(\d{2}):(\d{2})/);
        if (timeMatch) {
          mainWindow.webContents.send('merge-progress', {
            progress: 20 + Math.floor(Math.random() * 30), // Approximate progress
            stage: 'Merging videos...',
            message: `Processing: ${timeMatch[0]}`
          });
        }
      });
      
      ffmpeg.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          // Log full error for debugging
          console.error('FFmpeg error output:', ffmpegError);
          reject(new Error(ffmpegError.substring(0, 1000) || 'FFmpeg merge failed'));
        }
      });
      
      ffmpeg.on('error', (err) => {
        reject(err);
      });
    }).catch(async (error) => {
      // If copy mode fails, try with re-encoding
      mainWindow.webContents.send('merge-progress', {
        stage: 'Retrying with re-encoding...',
        message: 'Copy mode failed, trying with re-encoding'
      });
      
      await new Promise((resolve, reject) => {
        const args = [
          '-y',
          '-f', 'concat',
          '-safe', '0',
          '-i', filelistPath,
          '-c:v', 'h264_nvenc',
          '-preset', 'fast',
          '-cq', '23',
          '-c:a', 'aac',
          '-b:a', '192k',
          mergedPath
        ];
        
        const ffmpegBin = resolveTool('ffmpeg');
        const ffmpeg = spawn(ffmpegBin, args);
        ffmpeg.stderr.on('data', (data) => {
          ffmpegError = data.toString();
          const timeMatch = data.toString().match(/time=(\d{2}):(\d{2}):(\d{2})/);
          if (timeMatch) {
            mainWindow.webContents.send('merge-progress', {
              progress: 20 + Math.floor(Math.random() * 30),
              stage: 'Merging videos (re-encoding)...',
              message: `Processing: ${timeMatch[0]}`
            });
          }
        });
        
        ffmpeg.on('close', (code) => {
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(ffmpegError.substring(0, 500) || 'FFmpeg merge failed'));
          }
        });
        
        ffmpeg.on('error', (err) => {
          reject(err);
        });
      });
    });

    // ====== MERGE SRT FILES ======
    const sortedSrtFiles = sortedFiles.map(f => {
      const baseName = path.basename(f, path.extname(f));
      const dir = path.dirname(f);
      return path.join(dir, baseName + '.srt');
    }).filter(f => fs.existsSync(f));

    if (sortedSrtFiles.length > 0) {
      mainWindow.webContents.send('merge-progress', {
        progress: 55,
        stage: 'Merging SRT subtitles...',
        message: `Found ${sortedSrtFiles.length} SRT files to merge`
      });

      await mergeSrtFiles(sortedFiles, sortedSrtFiles, outputPath);
    }

    mainWindow.webContents.send('merge-progress', {
      progress: 60,
      stage: 'Checking for subtitles...',
      message: 'Looking for SRT file...'
    });
    
    let finalPath = mergedPath;
    
    // Add subtitles if requested
    if (addSubtitles) {
      const srtPath = path.join(outputPath, 'merged.srt');
      
      if (fs.existsSync(srtPath)) {
        mainWindow.webContents.send('merge-progress', {
          progress: 70,
          stage: 'Adding subtitles...',
          message: 'Merging SRT subtitles...'
        });
        
        finalPath = path.join(outputPath, 'final_with_subs.mp4');
        
        await new Promise((resolve, reject) => {
          const args = [
            '-y',
            '-i', mergedPath,
            '-i', srtPath,
            '-c', 'copy',
            '-c:s', 'mov_text',
            '-disposition:s:0', 'default',
            finalPath
          ];
          
            const ffmpegBin = resolveTool('ffmpeg');
            const ffmpeg = spawn(ffmpegBin, args);
            ffmpeg.on('close', (code) => {
            if (code === 0) {
              resolve();
            } else {
              // Fallback to original if subtitle fails
              finalPath = mergedPath;
              resolve();
            }
          });
          
          ffmpeg.on('error', () => {
            finalPath = mergedPath;
            resolve();
          });
        });
        
        mainWindow.webContents.send('merge-progress', {
          progress: 100,
          stage: 'Complete!',
          message: 'Subtitles added successfully'
        });
      } else {
        mainWindow.webContents.send('merge-progress', {
          progress: 100,
          stage: 'Complete!',
          message: 'SRT not found, skipping subtitles'
        });
      }
    } else {
      mainWindow.webContents.send('merge-progress', {
        progress: 100,
        stage: 'Complete!',
        message: 'Merge finished'
      });
    }
    
    // Clean up filelist
    try {
      fs.unlinkSync(filelistPath);
    } catch (e) {}
    
    // Get file size
    const stats = fs.statSync(finalPath);
    const fileSizeMB = (stats.size / 1024 / 1024).toFixed(2);
    
    return {
      success: true,
      outputPath: finalPath,
      fileSize: `${fileSizeMB} MB`
    };
    
  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
});

// IPC handler to sort files by video date (using FFprobe)
ipcMain.handle('sort-files-by-date', async (event, filePaths) => {
  try {
    const sortedFiles = await sortVideosByDate(filePaths);
    return { success: true, files: sortedFiles };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Helper to run shell commands with timeout
function runCommand(command, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    
    exec(command, { shell: 'cmd.exe' }, (error, stdout, stderr) => {
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

// Check if Docker is available and running
async function isDockerAvailable() {
  try {
    const { stdout, stderr } = await runCommand('docker info');
    return stdout.length > 0 || stderr.length > 0;
  } catch (error) {
    return false;
  }
}

// Check if Nominatim is running
async function isNominatimRunning() {
  try {
    const dockerAvailable = await isDockerAvailable();
    if (!dockerAvailable) {
      return false;
    }
    const { stdout } = await runCommand('docker ps --filter "name=nominatim-web" --format "{{.Names}}"');
    if (!stdout.trim().includes('nominatim-web')) {
      return false;
    }
    
    // Also verify the API is responding
    const http = require('http');
    await new Promise((resolve, reject) => {
      const req = http.get('http://localhost:8080/status.php', { timeout: 5000 }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          if (res.statusCode === 200) resolve(data);
          else reject(new Error(`Status ${res.statusCode}`));
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
    });
    
    return true;
  } catch (error) {
    console.log('[isNominatimRunning] Check failed:', error.message);
    return false;
  }
}

// Ensure Nominatim is running
async function ensureNominatimRunning() {
  const dockerAvailable = await isDockerAvailable();
  if (!dockerAvailable) {
    throw new Error('Docker is not running. Please start Docker Desktop.');
  }
  
  const running = await isNominatimRunning();
  if (!running) {
    // Check if containers exist but are stopped
    const { stdout: psOutput } = await runCommand('docker ps -a --filter "name=nominatim" --format "{{.Names}}"');
    
    if (psOutput.includes('nominatim-db')) {
      // Start existing containers
      await runCommand('docker start nominatim-db');
      await runCommand('docker start nominatim-web');
    } else {
      // Create and start new containers
      await runCommand('docker run -d --name nominatim-db -v nominatim-data:/data stefanreuter/nominatim:latest /app/startpostgres.sh');
      await runCommand('docker run -d --name nominatim-web --link nominatim-db:db -p 8080:8080 -v nominatim-data:/data stefanreuter/nominatim:latest /app/start.sh');
    }
    
    // Wait for Nominatim to be ready (can take 30-60 seconds)
    const maxWait = 90;
    const checkInterval = 5;
    let waited = 0;
    
    while (waited < maxWait) {
      await new Promise(resolve => setTimeout(resolve, checkInterval * 1000));
      waited += checkInterval;
      
      try {
        const http = require('http');
        await new Promise((resolve, reject) => {
          const req = http.get('http://localhost:8080/status.php', { timeout: 5000 }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
              if (res.statusCode === 200) resolve(data);
              else reject(new Error(`Status ${res.statusCode}`));
            });
          });
          req.on('error', reject);
          req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
        });
        console.log('[Nominatim] Ready after ' + waited + 's');
        return true;
      } catch (e) {
        console.log('[Nominatim] Waiting... (' + waited + 's/' + maxWait + 's)');
      }
    }
    
    throw new Error('Nominatim took too long to start. Please try again or check logs.');
  }
  
  // Even if running, verify the API is responding
  try {
    const http = require('http');
    await new Promise((resolve, reject) => {
      const req = http.get('http://localhost:8080/status.php', { timeout: 5000 }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          if (res.statusCode === 200) resolve(data);
          else reject(new Error(`Status ${res.statusCode}`));
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
    });
  } catch (e) {
    throw new Error('Nominatim container is running but API is not responding. Try stopping and starting again.');
  }
  
  return true;
}

// Check Nominatim status
ipcMain.handle('check-nominatim', async () => {
  try {
    // First check if Docker is available
    const dockerAvailable = await isDockerAvailable();
    if (!dockerAvailable) {
      return { running: false, message: 'Docker is not running or not installed' };
    }
    
    // Check if nominatim-web container is running
    const { stdout } = await runCommand('docker ps --filter "name=nominatim-web" --format "{{.Names}}"');
    const isRunning = stdout.trim().includes('nominatim-web');
    
    if (isRunning) {
      // Try to connect to the API
      try {
        const http = require('http');
        await new Promise((resolve, reject) => {
          const req = http.get('http://localhost:8080/status.php', { timeout: 5000 }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve(data));
          });
          req.on('error', reject);
          req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
        });
        return { running: true, message: 'Nominatim is running and ready' };
      } catch (e) {
        // Check container logs for errors
        try {
          const { stdout: logs } = await runCommand('docker logs nominatim-web --tail 20');
          if (logs.includes('address already in use') || logs.includes('Port 8080')) {
            return { running: false, message: 'Port 8080 is in use. Stop other services using this port.' };
          }
          if (logs.includes('database') && logs.includes('error')) {
            return { running: false, message: 'Database error in container. Try restarting Docker.' };
          }
        } catch (logErr) {}
        
        return { running: false, message: 'Container running but API not responding. May still be initializing...' };
      }
    } else {
      return { running: false, message: 'Nominatim is not running' };
    }
  } catch (error) {
    return { running: false, message: `Error: ${error.message}` };
  }
});

// Start Nominatim
ipcMain.handle('start-nominatim', async () => {
  try {
    // First check if Docker is available
    const dockerAvailable = await isDockerAvailable();
    if (!dockerAvailable) {
      return { success: false, message: 'Docker is not running. Please start Docker Desktop.' };
    }
    
    // Check if containers already exist
    const { stdout: psOutput } = await runCommand('docker ps -a --filter "name=nominatim" --format "{{.Names}}"');
    
    let started = false;
    if (psOutput.includes('nominatim-db')) {
      // Start existing containers
      await runCommand('docker start nominatim-db');
      await runCommand('docker start nominatim-web');
      started = true;
    } else {
      // Create and start new containers
      await runCommand('docker run -d --name nominatim-db -v nominatim-data:/data stefanreuter/nominatim:latest /app/startpostgres.sh');
      await runCommand('docker run -d --name nominatim-web --link nominatim-db:db -p 8080:8080 -v nominatim-data:/data stefanreuter/nominatim:latest /app/start.sh');
      started = true;
    }
    
    if (started) {
      // Wait for Nominatim to initialize (can take 30-60 seconds)
      mainWindow?.webContents?.send('merge-progress', { message: 'Waiting for Nominatim to initialize...' });
      
      const maxWait = 90; // seconds
      const checkInterval = 5; // seconds
      let waited = 0;
      
      while (waited < maxWait) {
        await new Promise(resolve => setTimeout(resolve, checkInterval * 1000));
        waited += checkInterval;
        
        try {
          const http = require('http');
          await new Promise((resolve, reject) => {
            const req = http.get('http://localhost:8080/status.php', { timeout: 5000 }, (res) => {
              let data = '';
              res.on('data', chunk => data += chunk);
              res.on('end', () => {
                if (res.statusCode === 200) resolve(data);
                else reject(new Error(`Status ${res.statusCode}`));
              });
            });
            req.on('error', reject);
            req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
          });
          return { success: true, message: 'Nominatim is ready!' };
        } catch (e) {
          mainWindow?.webContents?.send('merge-progress', { message: `Waiting for Nominatim... (${waited}s/${maxWait}s)` });
        }
      }
      
      return { success: true, message: 'Started but may need more time to initialize. Click Check again in a moment.' };
    }
    
    return { success: false, message: 'Failed to start Nominatim containers' };
  } catch (error) {
    return { success: false, message: `Error: ${error.message}` };
  }
});

// Stop Nominatim
ipcMain.handle('stop-nominatim', async () => {
  try {
    const dockerAvailable = await isDockerAvailable();
    if (!dockerAvailable) {
      return { success: false, message: 'Docker is not running.' };
    }
    await runCommand('docker stop nominatim-web nominatim-db');
    return { success: true, message: 'Stopped Nominatim containers' };
  } catch (error) {
    return { success: false, message: `Error: ${error.message}` };
  }
});

// Get Nominatim container logs
ipcMain.handle('get-nominatim-logs', async () => {
  try {
    const dockerAvailable = await isDockerAvailable();
    if (!dockerAvailable) {
      return { success: false, message: 'Docker is not running.' };
    }
    
    // Get web container logs
    const { stdout: webLogs } = await runCommand('docker logs nominatim-web --tail 50 2>&1', 10000);
    
    return { success: true, logs: webLogs };
  } catch (error) {
    return { success: false, message: `Error: ${error.message}` };
  }
});

// ============================================================
// Dashcam Merger — IPC handlers
// ============================================================

const VIDEO_EXTS = new Set(['.mp4', '.MP4']);
const DEFAULT_MAX_SEGMENT_GB = 128;
const DEFAULT_MAX_SEGMENT_HOURS = 12;
const DEFAULT_MAX_SEGMENT_BYTES = DEFAULT_MAX_SEGMENT_GB * 1024 * 1024 * 1024;
const DEFAULT_MAX_SEGMENT_SECONDS = DEFAULT_MAX_SEGMENT_HOURS * 60 * 60;

function segmentPatternToRegex(pattern) {
  const base = path.basename(pattern);
  const placeholder = '__SEG_NUM__';
  const escaped = base
    .replace(/%0?\d*d/g, placeholder)
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(new RegExp(placeholder, 'g'), '\\d+');
  return new RegExp('^' + escaped + '$');
}

function isVideoFile(name) {
  const ext = path.extname(name);
  return VIDEO_EXTS.has(ext);
}

function ffprobeJson(filePath) {
  return new Promise((resolve) => {
    const proc = spawn(resolveTool('ffprobe'), [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath
    ]);
    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('close', () => {
      try { resolve(JSON.parse(out)); } catch (e) { resolve(null); }
    });
    proc.on('error', () => resolve(null));
  });
}

ipcMain.handle('dashcam:pick-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: 'Select folder with dashcam videos'
  });
  if (result.canceled || !result.filePaths[0]) return { canceled: true };
  return { canceled: false, folder: result.filePaths[0] };
});

ipcMain.handle('dashcam:pick-split-files', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Videos', extensions: ['mp4', 'mov', 'm4v', 'mkv', 'ts', 'm2ts', 'avi'] }
    ],
    title: 'Select video file(s) to split'
  });
  if (result.canceled || !result.filePaths.length) return { canceled: true };
  const files = result.filePaths.map((p) => {
    let size = 0;
    try { size = fs.statSync(p).size; } catch (e) {}
    return { name: require('path').basename(p), path: p, size };
  });
  return { canceled: false, files };
});

ipcMain.handle('dashcam:pick-output', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Select output folder'
  });
  if (result.canceled || !result.filePaths[0]) return { canceled: true };
  return { canceled: false, folder: result.filePaths[0] };
});

ipcMain.handle('dashcam:scan-folder', async (event, folder) => {
  try {
    if (!folder || !fs.existsSync(folder)) {
      return { success: false, error: 'Folder does not exist' };
    }
    const entries = fs.readdirSync(folder, { withFileTypes: true })
      .filter((d) => d.isFile() && isVideoFile(d.name));

    const files = entries.map((d) => {
      const full = path.join(folder, d.name);
      const stats = fs.statSync(full);
      return {
        name: d.name,
        path: full,
        size: stats.size,
        mtime: stats.mtimeMs
      };
    });

    return { success: true, folder, count: files.length, files };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('dashcam:probe', async (event, filePath) => {
  const info = await ffprobeJson(filePath);
  if (!info) return { success: false };
  const vStream = (info.streams || []).find((s) => s.codec_type === 'video') || {};
  const aStream = (info.streams || []).find((s) => s.codec_type === 'audio') || {};
  return {
    success: true,
    codec: vStream.codec_name || null,
    width: vStream.width || null,
    height: vStream.height || null,
    fps: vStream.r_frame_rate || null,
    duration: info.format ? parseFloat(info.format.duration) || 0 : 0,
    audioCodec: aStream.codec_name || null,
    creationTime: info.format && info.format.tags ? info.format.tags.creation_time || null : null,
    bitRate: info.format ? parseInt(info.format.bit_rate) || 0 : 0
  };
});

// ===== Resume detection =====
ipcMain.handle('dashcam:detect-resume', async (event, { outputDir, outputName }) => {
  try {
    if (!outputDir || !fs.existsSync(outputDir)) return null;

    // Look for filelist_*.txt in outputDir
    const entries = fs.readdirSync(outputDir);
    const filelists = entries
      .filter((f) => /^filelist_.+\.txt$/.test(f))
      .map((f) => {
        const fp = path.join(outputDir, f);
        const stat = fs.statSync(fp);
        return { path: fp, name: f, mtime: stat.mtime, size: stat.size };
      })
      .sort((a, b) => b.mtime - a.mtime);

    if (filelists.length === 0) return null;

    const newest = filelists[0];
    const content = fs.readFileSync(newest.path, 'utf8');
    const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);

    // Parse `file 'F:/temp/part0001.ts'` lines — STRICTLY only .ts files so
    // source .mp4 files can NEVER be treated as disposable temp files.
    const tsRegex = /^file\s+'(.+)'$/;
    const tsFiles = [];
    for (const line of lines) {
      const m = line.match(tsRegex);
      if (!m) continue;
      // Normalize: in filelist we used forward slashes
      let ts = m[1].replace(/\//g, path.sep);
      if (!path.isAbsolute(ts)) ts = path.join(outputDir, ts);
      if (!ts.toLowerCase().endsWith('.ts')) continue;
      tsFiles.push(ts);
    }
    if (tsFiles.length === 0) return null;

    // Compute tsBytes + verify each file exists with content
    let tsBytes = 0;
    let presentCount = 0;
    const missing = [];
    for (const ts of tsFiles) {
      try {
        const s = fs.statSync(ts);
        if (s.size > 0) {
          tsBytes += s.size;
          presentCount++;
        } else {
          missing.push(ts);
        }
      } catch (e) {
        missing.push(ts);
      }
    }

    if (presentCount === 0) return null;

    // Derive original finalName from filelist timestamp
    // e.g. filelist_2026-08-22T15-49-53.txt → finalName = dashcam_merged_2026-08-22T15-49-53
    const stampMatch = newest.name.match(/^filelist_(.+)\.txt$/);
    const stamp = stampMatch ? stampMatch[1] : null;
    const originalFinalName = stamp ? `dashcam_merged_${stamp}` : null;

    // Estimate final mp4 size: ~93% of input bytes
    const estimatedFinalBytes = Math.ceil(tsBytes * 0.93);
    const maxSegmentBytes = DEFAULT_MAX_SEGMENT_BYTES;
    const needsSplit = estimatedFinalBytes > maxSegmentBytes;
    const segmentCount = needsSplit ? Math.ceil(estimatedFinalBytes / maxSegmentBytes) : 1;

    // Look for partial / corrupt mp4
    let partialOutputPath = null;
    let partialOutputSize = 0;
    if (originalFinalName) {
      const p = path.join(outputDir, `${originalFinalName}.mp4`);
      if (fs.existsSync(p)) {
        const s = fs.statSync(p);
        partialOutputPath = p;
        partialOutputSize = s.size;
      }
    }

    return {
      fileListPath: newest.path,
      fileListMtime: newest.mtime,
      tsFiles,
      tsFilesCount: tsFiles.length,
      tsFilesPresent: presentCount,
      tsFilesMissing: missing.length,
      tsBytes,
      tsGB: +(tsBytes / 1024 / 1024 / 1024).toFixed(2),
      estimatedFinalGB: +(estimatedFinalBytes / 1024 / 1024 / 1024).toFixed(2),
      maxSegmentBytes: DEFAULT_MAX_SEGMENT_BYTES,
      maxSegmentSeconds: DEFAULT_MAX_SEGMENT_SECONDS,
      needsSplit,
      segmentCount,
      partialOutputPath,
      partialOutputSize,
      originalFinalName
    };
  } catch (e) {
    return null;
  }
});

ipcMain.handle('dashcam:discard-resume', async (event, { fileListPath, tsFiles, partialOutputPath }) => {
  let removed = { ts: 0, list: 0, output: 0 };
  try {
    if (Array.isArray(tsFiles)) {
      for (const ts of tsFiles) {
        // Safety guard: NEVER unlink non-.ts files (prevents accidental deletion of source MP4s)
        if (typeof ts !== 'string' || !ts.toLowerCase().endsWith('.ts')) continue;
        try {
          fs.unlinkSync(ts);
          removed.ts++;
        } catch (e) {}
      }
    }
    if (fileListPath) {
      try {
        fs.unlinkSync(fileListPath);
        removed.list = 1;
      } catch (e) {}
    }
    if (partialOutputPath) {
      try {
        if (fs.existsSync(partialOutputPath)) {
          fs.unlinkSync(partialOutputPath);
          removed.output = 1;
        }
      } catch (e) {}
    }
    return { success: true, removed };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('dashcam:merge', async (event, options) => {
  const {
    files,
    fileDurations = null, // optional pre-probed durations[] from renderer to avoid redundant ffprobe
    outputDir,
    outputName,
    tempDir = null,    // if null, uses outputDir
    cleanupTs = true,
    rotate180 = false, // 180° rotation
    rotateMode = 'reencode', // 'metadata' (lossless instant) | 'reencode' (vflip+hflip)
    directConcat = true, // try 1-pass MP4 concat first when not re-encoding (auto-falls back to TS)
    maxSegmentBytes = DEFAULT_MAX_SEGMENT_BYTES,     // 128 GB per output
    maxSegmentSeconds = DEFAULT_MAX_SEGMENT_SECONDS, // 12 hours per output
    resumeFrom = null  // { fileListPath, tsFiles, outputName, needsSplit, segmentTime, estimatedFinalBytes, totalInputBytes, totalInputSeconds, maxSegmentBytes, maxSegmentSeconds } | null
  } = options;

  if (!Array.isArray(files) || files.length === 0) {
    return { success: false, error: 'No files to merge' };
  }

  if (activeMerger) {
    return { success: false, error: 'Another merge is already running' };
  }

  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  // Resolve temp dir: explicit choice or fallback chain
  const candidates = [];
  if (tempDir && tempDir.trim()) candidates.push({ dir: tempDir.trim(), source: 'user-specified temp' });
  candidates.push({ dir: outputDir, source: 'output folder' });
  candidates.push({ dir: require('os').tmpdir(), source: 'system temp' });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const finalName = (outputName && outputName.trim() ? outputName.trim() : `dashcam_merged_${stamp}`).replace(/\.mp4$/i, '');
  let fileListPath = path.join(outputDir, `filelist_${stamp}.txt`);

  // Pre-compute total input size (sum of selected MP4s)
  let totalInputBytes = 0;
  for (const f of files) {
    try { totalInputBytes += fs.statSync(f).size; } catch (e) {}
  }

  // ===== Compute total duration via ffprobe (bounded concurrency=8, reusing pre-probed durations) =====
  let totalInputSeconds = 0;
  const durations = await mapWithConcurrency(files, 8, async (f, idx) => {
    const cached = Array.isArray(fileDurations) ? Number(fileDurations[idx]) : 0;
    if (Number.isFinite(cached) && cached > 0) return cached;
    try {
      const info = await ffprobeJson(f);
      const d = info && info.format ? parseFloat(info.format.duration) : 0;
      return d > 0 ? d : 0;
    } catch (e) { return 0; }
  });
  totalInputSeconds = durations.reduce((a, b) => a + b, 0);

  // Estimated final output size: concat is -c copy, so ~93% of input size
  // (TS rewrap is slightly smaller than MP4 due to removing MP4 container overhead).
  const estimatedFinalBytes = Math.ceil(totalInputBytes * 0.93);
  // Split if EITHER limit is exceeded; take the larger of the two segment counts.
  // (256 GB OR 12h triggers split, matching the on-screen hint.)
  const bytesLimit   = Math.ceil(estimatedFinalBytes / maxSegmentBytes);
  const timeLimit    = Math.ceil(totalInputSeconds / maxSegmentSeconds);
  const segmentCount = Math.max(bytesLimit, timeLimit);
  const needsSplit   = segmentCount > 1;
  // segment_time: use the smallest per-part target so neither limit is exceeded.
  // Without safety margin: ffmpeg's segment muxer cuts at the requested duration
  // (it may shift to next keyframe which adds a few seconds but never crosses
  // into a 3rd segment). Using *0.95 caused off-by-one splits when total duration
  // is just barely >= segmentCount * maxSeconds (e.g. 12.6h / 2 = 6.3h parts
  // produced 3 outputs instead of 2 because the 5% margin made 12.6h / (6.3h*0.95)
  // = 2.10 segments).
  const segmentTime = needsSplit
    ? Math.max(1, Math.floor(totalInputSeconds / segmentCount))
    : 0;
  const segmentPattern = path.join(outputDir, `${finalName}_part%03d.mp4`);
  const finalPathSingle = path.join(outputDir, `${finalName}.mp4`);
  const finalPath = needsSplit ? segmentPattern : finalPathSingle;

  const send = (payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dashcam:progress', payload);
    }
  };

  const needsPixelRotate = Boolean(rotate180 && rotateMode !== 'metadata');
  const outputRotateDegrees = (rotate180 && rotateMode === 'metadata') ? '180' : '0';
  const hwEnc = needsPixelRotate ? getEffectiveEncoder() : null;

  // Pre-flight disk check:
  // Direct MP4 concat needs only ~1.05x input space (no intermediate .ts files);
  // 2-phase TS rewrap needs ~1.95x (all TS + final output coexist at peak).
  const canTryDirectConcat = Boolean(directConcat && !resumeFrom && !needsPixelRotate);
  let workingDir = null;
  let workingDirSource = null;
  const requiredBytes = Math.ceil(totalInputBytes * (canTryDirectConcat ? 1.05 : 1.95));
  const sendPreflight = (payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dashcam:progress', payload);
    }
  };

  // ===== Resume shortcut: skip preflight, derive workingDir from .ts file location =====
  if (resumeFrom) {
    // Use the dir of the first .ts file as workingDir; should already exist
    workingDir = path.dirname(resumeFrom.tsFiles[0]);
    workingDirSource = 'resumed session (TS folder)';
    sendPreflight({
      phase: 'preflight',
      message: `Resuming - using existing ${resumeFrom.tsFiles.length} TS segments in ${workingDir}` +
        (needsSplit ? ` (will split into ${segmentCount} parts <= ${(maxSegmentBytes / 1024 / 1024 / 1024).toFixed(0)} GB or <= ${Math.floor(maxSegmentSeconds / 3600)} h each)` : ''),
      tempDir: workingDir,
      tempDirSource: workingDirSource,
      resuming: true,
      tsReady: resumeFrom.tsFiles.length,
      needsSplit,
      segmentCount,
      estimatedFinalGB: +(estimatedFinalBytes / 1024 / 1024 / 1024).toFixed(2),
      maxSegmentBytes,
      maxSegmentSeconds
    });
  } else {
    for (const c of candidates) {
      try {
        if (!fs.existsSync(c.dir)) fs.mkdirSync(c.dir, { recursive: true });
        const stat = fs.statfsSync ? fs.statfsSync(c.dir) : null;
        // Node 18+ has statfsSync; fallback for older: use execSync
        let freeBytes = 0;
        if (stat) {
          freeBytes = stat.bavail * stat.bsize;
        } else {
          // best-effort fallback (Windows): use wmic or just trust existence
          freeBytes = Number.MAX_SAFE_INTEGER;
        }
        const freeGB = (freeBytes / 1024 / 1024 / 1024).toFixed(2);
        if (freeBytes >= requiredBytes) {
          workingDir = c.dir;
          workingDirSource = c.source;
          sendPreflight({
            phase: 'preflight',
            message: `Disk OK on ${c.source} (${freeGB} GB free, need ~${(requiredBytes / 1024 / 1024 / 1024).toFixed(2)} GB${needsSplit ? `, will split into ${segmentCount} parts (<= ${(maxSegmentBytes / 1024 / 1024 / 1024).toFixed(0)} GB or <= ${Math.floor(maxSegmentSeconds / 3600)} h each)` : ''})${needsPixelRotate ? `, rotation encoder: ${hwEnc ? hwEnc.name : 'libx264 ultrafast'}` : (rotate180 ? ', rotation: lossless metadata 180°' : '')}`,
            tempDir: workingDir,
            tempDirSource: workingDirSource,
            diskFreeBytes: freeBytes,
            requiredBytes,
            needsSplit,
            segmentCount,
            estimatedFinalGB: +(estimatedFinalBytes / 1024 / 1024 / 1024).toFixed(2),
            maxSegmentBytes,
            maxSegmentSeconds
          });
          break;
        } else {
          sendPreflight({
            phase: 'preflight',
            level: 'warn',
            message: `Skipping ${c.source} (${freeGB} GB free, need ~${(requiredBytes / 1024 / 1024 / 1024).toFixed(2)} GB)`,
            diskFreeBytes: freeBytes,
            requiredBytes
          });
        }
      } catch (e) {
        sendPreflight({ phase: 'preflight', level: 'warn', message: `Cannot check ${c.source}: ${e.message}` });
      }
    }
  }

  if (!workingDir) {
    return {
      success: false,
      error: `No directory has enough disk space. Need ~${(requiredBytes / 1024 / 1024 / 1024).toFixed(2)} GB for inputs + temp + output. Checked: ${candidates.map(c => c.source).join(', ')}.`
    };
  }

  // ===== Stats collector (CPU%, MEM MB, disk free, current output size) =====
  const startCpu = process.cpuUsage();
  let lastCpu = startCpu;
  let lastSampleAt = Date.now();
  let currentOutputBytes = 0;
  let currentSpeedStr = '';     // e.g. "5.3x"
  let currentBitrateStr = '';   // e.g. "12.3 Mb/s"
  let currentFpsStr = '';       // e.g. "60 fps"

  let statsBusy = false;
  const collectStats = async () => {
    if (statsBusy) return;
    statsBusy = true;
    try {
      const nowCpu = process.cpuUsage();
      const now = Date.now();
      const dtMs = now - lastSampleAt;
      const cpuDelta = (nowCpu.user - lastCpu.user) + (nowCpu.system - lastCpu.system);
      const cpuPct = dtMs > 0 ? Math.min(100, (cpuDelta / 1000) / dtMs * 100) : 0;
      lastCpu = nowCpu;
      lastSampleAt = now;

      const memMB = Math.round(process.memoryUsage().rss / 1024 / 1024);

      let diskFreeGB = null;
      try {
        if (fs.promises && fs.promises.statfs) {
          const s = await fs.promises.statfs(outputDir);
          diskFreeGB = +(s.bavail * s.bsize / 1024 / 1024 / 1024).toFixed(2);
        }
      } catch (e) {}

      let outputSize = 0;
      if (needsSplit) {
        try {
          const dir = path.dirname(segmentPattern);
          const re = segmentPatternToRegex(segmentPattern);
          const entries = await fs.promises.readdir(dir);
          for (const f of entries) {
            if (re.test(f)) {
              try { outputSize += (await fs.promises.stat(path.join(dir, f))).size; } catch (e) {}
            }
          }
        } catch (e) {}
      } else {
        try { outputSize = (await fs.promises.stat(finalPathSingle)).size; } catch (e) {}
      }
      currentOutputBytes = outputSize;

      send({
        phase: 'stats',
        cpuPct: +cpuPct.toFixed(1),
        memMB,
        diskFreeGB,
        outputBytes: outputSize,
        totalInputBytes,
        ffmpegSpeed: currentSpeedStr,
        ffmpegBitrate: currentBitrateStr,
        ffmpegFps: currentFpsStr,
        tsTotal: files.length,
        tsDone: tsFilesDone,
        etaMs: cachedEtaMs,
        elapsedMs: phase1StartMs > 0 ? (Date.now() - phase1StartMs) : 0,
        timestamp: now
      });
    } finally {
      statsBusy = false;
    }
  };

  let tsFilesDone = 0;
  let tsAvgMs = 0;        // rolling avg ms per TS
  let cachedEtaMs = null; // single unified Total ETA (ms) across remaining phases
  let currentFileStart = 0; // ms timestamp when current file started
  let currentPhase = '';   // 'convert' | 'concat' | ''
  let statsTimer = null;
  const startStatsTimer = () => {
    if (statsTimer) return;
    lastCpu = process.cpuUsage();
    lastSampleAt = Date.now();
    statsTimer = setInterval(collectStats, 500);
  };
  const stopStatsTimer = () => {
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
  };

  const cancelledRef = { value: false };
  activeMerger = { cancelled: cancelledRef, procs: new Set(), proc: null };

  const tsFiles = [];
  const tsTimings = []; // ms per TS conversion, for ETA
  const skippedInputs = []; // {file, reason} entries for files that failed MP4→TS
  let totalConcatSeconds = 0;
  let concatElapsedMs = 0;
  let concatStartMs = 0;
  let phase1StartMs = 0;
  let phase1Ms = 0;            // total Phase 1 wall time; 0 on resume
  let currentFileStartMs = 0;

  // Cross-phase overall progress: phase 1 (sum of input MP4s) + phase 2 (sum of TS concat output).
  // Tracked as bytes on each event so the renderer can show a single Combined progress
  // bar across both phases. Weighted 1:1 because phase 1 ≈ input bytes and phase 2
  // is roughly 0.93× of phase 1 (TS rewrap), so the overall ratio is reasonable.
  const phase1TotalBytes = totalInputBytes;     // sum of selected MP4s
  const phase2TotalBytes = estimatedFinalBytes; // concat output
  const overallTotalBytes = phase1TotalBytes + phase2TotalBytes;
  let phase1DoneBytes = 0; // bytes fully converted so far (across completed files)
  let phase2DoneBytes = 0; // bytes fully written so far (set on phase 2 start; not updated here)
  let skippedFilesBytes = 0; // input bytes we couldn't process (counted as "consumed")

  // Unified Total ETA during Phase 1 = remaining Phase 1 time + estimated Phase 2 copy time.
  // Ensures one single smooth ETA that never drops to 0s at the end of Phase 1 and jumps back up.
  const PHASE2_COPY_BYTES_PER_MS = (120 * 1024 * 1024) / 1000; // ~120 MB/s conservative -c copy speed
  const computePhase1TotalEtaMs = (cumulativeBytes, phaseElapsedMs) => {
    if (phaseElapsedMs > 1500 && cumulativeBytes > 0) {
      const p1BytesPerMs = cumulativeBytes / phaseElapsedMs;
      const p1RemMs = Math.max(0, phase1TotalBytes - cumulativeBytes) / p1BytesPerMs;
      const p2EstMs = needsPixelRotate
        ? (phase2TotalBytes / PHASE2_COPY_BYTES_PER_MS)
        : (phase2TotalBytes / p1BytesPerMs);
      return Math.min(24 * 3600 * 1000, Math.max(0, Math.round(p1RemMs + p2EstMs)));
    }
    return cachedEtaMs;
  };

  const formatHMS = (sec) => {
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return (h > 0 ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  };

  try {
    startStatsTimer();

    // ===== Fast Path: Direct 1-pass MP4 concat (skip MP4 -> TS Phase 1) =====
    // When not re-encoding, concatenating compatible MP4s directly avoids writing
    // intermediate .ts files (~2x faster, ~50% less disk I/O & space). If ffmpeg
    // rejects the direct concat (e.g., mixed codecs or corrupt input), we clean up
    // partial output and fall back automatically to the 2-phase TS pipeline below.
    let usedDirectConcat = false;
    // Use a separate filename (directlist_*.txt) so detect-resume (filelist_*.txt)
    // NEVER mistakes original source MP4s for disposable temp .ts segments if killed mid-run.
    const directListPath = path.join(outputDir, `directlist_${stamp}.txt`);
    if (canTryDirectConcat) {
      const directListContent = files
        .map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
        .join('\n') + '\n';
      fs.writeFileSync(directListPath, directListContent, 'utf8');

      const directArgs = needsSplit
        ? [
            '-y', '-nostdin', '-hide_banner', '-loglevel', 'info',
            '-f', 'concat', '-safe', '0',
            '-display_rotation:v:0', outputRotateDegrees,
            '-i', directListPath,
            '-c', 'copy',
            '-fflags', '+genpts',
            '-f', 'segment',
            '-segment_time', String(segmentTime),
            '-reset_timestamps', '1',
            segmentPattern
          ]
        : [
            '-y', '-nostdin', '-hide_banner', '-loglevel', 'info',
            '-f', 'concat', '-safe', '0',
            '-display_rotation:v:0', outputRotateDegrees,
            '-i', directListPath,
            '-c', 'copy',
            '-fflags', '+genpts',
            finalPath
          ];

      phase1StartMs = Date.now();
      phase1Ms = 0;
      phase1DoneBytes = 0;
      phase2DoneBytes = 0;
      concatStartMs = Date.now();
      currentPhase = 'concat';
      cachedEtaMs = null;
      totalConcatSeconds = Math.floor(totalInputSeconds);

      send({
        phase: 'concat',
        stage: 'starting',
        directConcat: true,
        tsTotal: files.length,
        needsSplit,
        segmentCount,
        totalSeconds: totalInputSeconds,
        phase1DoneBytes: 0,
        phase1TotalBytes: 0,
        phase2DoneBytes: 0,
        phase2TotalBytes,
        overallTotalBytes: phase2TotalBytes,
        overallDoneBytes: 0,
        message: `Direct concat (${files.length} files)...`
      });

      try {
        await new Promise((resolve, reject) => {
          const proc = spawn(resolveTool('ffmpeg'), directArgs, { windowsHide: true });
          let stderr = '';
          proc.stderr.on('data', (d) => {
            const s = d.toString();
            stderr += s;
            const speedMatch = s.match(/speed=\s*([\d.]+)x/);
            if (speedMatch) currentSpeedStr = speedMatch[1] + 'x';
            const brMatch = s.match(/bitrate=\s*([\d.]+\s*\w+\/s)/);
            if (brMatch) currentBitrateStr = brMatch[1];
            const fpsMatch = s.match(/fps=\s*(\d+)/);
            if (fpsMatch) currentFpsStr = fpsMatch[1] + ' fps';

            const timeMatch = s.match(/time=(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?/);
            if (timeMatch) {
              const cur = parseInt(timeMatch[1]) * 3600 + parseInt(timeMatch[2]) * 60 + parseInt(timeMatch[3]);
              const elapsed = Date.now() - concatStartMs;
              let etaMs = null;
              if (totalConcatSeconds > 0 && cur > 0) {
                etaMs = Math.round(elapsed / cur * (totalConcatSeconds - cur));
              } else if (currentOutputBytes > 0 && elapsed > 0 && estimatedFinalBytes > 0) {
                const bytesPerMs = currentOutputBytes / elapsed;
                etaMs = Math.round(Math.max(0, estimatedFinalBytes - currentOutputBytes) / bytesPerMs);
              }
              if (etaMs != null) {
                if (etaMs < 0) etaMs = 0;
                if (etaMs > 24 * 3600 * 1000) etaMs = 24 * 3600 * 1000;
              }
              const mbPerSec = elapsed > 0 ? (currentOutputBytes / 1024 / 1024) / (elapsed / 1000) : 0;
              cachedEtaMs = etaMs;
              phase2DoneBytes = currentOutputBytes;
              send({
                phase: 'concat',
                stage: 'progress',
                directConcat: true,
                currentSeconds: cur,
                totalSeconds: totalConcatSeconds,
                elapsedMs: elapsed,
                etaMs,
                mbPerSec: +mbPerSec.toFixed(1),
                ffmpegSpeed: currentSpeedStr,
                ffmpegBitrate: currentBitrateStr,
                ffmpegFps: currentFpsStr,
                outputBytes: currentOutputBytes,
                tsTotal: files.length,
                phase1DoneBytes: 0,
                phase1TotalBytes: 0,
                phase2DoneBytes,
                phase2TotalBytes,
                overallTotalBytes: phase2TotalBytes,
                overallDoneBytes: phase2DoneBytes,
                message: totalConcatSeconds > 0
                  ? `Direct concat: ${formatHMS(cur)} / ${formatHMS(totalConcatSeconds)}`
                  : `Direct concat... ${(currentOutputBytes / 1024 / 1024).toFixed(0)} MB written`
              });
            }
          });
          proc.on('close', (code) => {
            if (activeMerger && activeMerger.procs) activeMerger.procs.delete(proc);
            concatElapsedMs = Date.now() - concatStartMs;
            if (code === 0) resolve();
            else reject(Object.assign(new Error(`Direct concat exit ${code}: ${stderr.slice(-400)}`), { _stderrTail: stderr.slice(-1000) }));
          });
          proc.on('error', (err) => {
            if (activeMerger && activeMerger.procs) activeMerger.procs.delete(proc);
            reject(err);
          });
          if (activeMerger && activeMerger.procs) activeMerger.procs.add(proc);
          activeMerger.proc = proc;
        });

        usedDirectConcat = true;
        try { fs.unlinkSync(directListPath); } catch (e) {}
      } catch (directErr) {
        try { fs.unlinkSync(directListPath); } catch (e) {}
        if (cancelledRef.value) throw new Error('Cancelled');
        const tail = (directErr._stderrTail || directErr.message || '').toLowerCase();
        if (tail.includes('no space left') || tail.includes('enospc') || tail.includes('disk full')) {
          throw directErr;
        }
        // Clean partial output before falling back to 2-phase TS rewrap
        try { fs.unlinkSync(finalPathSingle); } catch (e) {}
        if (needsSplit) {
          try {
            const dir = path.dirname(segmentPattern);
            const re = segmentPatternToRegex(segmentPattern);
            for (const f of fs.readdirSync(dir)) {
              if (re.test(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} }
            }
          } catch (e) {}
        }
        phase1DoneBytes = 0;
        phase2DoneBytes = 0;
        currentOutputBytes = 0;
        cachedEtaMs = null;
        send({
          phase: 'preflight',
          level: 'warn',
          message: `Direct MP4 concat failed (${directErr.message.slice(0, 120)}), falling back to 2-phase TS rewrap...`
        });
      }
    }

    if (!usedDirectConcat) {
    // ===== Resume path: skip Phase 1 if we have valid TS files from a previous session =====
    if (resumeFrom) {
      // Validate all referenced .ts files exist + have content
      const missing = [];
      let tsBytes = 0;
      for (const ts of resumeFrom.tsFiles) {
        try {
          const s = fs.statSync(ts);
          if (s.size === 0) missing.push(ts + ' (empty)');
          else tsBytes += s.size;
        } catch (e) {
          missing.push(ts + ' (not found)');
        }
      }
      if (missing.length > 0) {
        return {
          success: false,
          error: `Cannot resume — ${missing.length} TS file(s) missing or empty:\n${missing.slice(0, 5).join('\n')}${missing.length > 5 ? `\n... and ${missing.length - 5} more` : ''}\n\nPlease run a fresh merge instead.`
        };
      }

      // Verify the .ts files match the current input set (count match)
      if (resumeFrom.tsFiles.length !== files.length) {
        return {
          success: false,
          error: `Cannot resume — file count mismatch: session has ${resumeFrom.tsFiles.length} TS segments, but you selected ${files.length} input files.\n\nRun a fresh merge to use the new file list.`
        };
      }

      // Delete any partial/corrupt output mp4 from the previous attempt.
      // (If a previous ffmpeg run was killed, moov atom is missing → file is unusable.)
      // Derive original output paths from resumeFrom.originalFinalName (same dir as TS)
      const resumBaseDir = path.dirname(resumeFrom.tsFiles[0]);
      const originalFinalName = resumeFrom.originalFinalName;
      let resumeFinal = null;
      let resumeSegPattern = null;
      if (originalFinalName) {
        resumeFinal = path.join(resumBaseDir, `${originalFinalName}.mp4`);
        // segmentPattern was based on outputDir; in resume the workingDir IS the TS dir.
        resumeSegPattern = path.join(resumBaseDir, `${originalFinalName}_part%03d.mp4`);
      }
      try {
        if (resumeFinal && fs.existsSync(resumeFinal)) {
          try {
            fs.unlinkSync(resumeFinal);
            sendPreflight && sendPreflight({ phase: 'preflight', message: `Removed incomplete output: ${path.basename(resumeFinal)}` });
          } catch (e) {
            return { success: false, error: `Cannot remove incomplete output file: ${e.message}` };
          }
        }
        // Also clean any segment outputs from a prior split run
        if (resumeFrom.needsSplit && resumeSegPattern) {
          try {
            const dir = path.dirname(resumeSegPattern);
            const re = segmentPatternToRegex(resumeSegPattern);
            for (const f of fs.readdirSync(dir)) {
              if (re.test(f)) {
                try { fs.unlinkSync(path.join(dir, f)); } catch (e) {}
              }
            }
          } catch (e) {}
        }
      } catch (e) {}

      // Populate state from resumeFrom so Phase 2 can run
      tsFiles.push(...resumeFrom.tsFiles);
      tsFilesDone = tsFiles.length;
      fileListPath = resumeFrom.fileListPath;
      // totalInputBytes / totalInputSeconds / estimatedFinalBytes / needsSplit /
      // segmentCount / segmentTime / segmentPattern / finalPathSingle / finalPath
      // are all already computed from the saved snapshot.

      phase1StartMs = Date.now();  // virtual phase1 time for elapsed display
      phase1Ms = 0;                // skipped on resume; report 0 so phase1 ETA shows 0:00
      phase1DoneBytes = phase1TotalBytes;  // already done in a previous session
      skippedFilesBytes = 0;
      send({
        phase: 'convert',
        stage: 'skipped',
        tsIndex: tsFiles.length,
        tsTotal: tsFiles.length,
        file: '(resumed from previous session)',
        fileSize: 0,
        eta1Ms: 0,
        tempDir: workingDir,
        tempDirSource: workingDirSource,
        message: `Resumed: ${tsFiles.length} TS segments ready (${(tsBytes / 1024 / 1024 / 1024).toFixed(1)} GB)`
      });
    } else {
      // ===== Phase 1: MP4 -> TS (parallel) =====
      phase1StartMs = Date.now();

      // Pre-compute all per-file metadata so workers don't re-stat the same files.
      // Worker count depends on whether rotation is enabled:
      //  - copy mode (-c copy): purely I/O bound, parallelism scales with disk bandwidth.
      //    We use cpuCount workers (capped at file count); on SSDs this yields 2-4× speedup.
      //  - rotate180 mode: CPU-bound re-encode with libx264 (each ffmpeg already uses
      //    4-8 internal threads). Running N parallel re-encodes on N cores gives each
      //    only 1/N speed with high contention overhead. Capped at 2 workers (or 1
      //    when there's only 1 file) — total throughput is similar or better than
      //    spawning N workers, with much less CPU thrashing.
      const phase1Jobs = files.map((file, i) => {
        const tsFile = path.join(workingDir, `part${String(i + 1).padStart(4, '0')}.ts`);
        const fileSize = (() => { try { return fs.statSync(file).size; } catch (e) { return 0; } })();
        return { file, tsFile, fileSize, index: i };
      });
      // Reserve tsFiles slots in original order so phase 2 concat ordering is preserved.
      // Workers will skip-shrink this array on failure (mirrors previous sequential behavior).
      for (const j of phase1Jobs) tsFiles.push(j.tsFile);

      const cpuCount = Math.max(1, os.cpus().length);
      // Cap to file count: no point spawning more workers than files.
      // Hardware H.264 encoder (NVENC/QSV/AMF) means the GPU is the bottleneck —
      // there's only one GPU, so 2 workers would just contend. Use 1 worker.
      // CPU path: cap at 2 (each libx264 encoder uses 4-6 threads internally;
      // 2 workers × 4 threads = 8 threads, which fits an 8+ core machine
      // with minimal contention when paired with -preset ultrafast).
      // GPU path (NVENC/QSV/AMF): 1 worker — consumer GPUs have a single
      // hardware encoder engine; running more workers queues up and slows
      // each frame individually. `getEffectiveEncoder()` respects the user's
      // manual override (encoder dropdown in the UI).
      const workerCount = needsPixelRotate
        ? (hwEnc ? Math.min(1, phase1Jobs.length)        // GPU encoder: 1 worker
                 : Math.min(2, phase1Jobs.length))       // CPU encoder: 2 workers
        : Math.min(cpuCount, phase1Jobs.length);

      // Aggregate in-flight bytes across ALL workers. Each worker's progress emit
      // replaces its contribution here. Used by the ETA calculator so worker 1's
      // ETA reflects worker 2's progress too (and vice-versa).
      // Without this, ETA ping-pongs wildly as the 2 workers race each other.
      // Per-worker contribution tracking for the aggregate in-flight counter.
      // Each worker registers its current "input bytes consumed" as it makes
      // progress. phase1InFlightBytes is then the SUM of all live workers'
      // contributions (delta-updated on each emit). On job completion, the
      // worker's contribution is removed entirely.
      //
      // Why delta updates instead of the older
      //   `phase1InFlightBytes = phase1InFlightBytes - job.fileSize + progress`
      // pattern: with N parallel workers, the "subtract job.fileSize" branch
      // assumed the worker's previous contribution in phase1InFlightBytes was
      // still `job.fileSize`. But other workers' progress emits may have
      // already replaced that worker's contribution. The old logic therefore
      // double-subtracted and the counter drifted negative (e.g. -454 GB for a
      // 21 GB job). Per-worker tracking + delta update keeps phase1InFlightBytes
      // exactly = sum-of-live-workers' input-bytes-consumed at all times.
      let phase1InFlightBytes = 0;
      const workerContributions = new Map(); // workerId -> input bytes consumed
      let phase1FirstEmitAt = 0;   // timestamp of the first 'progress' emit (ms)

      // Emit one starting event for each file (UI consistency with sequential version).
      // Phase 1 ETA: rough estimate = total bytes / aggregate observed throughput.
      // Initial guess differs for copy vs rotation: copy is I/O bound (fast),
      // rotation depends on encoder:
      //   - GPU encoder (h264_nvenc/qsv/amf): ~3s/GB (near real-time)
      //   - libx264 ultrafast: ~10s/GB (about 2-3x realtime)
      // We start with a per-file guess; actual ETA gets refined as files finish.
      const initialAvgPerFile = tsAvgMs > 0
        ? tsAvgMs
        : (needsPixelRotate ? (hwEnc ? 6000 : 12000) : 3000);
      // Account for worker parallelism in the initial guess: ceil(remaining / workers)
      // files × avg-per-file, divided by worker count for wall-clock ETA.
      const remainingFiles0 = Math.max(0, phase1Jobs.length - tsTimings.length);
      const initialWallClockMs = tsAvgMs > 0
        ? tsAvgMs * Math.max(1, Math.ceil(remainingFiles0 / Math.max(1, workerCount)))
        : initialAvgPerFile * remainingFiles0;
      cachedEtaMs = initialWallClockMs;
      for (let i = 0; i < phase1Jobs.length; i++) {
        const j = phase1Jobs[i];
        send({
          phase: 'convert',
          stage: 'starting',
          tsIndex: i + 1,
          tsTotal: files.length,
          file: path.basename(j.file),
          fileSize: j.fileSize,
          eta1Ms: cachedEtaMs,
          tempDir: workingDir,
          tempDirSource: workingDirSource,
          workerCount,
          phase1DoneBytes,
          phase1TotalBytes,
          phase2DoneBytes,
          phase2TotalBytes,
          overallTotalBytes,
          overallDoneBytes: phase1DoneBytes + phase2DoneBytes,
          message: needsPixelRotate
            ? `Converting ${path.basename(j.file)} -> TS with 180° rotation (${workingDirSource})`
            : `Converting ${path.basename(j.file)} -> TS (${workingDirSource})`
        });
      }

      let nextJob = 0;
      let activeWorkers = 0;
      let cancelFlag = false;

      const runOneJob = async (workerId) => {
        while (!cancelFlag) {
          const myIdx = nextJob++;
          if (myIdx >= phase1Jobs.length) return;
          if (cancelledRef.value) { cancelFlag = true; return; }
          activeWorkers++;
          try {
            const job = phase1Jobs[myIdx];
            // Register this worker's contribution to the aggregate in-flight
            // counter. Updated again on each progress emit (delta against the
            // previous contribution) and removed entirely on completion.
            workerContributions.set(workerId, job.fileSize);
            phase1InFlightBytes += job.fileSize;
            const t0 = Date.now();
            currentFileStartMs = t0;
            currentPhase = 'convert';
            // Per-file duration for translating ffmpeg's out_time_us -> bytes-written
            // estimate. Comes from the durations[] array computed earlier via ffprobe.
            const fileDurationSec = durations[myIdx] || 0;

            // Build ffmpeg args: if rotate180, use video filter + re-encode; else stream copy.
            // Both modes add `-progress pipe:1` so we can stream real-time progress
            // (out_time_us / total_size) from stdout back to the renderer. Without
            // this, a re-encode (rotation) would appear frozen in the UI for tens of
            // seconds between the 'starting' and 'done' events — users thought the
            // export was stuck.
            //
            // Rotation encoder selection (1.1.4 — performance rebuild):
            //
            //   GOAL: minimize wall-clock time for `vflip,hflip` on GoPro HEVC sources.
            //
            //   Path 1 — HEVC HW (hevc_nvenc / hevc_qsv / hevc_amf):
            //     • HEVC source → HEVC output, no codec transcode overhead.
            //     • `-hwaccel cuda|qsv|d3d11va` puts HEVC decode on the GPU
            //       (NVDEC / QSV / DXVA). Software HEVC decode of 4K@50fps is
            //       the dominant bottleneck on CPU; HW decode runs at >1× real-time.
            //     • `vflip_cuda,hflip_cuda` (NVENC path) keeps the frame on GPU
            //       memory end-to-end — no copies to system RAM.
            //     • NVENC preset `p1` is fastest; quality loss vs p4 is negligible
            //       at constant QP 23.
            //
            //   Path 2 — H.264 HW (h264_nvenc / h264_qsv / h264_amf):
            //     • GPU decode + encode, but pays HEVC→H.264 transcode cost.
            //     • Faster than CPU but loses a quality generation.
            //
            //   Path 3 — libx264 CPU ultrafast:
            //     • `-tune zerolatency` skips lookahead, ~10–20% faster than
            //       ultrafast alone at the same CRF.
            //     • `-threads` adaptive: `min(8, cores - 1)`. 1 worker if cores
            //       are abundant (4+); 2 workers only when cores ≥ 8.
            //       (Over-parallelizing libx264 ultrafast actually slows it down
            //       due to slice-partition overhead.)
            let ffmpegArgs;
            if (needsPixelRotate) {
              // Two flags together are required to reliably remove the input's
              // `Display Matrix: rotation=-180°` side data:
              //   1. `-noautorotate` tells FFmpeg NOT to auto-apply the source
              //      MP4's displaymatrix rotation when reading the input.
              //   2. `-metadata:s:v:0 displaymatrix_rotation=0` explicitly clears
              //      the displaymatrix side data on the OUTPUT video stream.
              //      Without it, some encoders (notably x264 writing MP4 directly)
              //      still propagate the source's displaymatrix into the output,
              //      which makes the player apply ANOTHER 180° rotation on top of
              //      our `vflip,hflip` filter — net effect: still upside-down.
              //      Both flags needed; missing either one re-introduces the bug
              //      depending on container + encoder combo.
              // (FFmpeg 5.0+ required; bundled binary is 9.0.1.)
              if (hwEnc && hwEnc.name === 'hevc_nvenc') {
                // HW decode (NVDEC) → system memory → software vflip,hflip (it's
                // a per-pixel op, runs at memory bandwidth; fast enough that
                // moving it to GPU doesn't measurably help). NVENC encode.
                // The full pipeline runs ~2.5× faster than the libx264 CPU path
                // on a typical 4K@50fps GoPro HEVC source (benchmark on
                // BtbN 2023-03-02 ffmpeg + RTX-class NVIDIA GPU).
                //
                // We do NOT use `-hwaccel_output_format cuda` or
                // `vflip_cuda,hflip_cuda` because this ffmpeg build lacks those
                // CUDA filter primitives (only scale_cuda / bilateral_cuda /
                // overlay_cuda are compiled in). Falling back to the software
                // filter is the right choice here.
                ffmpegArgs = [
                  '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
                  '-noautorotate',
                  '-progress', 'pipe:1',
                  '-hwaccel', 'cuda',
                  '-i', job.file,
                  '-vf', 'vflip,hflip',
                  '-c:v', 'hevc_nvenc',
                  '-preset', 'p1',         // fastest NVENC preset
                  '-rc', 'constqp',
                  '-qp', '23',
                  '-c:a', 'copy',
                  '-map', '0:v:0',
                  '-map', '0:a:0?',
                  '-metadata:s:v:0', 'rotate=0',
                  '-f', 'mpegts',
                  job.tsFile
                ];
              } else if (hwEnc && hwEnc.name === 'h264_nvenc') {
                ffmpegArgs = [
                  '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
                  '-noautorotate',
                  '-progress', 'pipe:1',
                  '-hwaccel', 'cuda',
                  '-i', job.file,
                  '-vf', 'vflip,hflip',
                  '-c:v', 'h264_nvenc',
                  '-preset', 'p1',
                  '-rc', 'constqp',
                  '-qp', '23',
                  '-c:a', 'copy',
                  '-map', '0:v:0',
                  '-map', '0:a:0?',
                  '-metadata:s:v:0', 'rotate=0',
                  '-f', 'mpegts',
                  job.tsFile
                ];
              } else if (hwEnc && hwEnc.name === 'hevc_qsv') {
                ffmpegArgs = [
                  '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
                  '-noautorotate',
                  '-progress', 'pipe:1',
                  '-hwaccel', 'qsv',
                  '-i', job.file,
                  '-vf', 'vflip,hflip',
                  '-c:v', 'hevc_qsv',
                  '-preset', 'veryfast',
                  '-global_quality', '23',
                  '-c:a', 'copy',
                  '-map', '0:v:0',
                  '-map', '0:a:0?',
                  '-metadata:s:v:0', 'rotate=0',
                  '-f', 'mpegts',
                  job.tsFile
                ];
              } else if (hwEnc && hwEnc.name === 'h264_qsv') {
                ffmpegArgs = [
                  '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
                  '-noautorotate',
                  '-progress', 'pipe:1',
                  '-hwaccel', 'qsv',
                  '-i', job.file,
                  '-vf', 'vflip,hflip',
                  '-c:v', 'h264_qsv',
                  '-preset', 'fast',
                  '-global_quality', '23',
                  '-c:a', 'copy',
                  '-map', '0:v:0',
                  '-map', '0:a:0?',
                  '-metadata:s:v:0', 'rotate=0',
                  '-f', 'mpegts',
                  job.tsFile
                ];
              } else if (hwEnc && hwEnc.name === 'hevc_amf') {
                ffmpegArgs = [
                  '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
                  '-noautorotate',
                  '-progress', 'pipe:1',
                  '-hwaccel', 'd3d11va',
                  '-i', job.file,
                  '-vf', 'vflip,hflip',
                  '-c:v', 'hevc_amf',
                  '-rc', 'cqp',
                  '-qp_i', '23', '-qp_p', '23',
                  '-c:a', 'copy',
                  '-map', '0:v:0',
                  '-map', '0:a:0?',
                  '-metadata:s:v:0', 'rotate=0',
                  '-f', 'mpegts',
                  job.tsFile
                ];
              } else if (hwEnc && hwEnc.name === 'h264_amf') {
                ffmpegArgs = [
                  '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
                  '-noautorotate',
                  '-progress', 'pipe:1',
                  '-hwaccel', 'd3d11va',
                  '-i', job.file,
                  '-vf', 'vflip,hflip',
                  '-c:v', 'h264_amf',
                  '-rc', 'cqp',
                  '-qp_i', '23', '-qp_p', '23',
                  '-c:a', 'copy',
                  '-map', '0:v:0',
                  '-map', '0:a:0?',
                  '-metadata:s:v:0', 'rotate=0',
                  '-f', 'mpegts',
                  job.tsFile
                ];
              } else {
                // CPU fallback: libx264 ultrafast + adaptive threads.
                //
                // Earlier 1.1.4 draft added `-tune zerolatency` but benchmarking
                // 10s of 4K@50fps GoPro HEVC on the bundled ffmpeg showed it
                // actually slowed down `libx264 -preset ultrafast` by ~7%
                // (17.39s → 18.71s). The ultrafast preset already disables
                // lookahead, so the zerolatency tune has nothing left to disable
                // and only adds slice-header overhead. Removed.
                //
                // `-threads` is adaptive: `min(8, cores - 1)`. Over-parallelizing
                // libx264 ultrafast hurts throughput due to slice-partition
                // overhead at low preset, so 1 worker if cores ≤ 4 and 2
                // workers only when cores ≥ 8 (set via the workerCount logic
                // above).
                const cores = (os.cpus() || []).length || 4;
                const cpuThreads = Math.max(2, Math.min(8, cores - 1));
                ffmpegArgs = [
                  '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
                  '-noautorotate',
                  '-progress', 'pipe:1',
                  '-i', job.file,
                  '-vf', 'vflip,hflip',
                  '-c:v', 'libx264',
                  '-preset', 'ultrafast',
                  '-crf', '26',            // bumped from 23 to compensate for less efficient preset
                  '-threads', String(cpuThreads),
                  '-c:a', 'copy',
                  '-map', '0:v:0',
                  '-map', '0:a:0?',
                  '-metadata:s:v:0', 'rotate=0',
                  '-f', 'mpegts',
                  job.tsFile
                ];
              }
            } else {
              // Copy mode. USER-OPT-IN rotation only:
              //   - This default path does NOT auto-apply the source's
              //     `Display Matrix: rotation=-180°` side data. We use
              //     `-noautorotate` so the raw upside-down pixels are passed
              //     through untouched.
              //   - We still strip the matrix metadata with `rotate=0` so the
              //     output has no displaymatrix tag (otherwise some players
              //     auto-rotate based on the metadata, others don't — making
              //     playback dependent on the player). Result: output has raw
              //     upside-down pixels + no matrix metadata.
              //   - User must TICK `Rotate 180°` to get pixels that are
              //     right-side-up. That branch re-encodes with `vflip,hflip`
              //     and produces right-side-up pixels + no matrix.
              //
              // NOTE: previous builds (1.1.0–1.1.2) let FFmpeg implicitly
              // auto-apply the displaymatrix when muxing MP4 → MPEGTS via
              // `-c copy`, which silently rotated pixels for users who didn't
              // ask for it. Some users want this auto-behavior, others
              // (particularly those running the camera right-side-up but
              // whose files have stale metadata) want explicit consent. With
              // `-noautorotate` the choice is now always the user's.
              ffmpegArgs = [
                '-y', '-nostdin', '-hide_banner', '-loglevel', 'error',
                '-noautorotate',
                '-progress', 'pipe:1',
                '-i', job.file,
                '-c', 'copy',
                '-map', '0:v:0',
                '-map', '0:a:0?',
                '-metadata:s:v:0', 'rotate=0',
                '-f', 'mpegts',
                job.tsFile
              ];
            }

            // Live progress tracking for THIS file. Re-initialized per file so each
            // conversion has its own progress accumulator.
            let progressInFlightBytes = 0;  // estimated bytes of current file done so far
            let progressEmitLast = 0;       // ms timestamp of last progress emit (throttle)

            const convertError = await new Promise((resolve) => {
              const proc = spawn(resolveTool('ffmpeg'), ffmpegArgs, { windowsHide: true });
              let stderr = '';
              let stdoutBuf = '';
              proc.stderr.on('data', (d) => { stderr += d.toString(); });
              // Parse ffmpeg's -progress pipe:1 output. Format: blocks of key=value
              // lines terminated by a line containing just `progress=continue` (or
              // `progress=end` at the end). We split on `progress=` markers and
              // parse the block before each marker.
              proc.stdout.on('data', (d) => {
                stdoutBuf += d.toString();
                let searchFrom = 0;
                while (true) {
                  const idx = stdoutBuf.indexOf('progress=', searchFrom);
                  if (idx < 0) break;
                  const nlIdx = stdoutBuf.indexOf('\n', idx);
                  if (nlIdx < 0) break; // wait for more data
                  const block = stdoutBuf.slice(searchFrom, idx);
                  stdoutBuf = stdoutBuf.slice(nlIdx + 1);
                  searchFrom = 0;

                  // Prefer out_time_us (input time) over total_size (output bytes).
                  // For ETA + cumulative bytes we need a value in INPUT bytes (the
                  // unit used for `phase1TotalBytes`). Output bytes from `total_size`
                  // are smaller for re-encode (rotation) mode — using them caused
                  // ETA to jump to negative values when the worker finished and we
                  // subtracted `job.fileSize` (input) from a counter tracking
                  // output bytes. out_time_us is monotonic in input time regardless
                  // of codec, so it's always safe.
                  const timeM = block.match(/out_time_us=(\d+)/);
                  if (timeM && fileDurationSec > 0) {
                    const outTimeSec = parseInt(timeM[1], 10) / 1_000_000;
                    progressInFlightBytes = Math.round(
                      Math.min(1, outTimeSec / fileDurationSec) * job.fileSize
                    );
                  } else {
                    continue; // no usable metric yet
                  }

                  // Throttle to ~5 emits/sec to avoid flooding IPC with hundreds of
                  // events per second per worker (which would slow the renderer).
                  const now = Date.now();
                  if (now - progressEmitLast < 200) continue;
                  progressEmitLast = now;

                  // Delta-update this worker's contribution to the aggregate
                  // in-flight counter. The OLD pattern was
                  //   phase1InFlightBytes = phase1InFlightBytes - job.fileSize + p
                  // which assumed this worker's previous contribution was
                  // job.fileSize — but other workers' emits in between may
                  // have already replaced it, causing double-subtract. Per-
                  // worker Map tracks each worker's TRUE contribution and we
                  // apply only the delta here. Counter stays accurate under
                  // any number of parallel workers.
                  const prevContribution = workerContributions.get(workerId) || 0;
                  const delta = progressInFlightBytes - prevContribution;
                  workerContributions.set(workerId, progressInFlightBytes);
                  phase1InFlightBytes += delta;

                  // ETA: use cumulative throughput since phase1StartMs (shared by
                  // all workers) — this is monotonically converging so it doesn't
                  // jump. Fall back to the previous cachedEtaMs during the warmup
                  // window (first ~2s of phase 1) so we don't show a garbage ETA
                  // based on near-zero throughput.
                  if (phase1FirstEmitAt === 0) phase1FirstEmitAt = now;
                  const phaseElapsed = now - phase1StartMs;
                  const cumulativeBytes = phase1DoneBytes + phase1InFlightBytes;
                  const etaMs = computePhase1TotalEtaMs(cumulativeBytes, phaseElapsed);
                  cachedEtaMs = etaMs;
                  const elapsed = now - t0;
                  const mbPerSec = elapsed > 0
                    ? (progressInFlightBytes / 1024 / 1024) / (elapsed / 1000)
                    : 0;

                  send({
                    phase: 'convert',
                    stage: 'progress',
                    tsIndex: myIdx + 1,
                    tsTotal: files.length,
                    file: path.basename(job.file),
                    fileSize: job.fileSize,
                    currentFileDone: progressInFlightBytes,
                    lastMs: elapsed,
                    etaMs,
                    mbPerSec: +mbPerSec.toFixed(1),
                    workerId,
                    workerCount,
                    phase1DoneBytes: cumulativeBytes,
                    phase1TotalBytes,
                    phase2DoneBytes,
                    phase2TotalBytes,
                    overallTotalBytes,
                    overallDoneBytes: cumulativeBytes + phase2DoneBytes,
                    elapsedMs: Date.now() - phase1StartMs,
                    message: needsPixelRotate
                      ? `Rotating + encoding ${path.basename(job.file)} (${(progressInFlightBytes / 1024 / 1024).toFixed(0)} / ${(job.fileSize / 1024 / 1024).toFixed(0)} MB, ${mbPerSec.toFixed(1)} MB/s)`
                      : `Converting ${path.basename(job.file)} (${(progressInFlightBytes / 1024 / 1024).toFixed(0)} / ${(job.fileSize / 1024 / 1024).toFixed(0)} MB, ${mbPerSec.toFixed(1)} MB/s)`
                  });
                }
              });
              proc.on('close', (code) => {
                if (activeMerger && activeMerger.procs) activeMerger.procs.delete(proc);
                if (code === 0) resolve(null);
                else resolve(new Error(`FFmpeg TS exit ${code}: ${stderr.slice(-300)}`));
              });
              proc.on('error', (err) => {
                if (activeMerger && activeMerger.procs) activeMerger.procs.delete(proc);
                resolve(err);
              });
              // Track all active worker procs for cancellation.
              if (activeMerger && activeMerger.procs) activeMerger.procs.add(proc);
              activeMerger.proc = proc;
            }).catch((err) => err);

            if (convertError) {
              const reason = convertError.message.includes('moov atom')
                ? 'truncated/corrupt (no moov atom)'
                : convertError.message;
              skippedInputs.push({ file: path.basename(job.file), reason });
              // Drop this slot from the concat list so phase 2 ignores it.
              const slotIdx = tsFiles.indexOf(job.tsFile);
              if (slotIdx >= 0) tsFiles.splice(slotIdx, 1);
              try { fs.unlinkSync(job.tsFile); } catch (e) {}
              // Remove this worker's contribution entirely (skipped path).
              // Use the Map's last-known contribution (not job.fileSize) —
              // a skipped job may have partially converted, in which case
              // job.fileSize would over-subtract.
              const skippedContribution = workerContributions.get(workerId) || 0;
              phase1InFlightBytes -= skippedContribution;
              workerContributions.delete(workerId);
              phase1DoneBytes += job.fileSize;
              skippedFilesBytes += job.fileSize;
              send({
                phase: 'convert',
                stage: 'skipped',
                tsIndex: myIdx + 1,
                tsTotal: files.length,
                file: path.basename(job.file),
                fileSize: job.fileSize,
                workerId,
                workerCount,
                phase1DoneBytes,
                phase1TotalBytes,
                phase2DoneBytes,
                phase2TotalBytes,
                overallTotalBytes,
                overallDoneBytes: phase1DoneBytes + phase2DoneBytes,
                message: `Skipped ${path.basename(job.file)}: ${reason}`
              });
              continue;
            }

            const dt = Date.now() - t0;
            tsTimings.push(dt);
            tsFilesDone = (tsFilesDone || 0) + 1;
            // Remove this worker's contribution entirely (success path). We
            // subtract the worker's LAST KNOWN contribution (from the Map) —
            // subtracting job.fileSize here would over-subtract whenever
            // other workers had emitted in between and changed the worker's
            // contribution slot.
            const finalContribution = workerContributions.get(workerId) || 0;
            phase1InFlightBytes -= finalContribution;
            workerContributions.delete(workerId);
            phase1DoneBytes += job.fileSize;

            // Bytes-throughput ETA: use cumulative (done + still in-flight) bytes /
            // time-since-phase1-start. Same math as the mid-file 'progress' emit
            // so the ETA doesn't jump at file boundaries. The aggregate reflects
            // both workers' throughput.
            const elapsed = Date.now() - phase1StartMs;
            const cumulativeBytes = phase1DoneBytes + phase1InFlightBytes;
            const remaining = computePhase1TotalEtaMs(cumulativeBytes, elapsed);
            cachedEtaMs = remaining;
            const mbPerSec = dt > 0 ? (job.fileSize / 1024 / 1024) / (dt / 1000) : 0;
            const avgMs = tsTimings.reduce((a, b) => a + b, 0) / tsTimings.length;
            send({
              phase: 'convert',
              stage: 'done',
              tsIndex: myIdx + 1,
              tsTotal: files.length,
              file: path.basename(job.file),
              fileSize: job.fileSize,
              lastMs: dt,
              avgMs: tsAvgMs,
              etaMs: remaining,
              mbPerSec: +mbPerSec.toFixed(1),
              workerId,
              workerCount,
              phase1DoneBytes,
              phase1TotalBytes,
              phase2DoneBytes,
              phase2TotalBytes,
              overallTotalBytes,
              overallDoneBytes: phase1DoneBytes + phase2DoneBytes,
              elapsedMs: Date.now() - phase1StartMs,
              message: `Converted ${path.basename(job.file)} (${mbPerSec.toFixed(1)} MB/s, ${activeWorkers}/${workerCount} workers active, ETA ${Math.ceil(remaining / 1000)}s)`
            });
          } finally {
            activeWorkers--;
          }
        }
      };

      // Launch worker pool. Workers race through phase1Jobs; on cancel, the loop
      // returns early via cancelFlag and remaining ffmpeg processes get killed via
      // activeMerger.proc (last-started) on cancellation cleanup.
      await Promise.all(
        Array.from({ length: workerCount }, (_, w) => runOneJob(w))
      );

      if (cancelledRef.value) throw new Error('Cancelled');
    }
    phase1Ms = Date.now() - phase1StartMs;

    if (tsFiles.length === 0) {
      const list = skippedInputs.map((s) => `• ${s.file} (${s.reason})`).join('\n');
      throw new Error(
        `All ${files.length} input file(s) failed MP4 → TS conversion:\n${list}`
      );
    }

    // ===== Write filelist (paths quoted to handle spaces) =====
    const listContent = tsFiles
      .map((t) => `file '${t.replace(/\\/g, '/')}'`)
      .join('\n') + '\n';
    fs.writeFileSync(fileListPath, listContent, 'utf8');

    // ===== Phase 2: Concat TS -> MP4 (or split into segments if oversized) =====
    // Phase 1 is now done; roll remaining bytes into phase 2 denominator.
    phase1DoneBytes = phase1TotalBytes;
    phase2DoneBytes = 0;
    send({
      phase: 'concat',
      stage: 'starting',
      tsTotal: tsFiles.length,
      needsSplit,
      segmentCount,
      totalSeconds: totalInputSeconds,
      phase1DoneBytes,
      phase1TotalBytes,
      phase2DoneBytes,
      phase2TotalBytes,
      overallTotalBytes,
      overallDoneBytes: phase1DoneBytes + phase2DoneBytes,
      message: needsSplit
        ? `Concatenating ${tsFiles.length} TS segments -> ${segmentCount} parts (<= ${(maxSegmentBytes / 1024 / 1024 / 1024).toFixed(0)} GB or <= ${Math.floor(maxSegmentSeconds / 3600)} h each)...`
        : `Concatenating ${tsFiles.length} TS segments...`
    });

    concatStartMs = Date.now();
    currentPhase = 'concat';
    cachedEtaMs = null;
    totalConcatSeconds = Math.floor(totalInputSeconds);
    const ffmpegArgs = needsSplit
      ? [
          '-y', '-nostdin', '-hide_banner', '-loglevel', 'info',
          '-f', 'concat', '-safe', '0',
          '-display_rotation:v:0', outputRotateDegrees,
          '-i', fileListPath,
          '-c', 'copy',
          '-fflags', '+genpts',
          '-f', 'segment',
          '-segment_time', String(segmentTime),
          '-reset_timestamps', '1',
          segmentPattern
        ]
      : [
          '-y', '-nostdin', '-hide_banner', '-loglevel', 'info',
          '-f', 'concat', '-safe', '0',
          '-display_rotation:v:0', outputRotateDegrees,
          '-i', fileListPath,
          '-c', 'copy',
          '-fflags', '+genpts',
          finalPath
        ];
    // ===== Run FFmpeg concat with one auto-retry on crash =====
    // Some Windows file systems / antivirus real-time scanners intermittently
    // crash FFmpeg when writing a large MP4 (e.g. exit 0xFFFFFFFF mid-write
    // at ~200 GB). The retry almost always succeeds because the second attempt
    // writes fresh file handles. Disk-space error (ENOSPC) is NOT retried —
    // that would just waste time.
    const runConcatOnce = () => new Promise((resolve, reject) => {
      const proc = spawn(resolveTool('ffmpeg'), ffmpegArgs, { windowsHide: true });
      let stderr = '';
      proc.stderr.on('data', (d) => {
        const s = d.toString();
        stderr += s;
        // Try to extract total duration from input first
        const durMatch = s.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2})/);
        if (durMatch && totalConcatSeconds === 0) {
          totalConcatSeconds =
            parseInt(durMatch[1]) * 3600 +
            parseInt(durMatch[2]) * 60 +
            parseInt(durMatch[3]);
        }
        // Capture ffmpeg parser details
        const speedMatch = s.match(/speed=\s*([\d.]+)x/);
        if (speedMatch) currentSpeedStr = speedMatch[1] + 'x';
        const brMatch = s.match(/bitrate=\s*([\d.]+\s*\w+\/s)/);
        if (brMatch) currentBitrateStr = brMatch[1];
        const fpsMatch = s.match(/fps=\s*(\d+)/);
        if (fpsMatch) currentFpsStr = fpsMatch[1] + ' fps';

        const timeMatch = s.match(/time=(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?/);
        if (timeMatch) {
          const cur = parseInt(timeMatch[1]) * 3600 + parseInt(timeMatch[2]) * 60 + parseInt(timeMatch[3]);
          const elapsed = Date.now() - concatStartMs;

          // ETA computation: prefer duration-based when we know total duration,
          // otherwise fall back to a rough outputBytes-based estimate.
          // Output is ~93% of input; rate is reproducible across inputs since -c copy.
          let etaMs = null;
          if (totalConcatSeconds > 0 && cur > 0) {
            etaMs = Math.round(elapsed / cur * (totalConcatSeconds - cur));
          } else if (totalConcatSeconds > 0) {
            // cur == 0: at the very start; show the wall-clock estimate of full duration
            // (use avg concat rate from prior runs if known, otherwise null)
            etaMs = null;
          } else {
            // No duration parsed yet — estimate from output bytes rate
            if (currentOutputBytes > 0 && elapsed > 0 && estimatedFinalBytes > 0) {
              const bytesPerMs = currentOutputBytes / elapsed;
              const remainingBytes = Math.max(0, estimatedFinalBytes - currentOutputBytes);
              etaMs = Math.round(remainingBytes / bytesPerMs);
            }
          }
          // Sanitize: clamp negatives, cap at 24h (display-friendly)
          if (etaMs != null) {
            if (etaMs < 0) etaMs = 0;
            if (etaMs > 24 * 3600 * 1000) etaMs = 24 * 3600 * 1000;
          }

          const mbPerSec = elapsed > 0 ? (currentOutputBytes / 1024 / 1024) / (elapsed / 1000) : 0;
          cachedEtaMs = etaMs;
          phase2DoneBytes = currentOutputBytes; // tracks phase 2 progress in bytes
          send({
            phase: 'concat',
            stage: 'progress',
            currentSeconds: cur,
            totalSeconds: totalConcatSeconds,
            elapsedMs: elapsed,
            etaMs,
            mbPerSec: +mbPerSec.toFixed(1),
            ffmpegSpeed: currentSpeedStr,
            ffmpegBitrate: currentBitrateStr,
            ffmpegFps: currentFpsStr,
            outputBytes: currentOutputBytes,
            phase1DoneBytes,
            phase1TotalBytes,
            phase2DoneBytes,
            phase2TotalBytes,
            overallTotalBytes,
            overallDoneBytes: phase1DoneBytes + phase2DoneBytes,
            message: totalConcatSeconds > 0
              ? `Concatenating: ${formatHMS(cur)} / ${formatHMS(totalConcatSeconds)}`
              : `Concatenating... ${(currentOutputBytes / 1024 / 1024).toFixed(0)} MB written`
          });
        }
      });
      proc.on('close', (code) => {
        if (activeMerger && activeMerger.procs) activeMerger.procs.delete(proc);
        concatElapsedMs = Date.now() - concatStartMs;
        if (code === 0) resolve();
        else reject(Object.assign(new Error(`FFmpeg concat exit ${code}: ${stderr.slice(-500)}`), { _code: code, _stderrTail: stderr.slice(-2000) }));
      });
      proc.on('error', (err) => {
        if (activeMerger && activeMerger.procs) activeMerger.procs.delete(proc);
        reject(err);
      });
      if (activeMerger && activeMerger.procs) activeMerger.procs.add(proc);
      activeMerger.proc = proc;
    });

    let concatAttempts = 0;
    while (true) {
      concatAttempts += 1;
      // Reset progress-related state and clean partial outputs from attempt 1 before retry
      if (concatAttempts > 1) {
        concatStartMs = Date.now();
        currentOutputBytes = 0;
        phase2DoneBytes = 0;
        cachedEtaMs = null;
        currentSpeedStr = '';
        currentBitrateStr = '';
        currentFpsStr = '';
        try { fs.unlinkSync(finalPathSingle); } catch (e) {}
        if (needsSplit) {
          try {
            const dir = path.dirname(segmentPattern);
            const re = segmentPatternToRegex(segmentPattern);
            for (const f of fs.readdirSync(dir)) {
              if (re.test(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} }
            }
          } catch (e) {}
        }
        send({
          phase: 'concat',
          stage: 'retry',
          message: `Concat attempt ${concatAttempts} (previous exit code indicated transient crash; retrying once)…`
        });
      }
      try {
        await runConcatOnce();
        break; // success
      } catch (err) {
        const isLast = concatAttempts >= 2;
        // Detect obvious "out of disk" errors so we don't waste time retrying
        const tail = (err._stderrTail || err.message || '').toLowerCase();
        const looksLikeDiskFull =
          tail.includes('no space left') ||
          tail.includes('enospc') ||
          tail.includes('disk full');
        if (looksLikeDiskFull || isLast) {
          throw err;
        }
        // Otherwise: treat as transient (antivirus scan / NTFS hiccup) and retry once.
        send({
          phase: 'concat',
          stage: 'retry',
          message: `Concat crashed (exit ${err._code ?? '?'}); retrying once in 2 s…`
        });
        await new Promise((r) => setTimeout(r, 2000));
      }
    }

    // ===== Cleanup TS =====
    if (cleanupTs) {
      for (const t of tsFiles) {
        try { fs.unlinkSync(t); } catch (e) {}
      }
      try { fs.unlinkSync(fileListPath); } catch (e) {}
    }
    } // end if (!usedDirectConcat)

    // ===== Collect final output(s) =====
    let finalOutputs = [];     // [{ path, size }]
    let totalFinalBytes = 0;
    if (needsSplit) {
      // Glob pattern: enumerate part000.mp4, part001.mp4, ... in order
      const dir = path.dirname(segmentPattern);
      const basePattern = path.basename(segmentPattern);
      // %03d in pattern => \d{3} in regex
      const escaped = basePattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%03d/g, '\\d{3}');
      const re = new RegExp('^' + escaped + '$');
      try {
        const allFiles = fs.readdirSync(dir);
        const matches = allFiles
          .filter(f => re.test(f))
          .sort();
        for (const f of matches) {
          const p = path.join(dir, f);
          try {
            const st = fs.statSync(p);
            finalOutputs.push({ path: p, size: st.size });
            totalFinalBytes += st.size;
          } catch (e) {}
        }
      } catch (e) {}
    } else {
      try {
        const st = fs.statSync(finalPathSingle);
        finalOutputs.push({ path: finalPathSingle, size: st.size });
        totalFinalBytes = st.size;
      } catch (e) {}
    }

    stopStatsTimer();
    phase2DoneBytes = totalFinalBytes;          // phase 2 finished
    const finalOverallTotal = usedDirectConcat ? totalFinalBytes : (phase1TotalBytes + totalFinalBytes);
    const finalOverallDone = finalOverallTotal;
    if (!usedDirectConcat) phase1DoneBytes = phase1TotalBytes;
    send({
      phase: 'done',
      success: true,
      directConcat: usedDirectConcat,
      outputPath: needsSplit ? null : finalPathSingle,
      outputPaths: finalOutputs,
      size: totalFinalBytes,
      segmentCount: finalOutputs.length,
      split: needsSplit,
      phase1Ms,
      phase2Ms: concatElapsedMs,
      phase1DoneBytes,
      phase1TotalBytes: usedDirectConcat ? 0 : phase1TotalBytes,
      phase2DoneBytes,
      phase2TotalBytes: totalFinalBytes,
      overallTotalBytes: finalOverallTotal,
      overallDoneBytes: finalOverallDone,
      avgSpeedMBps: +(totalFinalBytes / 1024 / 1024 / ((phase1Ms + concatElapsedMs) / 1000)).toFixed(1),
      skippedInputs: skippedInputs.slice(),     // [{file, reason}] of corrupt inputs skipped
      skippedCount: skippedInputs.length,
      message: needsSplit
        ? (skippedInputs.length
            ? `Merge complete: ${finalOutputs.length} parts (${(totalFinalBytes / 1024 / 1024 / 1024).toFixed(2)} GB) — ${skippedInputs.length} input file(s) skipped (corrupt/truncated)`
            : `Merge complete: ${finalOutputs.length} parts, total ${(totalFinalBytes / 1024 / 1024 / 1024).toFixed(2)} GB`)
        : (skippedInputs.length
            ? `Merge complete (${(totalFinalBytes / 1024 / 1024 / 1024).toFixed(2)} GB) — ${skippedInputs.length} input file(s) skipped (corrupt/truncated)`
            : 'Merge complete')
    });

    return {
      success: true,
      outputPath: needsSplit ? null : finalPathSingle,
      outputPaths: finalOutputs,
      size: totalFinalBytes,
      split: needsSplit,
      segmentCount: finalOutputs.length,
      skippedCount: skippedInputs.length,
      skippedInputs: skippedInputs.slice()
    };
  } catch (err) {
    stopStatsTimer();
    // Cleanup partial output if cancelled/failed
    if (cancelledRef.value) {
      // Try to delete the primary finalPath (covers both single and segment-pattern path)
      try { fs.unlinkSync(finalPath); } catch (e) {}
      // If split, also try to glob-delete any partial segments that were created
      if (needsSplit) {
        try {
          const dir = path.dirname(segmentPattern);
          const re = segmentPatternToRegex(segmentPattern);
          for (const f of fs.readdirSync(dir)) {
            if (re.test(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} }
          }
        } catch (e) {}
      }
      for (const t of tsFiles) { try { fs.unlinkSync(t); } catch (e) {} }
      try { fs.unlinkSync(fileListPath); } catch (e) {}
      send({ phase: 'cancelled', message: 'Cancelled by user' });
      return { success: false, cancelled: true, error: 'Cancelled by user' };
    }
    // Error path (non-cancellation, e.g. ffmpeg crash on phase 2): also clean up
    // partial output so user can rerun from scratch without disk-space surprises.
    // We KEEP the TS files so phase 1 doesn't have to re-run on the next attempt
    // (a future enhancement could add a "skip phase 1" resume mode that detects
    // these leftover TS files via the filelist + their expected sizes).
    try { fs.unlinkSync(finalPath); } catch (e) {}
    if (needsSplit) {
      try {
        const dir = path.dirname(segmentPattern);
        const re = segmentPatternToRegex(segmentPattern);
        for (const f of fs.readdirSync(dir)) {
          if (re.test(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} }
        }
      } catch (e) {}
    }
    send({ phase: 'error', error: err.message });
    return { success: false, error: err.message };
  } finally {
    stopStatsTimer();
    activeMerger = null;
  }
});

// =============================================================================
//  dashcam:split — split N large videos (no merge) into <=maxSegmentBytes /
//  <=maxSegmentSeconds parts using `ffmpeg -c copy -f segment`. Stream-rewrite
//  so an 800 GB file can be split into 4 × 200 GB parts without ever making
//  intermediate copies.
// =============================================================================
ipcMain.handle('dashcam:split', async (event, options) => {
  const {
    files,
    outputDir,
    outputName = 'splitted',
    maxSegmentBytes  = DEFAULT_MAX_SEGMENT_BYTES,   // 128 GB
    maxSegmentSeconds = DEFAULT_MAX_SEGMENT_SECONDS // 12 h
  } = options || {};

  if (!Array.isArray(files) || files.length === 0) {
    return { success: false, error: 'No files to split' };
  }
  if (!outputDir) {
    return { success: false, error: 'Output folder is required' };
  }
  if (activeMerger || activeSplitter) {
    return { success: false, error: 'Another split/merge is already running' };
  }

  try {
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

    const cancelledRef = { value: false };
    activeSplitter = { cancelled: cancelledRef };

    const send = (payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('dashcam:progress', payload);
      }
    };

    const allOutputs = [];   // every produced part across all files
    const skippedInputs = [];
    const fileStartMs = Date.now();
    const perFileTimings = []; // ms spent on each file split
    let processedFiles = 0;

    // Pre-compute total bytes across all input files for bytes-based ETA.
    // This is far more accurate than per-file averaging because processing time
    // scales almost linearly with bytes (ffmpeg -c copy is I/O bound), and it
    // avoids the cold-start bias where a single big first file skews the average.
    let totalBytes = 0;
    const fileSizes = new Array(files.length);
    for (let i = 0; i < files.length; i++) {
      try {
        const st = fs.statSync(files[i]);
        fileSizes[i] = st.size;
        totalBytes += st.size;
      } catch (e) {
        fileSizes[i] = 0;
      }
    }
    let processedBytes = 0; // bytes fully written so far (across completed files)
    // fileStartMs already tracks the job start time (set above)

    for (let i = 0; i < files.length; i++) {
      if (cancelledRef.value) throw new Error('Cancelled');

      const file = files[i];
      const fileSize = (() => { try { return fs.statSync(file).size; } catch (e) { return 0; } })();
      const ext = path.extname(file) || '.mp4';
      const base = path.basename(file, ext);
      // Per-file pattern: <outputName>_<originalBase>_part%03d<ext> for multi-file
      // so multiple files never overwrite each other; single file uses outputName verbatim.
      const fileBase = outputName
        ? (files.length === 1 ? outputName : `${outputName}_${base}`)
        : base;
      const pattern = path.join(outputDir, `${fileBase}_part%03d${ext}`);

      send({
        phase: 'split',
        stage: 'probing',
        fileIndex: i + 1,
        fileTotal: files.length,
        file: path.basename(file),
        fileSize,
        message: `Probing ${path.basename(file)} for duration...`,
        elapsedMs: Date.now() - fileStartMs
      });

      const probe = await ffprobeJson(file);
      const durationSec = probe?.format?.duration ? parseFloat(probe.format.duration) : 0;
      const probeError = !probe || !durationSec || isNaN(durationSec);

      if (probeError) {
        skippedInputs.push({
          file: path.basename(file),
          reason: 'unreadable / no duration (ffprobe failed)'
        });
        // Count skipped file toward processed bytes for ETA accuracy
        processedBytes += fileSize;
        processedFiles++;
        send({
          phase: 'split',
          stage: 'skipped',
          fileIndex: i + 1,
          fileTotal: files.length,
          file: path.basename(file),
          fileSize,
          message: `Skipped ${path.basename(file)} (no duration)`
        });
        continue;
      }

      // Compute segmentTime honouring BOTH byte and duration limits.
      // bytesLimit = ceil(size / maxSegmentBytes); timeLimit = ceil(dur / maxSec)
      // segmentTime = totalDuration / segmentCount (no safety margin: see dashcam:merge)
      const bytesLimit  = Math.ceil(fileSize / maxSegmentBytes);
      const timeLimit   = Math.ceil(durationSec / maxSegmentSeconds);
      const segmentCount = Math.max(1, bytesLimit, timeLimit);
      const segmentTime = Math.max(1, Math.floor(durationSec / segmentCount));

      // Estimate total wall time for ETA: ~duration / 1.2 (split is faster than concat)
      const estPartMs = Math.ceil(durationSec * 1000 / Math.max(1, segmentCount) / 1.2);
      perFileTimings.push(estPartMs);

      send({
        phase: 'split',
        stage: 'starting',
        fileIndex: i + 1,
        fileTotal: files.length,
        file: path.basename(file),
        fileSize,
        durationSec,
        segmentCount,
        segmentTime,
        pattern,
        message: `Splitting ${path.basename(file)} into ${segmentCount} parts (<= ${(maxSegmentBytes / 1024 / 1024 / 1024).toFixed(0)} GB or <= ${Math.floor(maxSegmentSeconds / 3600)} h each)...`,
        elapsedMs: Date.now() - fileStartMs
      });

      const partStartMs = Date.now();
      const partOutputs = [];

      let splitError = null;
      await new Promise((resolve, reject) => {
        const proc = spawn(resolveTool('ffmpeg'), [
          '-y', '-nostdin', '-hide_banner', '-loglevel', 'info',
          '-i', file,
          '-c', 'copy',
          '-map', '0',
          '-f', 'segment',
          '-segment_time', String(segmentTime),
          '-reset_timestamps', '1',
          pattern
        ], { windowsHide: true });
        let stderr = '';
        let lastReportedSec = 0;
        proc.stderr.on('data', (d) => {
          const s = d.toString();
          stderr += s;
          // ffmpeg progress format: time=00:12:34.56  bitrate=...
          const tMatch = s.match(/time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
          if (tMatch) {
            const h = parseInt(tMatch[1], 10);
            const m = parseInt(tMatch[2], 10);
            const sec = parseFloat(tMatch[3]);
            const processedSec = h * 3600 + m * 60 + sec;
            lastReportedSec = processedSec;
            const pct = durationSec > 0 ? Math.min(100, processedSec / durationSec * 100) : 0;
      // Unified Total Job ETA across all files (not just current file) so ETA
      // never jumps between per-file progress and multi-file completion.
      const elapsedMs = Date.now() - partStartMs;
      const jobElapsedMs = Date.now() - fileStartMs;
      const speedup = elapsedMs > 1000 && processedSec > 0
        ? processedSec / (elapsedMs / 1000)
        : 1.2;
      const currentFileDoneBytes = (durationSec > 0 && fileSize > 0)
        ? fileSize * Math.min(1, processedSec / durationSec)
        : 0;
      const jobDoneBytes = processedBytes + currentFileDoneBytes;
      let etaMs;
      if (jobDoneBytes > 0 && jobElapsedMs > 1000 && totalBytes > 0) {
        const bytesPerMs = jobDoneBytes / jobElapsedMs;
        etaMs = Math.round(Math.max(0, totalBytes - jobDoneBytes) / bytesPerMs);
      } else {
        etaMs = Math.round(Math.max(0, (durationSec - processedSec) * 1000 / speedup));
      }
      send({
        phase: 'split',
        stage: 'progress',
        fileIndex: i + 1,
        fileTotal: files.length,
        file: path.basename(file),
        fileSize,
        processedBytes,
        totalBytes,
        processedSec,
        totalSec: durationSec,
        pct: +pct.toFixed(1),
        etaMs,
        speedup: +speedup.toFixed(2),
        elapsedMs: jobElapsedMs,
        message: `Splitting ${path.basename(file)} (${pct.toFixed(0)}%, ETA ${Math.ceil(etaMs / 1000)}s)`
      });
          }
        });
        proc.on('close', (code) => {
          if (code === 0) resolve();
          else {
            // Detect moov-atom style failure: skip with reason
            if (stderr.includes('moov atom')) {
              resolve(); // mark as handled below
              splitError = new Error('moov atom not found (corrupt/truncated input)');
            } else {
              reject(new Error(`FFmpeg split exit ${code}: ${stderr.slice(-400)}`));
            }
          }
        });
        proc.on('error', reject);
        activeSplitter.proc = proc;
      }).catch((err) => {
        splitError = err;
      });

      if (splitError) {
        const reason = splitError.message.includes('moov atom')
          ? 'truncated/corrupt (no moov atom)'
          : splitError.message;
        skippedInputs.push({ file: path.basename(file), reason });
        // Roll back any partial segments that did get written
        const segDir = path.dirname(pattern);
        const segRe = segmentPatternToRegex(pattern);
        try {
          for (const f of fs.readdirSync(segDir)) {
            if (segRe.test(f)) {
              try { fs.unlinkSync(path.join(segDir, f)); } catch (e) {}
            }
          }
        } catch (e) {}
        // Treat skipped file as "consumed" for ETA accounting (we won't revisit it)
        processedBytes += fileSize;
        processedFiles++;
        perFileTimings.push(Date.now() - partStartMs);
        send({
          phase: 'split',
          stage: 'skipped',
          fileIndex: i + 1,
          fileTotal: files.length,
          file: path.basename(file),
          message: `Skipped ${path.basename(file)}: ${reason}`
        });
        continue;
      }

      // Gather the produced segment files
      try {
        const segDir = path.dirname(pattern);
        const segRe = segmentPatternToRegex(pattern);
        for (const f of fs.readdirSync(segDir)) {
          if (segRe.test(f)) {
            const p = path.join(segDir, f);
            try {
              const st = fs.statSync(p);
              // Sort numerically by segment number suffix (extract trailing digits)
              const numMatch = f.match(/_part(\d+)\.[^.]+$/);
              const segNum = numMatch ? parseInt(numMatch[1], 10) : 0;
              partOutputs.push({ path: p, size: st.size, segmentIndex: segNum });
            } catch (e) {}
          }
        }
      } catch (e) {}
      partOutputs.sort((a, b) => a.segmentIndex - b.segmentIndex);
      allOutputs.push(...partOutputs);

      processedFiles++;
      const dt = Date.now() - partStartMs;
      // Replace estimate with actual measured time for this file -> better ETA
      perFileTimings[perFileTimings.length - 1] = dt;

      // Job-wide ETA: bytes throughput is far more accurate than per-file averaging
      // because it accounts for varying file sizes (big files take longer, small ones
      // take less). Falls back to per-file average only if stat() failed earlier.
      processedBytes += fileSize;
      const jobElapsedMs = Date.now() - fileStartMs;
      let remainingMs;
      if (processedBytes > 0 && jobElapsedMs > 500 && totalBytes > 0) {
        const bytesPerMs = processedBytes / jobElapsedMs;
        const remainingBytes = Math.max(0, totalBytes - processedBytes);
        remainingMs = remainingBytes / bytesPerMs;
      } else {
        // Fallback: simple average of per-file timings (only used if stat() failed)
        const avgMs = perFileTimings.reduce((a, b) => a + b, 0) / perFileTimings.length;
        remainingMs = avgMs * (files.length - processedFiles);
      }

      send({
        phase: 'split',
        stage: 'fileDone',
        fileIndex: i + 1,
        fileTotal: files.length,
        file: path.basename(file),
        partCount: partOutputs.length,
        lastMs: dt,
        etaMs: remainingMs,
        processedBytes,
        totalBytes,
        elapsedMs: Date.now() - fileStartMs,
        message: `Done ${path.basename(file)} -> ${partOutputs.length} part${partOutputs.length === 1 ? '' : 's'} (next ETA ${Math.ceil(remainingMs / 1000)}s)`
      });
    }

    if (cancelledRef.value) throw new Error('Cancelled');

    if (allOutputs.length === 0) {
      const list = skippedInputs.map((s) => `\u2022 ${s.file} (${s.reason})`).join('\n');
      throw new Error(
        `All ${files.length} input file(s) failed:\n${list}`
      );
    }

    send({
      phase: 'split',
      stage: 'done',
      outputPaths: allOutputs,
      totalParts: allOutputs.length,
      totalSize: allOutputs.reduce((a, b) => a + b.size, 0),
      processedFiles,
      skippedCount: skippedInputs.length,
      skippedInputs: skippedInputs.slice(),
      elapsedMs: Date.now() - fileStartMs,
      message: skippedInputs.length
        ? `Split complete: ${allOutputs.length} parts (${skippedInputs.length} input(s) skipped)`
        : `Split complete: ${allOutputs.length} parts`
    });

    return {
      success: true,
      outputPaths: allOutputs,
      totalParts: allOutputs.length,
      skippedCount: skippedInputs.length,
      skippedInputs: skippedInputs.slice(),
      processedFiles
    };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    if (cancelledRef.value) {
      send({ phase: 'cancelled', message: 'Cancelled by user' });
      return { success: false, cancelled: true, error: 'Cancelled by user' };
    }
    send({ phase: 'error', error: message });
    return { success: false, error: message };
  } finally {
    activeSplitter = null;
  }
});

ipcMain.handle('dashcam:cancel', async () => {
  if (activeSplitter && activeSplitter.proc) {
    activeSplitter.cancelled.value = true;
    try { activeSplitter.proc.kill('SIGTERM'); } catch (e) {}
    try { activeSplitter.proc.kill(); } catch (e) {}
    return { success: true, target: 'splitter' };
  }
  if (!activeMerger) return { success: false, error: 'No active split/merge' };
  activeMerger.cancelled.value = true;
  const procsToKill = new Set();
  if (activeMerger.procs) {
    for (const p of activeMerger.procs) procsToKill.add(p);
  }
  if (activeMerger.proc) procsToKill.add(activeMerger.proc);
  for (const p of procsToKill) {
    try { p.kill('SIGTERM'); } catch (e) {}
    // On Windows, SIGTERM doesn't really work; use kill()
    try { p.kill(); } catch (e) {}
  }
  return { success: true, target: 'merger', killed: procsToKill.size };
});

ipcMain.handle('dashcam:reveal', async (event, filePath) => {
  if (!filePath || !fs.existsSync(filePath)) return { success: false };
  const { shell } = require('electron');
  try {
    if (fs.statSync(filePath).isDirectory()) {
      await shell.openPath(filePath);
    } else {
      shell.showItemInFolder(filePath);
    }
  } catch (e) {
    shell.showItemInFolder(filePath);
  }
  return { success: true };
});

ipcMain.handle('dashcam:get-encoder', async () => {
  return getEncoderStatus();
});

ipcMain.handle('dashcam:list-encoders', async () => {
  // If the background probe hasn't finished, run it now so the dropdown
  // can populate immediately instead of showing only "auto".
  if (!hwEncoderProbed) {
    try { await detectHwEncoder(); } catch (_) {}
  }
  return listEncoderChoices();
});

ipcMain.handle('dashcam:set-encoder', async (event, choice) => {
  // Accept: 'auto', 'cpu', or a specific encoder name from listEncoderChoices.
  if (choice === 'auto' || choice == null) {
    hwEncoderOverride = null;
  } else if (choice === 'cpu') {
    hwEncoderOverride = 'cpu';
  } else {
    const known = (hwEncoderProbedList || []).some(c => c.ok && c.name === choice);
    if (!known) return { ok: false, error: 'unknown or non-working encoder: ' + choice };
    hwEncoderOverride = choice;
  }
  // Persist
  const prefs = loadPrefs();
  prefs.encoderOverride = hwEncoderOverride;
  savePrefs(prefs);
  // Re-broadcast
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('encoder-status', getEncoderStatus());
  }
  return { ok: true, override: hwEncoderOverride };
});
