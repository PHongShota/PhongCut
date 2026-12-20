import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const BGM_DIR = path.join(ROOT_DIR, '.saved-bgm');
const BGM_CONFIG_FILE = path.join(ROOT_DIR, '.saved-bgm-config.json');

export const DEFAULT_BGM_VOLUME = 0.06;

const DEFAULT_SETS = [
  {
    id: 'set_1',
    index: 1,
    defaultLabel: 'Bộ 1 • Chill Lo-Fi',
    mood: 'Kể chuyện / Review',
    defaultFile: 'default_set_1_lofi.wav',
    defaultTrackName: 'Lo-Fi Chill Ambient (Mặc định).wav',
    durationSec: 16
  },
  {
    id: 'set_2',
    index: 2,
    defaultLabel: 'Bộ 2 • Kịch tính Anime',
    mood: 'Anime / Kinh dị / Drama',
    defaultFile: 'default_set_2_epic.wav',
    defaultTrackName: 'Dark Cinematic Pulse (Mặc định).wav',
    durationSec: 16
  },
  {
    id: 'set_3',
    index: 3,
    defaultLabel: 'Bộ 3 • Vui nhộn Parody',
    mood: 'Hài / Meme / Nhanh',
    defaultFile: 'default_set_3_upbeat.wav',
    defaultTrackName: 'Upbeat Kalimba Groove (Mặc định).wav',
    durationSec: 16
  }
];

const AUDIO_MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm'
};

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function encodeStereoWav16(left, right, sampleRate) {
  const numFrames = left.length;
  const dataSize = numFrames * 4;
  const buf = Buffer.allocUnsafe(44 + dataSize);
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // Stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    const l = clamp(left[i], -0.98, 0.98);
    const r = clamp(right[i], -0.98, 0.98);
    buf.writeInt16LE(Math.round(l < 0 ? l * 32768 : l * 32767), offset);
    buf.writeInt16LE(Math.round(r < 0 ? r * 32768 : r * 32767), offset + 2);
    offset += 4;
  }
  return buf;
}

// Smooth seamless loop synthesizer for the 3 built-in ambient BGM packs (pleasant under voiceover!)
function synthesizeAmbientTrack(kind, durationSec = 16, sampleRate = 44100) {
  const total = Math.floor(durationSec * sampleRate);
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  const TWO_PI = Math.PI * 2;

  const chords =
    kind === 'lofi'
      ? [
          [130.81, 261.63, 329.63, 392.0, 493.88], // Cmaj7
          [110.0, 220.0, 261.63, 329.63, 392.0],   // Am7
          [87.31, 174.61, 220.0, 261.63, 329.63],  // Fmaj7
          [98.0, 196.0, 246.94, 293.66, 329.63]    // G6
        ]
      : kind === 'epic'
        ? [
            [73.42, 146.83, 220.0, 261.63, 349.23], // Dm7
            [58.27, 116.54, 174.61, 220.0, 293.66], // Bbmaj7
            [87.31, 174.61, 220.0, 261.63, 349.23], // F
            [65.41, 130.81, 196.0, 246.94, 329.63]  // Cmaj7
          ]
        : [
            [98.0, 196.0, 246.94, 293.66, 392.0],   // G
            [73.42, 146.83, 220.0, 293.66, 369.99], // D
            [82.41, 164.81, 196.0, 246.94, 329.63], // Em
            [65.41, 130.81, 196.0, 261.63, 329.63]  // C
          ];

  const barDur = durationSec / chords.length; // 4s per bar
  const beatDur = kind === 'upbeat' ? 0.5 : kind === 'epic' ? 0.5 : 0.6667;

  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    const barIdx = Math.min(chords.length - 1, Math.floor(t / barDur));
    const barT = t - barIdx * barDur;
    const chord = chords[barIdx];

    // Smooth crossfade envelope per chord bar so transitions never click
    const barFade = Math.min(1, barT / 0.18) * Math.min(1, (barDur - barT) / 0.18);

    // Warm pad / Rhodes layer
    let padL = 0;
    let padR = 0;
    for (let n = 0; n < chord.length; n++) {
      const f = chord[n];
      const detune = n === 0 ? 0 : (n % 2 === 0 ? 0.35 : -0.35);
      const weight = n === 0 ? 0.26 : 0.12;
      const shimmer = 0.85 + 0.15 * Math.sin(TWO_PI * (0.25 + n * 0.08) * t);
      const sL = Math.sin(TWO_PI * (f + detune) * t) + 0.22 * Math.sin(TWO_PI * (f * 2) * t);
      const sR = Math.sin(TWO_PI * (f - detune) * t + 0.4) + 0.22 * Math.sin(TWO_PI * (f * 2) * t + 0.3);
      padL += sL * weight * shimmer;
      padR += sR * weight * shimmer;
    }

    // Rhythmic pluck / pulse tailored to each mood
    const beatPos = (t % beatDur) / beatDur;
    const beatIdx = Math.floor(t / beatDur);
    let accentL = 0;
    let accentR = 0;

    if (kind === 'lofi') {
      // Soft electric piano arpeggio + gentle muted kick on downbeats
      const noteFreq = chord[1 + (beatIdx % (chord.length - 1))];
      const pluckEnv = Math.exp(-beatPos * 5.2) * Math.min(1, beatPos * 35);
      const pluck = (Math.sin(TWO_PI * noteFreq * t) + 0.3 * Math.sin(TWO_PI * noteFreq * 2 * t)) * pluckEnv * 0.22;
      const pan = (beatIdx % 2 === 0) ? 0.62 : 0.38;
      accentL += pluck * pan;
      accentR += pluck * (1 - pan);
      if (beatIdx % 2 === 0) {
        const kickEnv = Math.exp(-beatPos * 16);
        const kick = Math.sin(TWO_PI * (52 + 45 * Math.exp(-beatPos * 24)) * (beatPos * beatDur)) * kickEnv * 0.18;
        accentL += kick;
        accentR += kick;
      }
    } else if (kind === 'epic') {
      // Subtle cinematic sub-pulse + high harp/synth ostinato
      const pulseEnv = Math.exp(-beatPos * 4.5) * Math.min(1, beatPos * 40);
      const sub = Math.sin(TWO_PI * chord[0] * t) * pulseEnv * 0.3;
      const arpFreq = chord[1 + (beatIdx % (chord.length - 1))] * 2;
      const arpEnv = Math.exp(-beatPos * 7.0) * Math.min(1, beatPos * 50);
      const arp = Math.sin(TWO_PI * arpFreq * t) * arpEnv * 0.14;
      const pan = 0.5 + 0.28 * Math.sin(beatIdx * 0.9);
      accentL += sub + arp * pan;
      accentR += sub + arp * (1 - pan);
    } else {
      // Light upbeat kalimba/marimba bounce
      const stepFreq = chord[1 + ((beatIdx * 2) % (chord.length - 1))] * (beatIdx % 4 === 3 ? 2 : 1);
      const mEnv = Math.exp(-beatPos * 8.5) * Math.min(1, beatPos * 55);
      const marimba = (Math.sin(TWO_PI * stepFreq * t) + 0.18 * Math.sin(TWO_PI * stepFreq * 3 * t)) * mEnv * 0.26;
      const pan = (beatIdx % 3 === 0) ? 0.65 : (beatIdx % 3 === 1 ? 0.35 : 0.5);
      const kickEnv = (beatIdx % 2 === 0) ? Math.exp(-beatPos * 18) : 0;
      const kick = Math.sin(TWO_PI * (60 + 55 * Math.exp(-beatPos * 28)) * (beatPos * beatDur)) * kickEnv * 0.16;
      accentL += marimba * pan + kick;
      accentR += marimba * (1 - pan) + kick;
    }

    // Seamless loop edge fade (40ms at start & end)
    const loopFade = Math.min(1, t / 0.04) * Math.min(1, (durationSec - t) / 0.04);
    left[i] = (padL * barFade * 0.52 + accentL) * loopFade;
    right[i] = (padR * barFade * 0.52 + accentR) * loopFade;
  }

  return encodeStereoWav16(left, right, sampleRate);
}

let initPromise = null;

async function readConfigRaw() {
  try {
    if (fsSync.existsSync(BGM_CONFIG_FILE)) {
      const parsed = JSON.parse(await fs.readFile(BGM_CONFIG_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch { /* ignore */ }
  return null;
}

async function writeConfigRaw(cfg) {
  await fs.mkdir(BGM_DIR, { recursive: true });
  await fs.writeFile(BGM_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

function normalizeConfig(raw) {
  const autoRandom = raw?.autoRandom !== false;
  const defaultVolume = Number.isFinite(Number(raw?.defaultVolume))
    ? Number(clamp(Number(raw.defaultVolume), 0, 1).toFixed(2))
    : DEFAULT_BGM_VOLUME;
  const rawSlots = raw?.slots && typeof raw.slots === 'object' ? raw.slots : {};
  const slots = {};
  for (const def of DEFAULT_SETS) {
    const s = rawSlots[def.id] && typeof rawSlots[def.id] === 'object' ? rawSlots[def.id] : {};
    const customFile = typeof s.customFile === 'string' && s.customFile.trim() ? path.basename(s.customFile.trim()) : '';
    const customExists = customFile && fsSync.existsSync(path.join(BGM_DIR, customFile));
    slots[def.id] = {
      label: typeof s.label === 'string' && s.label.trim() ? s.label.trim().slice(0, 48) : def.defaultLabel,
      customFile: customExists ? customFile : '',
      customTrackName: customExists && s.customTrackName ? String(s.customTrackName).trim().slice(0, 120) : '',
      updatedAt: Number(s.updatedAt) || 0
    };
  }
  return { autoRandom, defaultVolume, slots, updatedAt: Number(raw?.updatedAt) || Date.now() };
}

export async function ensureBgmLibraryInitialized() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    await fs.mkdir(BGM_DIR, { recursive: true });
    const kindMap = { set_1: 'lofi', set_2: 'epic', set_3: 'upbeat' };
    for (const def of DEFAULT_SETS) {
      const target = path.join(BGM_DIR, def.defaultFile);
      if (!fsSync.existsSync(target)) {
        const wav = synthesizeAmbientTrack(kindMap[def.id], def.durationSec, 44100);
        await fs.writeFile(target, wav);
      }
    }
    const existing = await readConfigRaw();
    if (!existing) {
      await writeConfigRaw(normalizeConfig({}));
    }
  })().catch((err) => {
    initPromise = null;
    throw err;
  });
  return initPromise;
}

export async function getBgmLibrary() {
  await ensureBgmLibraryInitialized();
  const cfg = normalizeConfig(await readConfigRaw());
  const sets = DEFAULT_SETS.map((def) => {
    const slot = cfg.slots[def.id];
    const isCustom = Boolean(slot?.customFile);
    const v = slot?.updatedAt || 1;
    return {
      id: def.id,
      index: def.index,
      label: slot?.label || def.defaultLabel,
      defaultLabel: def.defaultLabel,
      mood: def.mood,
      trackName: isCustom ? (slot.customTrackName || slot.customFile) : def.defaultTrackName,
      isCustom,
      fileUrl: `/api/bgm/file/${encodeURIComponent(def.id)}?v=${v}`,
      durationSec: isCustom ? 0 : def.durationSec,
      updatedAt: v
    };
  });
  return {
    autoRandom: cfg.autoRandom,
    defaultVolume: cfg.defaultVolume,
    sets
  };
}

export async function updateBgmConfig({ autoRandom, defaultVolume, labels } = {}) {
  await ensureBgmLibraryInitialized();
  const cfg = normalizeConfig(await readConfigRaw());
  if (typeof autoRandom === 'boolean') cfg.autoRandom = autoRandom;
  if (defaultVolume !== undefined && Number.isFinite(Number(defaultVolume))) {
    cfg.defaultVolume = Number(clamp(Number(defaultVolume), 0, 1).toFixed(2));
  }
  if (labels && typeof labels === 'object') {
    for (const def of DEFAULT_SETS) {
      if (typeof labels[def.id] === 'string' && labels[def.id].trim()) {
        cfg.slots[def.id].label = labels[def.id].trim().slice(0, 48);
      }
    }
  }
  cfg.updatedAt = Date.now();
  await writeConfigRaw(cfg);
  return getBgmLibrary();
}

export async function saveCustomBgmToSlot(slotId, { tempFilePath, originalName = 'bgm.mp3', label = '' }) {
  await ensureBgmLibraryInitialized();
  const def = DEFAULT_SETS.find((d) => d.id === slotId);
  if (!def) throw new Error('Bộ nhạc nền không hợp lệ (chỉ hỗ trợ set_1, set_2, set_3).');

  const safeOrig = path.basename(String(originalName || 'bgm.mp3').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_'));
  const ext = (path.extname(safeOrig) || '.mp3').toLowerCase();
  if (!AUDIO_MIME_BY_EXT[ext]) {
    throw new Error('Định dạng nhạc nền không hợp lệ (hỗ trợ MP3, WAV, M4A, OGG, AAC, FLAC).');
  }

  const cfg = normalizeConfig(await readConfigRaw());
  const prevCustom = cfg.slots[def.id]?.customFile;
  const newFilename = `custom_${def.id}_${Date.now()}${ext}`;
  const destPath = path.join(BGM_DIR, newFilename);

  await fs.mkdir(BGM_DIR, { recursive: true });
  try {
    await fs.rename(tempFilePath, destPath);
  } catch {
    await fs.copyFile(tempFilePath, destPath);
    await fs.unlink(tempFilePath).catch(() => {});
  }

  if (prevCustom && prevCustom !== newFilename) {
    await fs.unlink(path.join(BGM_DIR, prevCustom)).catch(() => {});
  }

  cfg.slots[def.id].customFile = newFilename;
  cfg.slots[def.id].customTrackName = safeOrig;
  if (label && String(label).trim()) {
    cfg.slots[def.id].label = String(label).trim().slice(0, 48);
  }
  cfg.slots[def.id].updatedAt = Date.now();
  cfg.updatedAt = Date.now();
  await writeConfigRaw(cfg);
  return getBgmLibrary();
}

export async function resetBgmSlotToDefault(slotId) {
  await ensureBgmLibraryInitialized();
  const def = DEFAULT_SETS.find((d) => d.id === slotId);
  if (!def) throw new Error('Bộ nhạc nền không hợp lệ.');

  const cfg = normalizeConfig(await readConfigRaw());
  const prevCustom = cfg.slots[def.id]?.customFile;
  if (prevCustom) {
    await fs.unlink(path.join(BGM_DIR, prevCustom)).catch(() => {});
  }
  cfg.slots[def.id].customFile = '';
  cfg.slots[def.id].customTrackName = '';
  cfg.slots[def.id].label = def.defaultLabel;
  cfg.slots[def.id].updatedAt = Date.now();
  cfg.updatedAt = Date.now();
  await writeConfigRaw(cfg);
  return getBgmLibrary();
}

export async function resolveBgmSlotFile(slotId) {
  await ensureBgmLibraryInitialized();
  const def = DEFAULT_SETS.find((d) => d.id === slotId);
  if (!def) return null;

  const cfg = normalizeConfig(await readConfigRaw());
  const slot = cfg.slots[def.id];
  const fileName = slot?.customFile || def.defaultFile;
  const filePath = path.join(BGM_DIR, fileName);
  if (!fsSync.existsSync(filePath)) return null;
  const ext = path.extname(fileName).toLowerCase();
  return {
    filePath,
    fileName,
    mimeType: AUDIO_MIME_BY_EXT[ext] || 'audio/wav'
  };
}
