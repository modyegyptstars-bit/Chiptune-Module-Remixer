// Prototype script: educational demo only.
//
// What this does (prototype):
// 1) Decodes an uploaded audio file using Web Audio.
// 2) Performs a very simple energy-based segmentation to find slice points.
// 3) Estimates a coarse pitch for each slice (via autocorrelation-like method).
// 4) Generates a JSON "module descriptor" mapping slices -> notes/instruments/patterns.
// 5) Triggers a download of that descriptor with a .xm filename for experimentation.
//
// Important: The exported file is NOT a fully standards-compliant XM binary. It is a prototype
// descriptor to illustrate how the pipeline could be mapped into patterns / instruments.
// Converting this descriptor into a strict XM binary is a separate task.

const fileInput = document.getElementById('audioFile');
const analyzeBtn = document.getElementById('analyzeBtn');
const generateBtn = document.getElementById('generateBtn');
const statusEl = document.getElementById('status');
const visual = document.getElementById('visual');
const sensitivityEl = document.getElementById('sensitivity');

let lastDescriptor = null;
let lastFileName = 'module';

function logStatus(msg) {
  statusEl.textContent = msg;
  console.log(msg);
}

function appendVisualLine(text) {
  const p = document.createElement('div');
  p.textContent = text;
  visual.prepend(p);
}

// Simple helper: compute root-mean-square energy of a Float32Array frame
function frameRMS(frame) {
  let s = 0;
  for (let i = 0; i < frame.length; i++) {
    s += frame[i] * frame[i];
  }
  return Math.sqrt(s / frame.length);
}

// Very simple pitch estimation via autocorrelation on a small window
function estimatePitch(frame, sampleRate, minFreq = 60, maxFreq = 2000) {
  // Autocorrelation: find lag with highest correlation in plausible range
  let bestLag = -1;
  let bestCorr = 0;
  const len = frame.length;
  const minLag = Math.floor(sampleRate / maxFreq);
  const maxLag = Math.floor(sampleRate / minFreq);
  for (let lag = minLag; lag <= Math.min(maxLag, len - 1); lag++) {
    let corr = 0;
    for (let i = 0; i < len - lag; i++) {
      corr += frame[i] * frame[i + lag];
    }
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }
  if (bestLag <= 0) return null;
  const freq = sampleRate / bestLag;
  return freq;
}

// Map frequency (Hz) to a semitone note string C-4 etc.
// We'll use A4 = 440 Hz, MIDI note 69.
function freqToNoteObject(freq) {
  if (!freq || freq <= 0) return { note: null, midi: null, cents: null };
  const midi = Math.round(69 + 12 * Math.log2(freq / 440));
  const noteNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const name = noteNames[midi % 12] + '-' + Math.floor(midi / 12);
  return { note: name, midi: midi, freq: freq };
}

async function analyzeFile(file) {
  logStatus('Decoding audio...');
  appendVisualLine('Decoding: ' + file.name);

  const arrayBuffer = await file.arrayBuffer();
  const audioCtx = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 1, 44100);

  // Decode via AudioContext (some browsers require a real AudioContext)
  const tmpCtx = new (window.AudioContext || window.webkitAudioContext)();
  const audioBuffer = await tmpCtx.decodeAudioData(arrayBuffer);
  tmpCtx.close();

  const sampleRate = audioBuffer.sampleRate;
  const channelData = audioBuffer.numberOfChannels > 0 ? audioBuffer.getChannelData(0) : null;
  if (!channelData) throw new Error('No channel data');

  logStatus('Analyzing audio (very simple segmentation)...');

  // Parameters
  const frameMs = 40; // frame window for RMS and pitch (40ms)
  const frameSize = Math.floor((frameMs / 1000) * sampleRate);
  const hopSize = Math.floor(frameSize / 2);
  const sensitivity = parseFloat(sensitivityEl.value) || 1.0;

  // Compute RMS over frames
  const energies = [];
  for (let pos = 0; pos + frameSize < channelData.length; pos += hopSize) {
    const frame = channelData.subarray(pos, pos + frameSize);
    energies.push({ pos, rms: frameRMS(frame) });
  }

  // Compute adaptive threshold: median * sensitivity
  const rmsValues = energies.map(e => e.rms).sort((a, b) => a - b);
  const median = rmsValues[Math.floor(rmsValues.length / 2)] || 0.0;
  const threshold = Math.max(1e-6, median * Math.max(0.6, sensitivity)); // heuristic
  appendVisualLine(`Computed median RMS ${median.toFixed(5)}, threshold ${threshold.toFixed(5)}`);

  // Find peaks where rms > threshold and is local max
  const onsets = [];
  for (let i = 1; i < energies.length - 1; i++) {
    const cur = energies[i].rms;
    if (cur > threshold && cur > energies[i - 1].rms && cur > energies[i + 1].rms) {
      onsets.push(energies[i].pos);
    }
  }

  appendVisualLine(`Detected ${onsets.length} candidate onsets`);

  // Build slices from onsets (simple: slice from each onset to next onset or +fixed length)
  const slices = [];
  const defaultSliceLen = Math.floor(sampleRate * 0.25); // 250ms
  for (let i = 0; i < onsets.length; i++) {
    const start = onsets[i];
    const end = i + 1 < onsets.length ? onsets[i + 1] : Math.min(channelData.length, start + defaultSliceLen);
    const slice = channelData.subarray(start, end);
    const pitch = estimatePitch(slice, sampleRate);
    const noteObj = freqToNoteObject(pitch);
    slices.push({
      start,
      end,
      length: end - start,
      estimatedFreq: pitch,
      note: noteObj.note,
      midi: noteObj.midi
    });
  }

  appendVisualLine(`Created ${slices.length} slices`);

  // Build a simple prototype module descriptor:
  const descriptor = {
    meta: {
      sourceFile: file.name,
      sampleRate,
      generatedAt: new Date().toISOString(),
      notesDetected: slices.length
    },
    instruments: [], // we'll create one instrument per slice for prototype
    patterns: []
  };

  // Instruments: convert slices to small instruments referencing the PCM (we'll store slices inline as base64)
  for (let i = 0; i < slices.length; i++) {
    const s = slices[i];
    // Grab PCM and convert Float32 -> 8-bit u-law-ish for demo (not efficient)
    const pcm = new Int8Array(s.length);
    for (let j = 0; j < s.length; j++) {
      pcm[j] = Math.max(-128, Math.min(127, Math.round(s.channel ? s.channel[j]*127 : channelData[s.start + j]*127)));
    }
    // base64 encode
    const b64 = btoa(String.fromCharCode.apply(null, pcm));
    descriptor.instruments.push({
      name: `inst_${i}`,
      midi: s.midi,
      note: s.note,
      pcmBase64: b64,
      length: s.length
    });
  }

  // Patterns: map sequentially into a few patterns of 64 rows
  const rowsPerPattern = 64;
  let currentPattern = [];
  let currentRow = 0;
  let patternIndex = 0;
  for (let i = 0; i < descriptor.instruments.length; i++) {
    const instIdx = i;
    const note = descriptor.instruments[i].note || '---';
    const rowEntry = { row: currentRow, note, instrument: instIdx, volume: 64 };
    currentPattern.push(rowEntry);
    currentRow++;
    if (currentRow >= rowsPerPattern || i === descriptor.instruments.length - 1) {
      descriptor.patterns.push({
        patternNumber: patternIndex,
        rows: rowsPerPattern,
        events: currentPattern.slice()
      });
      patternIndex++;
      currentPattern = [];
      currentRow = 0;
    }
  }

  lastDescriptor = descriptor;
  lastFileName = file.name.replace(/\.[^/.]+$/, '') || 'module';
  generateBtn.disabled = false;
  logStatus('Analysis complete — ready to generate.');
  appendVisualLine('Descriptor ready. Click "Generate .xm" to download prototype descriptor.');
}

function downloadDescriptorAsXM(descriptor, baseName = 'module-prototype') {
  const json = JSON.stringify(descriptor, null, 2);
  // For experimentation, we save descriptor as .xm to allow users to rename or inspect
  const blob = new Blob([json], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${baseName}-prototype.xm`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  logStatus('Downloaded prototype descriptor (.xm). Inspect or convert to a real XM binary with a tool.');
}

analyzeBtn.addEventListener('click', async () => {
  const file = fileInput.files[0];
  if (!file) {
    logStatus('Please choose an audio file first.');
    return;
  }
  generateBtn.disabled = true;
  visual.innerHTML = '';
  try {
    await analyzeFile(file);
  } catch (err) {
    console.error(err);
    logStatus('Error: ' + (err && err.message ? err.message : String(err)));
  }
});

generateBtn.addEventListener('click', () => {
  if (!lastDescriptor) {
    logStatus('Nothing to generate. Analyze an audio file first.');
    return;
  }
  downloadDescriptorAsXM(lastDescriptor, lastFileName);
});