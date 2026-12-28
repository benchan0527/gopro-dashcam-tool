const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const gpmfExtract = require('gpmf-extract');
const goproTelemetry = require('gopro-telemetry');
const NodeGeocoder = require('node-geocoder');

const INPUT_DIR = path.join(__dirname, 'input');
const OUTPUT_DIR = path.join(__dirname, 'output');
const MAX_BUFFER_READ_BYTES = 1.8 * 1024 * 1024 * 1024; // stay safely below Node's 2 GB Buffer limit

function resolveMediaTool(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const candidates = [];
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, exe));
  candidates.push(path.join(__dirname, 'resources', exe));
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  return exe;
}

function probeDurationSec(filePath) {
  return new Promise((resolve) => {
    const proc = spawn(resolveMediaTool('ffprobe'), [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath
    ], { windowsHide: true });
    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('close', () => {
      const dur = parseFloat(out.trim());
      resolve(Number.isFinite(dur) && dur > 0 ? dur : 30);
    });
    proc.on('error', () => resolve(30));
  });
}

// Extract only the tiny GPMF metadata track via ffmpeg (supports >2 GB MP4s without reading whole file into RAM).
function extractGpmfViaFfmpeg(filePath) {
  return new Promise((resolve, reject) => {
    const proc = spawn(resolveMediaTool('ffmpeg'), [
      '-nostdin', '-hide_banner', '-loglevel', 'error',
      '-i', filePath,
      '-map', '0:m:handler_name:GoPro MET',
      '-f', 'rawvideo',
      '-'
    ], { windowsHide: true });
    const chunks = [];
    let stderr = '';
    proc.stdout.on('data', (chunk) => chunks.push(chunk));
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('close', async (code) => {
      const rawData = Buffer.concat(chunks);
      if (code === 0 && rawData.length > 0) {
        const videoDuration = await probeDurationSec(filePath);
        resolve({ rawData, timing: { videoDuration } });
      } else {
        reject(new Error(`ffmpeg GPMF extract failed (code ${code}): ${stderr.trim() || 'no GoPro MET stream'}`));
      }
    });
    proc.on('error', reject);
  });
}

// Read GPMF payload once (uses gpmf-extract for <=1.8 GB, ffmpeg track extract for >1.8 GB).
async function extractRawGpmfOnce(filePath) {
  const stats = fs.statSync(filePath);
  if (stats.size > MAX_BUFFER_READ_BYTES) {
    console.log(`File >1.8 GB (${(stats.size / 1024 / 1024 / 1024).toFixed(2)} GB), extracting GPMF stream via ffmpeg...`);
    return extractGpmfViaFfmpeg(filePath);
  }
  const fileBuffer = fs.readFileSync(filePath);
  const rawData = await gpmfExtract(fileBuffer);
  if (!rawData || !rawData.rawData || rawData.rawData.length === 0) {
    throw new Error('No GPMF data found in file');
  }
  return rawData;
}

const geoCache = new Map();

async function reverseGeocode(lat, lon) {
  const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;
  
  if (geoCache.has(key)) {
    return geoCache.get(key);
  }
  
  console.log(`[Geocoding] Requesting: http://localhost:8080/reverse?format=json&lat=${lat}&lon=${lon}`);
  
  try {
    const url = `http://localhost:8080/reverse?format=json&lat=${lat}&lon=${lon}`;
    
    const result = await new Promise((resolve, reject) => {
      const req = http.get(url, { timeout: 15000 }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          console.log(`[Geocoding] Response status: ${res.statusCode}`);
          console.log(`[Geocoding] Response data: ${data.substring(0, 200)}`);
          
          if (res.statusCode >= 400) {
            reject(new Error(`HTTP ${res.statusCode}: ${data}`));
            return;
          }
          try {
            const json = JSON.parse(data);
            resolve(json);
          } catch(e) {
            reject(new Error(data || 'Invalid JSON response'));
          }
        });
      });
      
      req.on('error', (err) => {
        console.error(`[Geocoding] Request error: ${err.message}`);
        if (err.message.includes('ECONNREFUSED')) {
          reject(new Error('Nominatim server not running. Please start it first.'));
        } else if (err.message.includes('socket hang up')) {
          reject(new Error('Connection closed by server. Is Nominatim still initializing?'));
        } else {
          reject(err);
        }
      });
      
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Request timeout'));
      });
    });
    
    if (result && result.address) {
      const addr = result.address;
      const parts = [];
      
      if (addr.road) parts.push(addr.road);
      if (addr.suburb) parts.push(addr.suburb);
      if (addr.town) parts.push(addr.town);
      else if (addr.city) parts.push(addr.city);
      else if (addr.village) parts.push(addr.village);
      if (addr.country) parts.push(addr.country);
      
      const locationStr = parts.length > 0 ? parts.join(', ') : `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
      geoCache.set(key, locationStr);
      return locationStr;
    }
  } catch (err) {
    console.warn('Geocoding failed:', err.message);
  }
  
  const result = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  geoCache.set(key, result);
  return result;
}

function formatSRTTime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const ms = Math.floor((seconds % 1) * 1000);
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')},${ms.toString().padStart(3, '0')}`;
}

function formatTimeRange(startSeconds, duration = 1) {
  const endSeconds = startSeconds + duration;
  return `${formatSRTTime(startSeconds)} --> ${formatSRTTime(endSeconds)}`;
}

async function findPairedFiles(inputDir) {
  const files = fs.readdirSync(inputDir);
  const pairs = [];
  
  const gxFiles = files.filter(f => /^GX\d+\.MP4$/i.test(f));
  
  for (const gxFile of gxFiles) {
    const match = gxFile.match(/^GX(\d+)\.MP4$/i);
    if (match) {
      const number = match[1];
      const lrvFile = `GL${number}.LRV`;
      const mp4File = gxFile;
      
      const hasLRV = files.some(f => f.toUpperCase() === lrvFile.toUpperCase());
      const hasMP4 = files.some(f => f.toUpperCase() === mp4File.toUpperCase());
      
      if (hasMP4) {
        pairs.push({
          baseName: `GX${number}`,
          mp4: path.join(inputDir, mp4File),
          lrv: hasLRV ? path.join(inputDir, lrvFile) : null
        });
      }
    }
  }
  
  return pairs;
}

async function extractTelemetry(filePath, options = {}) {
  console.log(`Extracting telemetry from: ${path.basename(filePath)}`);
  const rawData = options.rawData || await extractRawGpmfOnce(filePath);
  console.log(`Raw data length: ${rawData.rawData.length} bytes`);
  
  const streams = options.streams || ['ACCL', 'GPS5', 'GPS'];
  
  const telemetry = await goproTelemetry(rawData, {
    stream: streams,
    repeatSticky: true
  });
  
  return telemetry;
}

function getStreamData(telemetry, streamName) {
  for (const device in telemetry) {
    const deviceData = telemetry[device];
    if (deviceData && deviceData.streams && deviceData.streams[streamName]) {
      return deviceData.streams[streamName];
    }
  }
  return null;
}

// Group samples by integer second (cts is in milliseconds).
function downsampleTo1Hz(samples, timeSamplesMs) {
  const bySecond = new Map();
  if (!samples || samples.length === 0) return bySecond;
  
  for (let i = 0; i < samples.length; i++) {
    const sampleSec = timeSamplesMs && timeSamplesMs[i] != null
      ? Math.floor(timeSamplesMs[i] / 1000)
      : i;
    let bucket = bySecond.get(sampleSec);
    if (!bucket) {
      bucket = [];
      bySecond.set(sampleSec, bucket);
    }
    bucket.push(samples[i]);
  }
  
  return bySecond;
}

function calculateGForce(accelSample) {
  if (!accelSample || accelSample.length < 3) return null;
  
  const x = accelSample[0];
  const y = accelSample[1];
  const z = accelSample[2];
  
  const magnitude = Math.sqrt(x * x + y * y + z * z);
  const gForce = magnitude / 9.81;
  
  return gForce;
}

function averageAccelSamples(samples) {
  if (!samples || samples.length === 0) return null;
  
  let sumX = 0, sumY = 0, sumZ = 0;
  let count = 0;
  
  for (const sample of samples) {
    if (sample && sample.length >= 3) {
      sumX += sample[0];
      sumY += sample[1];
      sumZ += sample[2];
      count++;
    }
  }
  
  if (count === 0) return null;
  
  return [sumX / count, sumY / count, sumZ / count];
}

function extractLastValidGPS(gpsData) {
  if (!gpsData || !gpsData.samples) return null;
  
  for (let i = gpsData.samples.length - 1; i >= 0; i--) {
    const sample = gpsData.samples[i];
    if (sample && sample.length >= 2 && sample[0] !== 0 && sample[1] !== 0) {
      return {
        lat: sample[0],
        lon: sample[1]
      };
    }
  }
  
  return null;
}

async function generateSRT(telemetry, outputPath, duration) {
  console.log('Processing telemetry data...');
  
  const accelData = getStreamData(telemetry, 'ACCL');
  const gps5Data = getStreamData(telemetry, 'GPS5');
  const gpsData = getStreamData(telemetry, 'GPS');
  
  console.log('ACCL samples:', accelData?.samples?.length || 0);
  console.log('GPS5 samples:', gps5Data?.samples?.length || 0);
  console.log('GPS samples:', gpsData?.samples?.length || 0);
  
  // Extract values from telemetry structure (samples have .value and .cts in ms)
  const accelSamples = accelData?.samples ? accelData.samples.map(s => s.value) : [];
  const accelTimes = accelData?.samples ? accelData.samples.map(s => s.cts) : [];
  
  const accelBySecond = downsampleTo1Hz(accelSamples, accelTimes);

  // Pre-index GPS5 samples by second (O(N) instead of O(N^2) .find() per second)
  const gps5BySecond = new Map();
  if (gps5Data?.samples) {
    for (const s of gps5Data.samples) {
      const sec = Math.floor((s.cts || 0) / 1000);
      if (!gps5BySecond.has(sec)) {
        gps5BySecond.set(sec, s);
      }
    }
  }
  
  const totalSeconds = Math.ceil(duration);

  // Pre-collect unique GPS coordinates needed (deduped to 4 decimals) and fetch in parallel batches (6x faster)
  const uniqueCoords = new Map();
  let scanGPS = null;
  let seenAny = false;
  for (let second = 0; second < totalSeconds; second++) {
    const gps5Sample = gps5BySecond.get(second);
    if (gps5Sample && gps5Sample.value && gps5Sample.value.length >= 5) {
      const lat = gps5Sample.value[0];
      const lon = gps5Sample.value[1];
      if (lat && lon && lat !== 0 && lon !== 0) {
        scanGPS = { lat, lon };
      }
    }
    if (scanGPS && (!seenAny || second % 10 === 0)) {
      seenAny = true;
      const key = `${scanGPS.lat.toFixed(4)},${scanGPS.lon.toFixed(4)}`;
      if (!geoCache.has(key) && !uniqueCoords.has(key)) {
        uniqueCoords.set(key, scanGPS);
      }
    }
  }
  if (uniqueCoords.size > 0) {
    const coordsArr = Array.from(uniqueCoords.values());
    let nextCoord = 0;
    const geoWorkers = Math.min(6, coordsArr.length);
    await Promise.all(Array.from({ length: geoWorkers }, async () => {
      while (nextCoord < coordsArr.length) {
        const pt = coordsArr[nextCoord++];
        await reverseGeocode(pt.lat, pt.lon);
      }
    }));
  }
  
  let lastGForce = null;
  let lastSpeed = null;
  let lastGPS = null;
  let lastLocation = 'N/A';
  
  const subtitleBlocks = [];
  
  for (let second = 0; second < totalSeconds; second++) {
    const accelBucket = accelBySecond.get(second);
    if (accelBucket && accelBucket.length > 0) {
      const avgAccel = averageAccelSamples(accelBucket);
      if (avgAccel) {
        lastGForce = calculateGForce(avgAccel);
      }
    }
    
    // GPS5 has speed in value[4] and lat/lon in value[0], value[1]
    const gps5Sample = gps5BySecond.get(second);
    if (gps5Sample && gps5Sample.value && gps5Sample.value.length >= 5) {
      const speedMps = gps5Sample.value[4];
      if (speedMps != null && speedMps >= 0) {
        lastSpeed = speedMps * 3.6;
      }
      
      // Also get GPS from GPS5 since dedicated GPS stream is empty
      const lat = gps5Sample.value[0];
      const lon = gps5Sample.value[1];
      if (lat && lon && lat !== 0 && lon !== 0) {
        lastGPS = { lat, lon };
      }
    }
    
    // Use GPS5 for location if GPS stream is empty
    if (lastGPS && (lastLocation === 'N/A' || second % 10 === 0)) {
      lastLocation = await reverseGeocode(lastGPS.lat, lastGPS.lon);
    }
    
    const speedStr = lastSpeed !== null ? lastSpeed.toFixed(1) : 'N/A';
    const gForceStr = lastGForce !== null ? lastGForce.toFixed(2) : 'N/A';
    const locationStr = lastLocation;
    
    const text = `Speed: ${speedStr} km/h\nG-Force: ${gForceStr} G\n${locationStr}`;
    
    subtitleBlocks.push({
      index: second + 1,
      startTime: second,
      duration: 1,
      text: text
    });
  }
  
  let srtContent = '';
  for (const block of subtitleBlocks) {
    srtContent += `${block.index}\n`;
    srtContent += `${formatTimeRange(block.startTime, block.duration)}\n`;
    srtContent += `${block.text}\n\n`;
  }
  
  fs.writeFileSync(outputPath, srtContent, 'utf8');
  console.log(`SRT file saved: ${outputPath}`);
  
  return srtContent;
}

async function getVideoDuration(filePath) {
  const fileBuffer = fs.readFileSync(filePath);
  const rawData = await gpmfExtract(fileBuffer);
  if (rawData.timing && rawData.timing.videoDuration) {
    return rawData.timing.videoDuration;
  }
  return 30;
}

async function processPair(pair) {
  console.log(`\n=== Processing ${pair.baseName} ===`);
  
  let sourceFile = null;
  let usedSource = null;
  let extractedRaw = null;
  
  if (pair.lrv) {
    console.log(`Trying LRV: ${path.basename(pair.lrv)}`);
    try {
      extractedRaw = await extractRawGpmfOnce(pair.lrv);
      sourceFile = pair.lrv;
      usedSource = 'LRV';
    } catch (e) {
      console.log(`LRV extraction failed: ${e.message}`);
    }
  }
  
  if (!sourceFile && pair.mp4) {
    console.log(`Trying MP4: ${path.basename(pair.mp4)}`);
    try {
      extractedRaw = await extractRawGpmfOnce(pair.mp4);
      sourceFile = pair.mp4;
      usedSource = 'MP4';
    } catch (e) {
      console.log(`MP4 extraction failed: ${e.message}`);
    }
  }
  
  if (!sourceFile || !extractedRaw) {
    console.error(`Could not extract telemetry from any source file`);
    return { success: false, baseName: pair.baseName, error: 'Could not extract telemetry from MP4 or LRV' };
  }
  
  console.log(`Using source: ${usedSource} (${path.basename(sourceFile)})`);
  
  try {
    const duration = (extractedRaw.timing && extractedRaw.timing.videoDuration)
      ? extractedRaw.timing.videoDuration
      : await probeDurationSec(sourceFile);
    
    // Reuse already-extracted GPMF payload instead of re-reading the file 2 more times
    const telemetry = await extractTelemetry(sourceFile, { rawData: extractedRaw });
    
    const outputFile = path.join(path.dirname(sourceFile), `${pair.baseName}.srt`);
    const srtContent = await generateSRT(telemetry, outputFile, duration);
    
    console.log(`Successfully processed ${pair.baseName}`);
    return { success: true, baseName: pair.baseName, outputFile, srtContent };
  } catch (error) {
    console.error(`Error processing ${pair.baseName}:`, error);
    return { success: false, baseName: pair.baseName, error: error.message };
  }
}

async function main() {
  console.log('GoPro Telemetry to SRT Extractor');
  console.log('================================\n');
  
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    console.log(`Created output directory: ${OUTPUT_DIR}`);
  }
  
  if (!fs.existsSync(INPUT_DIR)) {
    console.error(`Input directory not found: ${INPUT_DIR}`);
    process.exit(1);
  }
  
  const pairs = await findPairedFiles(INPUT_DIR);
  
  if (pairs.length === 0) {
    console.log('No paired GX/GL files found in input directory.');
    console.log('Looking for MP4 files...');
    
    const files = fs.readdirSync(INPUT_DIR);
    const mp4Files = files.filter(f => /\.MP4$/i.test(f));
    
    for (const mp4File of mp4Files) {
      const match = mp4File.match(/^(GX\d+)\.MP4$/i);
      if (match) {
        pairs.push({
          baseName: match[1],
          mp4: path.join(INPUT_DIR, mp4File),
          lrv: null
        });
      }
    }
    
    if (pairs.length === 0) {
      console.log('No GoPro MP4 files found.');
      process.exit(0);
    }
  }
  
  console.log(`Found ${pairs.length} file pair(s) to process\n`);
  
  const results = [];
  for (const pair of pairs) {
    const result = await processPair(pair);
    results.push(result);
  }
  
  console.log('\n=== Summary ===');
  const successful = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;
  console.log(`Successful: ${successful}`);
  console.log(`Failed: ${failed}`);
  
  if (failed > 0) {
    console.log('\nFailed files:');
    for (const r of results.filter(r => !r.success)) {
      console.log(`  - ${r.baseName}: ${r.error}`);
    }
  }
  
  console.log('\nDone!');
}

if (require.main === module) {
  main().catch(console.error);
}

module.exports = { processPair, extractTelemetry, generateSRT };
