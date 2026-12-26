import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { buildAssSubtitles, computeTemplateViewport } from './ass_builder.mjs';
import { analyzeAutoSmartFlip } from './smart_flip.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT_DIR, 'bin');
const STICKERS_DIR = path.join(ROOT_DIR, 'public', 'stickers');
const TRANSITIONS_DIR = path.join(ROOT_DIR, 'assets', 'transitions');

const NODE_TRANSITION_META = {
  whip_pan: { group: 'A', defaultDur: 0.20, sfx: 'whoosh_fast', xfade: 'smoothleft' },
  zoom_punch: { group: 'A', defaultDur: 0.18, sfx: 'bass_pop', xfade: 'zoomin' },
  flash_white: { group: 'A', defaultDur: 0.14, sfx: 'camera_flash', xfade: 'fadewhite' },
  tv_static: { group: 'B', defaultDur: 0.18, sfx: 'tv_static', overlay: 'tv_static.mp4', blend: 'lighten' },
  glitch_rgb: { group: 'B', defaultDur: 0.20, sfx: 'digital_glitch', overlay: 'glitch_rgb.mp4', blend: 'screen' },
  film_burn: { group: 'B', defaultDur: 0.28, sfx: 'film_whoosh', overlay: 'film_burn.mp4', blend: 'screen' },
  // Legacy support
  dissolve: { group: 'A', defaultDur: 0.30, sfx: '', xfade: 'fade' },
  zoom_in: { group: 'A', defaultDur: 0.25, sfx: 'bass_pop', xfade: 'zoomin' },
  zoom_out: { group: 'A', defaultDur: 0.25, sfx: '', xfade: 'circleclose' },
  slide_left: { group: 'A', defaultDur: 0.22, sfx: 'whoosh_fast', xfade: 'slideleft' },
  slide_right: { group: 'A', defaultDur: 0.22, sfx: 'whoosh_fast', xfade: 'slideright' },
  wipe_left: { group: 'A', defaultDur: 0.25, sfx: 'whoosh_fast', xfade: 'wipeleft' },
  fade: { group: 'A', defaultDur: 0.35, sfx: '', xfade: 'fadeblack' },
  glitch: { group: 'B', defaultDur: 0.20, sfx: 'digital_glitch', overlay: 'glitch_rgb.mp4', blend: 'screen' }
};

const CLEAN_RANDOM_TRANSITIONS_NODE = ['whip_pan', 'zoom_punch', 'flash_white'];
const WHIP_DIR_TO_XFADE = {
  left: 'smoothleft',
  right: 'smoothright',
  up: 'smoothup',
  down: 'smoothdown'
};

function getTransitionSpecNode(trans, seedIndex = 0) {
  const normObj = typeof trans === 'string' ? { type: trans } : (trans && typeof trans === 'object' ? trans : {});
  let type = String(normObj.type || normObj.name || normObj.effect || 'none').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const aliasMap = {
    auto: 'random',
    whip: 'whip_pan',
    smoothleft: 'whip_pan',
    smoothright: 'whip_pan',
    smoothup: 'whip_pan',
    smoothdown: 'whip_pan',
    zoomin: 'zoom_punch',
    fadewhite: 'flash_white',
    white_flash: 'flash_white',
    flash: 'flash_white',
    crt: 'tv_static',
    static: 'tv_static',
    rgb_glitch: 'glitch_rgb',
    light_leak: 'film_burn'
  };
  if (aliasMap[type]) type = aliasMap[type];
  if (type === 'random') {
    type = CLEAN_RANDOM_TRANSITIONS_NODE[Math.abs(Number(seedIndex) || 0) % CLEAN_RANDOM_TRANSITIONS_NODE.length];
  }
  const meta = NODE_TRANSITION_META[type];
  if (!meta) {
    return { type: 'none', group: 'none', duration: 0, sfx: '', overlay: '', blend: 'screen', xfade: '', direction: 'left', sfxVolume: 0.25 };
  }
  const rawDur = Number(normObj.duration ?? normObj.dur);
  const duration = Number.isFinite(rawDur) && rawDur > 0.04 ? clamp(rawDur, 0.12, 0.35) : meta.defaultDur;
  const rawDir = String(normObj.direction ?? normObj.dir ?? 'left').trim().toLowerCase();
  const direction = WHIP_DIR_TO_XFADE[rawDir] ? rawDir : 'left';
  let xfade = meta.xfade || '';
  if (type === 'whip_pan') xfade = WHIP_DIR_TO_XFADE[direction] || 'smoothleft';

  let sfx = meta.sfx || '';
  if (normObj.sfx !== undefined) {
    const cleaned = String(normObj.sfx ?? '').trim();
    sfx = (!cleaned || cleaned.toLowerCase() === 'none') ? '' : cleaned.replace(/\.wav$/i, '');
  }
  const rawVol = normObj.sfxVolume ?? normObj.sfx_volume;
  const sfxVolume = rawVol !== undefined && Number.isFinite(Number(rawVol))
    ? clamp(Number(rawVol), 0, 1)
    : 0.25;

  // Cơ chế Fallback an toàn: nếu là Nhóm B (tv_static / glitch_rgb / film_burn) mà thiếu file overlay .mp4
  // -> KHÔNG crash, tự lùi sang whip_pan (thuần filter FFmpeg) và ghi 1 dòng cảnh báo nhẹ vào log!
  if (meta.group === 'B' && meta.overlay) {
    const ovPath = resolveTransitionOverlayPath(meta.overlay);
    if (!ovPath) {
      console.warn(`[PromptCut Transition Fallback] Thiếu file overlay "assets/transitions/overlays/${meta.overlay}" cho "${type}" -> tự động lùi về "whip_pan".`);
      return {
        type: 'whip_pan',
        group: 'A',
        duration: clamp(duration, 0.12, 0.35),
        sfx: sfx ? (resolveTransitionSfxPath(sfx) ? sfx : 'whoosh_fast') : '',
        overlay: '',
        blend: 'screen',
        xfade: WHIP_DIR_TO_XFADE[direction] || 'smoothleft',
        direction,
        sfxVolume
      };
    }
  }

  return {
    type,
    group: meta.group,
    duration,
    sfx,
    overlay: meta.overlay || '',
    blend: meta.blend || 'screen',
    xfade,
    direction,
    sfxVolume
  };
}

function resolveTransitionOverlayPath(fileName) {
  if (!fileName) return '';
  const safe = path.basename(String(fileName));
  const full = path.join(TRANSITIONS_DIR, 'overlays', safe);
  return fs.existsSync(full) ? full : '';
}

function resolveTransitionSfxPath(sfxName) {
  if (!sfxName) return '';
  const clean = path.basename(String(sfxName).replace(/\.wav$/i, ''));
  const wav = path.join(TRANSITIONS_DIR, 'sfx', `${clean}.wav`);
  if (fs.existsSync(wav)) return wav;
  const mp3 = path.join(TRANSITIONS_DIR, 'sfx', `${clean}.mp3`);
  return fs.existsSync(mp3) ? mp3 : '';
}

function resolveStickerPngPath(asset) {
  const key = String(asset || 'curse_emoji').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '');
  const candidate = path.join(STICKERS_DIR, `${key}.png`);
  if (key && fs.existsSync(candidate)) return candidate;
  const fallback = path.join(STICKERS_DIR, 'curse_emoji.png');
  return fs.existsSync(fallback) ? fallback : '';
}

function readPngDimensions(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.alloc(24);
    const bytesRead = fs.readSync(fd, hdr, 0, 24, 0);
    fs.closeSync(fd);
    if (bytesRead === 24 && hdr[0] === 0x89 && hdr[1] === 0x50 && hdr[2] === 0x4E && hdr[3] === 0x47) {
      const w = hdr.readUInt32BE(16);
      const h = hdr.readUInt32BE(20);
      if (w > 0 && h > 0) return { w, h };
    }
  } catch { /* fallback 1:1 */ }
  return { w: 256, h: 256 };
}

function escapeDrawtext(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/%/g, '\\%');
}

function hexToFfmpegColor(hex, fallback = '0xFFFFFF') {
  const s = String(hex || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return `0x${s.slice(1).toUpperCase()}`;
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    return `0x${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`.toUpperCase();
  }
  return fallback;
}

// Fast 1-frame border color probe for patch color="auto" (falls back to #FFFFFF safely)
async function probeAutoPatchHex(videoPath, sampleSec, vc, srcW, srcH) {
  try {
    const px = Math.max(0, Math.round(clamp(vc.x || 0, 0, 0.98) * srcW));
    const py = Math.max(0, Math.round(clamp(vc.y || 0, 0, 0.98) * srcH));
    const pw = Math.max(4, Math.min(srcW - px, Math.round(clamp(vc.w || 0.2, 0.02, 1) * srcW)));
    const ph = Math.max(4, Math.min(srcH - py, Math.round(clamp(vc.h || 0.15, 0.02, 1) * srcH)));
    const sampleX = Math.max(0, Math.min(srcW - 4, px > 4 ? px - 4 : Math.min(srcW - 4, px + pw + 2)));
    const sampleY = Math.max(0, Math.min(srcH - 4, py + Math.round(ph / 2)));
    const rawBuf = await new Promise((resolve) => {
      const child = spawn(FFMPEG_EXE, [
        '-hide_banner', '-loglevel', 'error',
        '-ss', Math.max(0, sampleSec).toFixed(3),
        '-i', videoPath,
        '-vframes', '1',
        '-vf', `crop=4:4:${sampleX}:${sampleY},scale=1:1`,
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
      ], { windowsHide: true });
      const chunks = [];
      child.stdout.on('data', (c) => chunks.push(c));
      child.on('error', () => resolve(null));
      child.on('close', () => resolve(Buffer.concat(chunks)));
    });
    if (rawBuf && rawBuf.length >= 3) {
      const hex = [rawBuf[0], rawBuf[1], rawBuf[2]].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
      return `0x${hex}`;
    }
  } catch { /* fallback */ }
  return '0xFFFFFF';
}

// Sub-split a video slice at any active zoom_crop or freeze_zoom boundaries so FFmpeg applies clean static crops / freeze zoompan!
function expandSliceForVisualCensors(sl) {
  const allVcs = Array.isArray(sl.clip?.visualCensors)
    ? sl.clip.visualCensors.filter((v) => v && v.enabled !== false && v.end > sl.srcStart + 0.015 && v.start < sl.srcStart + sl.srcDur - 0.015)
    : [];
  if (allVcs.length === 0) {
    return [{ ...sl, freezeVc: null, zoomVc: null, overlayVcs: [] }];
  }

  const srcEnd = sl.srcStart + sl.srcDur;
  const splitVcs = allVcs.filter((v) => v.action === 'zoom_crop' || v.action === 'freeze_zoom');
  const overlayVcs = allVcs.filter((v) => v.action === 'patch' || v.action === 'sticker' || v.action === 'box_blur');

  const pts = [sl.srcStart, srcEnd];
  for (const v of splitVcs) {
    if (v.start > sl.srcStart + 0.02 && v.start < srcEnd - 0.02) pts.push(v.start);
    if (v.end > sl.srcStart + 0.02 && v.end < srcEnd - 0.02) pts.push(v.end);
  }
  pts.sort((a, b) => a - b);
  const uniqPts = [];
  for (const p of pts) {
    if (uniqPts.length === 0 || p - uniqPts[uniqPts.length - 1] > 0.02) {
      uniqPts.push(p);
    }
  }
  if (uniqPts.length < 2) uniqPts.push(srcEnd);

  const out = [];
  for (let i = 0; i < uniqPts.length - 1; i++) {
    const s0 = uniqPts[i];
    const s1 = uniqPts[i + 1];
    const subSrcDur = s1 - s0;
    if (subSrcDur <= 0.015) continue;
    const mid = (s0 + s1) / 2;
    const freezeVc = splitVcs.find((v) => v.action === 'freeze_zoom' && mid >= v.start && mid < v.end) || null;
    const zoomVc = freezeVc ? null : (splitVcs.find((v) => v.action === 'zoom_crop' && mid >= v.start && mid < v.end) || null);
    const subOverlays = freezeVc
      ? []
      : overlayVcs.filter((v) => v.end > s0 + 0.01 && v.start < s1 - 0.01);
    out.push({
      ...sl,
      srcStart: s0,
      srcDur: subSrcDur,
      sliceOutDur: subSrcDur / sl.speed,
      freezeVc,
      zoomVc,
      overlayVcs: subOverlays
    });
  }
  return out.length ? out : [{ ...sl, freezeVc: null, zoomVc: null, overlayVcs: [] }];
}

export const FFMPEG_EXE = fs.existsSync(path.join(BIN_DIR, 'ffmpeg.exe'))
  ? path.join(BIN_DIR, 'ffmpeg.exe')
  : 'ffmpeg';
export const FFPROBE_EXE = fs.existsSync(path.join(BIN_DIR, 'ffprobe.exe'))
  ? path.join(BIN_DIR, 'ffprobe.exe')
  : 'ffprobe';

const TEMP_ROOT = path.join(os.tmpdir(), 'promptcut-studio-work');
fs.mkdirSync(TEMP_ROOT, { recursive: true });

const EXPORT_CONFIG_PATH = path.join(ROOT_DIR, '.export-config.json');
const DEFAULT_EXPORT_DIR = path.join(os.homedir(), 'Downloads', 'PromptCut_Exports');

export function getDefaultExportOutputDir() {
  return DEFAULT_EXPORT_DIR;
}

export function getExportOutputDir() {
  try {
    if (fs.existsSync(EXPORT_CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(EXPORT_CONFIG_PATH, 'utf8'));
      const saved = String(parsed?.outputDir || '').trim();
      if (saved && path.isAbsolute(saved)) {
        return path.normalize(saved);
      }
    }
  } catch { /* ignore invalid config */ }
  return DEFAULT_EXPORT_DIR;
}

export async function setExportOutputDir(dirPath) {
  const raw = String(dirPath || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) throw new Error('Đường dẫn thư mục lưu không được để trống.');
  const resolved = path.resolve(raw);
  await fsp.mkdir(resolved, { recursive: true });
  await fsp.writeFile(EXPORT_CONFIG_PATH, JSON.stringify({ outputDir: resolved }, null, 2), 'utf8');
  return resolved;
}

export function pickExportFolderDialog(initialDir = '') {
  return new Promise((resolve, reject) => {
    const startDir = String(initialDir || getExportOutputDir() || DEFAULT_EXPORT_DIR).trim();
    if (process.platform === 'win32') {
      const safeStart = startDir.replace(/'/g, "''");
      const psScript = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        'Add-Type -AssemblyName System.Windows.Forms',
        '$owner = New-Object System.Windows.Forms.Form',
        '$owner.TopMost = $true',
        '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
        '$owner.Opacity = 0',
        '$owner.ShowInTaskbar = $false',
        '$owner.Size = New-Object System.Drawing.Size(1, 1)',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        "$dlg.Description = 'Chọn thư mục lưu video mặc định — PromptCut Studio'",
        '$dlg.ShowNewFolderButton = $true',
        `if (Test-Path -LiteralPath '${safeStart}') { $dlg.SelectedPath = '${safeStart}' }`,
        '$owner.Show()',
        '$owner.Activate()',
        '$res = $dlg.ShowDialog($owner)',
        '$owner.Close()',
        '$owner.Dispose()',
        'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) { Write-Output $dlg.SelectedPath }'
      ].join('; ');
      execFile(
        'powershell.exe',
        ['-NoProfile', '-STA', '-Command', psScript],
        { windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 },
        (err, stdout) => {
          if (err) return reject(new Error('Không thể mở hộp thoại chọn thư mục trên Windows.'));
          const picked = String(stdout || '').trim().split(/\r?\n/).pop()?.trim() || '';
          resolve(picked || null);
        }
      );
      return;
    }
    reject(new Error('Chức năng chọn thư mục trực quan chỉ hỗ trợ chạy trên máy tính local.'));
  });
}

export async function openExportFolderInOS(dirPath = '') {
  const target = path.resolve(String(dirPath || getExportOutputDir() || DEFAULT_EXPORT_DIR));
  await fsp.mkdir(target, { recursive: true });
  if (process.platform === 'win32') {
    const child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  }
  return target;
}

function resolveUniqueOutputPath(targetDir, filename) {
  const cleanName = path.basename(String(filename || 'promptcut_video.mp4').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_'));
  const ext = path.extname(cleanName) || '.mp4';
  const base = path.basename(cleanName, ext) || 'promptcut_video';
  let candidate = path.join(targetDir, `${base}${ext}`);
  let n = 2;
  while (fs.existsSync(candidate) && n < 9999) {
    candidate = path.join(targetDir, `${base}_${n}${ext}`);
    n += 1;
  }
  return { filePath: candidate, filename: path.basename(candidate) };
}

export async function saveExportedFileToOutputDir({ sourcePath = '', buffer = null, filename = 'promptcut_video.mp4', outputDir = '' }) {
  const targetDir = path.resolve(String(outputDir || getExportOutputDir() || DEFAULT_EXPORT_DIR));
  await fsp.mkdir(targetDir, { recursive: true });
  const unique = resolveUniqueOutputPath(targetDir, filename);
  if (sourcePath && fs.existsSync(sourcePath)) {
    await fsp.copyFile(sourcePath, unique.filePath);
  } else if (buffer) {
    await fsp.writeFile(unique.filePath, buffer);
  } else {
    throw new Error('Không có dữ liệu video để lưu.');
  }
  const stat = await fsp.stat(unique.filePath);
  return {
    savedPath: unique.filePath,
    savedDir: targetDir,
    filename: unique.filename,
    sizeMB: (stat.size / (1024 * 1024)).toFixed(2)
  };
}

export async function saveTextNoteToOutputDir({ filename = 'caption_hashtag.txt', content = '', outputDir = '' }) {
  const targetDir = path.resolve(String(outputDir || getExportOutputDir() || DEFAULT_EXPORT_DIR));
  await fsp.mkdir(targetDir, { recursive: true });
  const rawName = String(filename || '').trim() || 'caption_hashtag';
  const sanitized = path.basename(rawName.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')).replace(/\.+$/, '') || 'caption_hashtag';
  const finalName = sanitized.toLowerCase().endsWith('.txt') ? sanitized : `${sanitized}.txt`;
  const filePath = path.join(targetDir, finalName);
  await fsp.writeFile(filePath, String(content ?? ''), 'utf8');
  return {
    savedPath: filePath,
    savedDir: targetDir,
    filename: finalName
  };
}

// Cache uploaded media files: mediaId -> { filePath, ext, kind, hasAudio }
const mediaFileCache = new Map();
// Active & completed export jobs: jobId -> jobState
const exportJobs = new Map();

let nvencChecked = null;

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export async function checkNvencSupport() {
  if (nvencChecked !== null) return nvencChecked;
  const hasFfmpeg = await new Promise((resolve) => {
    execFile(FFMPEG_EXE, ['-version'], { windowsHide: true, timeout: 4000 }, (err) => resolve(!err));
  });
  if (!hasFfmpeg) {
    nvencChecked = { ffmpeg: false, nvenc: false, gpuName: '' };
    return nvencChecked;
  }
  const hasNvenc = await new Promise((resolve) => {
    execFile(
      FFMPEG_EXE,
      ['-hide_banner', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1:r=30', '-c:v', 'h264_nvenc', '-preset', 'p1', '-f', 'null', '-'],
      { windowsHide: true, timeout: 8000 },
      (err) => resolve(!err)
    );
  });
  const gpuName = await new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name', '--format=csv,noheader'],
      { windowsHide: true, timeout: 3000 },
      (err, stdout) => resolve(err ? '' : String(stdout || '').trim().split(/\r?\n/)[0] || '')
    );
  });
  nvencChecked = { ffmpeg: true, nvenc: hasNvenc, gpuName };
  return nvencChecked;
}

function queryGpuStats() {
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=utilization.gpu,utilization.encoder,utilization.decoder', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 1500 },
      (err, stdout) => {
        if (err) return resolve(null);
        const parts = String(stdout || '').trim().split(',').map((s) => Number(s.trim()));
        if (parts.length >= 2 && Number.isFinite(parts[0])) {
          resolve({
            gpu: parts[0],
            enc: Number.isFinite(parts[1]) ? parts[1] : 0,
            dec: Number.isFinite(parts[2]) ? parts[2] : 0
          });
        } else {
          resolve(null);
        }
      }
    );
  });
}

function probeMediaInfo(filePath) {
  return new Promise((resolve) => {
    execFile(
      FFPROBE_EXE,
      ['-v', 'error', '-show_entries', 'stream=codec_type,width,height,duration:format=duration', '-of', 'json', filePath],
      { windowsHide: true, timeout: 20000 },
      (err, stdout) => {
        if (err) return resolve({ hasAudio: false, width: 0, height: 0, duration: 0 });
        try {
          const parsed = JSON.parse(stdout || '{}');
          const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
          const hasAudio = streams.some((s) => s.codec_type === 'audio');
          const vStream = streams.find((s) => s.codec_type === 'video');
          const duration = Number(parsed?.format?.duration) || Number(vStream?.duration) || 0;
          resolve({
            hasAudio,
            width: Number(vStream?.width) || 0,
            height: Number(vStream?.height) || 0,
            duration: Number.isFinite(duration) && duration > 0 ? duration : 0
          });
        } catch {
          resolve({ hasAudio: false, width: 0, height: 0, duration: 0 });
        }
      }
    );
  });
}

export async function saveUploadedMedia({ mediaId, filename, kind, buffer, tempFilePath = '' }) {
  const safeId = String(mediaId || `m_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_');
  const ext = path.extname(filename || '').toLowerCase() || (kind === 'audio' ? '.mp3' : kind === 'image' ? '.png' : '.mp4');
  const mediaDir = path.join(TEMP_ROOT, 'media');
  await fsp.mkdir(mediaDir, { recursive: true });
  const filePath = path.join(mediaDir, `${safeId}${ext}`);
  if (tempFilePath && fs.existsSync(tempFilePath)) {
    await fsp.rename(tempFilePath, filePath).catch(async () => {
      await fsp.copyFile(tempFilePath, filePath);
      await fsp.unlink(tempFilePath).catch(() => {});
    });
  } else {
    await fsp.writeFile(filePath, buffer);
  }
  const info = await probeMediaInfo(filePath);
  const entry = {
    mediaId,
    filePath,
    ext,
    kind,
    hasAudio: kind === 'image' ? false : info.hasAudio,
    width: info.width,
    height: info.height,
    duration: info.duration || 0
  };
  mediaFileCache.set(mediaId, entry);
  return entry;
}

export function getUploadedMedia(mediaId) {
  const entry = mediaFileCache.get(mediaId);
  if (entry && fs.existsSync(entry.filePath)) return entry;
  return null;
}

export function checkUploadedMediaIds(mediaIds = []) {
  const present = [];
  for (const id of mediaIds) {
    if (getUploadedMedia(id)) present.push(id);
  }
  return present;
}

function buildAtempoChain(speed) {
  const parts = [];
  let s = clamp(Number(speed) || 1, 0.25, 4);
  while (s > 2.0) {
    parts.push('atempo=2.0');
    s /= 2.0;
  }
  while (s < 0.5) {
    parts.push('atempo=0.5');
    s /= 0.5;
  }
  if (Math.abs(s - 1) > 0.005) {
    parts.push(`atempo=${s.toFixed(4)}`);
  }
  return parts;
}

function buildColorFilterChain(clip) {
  const parts = [];
  const b = clamp((Number(clip.brightness ?? 1) - 1) * 0.5, -0.5, 0.5);
  const c = clamp(Number(clip.contrast ?? 1), 0.2, 2.5);
  const s = clamp(Number(clip.saturation ?? 1), 0, 3);
  if (Math.abs(b) > 0.01 || Math.abs(c - 1) > 0.01 || Math.abs(s - 1) > 0.01) {
    parts.push(`eq=brightness=${b.toFixed(3)}:contrast=${c.toFixed(3)}:saturation=${s.toFixed(3)}`);
  }
  switch (clip.filter) {
    case 'bw':
      parts.push('hue=s=0');
      break;
    case 'cinematic':
      parts.push('eq=contrast=1.12:saturation=0.92');
      break;
    case 'warm':
      parts.push('colorbalance=rs=0.06:gs=0.02:bs=-0.06');
      break;
    case 'cool':
      parts.push('colorbalance=rs=-0.06:gs=0.01:bs=0.08');
      break;
    case 'vivid':
      parts.push('eq=contrast=1.1:saturation=1.35');
      break;
    case 'vintage':
      parts.push('eq=contrast=0.95:saturation=0.75,colorbalance=rs=0.07:bs=-0.05');
      break;
    default:
      break;
  }
  return parts;
}

function runFfmpeg(args, { cwd, onTimeSec, job }) {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG_EXE, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    if (job) job.procs.add(proc);

    let stderrTail = '';
    proc.stdout.setEncoding('utf-8');
    proc.stdout.on('data', (chunk) => {
      if (!onTimeSec) return;
      const lines = chunk.split(/\r?\n/);
      for (const l of lines) {
        if (l.startsWith('out_time_us=')) {
          const us = Number(l.slice(12));
          if (Number.isFinite(us) && us >= 0) onTimeSec(us / 1_000_000);
        } else if (l.startsWith('out_time_ms=')) {
          const us = Number(l.slice(12));
          if (Number.isFinite(us) && us >= 0) onTimeSec(us / 1_000_000);
        }
      }
    });

    proc.stderr.setEncoding('utf-8');
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-1800);
    });

    proc.on('error', (err) => {
      if (job) job.procs.delete(proc);
      reject(err);
    });

    proc.on('close', (code) => {
      if (job) job.procs.delete(proc);
      if (job?.cancelled) return reject(new Error('Đã hủy xuất video.'));
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg lỗi (code ${code}): ${stderrTail.slice(-360)}`));
    });
  });
}

// Compute sequential timeline video clips (Group A transitions overlap by `overlapIn`, shortening total duration identically to xfade+acrossfade!)
function computeTimelineVideoClips(videoClips) {
  let cursor = 0;
  const out = [];
  for (let i = 0; i < (videoClips || []).length; i++) {
    const clip = videoClips[i];
    const speed = clamp(Number(clip.speed) || 1, 0.25, 4);
    const span = Math.max(0.1, (Number(clip.trimEnd) || 1) - (Number(clip.trimStart) || 0));
    const duration = span / speed;
    const transSpec = i > 0 ? getTransitionSpecNode(clip.transitionIn, i) : getTransitionSpecNode(null, 0);
    let overlapIn = 0;
    if (i > 0 && transSpec.group === 'A' && transSpec.duration > 0.02) {
      // Biên an toàn bắt buộc: không bao giờ vượt quá 1/3 độ dài segment ngắn hơn!
      overlapIn = Math.min(transSpec.duration, Math.max(0, out[i - 1].duration / 3), Math.max(0, duration / 3));
    }
    const start = Math.max(0, cursor - overlapIn);
    const end = start + duration;
    cursor = end;
    out.push({ clip, start, end, duration, speed, overlapIn, transSpec });
  }
  return out;
}

// Resolve Python executable for optional Demucs vocal stem separation (bgm_swap preset)
let cachedDemucsInfo = null;
export async function checkDemucsAvailable() {
  if (cachedDemucsInfo) return cachedDemucsInfo;
  const candidates = [
    path.join(ROOT_DIR, '.venv', 'Scripts', 'python.exe'),
    path.join(ROOT_DIR, '.venv', 'bin', 'python'),
    'python',
    'python3'
  ];
  for (const py of candidates) {
    if (py.includes(path.sep) && !fs.existsSync(py)) continue;
    const ok = await new Promise((resolve) => {
      execFile(py, ['-c', 'import demucs; print("ok")'], { timeout: 6000 }, (err, stdout) => {
        resolve(!err && String(stdout || '').includes('ok'));
      });
    });
    if (ok) {
      cachedDemucsInfo = { available: true, python: py };
      return cachedDemucsInfo;
    }
  }
  cachedDemucsInfo = { available: false, python: '' };
  return cachedDemucsInfo;
}

const demucsVocalCache = new Map(); // mediaId -> Promise<string | null> (path to vocals.wav)

async function separateVocalWithDemucs(media, job) {
  if (!media?.id || !media?.filePath) return null;
  const info = await checkDemucsAvailable();
  if (!info.available) return null;

  if (demucsVocalCache.has(media.id)) {
    const cachedPath = await demucsVocalCache.get(media.id).catch(() => null);
    if (cachedPath && fs.existsSync(cachedPath)) return cachedPath;
    demucsVocalCache.delete(media.id);
  }

  const task = (async () => {
    const cacheDir = path.join(TEMP_ROOT, 'demucs_cache', String(media.id).replace(/[^a-zA-Z0-9_-]+/g, '_'));
    await fsp.mkdir(cacheDir, { recursive: true });
    const srcWav = path.join(cacheDir, 'source.wav');
    const finalVocal = path.join(cacheDir, 'vocals.wav');
    if (fs.existsSync(finalVocal)) return finalVocal;

    if (job) job.label = '🎵 Demucs đang tách riêng Vocal khỏi nhạc gốc...';
    await runFfmpeg(
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', media.filePath, '-vn', '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', srcWav],
      { cwd: cacheDir, job }
    );

    const outDir = path.join(cacheDir, 'stems');
    await new Promise((resolve, reject) => {
      const proc = spawn(info.python, ['-m', 'demucs', '--two-stems=vocals', '-n', 'htdemucs', '-o', outDir, srcWav], {
        cwd: cacheDir,
        windowsHide: true
      });
      if (job) job.procs.add(proc);
      let stderrTail = '';
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (c) => { stderrTail = (stderrTail + c).slice(-800); });
      proc.on('error', (err) => {
        if (job) job.procs.delete(proc);
        reject(err);
      });
      proc.on('close', (code) => {
        if (job) job.procs.delete(proc);
        if (code === 0) resolve();
        else reject(new Error(`Demucs exit ${code}: ${stderrTail.slice(-240)}`));
      });
    });

    const candidateVocal = path.join(outDir, 'htdemucs', 'source', 'vocals.wav');
    if (fs.existsSync(candidateVocal)) {
      await fsp.copyFile(candidateVocal, finalVocal);
      await fsp.unlink(srcWav).catch(() => {});
      return finalVocal;
    }
    return null;
  })().catch(() => null);

  demucsVocalCache.set(media.id, task);
  return task;
}

// Build exact FFmpeg audio DSP filters for all 5 Voice Presets (independent pitch shift + studio EQ/FX!)
export function buildVoicePresetFilters(voiceFilter, effSpeed = 1, { demucsApplied = false } = {}) {
  const preset = String(voiceFilter?.preset || 'none').trim();
  const safeSpeed = clamp(Number(effSpeed) || 1, 0.25, 4);

  if (!preset || preset === 'none') {
    return {
      preset: 'none',
      tempoAndPitch: buildAtempoChain(safeSpeed),
      postFx: [],
      ambientNoiseDb: null,
      bgmVolOverride: null
    };
  }

  let pitchPct = Number(voiceFilter?.pitchPct);
  if (!Number.isFinite(pitchPct)) {
    if (preset === 'podcast_pro') pitchPct = -3;
    else if (preset === 'anime_stealth') pitchPct = 1.5;
    else if (preset === 'punchy_comedy') pitchPct = 3.5;
    else if (preset === 'bgm_swap') pitchPct = -2;
    else pitchPct = 0;
  }
  pitchPct = clamp(pitchPct, -12, 12);
  const pitchRatio = clamp(1 + pitchPct / 100, 0.85, 1.18);

  // Pitch shift decoupled from playback speed: asetrate shifts pitch+tempo by P, atempo(effSpeed/P) locks exact video duration!
  const tempoAndPitch = [];
  if (Math.abs(pitchRatio - 1) > 0.001) {
    const shiftedRate = Math.max(8000, Math.round(48000 * pitchRatio));
    tempoAndPitch.push(`asetrate=${shiftedRate}`, 'aresample=48000');
    const compTempo = clamp(safeSpeed / pitchRatio, 0.25, 4);
    tempoAndPitch.push(...buildAtempoChain(compTempo));
  } else {
    tempoAndPitch.push(...buildAtempoChain(safeSpeed));
  }

  const postFx = [];
  let ambientNoiseDb = null;
  let bgmVolOverride = null;

  if (preset === 'podcast_pro') {
    // Broadcast EQ: warm 120-220Hz, clean nasal 500Hz, crisp 4-8kHz + studio Compressor
    postFx.push(
      'highpass=f=75',
      'equalizer=f=165:t=q:w=1.0:g=4.5',
      'equalizer=f=500:t=q:w=1.5:g=-4.2',
      'equalizer=f=5600:t=q:w=0.85:g=4.5',
      'acompressor=threshold=-22dB:ratio=3.5:attack=10:release=140:makeup=3.0'
    );
  } else if (preset === 'anime_stealth') {
    // Ultra-short micro-reverb (18-22ms, clean room sheen) + subtle stereo width & Haas 8ms right-ear delay
    const rCenter = clamp(Number(voiceFilter?.reverbMs) || 20, 16, 26);
    const r1 = Math.max(12, Math.round(rCenter - 2));
    const r2 = Math.round(rCenter + 2);
    const haasMs = Math.round(clamp(Number(voiceFilter?.haasMs ?? 8), 0, 18));
    postFx.push(`aecho=0.88:0.86:${r1}|${r2}:0.16|0.10`, 'extrastereo=m=1.22');
    if (haasMs > 0) {
      postFx.push(`adelay=0|${haasMs}`);
    }
  } else if (preset === 'punchy_comedy') {
    // Deep low-cut highpass 95Hz + crisp presence 3.5kHz + airy top + punch compressor
    postFx.push(
      'highpass=f=95',
      'equalizer=f=3500:t=q:w=1.1:g=5.2',
      'equalizer=f=6000:t=q:w=0.9:g=2.0',
      'acompressor=threshold=-20dB:ratio=3.2:attack=10:release=120:makeup=2.5'
    );
  } else if (preset === 'bgm_swap') {
    // If Demucs wasn't installed, apply FFmpeg center-vocal focus (attenuate stereo side BGM while preserving center voice!)
    if (!demucsApplied) {
      postFx.push('highpass=f=90', 'lowpass=f=12500', 'stereotools=mlev=1.25:slev=0.32');
    } else {
      postFx.push('highpass=f=70');
    }
    // Apply subtle podcast_pro polish on the Vocal track
    postFx.push(
      'equalizer=f=165:t=q:w=1.0:g=3.0',
      'equalizer=f=500:t=q:w=1.5:g=-3.0',
      'equalizer=f=5600:t=q:w=0.85:g=3.2',
      'acompressor=threshold=-22dB:ratio=2.8:attack=12:release=145:makeup=2.2'
    );
    bgmVolOverride = clamp(Number(voiceFilter?.bgmVol ?? 0.1), 0.05, 0.25);
  } else if (preset === 'ambient_bed') {
    // Soft Room Tone / Pink Noise (-36dB to -40dB) + subtle Dynamic Normalization
    ambientNoiseDb = clamp(Number(voiceFilter?.noiseDb ?? -38), -44, -28);
    if (voiceFilter?.dynaudnorm !== false) {
      postFx.push('dynaudnorm=f=220:g=11:p=0.92:m=4.5:s=8');
    }
  }

  return { preset, tempoAndPitch, postFx, ambientNoiseDb, bgmVolOverride };
}

// Render audio mix cleanly for any export window [winStart, winEnd] with optional exportSpeed (BGM stays natural 1x!)
async function renderAudioMix({ computedVideos, audioClips, beepRanges = [], beepVolume = 0.4, voiceFilter = null, antiHash = true, antiUnoriginal = null, winStart = 0, winEnd, exportSpeed = 1, jobDir, job }) {
  const spd = clamp(Number(exportSpeed) || 1, 0.25, 4);
  const outDuration = Math.max(0.05, (winEnd - winStart) / spd);
  // Anti-Unoriginal v5.3 Audio Stealth: pitch shift (default +2% via audio_pitch_shift=1.02 or -1.8%) + podcast_pro EQ + subtle room-tone bed!
  const pitchShiftRatio = Number.isFinite(Number(antiUnoriginal?.audioPitchShift))
    ? clamp(Number(antiUnoriginal.audioPitchShift), 0.90, 1.10)
    : 1.02;
  const targetStealthPitchPct = Number(((pitchShiftRatio - 1) * 100).toFixed(2));
  const ambientLayerVol = antiHash
    ? clamp(
        Number.isFinite(Number(antiUnoriginal?.ambientLayerVolume))
          ? Number(antiUnoriginal.ambientLayerVolume)
          : 0.025,
        0,
        0.12
      )
    : 0;
  const effectiveVoiceFilter = (() => {
    if (!antiHash) return voiceFilter;
    const preset = String(voiceFilter?.preset || 'none').trim();
    if (!preset || preset === 'none') {
      return { ...(voiceFilter || {}), preset: 'podcast_pro', pitchPct: targetStealthPitchPct };
    }
    const p = Number(voiceFilter?.pitchPct);
    if (!Number.isFinite(p) || Math.abs(p) < 0.8) {
      return { ...voiceFilter, pitchPct: targetStealthPitchPct };
    }
    return voiceFilter;
  })();
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  const filterParts = [];
  const mixLabels = [];
  let inputIdx = 0;

  const activeBeeps = (Array.isArray(beepRanges) ? beepRanges : [])
    .filter((b) => b && b.enabled !== false)
    .map((b) => {
      const ovS = Math.max(winStart, Number(b.start) || 0);
      const ovE = Math.min(winEnd, Number(b.end) || 0);
      if (ovE - ovS < 0.02) return null;
      return {
        rawStart: ovS,
        rawEnd: ovE,
        outStart: Math.max(0, (ovS - winStart) / spd),
        outEnd: Math.min(outDuration, (ovE - winStart) / spd)
      };
    })
    .filter((b) => b && b.outEnd - b.outStart >= 0.02);

  // Build sequential video audio track via exact-duration concat / Group A acrossfade / Group B 0.04s de-click!
  const videoFilterParts = [];
  const videoSegInfos = []; // { label, dur, overlapInOut, groupIn }
  let hasRealVideoAudio = false;
  let timelineCursor = winStart;
  let segSeq = 0;

  const pushSilenceSeg = (durSec) => {
    if (durSec <= 0.002) return;
    const lbl = `vsil${segSeq++}`;
    videoFilterParts.push(`anullsrc=r=48000:cl=stereo,atrim=0:${durSec.toFixed(6)},asetpts=PTS-STARTPTS[${lbl}]`);
    videoSegInfos.push({ label: `[${lbl}]`, dur: durSec, overlapInOut: 0, groupIn: 'none' });
  };

  for (let itemIdx = 0; itemIdx < computedVideos.length; itemIdx++) {
    const item = computedVideos[itemIdx];
    const { clip, start, end, speed, overlapIn = 0, transSpec } = item;
    const s = Math.max(winStart, start);
    const e = Math.min(winEnd, end);
    if (e - s <= 0.015) continue;

    // Effective Group A overlap with previous segment inside this export window
    const actualOverlapTimeline = (videoSegInfos.length > 0 && overlapIn > 0.01 && start >= winStart - 0.005)
      ? Math.min(overlapIn, Math.max(0, timelineCursor - s))
      : 0;
    const overlapInOut = actualOverlapTimeline / spd;
    const groupIn = (videoSegInfos.length > 0 && start >= winStart - 0.005) ? (transSpec?.group || 'none') : 'none';

    if (s > timelineCursor + 0.005) {
      pushSilenceSeg((s - timelineCursor) / spd);
    }

    const sliceTimelineDur = e - s;
    const sliceOutDur = sliceTimelineDur / spd;
    const media = getUploadedMedia(clip.mediaId);
    const canPlayAudio = !clip.muted && (clip.volume ?? 1) > 0.01 && media && media.kind === 'video' && media.hasAudio;

    if (!canPlayAudio) {
      const lbl = `vsil${segSeq++}`;
      videoFilterParts.push(`anullsrc=r=48000:cl=stereo,atrim=0:${sliceOutDur.toFixed(6)},asetpts=PTS-STARTPTS[${lbl}]`);
      videoSegInfos.push({ label: `[${lbl}]`, dur: sliceOutDur, overlapInOut, groupIn });
      timelineCursor = Math.max(timelineCursor, e);
      continue;
    }

    hasRealVideoAudio = true;
    const localStart = s - start;
    const effSpeed = clamp(speed * spd, 0.25, 4);
    const srcStart = Math.max(0, (Number(clip.trimStart) || 0) + localStart * speed);
    const srcSpan = Math.max(0.05, sliceTimelineDur * speed);
    const coarse = Math.max(0, srcStart - 1.5);
    const fine = Math.max(0, srcStart - coarse);

    // Optional Demucs Vocal stem separation when bgm_swap preset + useDemucs is enabled
    let audioSourcePath = media.filePath;
    let demucsApplied = false;
    if (effectiveVoiceFilter?.preset === 'bgm_swap' && effectiveVoiceFilter?.useDemucs !== false) {
      const vocalStem = await separateVocalWithDemucs(media, job);
      if (vocalStem) {
        audioSourcePath = vocalStem;
        demucsApplied = true;
      }
    }

    if (coarse > 0.01) args.push('-ss', coarse.toFixed(3));
    args.push('-t', (fine + srcSpan + 0.25).toFixed(3), '-i', audioSourcePath);

    const vfx = buildVoicePresetFilters(effectiveVoiceFilter, effSpeed, { demucsApplied });
    const chain = [
      `[${inputIdx}:a]atrim=start=${fine.toFixed(3)}:duration=${srcSpan.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo`
    ];
    if (vfx.tempoAndPitch.length) chain.push(...vfx.tempoAndPitch);
    chain.push('asetpts=PTS-STARTPTS');
    if (vfx.postFx.length) chain.push(...vfx.postFx);

    const vol = clamp(clip.volume ?? 1, 0, 2);
    if (Math.abs(vol - 1) > 0.01) chain.push(`volume=${vol.toFixed(3)}`);

    if (Array.isArray(clip.muteRanges)) {
      for (const [ms, me] of clip.muteRanges) {
        const l1 = Math.max(0, (ms - srcStart) / effSpeed);
        const l2 = Math.max(0, (me - srcStart) / effSpeed);
        if (l2 > 0 && l1 < sliceOutDur) {
          chain.push(`volume=enable='between(t,${l1.toFixed(3)},${l2.toFixed(3)})':volume=0`);
        }
      }
    }
    for (const b of activeBeeps) {
      const ovS = Math.max(s, b.rawStart);
      const ovE = Math.min(e, b.rawEnd);
      if (ovE - ovS < 0.02) continue;
      const l1 = Math.max(0, (ovS - s) / spd);
      const l2 = Math.min(sliceOutDur, (ovE - s) / spd);
      if (l2 > l1) {
        chain.push(`volume=enable='between(t,${l1.toFixed(3)},${l2.toFixed(3)})':volume=0`);
      }
    }

    // Luôn khử tiếng tách âm thanh (audio micro-fade 0.03s) trên mọi mối cắt thẳng (Nhóm B overlay lẫn type="none"!)
    const hasPrevCut = videoSegInfos.length > 0 && start >= winStart - 0.005;
    const prevIsGroupA = groupIn === 'A' && overlapInOut > 0.015;
    const nextItem = computedVideos[itemIdx + 1];
    const hasNextCut = Boolean(nextItem && nextItem.start <= winEnd + 0.005 && nextItem.end > winStart + 0.015);
    const nextIsGroupA = Boolean(hasNextCut && nextItem.transSpec?.group === 'A' && (nextItem.overlapIn || 0) > 0.015);
    if (hasPrevCut && !prevIsGroupA && sliceOutDur > 0.10) {
      chain.push('afade=t=in:st=0:d=0.03');
    }
    if (hasNextCut && !nextIsGroupA && sliceOutDur > 0.10) {
      chain.push(`afade=t=out:st=${Math.max(0, sliceOutDur - 0.03).toFixed(4)}:d=0.03`);
    }

    // Lock each clip slice to exact sliceOutDur (48000Hz stereo normalized before acrossfade/concat!)
    chain.push(`apad,atrim=0:${sliceOutDur.toFixed(6)},asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo`);
    const lbl = `av${segSeq++}`;
    videoFilterParts.push(`${chain.join(',')}[${lbl}]`);
    videoSegInfos.push({ label: `[${lbl}]`, dur: sliceOutDur, overlapInOut, groupIn });
    timelineCursor = Math.max(timelineCursor, e);
    inputIdx += 1;
  }

  if (hasRealVideoAudio && videoSegInfos.length > 0) {
    filterParts.push(...videoFilterParts);
    if (videoSegInfos.length === 1) {
      mixLabels.push(videoSegInfos[0].label);
    } else {
      let curLbl = videoSegInfos[0].label;
      let accDur = videoSegInfos[0].dur;
      for (let k = 1; k < videoSegInfos.length; k++) {
        const seg = videoSegInfos[k];
        const nextLbl = k === videoSegInfos.length - 1 ? 'vtrack' : `avjoin_${k}`;
        const safeOverlap = seg.groupIn === 'A' && seg.overlapInOut > 0.015
          ? Math.min(seg.overlapInOut, accDur / 3, seg.dur / 3)
          : 0;
        if (safeOverlap > 0.015) {
          // Group A: exact acrossfade matching video xfade duration so audio stays 100% locked!
          filterParts.push(`${curLbl}${seg.label}acrossfade=d=${safeOverlap.toFixed(4)}:c1=tri:c2=tri[${nextLbl}]`);
          accDur = accDur + seg.dur - safeOverlap;
        } else {
          filterParts.push(`${curLbl}${seg.label}concat=n=2:v=0:a=1[${nextLbl}]`);
          accDur += seg.dur;
        }
        curLbl = `[${nextLbl}]`;
      }
      filterParts.push(`${curLbl}asetpts=PTS-STARTPTS,atrim=0:${outDuration.toFixed(6)}[vtrack_fin]`);
      mixLabels.push('[vtrack_fin]');
    }
  }

  // Mix Transition SFX (assets/transitions/sfx/*.wav) at exact cut points for BOTH Group A & Group B!
  for (let i = 1; i < computedVideos.length; i++) {
    const item = computedVideos[i];
    const spec = item.transSpec;
    if (!spec || spec.type === 'none' || !spec.sfx || spec.sfx === 'none') continue;
    if (item.start < winStart - 0.05 || item.start > winEnd + 0.05) continue;
    const sfxPath = resolveTransitionSfxPath(spec.sfx);
    if (!sfxPath) {
      console.warn(`[PromptCut Transition SFX] Thiếu file âm thanh "assets/transitions/sfx/${spec.sfx}.wav" -> bỏ qua SFX (không crash).`);
      continue;
    }
    const triggerTimeline = spec.group === 'B' ? Math.max(winStart, item.start - spec.duration / 2) : item.start;
    const delayMs = Math.max(0, Math.round(((triggerTimeline - winStart) / spd) * 1000));
    const sfxVol = clamp(Number(spec.sfxVolume ?? 0.25), 0, 1);
    if (sfxVol <= 0.001) continue;
    args.push('-i', sfxPath);
    const sfxLbl = `asfx_${inputIdx}`;
    filterParts.push(
      `[${inputIdx}:a]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo,volume=${sfxVol.toFixed(3)},adelay=${delayMs}|${delayMs},atrim=0:${outDuration.toFixed(6)}[${sfxLbl}]`
    );
    mixLabels.push(`[${sfxLbl}]`);
    inputIdx += 1;
  }

  const globalVfxMeta = buildVoicePresetFilters(effectiveVoiceFilter, 1);

  for (const aClip of (audioClips || [])) {
    if (aClip.muted || (aClip.volume ?? 0.8) <= 0.01) continue;
    const media = getUploadedMedia(aClip.mediaId);
    if (!media || !media.hasAudio) continue;

    const aStart = Math.max(0, Number(aClip.start) || 0);
    const aEnd = aClip.isBgm ? winEnd : aStart + (Number(aClip.duration) || (winEnd - winStart));
    const s = Math.max(winStart, aStart);
    const e = Math.min(winEnd, aEnd);
    const playDur = (e - s) / spd;
    if (playDur <= 0.05) continue;

    if (aClip.loop) {
      args.push('-stream_loop', '-1');
    }
    const trimS = Math.max(0, Number(aClip.trimStart) || 0) + (aClip.loop ? 0 : (s - aStart));
    if (trimS > 0.01 && !aClip.loop) {
      args.push('-ss', trimS.toFixed(3));
    }
    const srcReadDur = aClip.isBgm ? playDur + 0.1 : (e - s) + 0.1;
    args.push('-t', srcReadDur.toFixed(3), '-i', media.filePath);

    const rawVol = clamp(aClip.volume ?? 0.8, 0, 2);
    const vol = aClip.isBgm && globalVfxMeta.bgmVolOverride !== null
      ? clamp(globalVfxMeta.bgmVolOverride, 0.04, 0.35)
      : rawVol;
    const chain = [`[${inputIdx}:a]aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS`];
    if (!aClip.isBgm && Math.abs(spd - 1) > 0.005) {
      chain.push(...buildAtempoChain(spd), 'asetpts=PTS-STARTPTS');
    }
    if (Math.abs(vol - 1) > 0.01) chain.push(`volume=${vol.toFixed(3)}`);
    chain.push(`atrim=0:${playDur.toFixed(6)},asetpts=PTS-STARTPTS`);

    const delaySec = Math.max(0, (s - winStart) / spd);
    const lbl = `aa${inputIdx}`;
    if (delaySec > 0.002) {
      const rawLbl = `aaraw${inputIdx}`;
      const padLbl = `aapad${inputIdx}`;
      filterParts.push(`${chain.join(',')}[${rawLbl}]`);
      filterParts.push(`anullsrc=r=48000:cl=stereo,atrim=0:${delaySec.toFixed(6)},asetpts=PTS-STARTPTS[${padLbl}]`);
      filterParts.push(`[${padLbl}][${rawLbl}]concat=n=2:v=0:a=1,asetpts=PTS-STARTPTS,atrim=0:${outDuration.toFixed(6)}[${lbl}]`);
    } else {
      chain.push(`atrim=0:${outDuration.toFixed(6)}`);
      filterParts.push(`${chain.join(',')}[${lbl}]`);
    }
    mixLabels.push(`[${lbl}]`);
    inputIdx += 1;
  }

  // Generate 1000Hz TV censor beep track in FFmpeg for sensitive words
  // Note: FFmpeg `sine` defaults to 0.125 peak (-18dB), so scale by 8x (capped safely) to match WebAudio preview loudness!
  if (activeBeeps.length > 0) {
    const safeVol = clamp(Number(beepVolume) || 0.4, 0.05, 1.2);
    const sineGain = Math.min(7.2, safeVol * 8);
    const expr = activeBeeps
      .map((b) => `between(t,${b.outStart.toFixed(3)},${b.outEnd.toFixed(3)})`)
      .join('+');
    args.push('-f', 'lavfi', '-t', outDuration.toFixed(3), '-i', 'sine=frequency=1000:sample_rate=48000');
    const lbl = `abeep${inputIdx}`;
    filterParts.push(
      `[${inputIdx}:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,volume=volume='${sineGain.toFixed(3)}*min(1,${expr})':eval=frame,atrim=0:${outDuration.toFixed(6)}[${lbl}]`
    );
    mixLabels.push(`[${lbl}]`);
    inputIdx += 1;
  }

  // Ambient Bed / Anti-Unoriginal Room-Tone layer (0.02-0.03 soft band-limited pink noise to break audio fingerprint naturally!)
  if ((globalVfxMeta.ambientNoiseDb !== null || ambientLayerVol > 0.001) && mixLabels.length > 0) {
    const presetAmp = globalVfxMeta.ambientNoiseDb !== null ? Math.pow(10, globalVfxMeta.ambientNoiseDb / 20) : 0;
    const finalAmp = clamp(Math.max(presetAmp, ambientLayerVol), 0.002, 0.12);
    args.push('-f', 'lavfi', '-t', outDuration.toFixed(3), '-i', `anoisesrc=color=pink:sample_rate=48000:amplitude=${finalAmp.toFixed(6)}`);
    const nLbl = `aroom${inputIdx}`;
    filterParts.push(
      `[${inputIdx}:a]highpass=f=80,lowpass=f=3800,aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,atrim=0:${outDuration.toFixed(6)}[${nLbl}]`
    );
    mixLabels.push(`[${nLbl}]`);
    inputIdx += 1;
  }

  if (mixLabels.length === 0) return null;

  const outAudio = path.join(jobDir, 'mix.m4a');
  if (mixLabels.length === 1) {
    const cleanLabel = mixLabels[0].slice(1, -1);
    args.push('-filter_complex', filterParts.join(';'), '-map', `[${cleanLabel}]`);
  } else {
    filterParts.push(`${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:normalize=0,alimiter=limit=0.97[aout]`);
    args.push('-filter_complex', filterParts.join(';'), '-map', '[aout]');
  }
  args.push('-map_metadata', '-1', '-map_chapters', '-1', '-t', outDuration.toFixed(3), '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', outAudio);

  await runFfmpeg(args, { cwd: jobDir, job });
  return outAudio;
}

// Render one time-slice [winStart, winEnd] of the video using NVIDIA GPU (CUDA decode + NVENC encode + ASS burn-in)
function evaluateOverlayStateNode(ov, localTime) {
  const base = {
    x: clamp(Number(ov?.x ?? 0.5), -0.35, 1.35),
    y: clamp(Number(ov?.y ?? 0.5), -0.35, 1.35),
    scale: clamp(Number(ov?.scale ?? 0.48), 0.12, 1.6),
    rotation: clamp(Number(ov?.rotation ?? 0), -7200, 7200),
    opacity: clamp(Number(ov?.opacity ?? 0.15), 0.001, 1)
  };
  const kfs = Array.isArray(ov?.keyframes)
    ? [...ov.keyframes]
      .filter((k) => k && Number.isFinite(Number(k.time)))
      .sort((a, b) => Number(a.time) - Number(b.time))
    : [];
  if (!kfs.length) return base;
  const t = Math.max(0, Number(localTime) || 0);
  if (kfs.length === 1 || t <= Number(kfs[0].time)) {
    const k = kfs[0];
    return {
      x: clamp(Number(k.x ?? base.x), -0.35, 1.35),
      y: clamp(Number(k.y ?? base.y), -0.35, 1.35),
      scale: clamp(Number(k.scale ?? base.scale), 0.12, 1.6),
      rotation: clamp(Number(k.rotation ?? base.rotation), -7200, 7200),
      opacity: clamp(Number(k.opacity ?? base.opacity), 0.001, 1)
    };
  }
  const last = kfs[kfs.length - 1];
  if (t >= Number(last.time)) {
    return {
      x: clamp(Number(last.x ?? base.x), -0.35, 1.35),
      y: clamp(Number(last.y ?? base.y), -0.35, 1.35),
      scale: clamp(Number(last.scale ?? base.scale), 0.12, 1.6),
      rotation: clamp(Number(last.rotation ?? base.rotation), -7200, 7200),
      opacity: clamp(Number(last.opacity ?? base.opacity), 0.001, 1)
    };
  }
  for (let i = 0; i < kfs.length - 1; i += 1) {
    const k0 = kfs[i];
    const k1 = kfs[i + 1];
    const t0 = Number(k0.time);
    const t1 = Number(k1.time);
    if (t >= t0 && t <= t1) {
      const p = clamp((t - t0) / Math.max(0.0001, t1 - t0), 0, 1);
      const lerp = (a, b, fb) => {
        const va = Number.isFinite(Number(a)) ? Number(a) : fb;
        const vb = Number.isFinite(Number(b)) ? Number(b) : fb;
        return va + (vb - va) * p;
      };
      return {
        x: clamp(lerp(k0.x, k1.x, base.x), -0.35, 1.35),
        y: clamp(lerp(k0.y, k1.y, base.y), -0.35, 1.35),
        scale: clamp(lerp(k0.scale, k1.scale, base.scale), 0.12, 1.6),
        rotation: clamp(lerp(k0.rotation, k1.rotation, base.rotation), -7200, 7200),
        opacity: clamp(lerp(k0.opacity, k1.opacity, base.opacity), 0.001, 1)
      };
    }
  }
  return base;
}

function buildPiecewiseFfmpegExpr(pts, field, scaleFactor = 1, decimals = 3) {
  if (!pts.length) return '0';
  const vals = pts.map((p) => Number(p[field]) * scaleFactor);
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  if (Math.abs(maxV - minV) <= 0.0005 * Math.max(1, Math.abs(scaleFactor))) {
    return vals[0].toFixed(decimals);
  }
  const fmt = (n) => Number(n).toFixed(decimals);
  const terms = [];
  terms.push(`lt(t,${pts[0].t.toFixed(4)})*(${fmt(vals[0])})`);
  for (let i = 0; i < pts.length - 1; i += 1) {
    const t0 = pts[i].t;
    const t1 = pts[i + 1].t;
    const dt = t1 - t0;
    if (dt <= 0.0005) continue;
    const v0 = vals[i];
    const v1 = vals[i + 1];
    const segVal = Math.abs(v1 - v0) <= 0.0001
      ? fmt(v0)
      : `(${fmt(v0)}+(${fmt(v1 - v0)})*(t-${t0.toFixed(4)})/${dt.toFixed(4)})`;
    terms.push(`gte(t,${t0.toFixed(4)})*lt(t,${t1.toFixed(4)})*${segVal}`);
  }
  const last = pts[pts.length - 1];
  terms.push(`gte(t,${last.t.toFixed(4)})*(${fmt(vals[vals.length - 1])})`);
  return terms.join('+');
}

async function preparePrebakedOverlay({
  media,
  targetW,
  effOvSpd,
  fps,
  useNvenc,
  job
}) {
  const safeId = String(media.id || 'ov').replace(/[^a-zA-Z0-9_-]/g, '');
  const safeSpd = effOvSpd.toFixed(2).replace(/\./g, 'p');
  const cachePath = path.join(TEMP_ROOT, `ovcache_${safeId}_${targetW}w_${safeSpd}x_${fps}fps.mp4`);
  const rawDur = Math.max(0.2, Number(media.duration) || 10);
  const bakedDur = Math.max(0.15, rawDur / effOvSpd);

  if (fs.existsSync(cachePath)) {
    try {
      const st = fs.statSync(cachePath);
      if (st.size > 1024) {
        return { filePath: cachePath, duration: bakedDur };
      }
    } catch { /* rebuild */ }
  }

  await fsp.mkdir(TEMP_ROOT, { recursive: true });
  const tmpPath = `${cachePath}.${Date.now()}.tmp.mp4`;
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  if (useNvenc) args.push('-hwaccel', 'cuda');
  args.push(
    '-i', media.filePath,
    '-vf', `setpts=(PTS-STARTPTS)/${effOvSpd.toFixed(4)},fps=${fps},scale=${targetW}:-2:flags=fast_bilinear`,
    '-an'
  );
  if (useNvenc) {
    args.push('-c:v', 'h264_nvenc', '-preset', 'p1', '-rc', 'vbr', '-cq', '24', '-bf', '0', '-pix_fmt', 'yuv420p');
  } else {
    args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-bf', '0', '-pix_fmt', 'yuv420p');
  }
  args.push(tmpPath);

  await runFfmpeg(args, { cwd: TEMP_ROOT, job });
  try {
    await fsp.rename(tmpPath, cachePath);
  } catch {
    if (fs.existsSync(tmpPath)) {
      await fsp.copyFile(tmpPath, cachePath);
      await fsp.unlink(tmpPath).catch(() => {});
    }
  }
  return { filePath: cachePath, duration: bakedDur };
}

async function renderVideoChunk({
  chunkIndex,
  winStart,
  winEnd,
  partWindowStart = null,
  partWindowEnd = null,
  chunkGlobalOutOffsetSec = 0,
  exportSpeed = 1,
  antiHash = true,
  bgVideo = null,
  bgVideoOffsetSec = 0,
  computedVideos,
  overlayClips = [],
  prebakedOverlays = null,
  textClips,
  template,
  templatePngPath,
  watermarkSpritePath = '',
  globalFitMode,
  width,
  height,
  fps,
  bitrateK,
  useNvenc,
  jobDir,
  job,
  onProgressSec
}) {
  const spd = clamp(Number(exportSpeed) || 1, 0.25, 4);
  const chunkDur = Math.max(0.05, (winEnd - winStart) / spd);
  const vp = computeTemplateViewport(width, height, template);
  const bgColor = (template?.enabled ? template.bgColor : '#000000') || '#09090b';
  const bgHex = `0x${bgColor.replace('#', '').padEnd(6, '0').slice(0, 6)}`;

  // Generate chunk-local ASS karaoke subtitle file (scaled accurately by exportSpeed!)
  const assFilename = `chunk_${chunkIndex}.ass`;
  const hasSubs = Array.isArray(textClips) && textClips.some((tc) => {
    const s = Number(tc.start) || 0;
    const e = s + Math.max(0.2, Number(tc.duration) || 1);
    return e > winStart && s < winEnd;
  });
  if (hasSubs) {
    const assContent = buildAssSubtitles({
      textClips,
      width,
      height,
      template,
      windowStart: winStart,
      windowEnd: winEnd,
      partWindowStart,
      partWindowEnd,
      speedScale: spd
    });
    await fsp.writeFile(path.join(jobDir, assFilename), assContent, 'utf-8');
  }

  // Collect all clips overlapping [winStart, winEnd] and sub-split at zoom_crop / freeze_zoom boundaries
  const rawSlices = [];
  for (let idx = 0; idx < computedVideos.length; idx++) {
    const item = computedVideos[idx];
    const s = Math.max(winStart, item.start);
    const e = Math.min(winEnd, item.end);
    if (e - s <= 0.015) continue;
    const localStart = s - item.start;
    const sliceTimelineDur = e - s;
    const sliceOutDur = sliceTimelineDur / spd;
    const effSpeed = clamp(item.speed * spd, 0.25, 4);
    const srcStart = (Number(item.clip.trimStart) || 0) + localStart * item.speed;
    const srcDur = sliceTimelineDur * item.speed;
    // Preserve Group A / Group B transition metadata ONLY when this clip's true start sits inside this chunk!
    const startsInChunk = idx > 0 && item.start >= winStart - 0.005 && rawSlices.length > 0;
    rawSlices.push({
      ...item,
      speed: effSpeed,
      sliceOutDur,
      srcStart,
      srcDur,
      entryOverlapOut: startsInChunk && item.overlapIn > 0.01 ? (item.overlapIn / spd) : 0,
      entryTransSpec: startsInChunk ? item.transSpec : null,
      chunkCutOutSec: startsInChunk ? ((item.start - winStart) / spd) : null
    });
  }
  const activeSlices = rawSlices.flatMap((sl) => {
    const expanded = expandSliceForVisualCensors(sl);
    return expanded.map((ex, subIdx) => ({
      ...ex,
      entryOverlapOut: subIdx === 0 ? sl.entryOverlapOut : 0,
      entryTransSpec: subIdx === 0 ? sl.entryTransSpec : null,
      chunkCutOutSec: subIdx === 0 ? sl.chunkCutOutSec : null
    }));
  });

  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1'];
  const filters = [];
  let inputIdx = 0;
  const segLabels = [];
  let vcFilterSeq = 0;

  const bgMedia = bgVideo?.enabled && bgVideo?.mediaId ? getUploadedMedia(bgVideo.mediaId) : null;
  const hasBgVideo = Boolean(bgMedia && bgMedia.kind === 'video');
  const hasBgImage = Boolean(template?.bgImageDataUrl) && !hasBgVideo;
  const sliceWantsOuterBlur = (sl) =>
    Boolean(vp.enabled && !hasBgVideo && !hasBgImage && ((sl.clip.fitMode || globalFitMode || 'cover') === 'blur_bg' || template?.outerBlur));
  const anyFullCanvasBlur = vp.enabled && activeSlices.length > 0 && activeSlices.some(sliceWantsOuterBlur);

  for (let i = 0; i < activeSlices.length; i++) {
    const sl = activeSlices[i];
    const media = getUploadedMedia(sl.clip.mediaId);
    if (!media) continue;

    const srcW = Math.max(64, (media.width || 1280) & ~1);
    const srcH = Math.max(64, (media.height || 720) & ~1);
    let curStreamLbl = '';

    if (media.kind === 'image') {
      args.push('-loop', '1', '-t', sl.sliceOutDur.toFixed(3), '-i', media.filePath);
      curStreamLbl = `vraw${i}`;
      filters.push(`[${inputIdx}:v]setpts=(PTS-STARTPTS)/${sl.speed.toFixed(4)},fps=${fps}[${curStreamLbl}]`);
      inputIdx += 1;
    } else if (sl.freezeVc) {
      // 5. freeze_zoom: Grab 1 clean frame at start - 0.15s (before sensitive frame!) and apply smooth finite-EOF zoom!
      // Avoids FFmpeg zoompan's notorious infinite-last-frame-repeat bug when 2+ freeze_zoom slices feed into concat/xfade!
      const fv = sl.freezeVc;
      const freezeSec = Math.max(0, Number.isFinite(fv.freeze_at) ? fv.freeze_at : (fv.start - 0.15));
      const fullSpan = Math.max(0.05, fv.end - fv.start);
      const p0 = clamp((sl.srcStart - fv.start) / fullSpan, 0, 1);
      const p1 = clamp((sl.srcStart + sl.srcDur - fv.start) / fullSpan, 0, 1);
      const zFrom = clamp(Number(fv.zoom_from) || 1.0, 1.0, 1.5);
      const zTo = clamp(Number(fv.zoom_to) || 1.08, 1.0, 1.5);
      const segZ0 = zFrom + (zTo - zFrom) * p0;
      const segZ1 = zFrom + (zTo - zFrom) * p1;
      const fx = clamp(Number(fv.focus_x ?? 0.5), 0, 1);
      const fy = clamp(Number(fv.focus_y ?? 0.5), 0, 1);
      const safeOutDur = Math.max(0.05, Number(sl.sliceOutDur) || 0.2);
      const totalFrames = Math.max(2, Math.ceil(safeOutDur * fps));
      const zpScale = Math.min(1, 1280 / Math.max(srcW, srcH));
      const zpW = Math.max(64, Math.round(srcW * zpScale) & ~1);
      const zpH = Math.max(64, Math.round(srcH * zpScale) & ~1);

      // Frame-accurate hybrid seek to grab the exact clean frame at start - 0.15s (never an older keyframe or sensitive frame!)
      const fCoarse = Math.max(0, freezeSec - 1.5);
      const fFine = Math.max(0, freezeSec - fCoarse);
      if (fCoarse > 0.01) args.push('-ss', fCoarse.toFixed(3));
      args.push('-t', (fFine + 0.6).toFixed(3), '-i', media.filePath);
      curStreamLbl = `vfrz${i}`;
      const fGrab = fFine > 0.005
        ? `trim=start=${fFine.toFixed(3)},setpts=PTS-STARTPTS,trim=end_frame=1,setpts=PTS-STARTPTS`
        : `trim=end_frame=1,setpts=PTS-STARTPTS`;
      const zExpr = `${segZ0.toFixed(4)}+(${(segZ1 - segZ0).toFixed(4)})*min(1\\,t/${safeOutDur.toFixed(4)})`;
      filters.push(
        `[${inputIdx}:v]${fGrab},scale=${zpW}:${zpH}:flags=bicubic,` +
        `loop=loop=${Math.max(1, totalFrames - 1)}:size=1:start=0,setpts=N/(${fps}*TB),` +
        `scale=w='max(${zpW}\\,trunc(${zpW}*(${zExpr})/2)*2)':h='max(${zpH}\\,trunc(${zpH}*(${zExpr})/2)*2)':eval=frame:flags=bicubic,` +
        `crop=${zpW}:${zpH}:x='max(0\\,min(iw-${zpW}\\,(iw-${zpW})*${fx.toFixed(4)}))':y='max(0\\,min(ih-${zpH}\\,(ih-${zpH})*${fy.toFixed(4)}))',` +
        `setsar=1,fps=${fps},trim=duration=${safeOutDur.toFixed(4)},setpts=PTS-STARTPTS[${curStreamLbl}]`
      );
      inputIdx += 1;
    } else {
      // Frame-accurate hybrid seek: fast coarse input seek before -i + exact filtergraph trim (zero output -ss bug, zero keyframe overlap!)
      const coarse = Math.max(0, sl.srcStart - 1.5);
      const fineTrimSec = Math.max(0, sl.srcStart - coarse);
      if (useNvenc) {
        args.push('-hwaccel', 'cuda');
      }
      if (coarse > 0.01) {
        args.push('-ss', coarse.toFixed(3));
      }
      args.push('-t', Math.max(0.1, fineTrimSec + sl.srcDur + 0.25).toFixed(3), '-i', media.filePath);
      curStreamLbl = `vraw${i}`;
      const trimFilter = fineTrimSec > 0.005
        ? `trim=start=${fineTrimSec.toFixed(3)}:duration=${sl.srcDur.toFixed(3)}`
        : `trim=start=0:duration=${sl.srcDur.toFixed(3)}`;
      filters.push(`[${inputIdx}:v]${trimFilter},setpts=(PTS-STARTPTS)/${sl.speed.toFixed(4)},fps=${fps}[${curStreamLbl}]`);
      inputIdx += 1;

      // Apply spatial visual_censor overlays (patch, box_blur, sticker) in source-video coordinate space
      for (const vc of (sl.overlayVcs || [])) {
        const enS = Math.max(0, (vc.start - sl.srcStart) / sl.speed);
        const enE = Math.min(sl.sliceOutDur, (vc.end - sl.srcStart) / sl.speed);
        if (enE - enS <= 0.01) continue;
        const enableExpr = `between(t,${enS.toFixed(3)},${enE.toFixed(3)})`;
        const nextLbl = `vvc${vcFilterSeq++}`;

        if (vc.action === 'patch') {
          const px = Math.max(0, Math.min(srcW - 4, Math.round(clamp(vc.x || 0, 0, 0.98) * srcW)));
          const py = Math.max(0, Math.min(srcH - 4, Math.round(clamp(vc.y || 0, 0, 0.98) * srcH)));
          const pw = Math.max(4, Math.min(srcW - px, Math.round(clamp(vc.w || 0.2, 0.02, 1) * srcW)));
          const ph = Math.max(4, Math.min(srcH - py, Math.round(clamp(vc.h || 0.15, 0.02, 1) * srcH)));
          const ffColor = vc.color === 'auto'
            ? await probeAutoPatchHex(media.filePath, Math.min(vc.end - 0.05, vc.start + 0.1), vc, srcW, srcH)
            : hexToFfmpegColor(vc.color, '0xFFFFFF');
          let patchChain = `[${curStreamLbl}]drawbox=x=${px}:y=${py}:w=${pw}:h=${ph}:color=${ffColor}@1:t=fill:enable='${enableExpr}'`;
          if (vc.text) {
            const txtColor = vc.text_color ? hexToFfmpegColor(vc.text_color, '0x111111') : (ffColor === '0x000000' ? '0xFFFFFF' : '0x111111');
            const fs = Math.max(14, Math.round(Math.min(ph * 0.52, pw / Math.max(1, vc.text.length * 0.62))));
            patchChain += `,drawtext=text='${escapeDrawtext(vc.text)}':x=${px}+(${pw}-text_w)/2:y=${py}+(${ph}-text_h)/2:fontsize=${fs}:fontcolor=${txtColor}:enable='${enableExpr}'`;
          }
          filters.push(`${patchChain}[${nextLbl}]`);
          curStreamLbl = nextLbl;
        } else if (vc.action === 'box_blur') {
          const bx = Math.max(0, Math.min(srcW - 8, Math.round(clamp(vc.x || 0.15, 0, 0.96) * srcW) & ~1));
          const by = Math.max(0, Math.min(srcH - 8, Math.round(clamp(vc.y || 0.15, 0, 0.96) * srcH) & ~1));
          const bw = Math.max(8, Math.min(srcW - bx, Math.round(clamp(vc.w || 0.3, 0.03, 1) * srcW) & ~1));
          const bh = Math.max(8, Math.min(srcH - by, Math.round(clamp(vc.h || 0.18, 0.03, 1) * srcH) & ~1));
          const bBase = `vbb_${vcFilterSeq}`;
          const bCrop = `vbc_${vcFilterSeq}`;
          const bFx = `vbf_${vcFilterSeq}`;
          filters.push(`[${curStreamLbl}]split[${bBase}][${bCrop}]`);
          if (vc.mode === 'pixelate') {
            const pW = Math.max(4, Math.round(bw / 12) & ~1);
            const pH = Math.max(4, Math.round(bh / 12) & ~1);
            filters.push(`[${bCrop}]crop=${bw}:${bh}:${bx}:${by},scale=${pW}:${pH}:flags=neighbor,scale=${bw}:${bh}:flags=neighbor[${bFx}]`);
          } else {
            const sigma = clamp(Number(vc.sigma) || 18, 4, 40);
            filters.push(`[${bCrop}]crop=${bw}:${bh}:${bx}:${by},gblur=sigma=${sigma.toFixed(1)}[${bFx}]`);
          }
          filters.push(`[${bBase}][${bFx}]overlay=x=${bx}:y=${by}:enable='${enableExpr}'[${nextLbl}]`);
          curStreamLbl = nextLbl;
        } else if (vc.action === 'sticker') {
          const stkPath = resolveStickerPngPath(vc.asset);
          if (stkPath) {
            // Keep native sticker aspect ratio (1:1 for emojis) centered inside [x, y, w, h] so stickers stay round on 16:9!
            const sx = Math.max(0, Math.min(srcW - 8, Math.round(clamp(vc.x || 0.35, 0, 0.96) * srcW)));
            const sy = Math.max(0, Math.min(srcH - 8, Math.round(clamp(vc.y || 0.35, 0, 0.96) * srcH)));
            const sw = Math.max(8, Math.min(srcW - sx, Math.round(clamp(vc.w || 0.22, 0.04, 1) * srcW)));
            const sh = Math.max(8, Math.min(srcH - sy, Math.round(clamp(vc.h || 0.18, 0.04, 1) * srcH)));
            const { w: natW, h: natH } = readPngDimensions(stkPath);
            const fit = Math.min(sw / natW, sh / natH);
            const drawW = Math.max(8, Math.min(srcW, Math.round(natW * fit) & ~1));
            const drawH = Math.max(8, Math.min(srcH, Math.round(natH * fit) & ~1));
            const drawX = Math.max(0, Math.min(srcW - drawW, Math.round(sx + (sw - drawW) / 2)));
            const drawY = Math.max(0, Math.min(srcH - drawH, Math.round(sy + (sh - drawH) / 2)));
            args.push('-i', stkPath);
            const stkInIdx = inputIdx;
            inputIdx += 1;
            const stkScaled = `vstk_${vcFilterSeq}`;
            filters.push(`[${stkInIdx}:v]scale=${drawW}:${drawH}:flags=lanczos[${stkScaled}]`);
            filters.push(`[${curStreamLbl}][${stkScaled}]overlay=x=${drawX}:y=${drawY}:format=auto:enable='${enableExpr}'[${nextLbl}]`);
            curStreamLbl = nextLbl;
          }
        }
      }

      // 1. zoom_crop: Off-center punch-in zoom pushing censored edge completely out of frame!
      if (sl.zoomVc) {
        const zv = sl.zoomVc;
        const z = clamp(Number(zv.zoom) || 1.32, 1.05, 3.0);
        const cw = Math.max(16, Math.min(srcW, Math.round(srcW / z) & ~1));
        const ch = Math.max(16, Math.min(srcH, Math.round(srcH / z) & ~1));
        const cx = Math.round(clamp((zv.focus_x ?? 0.5) * srcW - cw / 2, 0, srcW - cw));
        const cy = Math.round(clamp((zv.focus_y ?? 0.5) * srcH - ch / 2, 0, srcH - ch));
        const nextLbl = `vzc${vcFilterSeq++}`;
        filters.push(`[${curStreamLbl}]crop=${cw}:${ch}:${cx}:${cy},scale=${srcW}:${srcH}:flags=bicubic,setsar=1[${nextLbl}]`);
        curStreamLbl = nextLbl;
      }

      // 2. visual_remix (v5.3): Applied strictly AFTER visual_censor & BEFORE 9:16 canvas / Title / Sub / Watermark!
      // Video-only split + overlay=enable='between(t,enS,enE)' -> NEVER cuts/re-concats audio stream (zero desync, zero clicks!)
      const activeRemixes = Array.isArray(sl.clip?.visualRemixes)
        ? sl.clip.visualRemixes.filter((vr) => vr && vr.enabled !== false && vr.end > sl.srcStart + 0.02 && vr.start < sl.srcStart + sl.srcDur - 0.02)
        : [];
      if (activeRemixes.length > 0) {
        // Group identical static hflip+zoom intervals into 1 shared split+overlay for blazing speed!
        const hflipGroups = new Map(); // zoomKey -> { zoom, exprs: [] }
        const dynamicRemixes = [];
        for (const vr of activeRemixes) {
          const enS = Math.max(0, (vr.start - sl.srcStart) / sl.speed);
          const enE = Math.min(sl.sliceOutDur, (vr.end - sl.srcStart) / sl.speed);
          if (enE - enS <= 0.02) continue;
          if (vr.action === 'hflip') {
            const z = clamp(Number(vr.zoom) || 1.06, 1.0, 1.35);
            const zKey = z.toFixed(3);
            if (!hflipGroups.has(zKey)) hflipGroups.set(zKey, { zoom: z, exprs: [] });
            hflipGroups.get(zKey).exprs.push(`between(t,${enS.toFixed(4)},${enE.toFixed(4)})`);
          } else {
            dynamicRemixes.push({ vr, enS, enE });
          }
        }

        for (const grp of hflipGroups.values()) {
          const zW = Math.max(srcW, Math.round(srcW * grp.zoom) & ~1);
          const zH = Math.max(srcH, Math.round(srcH * grp.zoom) & ~1);
          const bLbl = `vrmxb_${vcFilterSeq}`;
          const fLbl = `vrmxf_${vcFilterSeq}`;
          const fxLbl = `vrmxo_${vcFilterSeq}`;
          const nextLbl = `vrmx_${vcFilterSeq++}`;
          const enExpr = grp.exprs.join('+');
          filters.push(`[${curStreamLbl}]split=2[${bLbl}][${fLbl}]`);
          filters.push(`[${fLbl}]hflip,scale=${zW}:${zH}:flags=bicubic,crop=${srcW}:${srcH}:(iw-${srcW})/2:(ih-${srcH})/2,setsar=1[${fxLbl}]`);
          filters.push(`[${bLbl}][${fxLbl}]overlay=0:0:enable='${enExpr}'[${nextLbl}]`);
          curStreamLbl = nextLbl;
        }

        for (const { vr, enS, enE } of dynamicRemixes) {
          const span = Math.max(0.05, enE - enS);
          const prog = `min(1\\,max(0\\,(t-${enS.toFixed(4)})/${span.toFixed(4)}))`;
          const bLbl = `vrmxb_${vcFilterSeq}`;
          const fLbl = `vrmxf_${vcFilterSeq}`;
          const fxLbl = `vrmxo_${vcFilterSeq}`;
          const nextLbl = `vrmx_${vcFilterSeq++}`;
          const enExpr = `between(t,${enS.toFixed(4)},${enE.toFixed(4)})`;

          filters.push(`[${curStreamLbl}]split=2[${bLbl}][${fLbl}]`);
          if (vr.action === 'hflip_pan') {
            const z = clamp(Number(vr.zoom) || 1.07, 1.03, 1.35);
            const zW = Math.max(srcW + 4, Math.round(srcW * z) & ~1);
            const zH = Math.max(srcH + 4, Math.round(srcH * z) & ~1);
            const isRtl = vr.pan === 'right_to_left';
            const panX = isRtl
              ? `(iw-${srcW})*(1-${prog})`
              : `(iw-${srcW})*${prog}`;
            filters.push(
              `[${fLbl}]hflip,scale=${zW}:${zH}:flags=bicubic,` +
              `crop=${srcW}:${srcH}:x='max(0\\,min(iw-${srcW}\\,${panX}))':y='(ih-${srcH})/2',setsar=1[${fxLbl}]`
            );
          } else {
            // micro_zoom_in / micro_zoom_out: NO hflip (safe for text scenes!), smooth zoom from -> to
            const isOut = vr.action === 'micro_zoom_out';
            const zFrom = clamp(Number(vr.from) || (isOut ? 1.07 : 1.0), 1.0, 1.40);
            const zTo = clamp(Number(vr.to) || (isOut ? 1.0 : 1.07), 1.0, 1.40);
            const zExpr = `${zFrom.toFixed(4)}+(${(zTo - zFrom).toFixed(4)})*${prog}`;
            filters.push(
              `[${fLbl}]scale=w='max(${srcW}\\,trunc(${srcW}*(${zExpr})/2)*2)':h='max(${srcH}\\,trunc(${srcH}*(${zExpr})/2)*2)':eval=frame:flags=fast_bilinear,` +
              `crop=${srcW}:${srcH}:(iw-${srcW})/2:(ih-${srcH})/2,setsar=1[${fxLbl}]`
            );
          }
          filters.push(`[${bLbl}][${fxLbl}]overlay=0:0:enable='${enExpr}'[${nextLbl}]`);
          curStreamLbl = nextLbl;
        }
      }
    }

    const fitMode = sl.clip.fitMode || globalFitMode || 'cover';
    const baseChain = [`[${curStreamLbl}]`];

    if (sl.clip.flipH) baseChain.push('hflip');
    if (sl.clip.flipV) baseChain.push('vflip');
    const colorFilters = buildColorFilterChain(sl.clip);
    if (colorFilters.length) baseChain.push(...colorFilters);
    const basePrefix = baseChain.length > 1 ? `${baseChain[0]}${baseChain.slice(1).join(',')}` : baseChain[0];
    const sep = baseChain.length > 1 ? ',' : '';

    const lbl = `vseg${i}`;
    const wantsOuterBlur = sliceWantsOuterBlur(sl);

    // Helper: if anyFullCanvasBlur is active, every slice must emit full canvas (width x height) so concat matches cleanly!
    // When wantsOuterBlur is true, split source into [obg] (full 9:16 frosted blur backdrop matching preview blur(34px) brightness(0.42) saturate(1.12))
    // + [fgin] (inner 4:3 box rendered with the clip's exact fitMode: blur_bg / stretch / contain / cover + transforms!).
    let innerInputPrefix = basePrefix;
    let innerSep = sep;
    const outerBgLbl = `ob${i}`;
    if (wantsOuterBlur) {
      const outSmallW = Math.max(64, Math.round(width / 6) & ~1);
      const outSmallH = Math.max(64, Math.round(height / 6) & ~1);
      const obSrcW = Math.max(width, Math.round(width * 1.22) & ~1);
      const obSrcH = Math.max(height, Math.round(height * 1.22) & ~1);
      filters.push(`${basePrefix}${sep}split=2[obg${i}][fgin${i}]`);
      filters.push(
        `[obg${i}]scale=${obSrcW}:${obSrcH}:force_original_aspect_ratio=increase:flags=fast_bilinear,` +
        `crop=${width}:${height},scale=${outSmallW}:${outSmallH}:flags=fast_bilinear,` +
        `gblur=sigma=12,scale=${width}:${height}:flags=bicubic,` +
        `colorchannelmixer=rr=0.45:gg=0.45:bb=0.45,eq=saturation=1.12,setsar=1[${outerBgLbl}]`
      );
      innerInputPrefix = `[fgin${i}]`;
      innerSep = '';
    }

    const boxTargetLbl = anyFullCanvasBlur ? `box${i}` : lbl;
    const cScale = clamp(Number(sl.clip.scale) || 1, 0.25, 4);
    const cScaleX = clamp(Number(sl.clip.scaleX) || 1, 0.25, 4);
    const cScaleY = clamp(Number(sl.clip.scaleY) || 1, 0.25, 4);
    const posScale = vp.w / 720;
    const tx = Math.round((Number(sl.clip.x) || 0) * posScale);
    const ty = Math.round((Number(sl.clip.y) || 0) * posScale);
    const rotDeg = Number(sl.clip.rotation) || 0;
    const hasRot = Math.abs(rotDeg) > 0.1;
    const hasCustomTransform = Math.abs(cScale - 1) > 0.005 || Math.abs(cScaleX - 1) > 0.005 || Math.abs(cScaleY - 1) > 0.005 || tx !== 0 || ty !== 0 || hasRot;

    if (fitMode === 'blur_bg') {
      // Inner 4:3 box: bright creamy Gaussian blur + sharp centered foreground (with optional scale/stretch/pos/rotation!)
      const containS = Math.min(vp.w / srcW, vp.h / srcH);
      const fillsBoth = (srcW * containS) / vp.w > 0.92 && (srcH * containS) / vp.h > 0.92;
      const baseS = fillsBoth ? containS * 0.86 : containS;
      const fgW = Math.max(16, Math.round(srcW * baseS * cScale * cScaleX) & ~1);
      const fgH = Math.max(16, Math.round(srcH * baseS * cScale * cScaleY) & ~1);
      const blurSmallW = Math.max(64, Math.round(vp.w / 4) & ~1);
      const blurSmallH = Math.max(64, Math.round(vp.h / 4) & ~1);
      const rotFilter = hasRot ? `,format=rgba,rotate=${((rotDeg * Math.PI) / 180).toFixed(5)}:ow='rotw(iw)':oh='roth(ih)':c=none` : '';
      const oxExpr = hasRot ? `(W-w)/2+(${tx})` : String(Math.round((vp.w - fgW) / 2 + tx));
      const oyExpr = hasRot ? `(H-h)/2+(${ty})` : String(Math.round((vp.h - fgH) / 2 + ty));

      filters.push(`${innerInputPrefix}${innerSep}split=2[bg${i}][fg${i}]`);
      filters.push(`[bg${i}]scale=${vp.w}:${vp.h}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${vp.w}:${vp.h},scale=${blurSmallW}:${blurSmallH}:flags=fast_bilinear,gblur=sigma=8,scale=${vp.w}:${vp.h}:flags=bicubic,colorchannelmixer=rr=0.92:gg=0.92:bb=0.92,eq=saturation=1.08,setsar=1[b${i}]`);
      filters.push(`[fg${i}]scale=${fgW}:${fgH}:flags=bicubic,setsar=1${rotFilter}[f${i}]`);
      filters.push(`[b${i}][f${i}]overlay=x='${oxExpr}':y='${oyExpr}':shortest=1,setsar=1,trim=duration=${sl.sliceOutDur.toFixed(3)},setpts=PTS-STARTPTS[${boxTargetLbl}]`);
    } else if (fitMode === 'stretch' || hasCustomTransform) {
      if (fitMode === 'stretch' && !hasCustomTransform) {
        filters.push(
          `${innerInputPrefix}${innerSep}scale=${vp.w}:${vp.h}:flags=bilinear,setsar=1,trim=duration=${sl.sliceOutDur.toFixed(3)},setpts=PTS-STARTPTS[${boxTargetLbl}]`
        );
      } else {
        let baseW;
        let baseH;
        if (fitMode === 'stretch') {
          baseW = vp.w;
          baseH = vp.h;
        } else if (fitMode === 'contain') {
          const s = Math.min(vp.w / srcW, vp.h / srcH);
          baseW = srcW * s;
          baseH = srcH * s;
        } else {
          const s = Math.max(vp.w / srcW, vp.h / srcH);
          baseW = srcW * s;
          baseH = srcH * s;
        }
        const scaledW = Math.max(16, Math.round(baseW * cScale * cScaleX) & ~1);
        const scaledH = Math.max(16, Math.round(baseH * cScale * cScaleY) & ~1);
        const rotFilter = hasRot ? `,format=rgba,rotate=${((rotDeg * Math.PI) / 180).toFixed(5)}:ow='rotw(iw)':oh='roth(ih)':c=none` : '';
        const oxExpr = hasRot ? `(W-w)/2+(${tx})` : String(Math.round((vp.w - scaledW) / 2 + tx));
        const oyExpr = hasRot ? `(H-h)/2+(${ty})` : String(Math.round((vp.h - scaledH) / 2 + ty));
        filters.push(`${innerInputPrefix}${innerSep}scale=${scaledW}:${scaledH}:flags=bilinear,setsar=1${rotFilter}[vsc_${i}]`);
        filters.push(`color=c=black:s=${vp.w}x${vp.h}:r=${fps}:d=${sl.sliceOutDur.toFixed(3)}[vbg_${i}]`);
        filters.push(`[vbg_${i}][vsc_${i}]overlay=x='${oxExpr}':y='${oyExpr}':shortest=1,setsar=1,trim=duration=${sl.sliceOutDur.toFixed(3)},setpts=PTS-STARTPTS[${boxTargetLbl}]`);
      }
    } else if (fitMode === 'contain') {
      filters.push(
        `${innerInputPrefix}${innerSep}scale=${vp.w}:${vp.h}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bilinear,` +
        `pad=${vp.w}:${vp.h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,trim=duration=${sl.sliceOutDur.toFixed(3)},setpts=PTS-STARTPTS[${boxTargetLbl}]`
      );
    } else {
      // cover
      filters.push(
        `${innerInputPrefix}${innerSep}scale=${vp.w}:${vp.h}:force_original_aspect_ratio=increase:flags=bilinear,` +
        `crop=${vp.w}:${vp.h},setsar=1,trim=duration=${sl.sliceOutDur.toFixed(3)},setpts=PTS-STARTPTS[${boxTargetLbl}]`
      );
    }

  const buildAntiHash16x9Filter = (targetW, targetH, tOffSec) => {
    const tOff = Math.max(0, Number(tOffSec) || 0).toFixed(4);
    // Phá hash trực tiếp lên khung video giữa: zoom động 1.03x->1.07x chậm liên tục + dịch crop biên 3-5% + chỉnh nhẹ màu + hạt siêu mịn temporal!
    return (
      `scale=w='trunc(iw*(1.03+0.04*(0.5-0.5*cos(2*PI*(t+${tOff})/14)))/2)*2':` +
      `h='trunc(ih*(1.03+0.04*(0.5-0.5*cos(2*PI*(t+${tOff})/14)))/2)*2':eval=frame:flags=fast_bilinear,` +
      `crop=${targetW}:${targetH}:x='max(0\\,min(iw-${targetW}\\,(iw-${targetW})/2+(iw-${targetW})*0.42*sin(2*PI*(t+${tOff})/19)))':` +
      `y='max(0\\,min(ih-${targetH}\\,(ih-${targetH})/2+(ih-${targetH})*0.42*cos(2*PI*(t+${tOff})/23)))',` +
      `setsar=1,eq=contrast=1.04:saturation=1.06:brightness=0.01,noise=alls=3:allf=t`
    );
  };

  if (anyFullCanvasBlur) {
      let innerLbl = boxTargetLbl;
      if (antiHash) {
        const ahInner = `vah_in_${i}`;
        filters.push(`[${boxTargetLbl}]${buildAntiHash16x9Filter(vp.w, vp.h, chunkGlobalOutOffsetSec)}[${ahInner}]`);
        innerLbl = ahInner;
      }
      if (wantsOuterBlur) {
        filters.push(`[${outerBgLbl}][${innerLbl}]overlay=${vp.x}:${vp.y}:shortest=1,setsar=1,trim=duration=${sl.sliceOutDur.toFixed(3)},setpts=PTS-STARTPTS[${lbl}]`);
      } else {
        filters.push(`color=c=${bgHex}:s=${width}x${height}:r=${fps}:d=${sl.sliceOutDur.toFixed(3)}[sbg${i}]`);
        filters.push(`[sbg${i}][${innerLbl}]overlay=${vp.x}:${vp.y}:shortest=1,setsar=1,trim=duration=${sl.sliceOutDur.toFixed(3)},setpts=PTS-STARTPTS[${lbl}]`);
      }
    }

    segLabels.push({
      label: `[${lbl}]`,
      dur: sl.sliceOutDur,
      overlapOut: sl.entryOverlapOut || 0,
      transSpec: sl.entryTransSpec || null
    });
  }

  // Optional static 4:3 viral template PNG overlay (exact match to canvas header/footer!)
  let tplIdx = -1;
  if (template?.enabled && templatePngPath && fs.existsSync(templatePngPath)) {
    args.push('-i', templatePngPath);
    tplIdx = inputIdx;
    inputIdx += 1;
  }

  // Optional persistent Background Video input (continuous & auto-looped across ALL cut Parts, with custom Size/Scale/X/Y!)
  let bgVidIdx = -1;
  if (hasBgVideo && vp.enabled) {
    const bgSpd = clamp(Number(bgVideo.speed) || 1, 0.5, 2);
    const effBgSpd = clamp(bgSpd * spd, 0.25, 8);
    const bgDur = Math.max(0.2, Number(bgMedia.duration) || Number(bgVideo.duration) || 10);
    const globalStartSec = Math.max(0, winStart + (Number(bgVideoOffsetSec) || 0));
    const bgSeek = (globalStartSec * bgSpd) % bgDur;
    if (useNvenc) {
      args.push('-hwaccel', 'cuda');
    }
    args.push('-stream_loop', '-1', '-ss', bgSeek.toFixed(3), '-i', bgMedia.filePath);
    bgVidIdx = inputIdx;
    inputIdx += 1;

    const br = clamp(Number(bgVideo.brightness ?? 0.78), 0.15, 1.2);
    const blurPx = clamp(Number(bgVideo.blur) || 0, 0, 24);
    const userScale = clamp(Number(bgVideo.scale) || 1, 0.3, 2.5);
    const userScaleX = clamp(Number(bgVideo.scaleX) || 1, 0.3, 2.0);
    const userScaleY = clamp(Number(bgVideo.scaleY) || 1, 0.3, 2.0);
    const userOffX = Math.round((clamp(Number(bgVideo.x) || 0, -50, 50) / 100) * width);
    const userOffY = Math.round((clamp(Number(bgVideo.y) || 0, -50, 50) / 100) * height);
    const hasCustomBgSize =
      Math.abs(userScale - 1) > 0.005 ||
      Math.abs(userScaleX - 1) > 0.005 ||
      Math.abs(userScaleY - 1) > 0.005 ||
      userOffX !== 0 ||
      userOffY !== 0;

    const bgChain = [
      `[${bgVidIdx}:v]setpts=(PTS-STARTPTS)/${effBgSpd.toFixed(4)}`,
      `fps=${fps}`,
      `trim=duration=${chunkDur.toFixed(3)}`,
      'setpts=PTS-STARTPTS'
    ];

    if (hasCustomBgSize) {
      const bgSrcW = Math.max(64, bgMedia.width || 1080);
      const bgSrcH = Math.max(64, bgMedia.height || 1920);
      const bgCoverS = Math.max(width / bgSrcW, height / bgSrcH);
      const padMul = blurPx > 0.5 ? 1.08 : 1;
      const scaledW = Math.max(16, Math.round(bgSrcW * bgCoverS * userScale * userScaleX * padMul) & ~1);
      const scaledH = Math.max(16, Math.round(bgSrcH * bgCoverS * userScale * userScaleY * padMul) & ~1);
      bgChain.push(`scale=${scaledW}:${scaledH}:flags=fast_bilinear`);
      if (blurPx > 0.5) {
        const bW = Math.max(64, Math.round(scaledW / 5) & ~1);
        const bH = Math.max(64, Math.round(scaledH / 5) & ~1);
        const sigma = clamp(blurPx * 0.45, 0.8, 12);
        bgChain.push(`scale=${bW}:${bH}:flags=fast_bilinear`, `gblur=sigma=${sigma.toFixed(1)}`, `scale=${scaledW}:${scaledH}:flags=bicubic`);
      }
      if (Math.abs(br - 1) > 0.01) {
        bgChain.push(`colorchannelmixer=rr=${br.toFixed(3)}:gg=${br.toFixed(3)}:bb=${br.toFixed(3)}`);
      }
      bgChain.push('setsar=1');
      filters.push(`${bgChain.join(',')}[bgsc]`);
      const ox = Math.round((width - scaledW) / 2 + userOffX);
      const oy = Math.round((height - scaledH) / 2 + userOffY);
      filters.push(`color=c=${bgHex}:s=${width}x${height}:r=${fps}:d=${chunkDur.toFixed(3)}[bgbase]`);
      filters.push(`[bgbase][bgsc]overlay=x=${ox}:y=${oy}:shortest=1,setsar=1[bgcan]`);
    } else {
      bgChain.push(
        `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=fast_bilinear`,
        `crop=${width}:${height}`
      );
      if (blurPx > 0.5) {
        const bW = Math.max(64, Math.round(width / 5) & ~1);
        const bH = Math.max(64, Math.round(height / 5) & ~1);
        const sigma = clamp(blurPx * 0.45, 0.8, 12);
        bgChain.push(`scale=${bW}:${bH}:flags=fast_bilinear`, `gblur=sigma=${sigma.toFixed(1)}`, `scale=${width}:${height}:flags=bicubic`);
      }
      if (Math.abs(br - 1) > 0.01) {
        bgChain.push(`colorchannelmixer=rr=${br.toFixed(3)}:gg=${br.toFixed(3)}:bb=${br.toFixed(3)}`);
      }
      bgChain.push('setsar=1');
      filters.push(`${bgChain.join(',')}[bgcan]`);
    }
  }

  const boxW = anyFullCanvasBlur ? width : vp.w;
  const boxH = anyFullCanvasBlur ? height : vp.h;
  let composedLabel = 'vcomposed';
  if (segLabels.length === 0) {
    if (bgVidIdx !== -1) {
      if (tplIdx !== -1) {
        filters.push(`[bgcan][${tplIdx}:v]overlay=0:0:format=auto[${composedLabel}]`);
      } else {
        composedLabel = 'bgcan';
      }
    } else {
      filters.push(`color=c=${bgHex}:s=${width}x${height}:r=${fps}:d=${chunkDur.toFixed(3)}[${composedLabel}]`);
    }
  } else {
    let boxStream = segLabels[0].label;
    if (segLabels.length > 1) {
      // Chuẩn hóa bắt buộc TẤT CẢ segment TRƯỚC khi ghép chuyển cảnh: cùng độ phân giải (boxW x boxH), cùng SAR=1, cùng CFR fps, cùng yuv420p!
      const normLabels = segLabels.map((s, idx) => {
        const nLbl = `vnrm_${idx}`;
        filters.push(`${s.label}scale=${boxW}:${boxH}:flags=fast_bilinear,setsar=1,setpts=PTS-STARTPTS,fps=${fps},format=yuv420p[${nLbl}]`);
        return { ...s, normLbl: `[${nLbl}]` };
      });
      const hasGroupA = normLabels.some((s, idx) => idx > 0 && s.transSpec?.group === 'A' && s.overlapOut > 0.015);
      if (!hasGroupA) {
        filters.push(`${normLabels.map((s) => s.normLbl).join('')}concat=n=${normLabels.length}:v=1:a=0,setpts=PTS-STARTPTS,fps=${fps}[vbox]`);
        boxStream = '[vbox]';
      } else {
        let curLbl = normLabels[0].normLbl;
        let accDur = normLabels[0].dur;
        for (let k = 1; k < normLabels.length; k++) {
          const seg = normLabels[k];
          const outLbl = k === normLabels.length - 1 ? 'vbox' : `vxf_${k}`;
          const spec = seg.transSpec;
          const safeD = spec?.group === 'A' && seg.overlapOut > 0.015
            ? Math.min(seg.overlapOut, accDur / 3, seg.dur / 3)
            : 0;
          if (safeD > 0.015 && spec?.xfade) {
            const offset = Math.max(0.02, accDur - safeD);
            filters.push(
              `${curLbl}${seg.normLbl}xfade=transition=${spec.xfade}:duration=${safeD.toFixed(4)}:offset=${offset.toFixed(4)},fps=${fps}[${outLbl}]`
            );
            accDur = accDur + seg.dur - safeD;
          } else {
            filters.push(`${curLbl}${seg.normLbl}concat=n=2:v=1:a=0,setpts=PTS-STARTPTS,fps=${fps}[${outLbl}]`);
            accDur += seg.dur;
          }
          curLbl = `[${outLbl}]`;
        }
        boxStream = '[vbox]';
      }
    }

    // Group B Overlay Transitions (tv_static / glitch_rgb / film_burn): centered on cut point [t_cut - d/2, t_cut + d/2] with screen/lighten blend!
    let groupBSeq = 0;
    for (let i = 1; i < computedVideos.length; i++) {
      const item = computedVideos[i];
      const spec = item.transSpec;
      if (!spec || spec.group !== 'B' || !spec.overlay) continue;
      const maxSegDur = Math.min(item.duration / 3, computedVideos[i - 1].duration / 3);
      const ovDurOut = clamp(Math.min(spec.duration, maxSegDur) / spd, 0.08, 0.35);
      const cutOut = (item.start - winStart) / spd;
      const ovS = Math.max(0, cutOut - ovDurOut / 2);
      const ovE = Math.min(chunkDur, cutOut + ovDurOut / 2);
      if (ovE - ovS <= 0.02) continue;
      const ovPath = resolveTransitionOverlayPath(spec.overlay);
      if (!ovPath) continue;

      args.push('-i', ovPath);
      const tovIn = inputIdx;
      inputIdx += 1;

      const tovLbl = `tov_${groupBSeq}`;
      const blkLbl = `tblk_${groupBSeq}`;
      const ovFullLbl = `tovf_${groupBSeq}`;
      const baseNormLbl = `tbbase_${groupBSeq}`;
      const nextBoxLbl = `tbox_${groupBSeq}`;
      groupBSeq += 1;

      const actualDur = Math.max(0.04, ovE - ovS);
      const blendMode = spec.blend === 'lighten' ? 'lighten' : 'screen';

      filters.push(`${boxStream}setpts=PTS-STARTPTS,fps=${fps},format=yuv420p[${baseNormLbl}]`);
      filters.push(`color=c=black:s=${boxW}x${boxH}:r=${fps}:d=${chunkDur.toFixed(4)},format=yuv420p[${blkLbl}]`);
      filters.push(
        `[${tovIn}:v]fps=${fps},scale=${boxW}:${boxH}:flags=fast_bilinear,setsar=1,format=yuv420p,` +
        `trim=duration=${actualDur.toFixed(4)},setpts=PTS-STARTPTS+${ovS.toFixed(4)}/TB[${tovLbl}]`
      );
      filters.push(
        `[${blkLbl}][${tovLbl}]overlay=0:0:eof_action=pass:enable='between(t,${ovS.toFixed(4)},${ovE.toFixed(4)})',format=yuv420p[${ovFullLbl}]`
      );
      filters.push(
        `[${baseNormLbl}][${ovFullLbl}]blend=all_mode=${blendMode}:shortest=1:enable='between(t,${ovS.toFixed(4)},${ovE.toFixed(4)})'[${nextBoxLbl}]`
      );
      boxStream = `[${nextBoxLbl}]`;
    }

    // Phá hash trực tiếp lên khung video 16:9 ở giữa (chỉ tác động lên boxStream, KHÔNG đụng tiêu đề/watermark/sub/khung nền!)
    if (antiHash && !anyFullCanvasBlur) {
      const tOff = Math.max(0, Number(chunkGlobalOutOffsetSec) || 0).toFixed(4);
      const ahChain =
        `scale=w='trunc(iw*(1.03+0.04*(0.5-0.5*cos(2*PI*(t+${tOff})/14)))/2)*2':` +
        `h='trunc(ih*(1.03+0.04*(0.5-0.5*cos(2*PI*(t+${tOff})/14)))/2)*2':eval=frame:flags=fast_bilinear,` +
        `crop=${boxW}:${boxH}:x='max(0\\,min(iw-${boxW}\\,(iw-${boxW})/2+(iw-${boxW})*0.42*sin(2*PI*(t+${tOff})/19)))':` +
        `y='max(0\\,min(ih-${boxH}\\,(ih-${boxH})/2+(ih-${boxH})*0.42*cos(2*PI*(t+${tOff})/23)))',` +
        `setsar=1,eq=contrast=1.04:saturation=1.06:brightness=0.01,noise=alls=3:allf=t`;
      filters.push(`${boxStream}${ahChain}[vbox_ah]`);
      boxStream = '[vbox_ah]';
    }

    if (vp.enabled) {
      if (anyFullCanvasBlur) {
        if (tplIdx !== -1) {
          filters.push(`${boxStream}[${tplIdx}:v]overlay=0:0:format=auto[${composedLabel}]`);
        } else {
          composedLabel = boxStream.slice(1, -1);
        }
      } else {
        if (bgVidIdx === -1) {
          filters.push(`color=c=${bgHex}:s=${width}x${height}:r=${fps}:d=${chunkDur.toFixed(3)}[bgcan]`);
        }
        filters.push(`[bgcan]${boxStream}overlay=${vp.x}:${vp.y}:shortest=1[vcan]`);
        if (tplIdx !== -1) {
          filters.push(`[vcan][${tplIdx}:v]overlay=0:0:format=auto[${composedLabel}]`);
        } else {
          composedLabel = 'vcan';
        }
      }
    } else {
      composedLabel = boxStream.slice(1, -1);
    }
  }

  // Composite animated CapCut-style Keyframe Overlays on top of video & template (underneath subtitles!)
  if (Array.isArray(overlayClips) && overlayClips.length > 0) {
    let ovSeq = 0;
    for (const ov of overlayClips) {
      if (!ov || ov.enabled === false) continue;
      const media = getUploadedMedia(ov.mediaId);
      if (!media) continue;

      const fitAll = ov.fitToVideo !== false;
      const ovStart = fitAll ? 0 : Math.max(0, Number(ov.start) || 0);
      const ovDur = fitAll ? Math.max(0.1, Number(ov.duration) || 1, winEnd) : Math.max(0.1, Number(ov.duration) || 1);
      const ovS = Math.max(winStart, ovStart);
      const ovE = Math.min(winEnd, ovStart + ovDur);
      if (ovE - ovS <= 0.02) continue;

      const outS = Math.max(0, (ovS - winStart) / spd);
      const outE = Math.min(chunkDur, (ovE - winStart) / spd);
      const activeDur = Math.max(0.04, outE - outS);
      const clipSpd = clamp(Number(ov.speed) || 1, 0.25, 16);
      const effOvSpd = clamp(clipSpd * spd, 0.25, 24);

      // Build exact boundary-clamped keyframe points in chunk output time [outS, outE]
      const localS = Math.max(0, ovS - ovStart);
      const localE = Math.max(localS + 0.01, ovE - ovStart);
      const rawKfs = Array.isArray(ov.keyframes)
        ? [...ov.keyframes]
          .filter((k) => k && Number.isFinite(Number(k.time)))
          .sort((a, b) => Number(a.time) - Number(b.time))
        : [];

      // If overlay loops and its saved keyframes end before this Part's time window, seamlessly loop the KF cycle so Part 2/3/4 keep animating at full speed!
      const kfSpan = rawKfs.length >= 2 ? Number(rawKfs[rawKfs.length - 1].time) : 0;
      const shouldLoopKfs = ov.loop !== false && kfSpan >= 0.5 && localE > kfSpan + 0.1;
      const evalAt = (localT) => {
        if (!shouldLoopKfs) return evaluateOverlayStateNode(ov, localT);
        const modT = localT % kfSpan;
        return evaluateOverlayStateNode(ov, modT);
      };

      const chunkPts = [{ t: outS, ...evalAt(localS) }];
      if (shouldLoopKfs) {
        const firstCycle = Math.floor(localS / kfSpan);
        const lastCycle = Math.floor(localE / kfSpan);
        const stepSkip = Math.max(1, Math.ceil(((lastCycle - firstCycle + 1) * rawKfs.length) / 140));
        let idxCount = 0;
        for (let cyc = firstCycle; cyc <= lastCycle; cyc += 1) {
          const baseT = cyc * kfSpan;
          for (const kf of rawKfs) {
            idxCount += 1;
            if (stepSkip > 1 && idxCount % stepSkip !== 0) continue;
            const kt = baseT + Number(kf.time);
            if (kt > localS + 0.005 && kt < localE - 0.005) {
              const outT = (ovStart + kt - winStart) / spd;
              chunkPts.push({ t: clamp(outT, outS + 0.001, outE - 0.001), ...evalAt(kt) });
            }
          }
        }
      } else {
        for (const kf of rawKfs) {
          const kt = Number(kf.time);
          if (kt > localS + 0.005 && kt < localE - 0.005) {
            const outT = (ovStart + kt - winStart) / spd;
            chunkPts.push({ t: clamp(outT, outS + 0.001, outE - 0.001), ...evaluateOverlayStateNode(ov, kt) });
          }
        }
      }
      chunkPts.push({ t: outE, ...evalAt(localE) });

      const scales = chunkPts.map((p) => p.scale);
      const maxScale = Math.max(0.15, ...scales);
      const minScale = Math.min(...scales);
      const avgOpacity = clamp(
        chunkPts.reduce((acc, p) => acc + p.opacity, 0) / Math.max(1, chunkPts.length),
        0.001,
        1
      );
      const isStealthOpacity = avgOpacity <= 0.06;
      const rawBaseW = clamp(Math.round(width * maxScale) & ~1, 32, Math.round(width * 1.6) & ~1);
      // For stealth overlays (0.1%..6% opacity), cap internal rotate width at 320px for 10x+ faster CPU RGBA rotation with identical visual output!
      const baseW = isStealthOpacity ? Math.min(rawBaseW, 320) & ~1 : rawBaseW;
      const hasRotation = chunkPts.some((p) => Math.abs(p.rotation) > 0.2);
      const hasDynamicScale = !isStealthOpacity && (maxScale - minScale) > 0.004;

      const prebaked = prebakedOverlays?.get(ov.id) || null;
      const ovInputIdx = inputIdx;
      if (media.kind === 'image') {
        args.push('-loop', '1', '-t', activeDur.toFixed(3), '-i', media.filePath);
      } else if (prebaked) {
        const bakedDur = Math.max(0.15, prebaked.duration);
        const seekBaked = ov.loop !== false ? ((localS / spd) % bakedDur) : clamp(localS / spd, 0, Math.max(0.05, bakedDur - 0.05));
        if (ov.loop !== false) {
          args.push('-stream_loop', '-1', '-ss', seekBaked.toFixed(3), '-i', prebaked.filePath);
        } else {
          args.push('-ss', seekBaked.toFixed(3), '-i', prebaked.filePath);
        }
      } else {
        const rawDur = Math.max(0.2, Number(media.duration) || 10);
        const rawPos = (Number(ov.trimStart) || 0) + localS * clipSpd;
        const seekSrc = ov.loop !== false ? (rawPos % rawDur) : clamp(rawPos, 0, Math.max(0.05, rawDur - 0.1));
        if (ov.loop !== false) {
          args.push('-stream_loop', '-1', '-ss', seekSrc.toFixed(3), '-i', media.filePath);
        } else {
          args.push('-ss', seekSrc.toFixed(3), '-i', media.filePath);
        }
      }
      inputIdx += 1;

      const ovLbl = `ovk_${ovSeq}`;
      const nextComp = `vov_${ovSeq}`;
      ovSeq += 1;

      // Always run setpts/effOvSpd BEFORE fps so high-speed overlays (5x-16x) never decode/filter 10x redundant frames!
      const ovChain = prebaked
        ? [
            `[${ovInputIdx}:v]trim=duration=${activeDur.toFixed(3)}`,
            `setpts=PTS-STARTPTS+${outS.toFixed(4)}/TB`,
            `format=rgba`,
            `colorchannelmixer=aa=${avgOpacity.toFixed(4)}`
          ]
        : [
            `[${ovInputIdx}:v]setpts=(PTS-STARTPTS)/${effOvSpd.toFixed(4)}`,
            `fps=${fps}`,
            `trim=duration=${activeDur.toFixed(3)}`,
            `setpts=PTS-STARTPTS+${outS.toFixed(4)}/TB`,
            `scale=${baseW}:-2:flags=fast_bilinear`,
            `format=rgba`,
            `colorchannelmixer=aa=${avgOpacity.toFixed(4)}`
          ];

      if (hasRotation) {
        const rotExpr = buildPiecewiseFfmpegExpr(chunkPts, 'rotation', 1, 2);
        ovChain.push(`rotate=a='(${rotExpr})*PI/180':ow='ceil(hypot(iw,ih)/2)*2':oh='ceil(hypot(iw,ih)/2)*2':c=none:bilinear=${isStealthOpacity ? 0 : 1}`);
      }

      if (hasDynamicScale) {
        const scaleRatioPts = chunkPts.map((p) => ({ t: p.t, r: clamp(p.scale / maxScale, 0.08, 1) }));
        const ratioExpr = buildPiecewiseFfmpegExpr(scaleRatioPts, 'r', 1, 4);
        ovChain.push(`scale=w='max(32,trunc(iw*(${ratioExpr})/2)*2)':h='max(32,trunc(ih*(${ratioExpr})/2)*2)':flags=fast_bilinear:eval=frame`);
      }

      filters.push(`${ovChain.join(',')}[${ovLbl}]`);

      const xExpr = buildPiecewiseFfmpegExpr(chunkPts, 'x', width, 1);
      const yExpr = buildPiecewiseFfmpegExpr(chunkPts, 'y', height, 1);
      filters.push(
        `[${composedLabel}][${ovLbl}]overlay=x='(${xExpr})-overlay_w/2':y='(${yExpr})-overlay_h/2':eval=frame:format=auto:eof_action=pass:enable='between(t,${outS.toFixed(4)},${outE.toFixed(4)})'[${nextComp}]`
      );
      composedLabel = nextComp;
    }
  }

  // Composite bouncing full-screen Moving Watermark sprite (continuous across ALL parallel GPU chunks!)
  if (watermarkSpritePath && fs.existsSync(watermarkSpritePath) && template?.watermarkMove !== false && String(template?.watermark || '').trim()) {
    const { w: wmW, h: wmH } = readPngDimensions(watermarkSpritePath);
    const wmSpd = clamp(Number.isFinite(Number(template?.watermarkMoveSpeed)) ? Number(template.watermarkMoveSpeed) : 0.6, 0.1, 2.5);
    const marginX = Math.max(12, Math.round(width * 0.035));
    const marginY = Math.max(16, Math.round(height * 0.04));
    const xMin = marginX;
    const yMin = marginY;
    const spanX = Math.max(2, width - wmW - marginX * 2);
    const spanY = Math.max(2, height - wmH - marginY * 2);
    const vx = 0.11 * wmSpd * width;
    const vy = 0.068 * wmSpd * height;
    const phaseX = spanX * 0.25;
    const phaseY = spanY * 0.35;
    const twoX = 2 * spanX;
    const twoY = 2 * spanY;
    const tOff = Math.max(0, Number(chunkGlobalOutOffsetSec) || 0);

    args.push('-i', watermarkSpritePath);
    const wmInIdx = inputIdx;
    inputIdx += 1;

    const wmXExpr = `${xMin.toFixed(1)}+(${spanX.toFixed(1)}-abs(mod(${phaseX.toFixed(2)}+(t+${tOff.toFixed(4)})*${vx.toFixed(3)}\\,${twoX.toFixed(2)})-${spanX.toFixed(1)}))`;
    const wmYExpr = `${yMin.toFixed(1)}+(${spanY.toFixed(1)}-abs(mod(${phaseY.toFixed(2)}+(t+${tOff.toFixed(4)})*${vy.toFixed(3)}\\,${twoY.toFixed(2)})-${spanY.toFixed(1)}))`;
    filters.push(
      `[${composedLabel}][${wmInIdx}:v]overlay=x='${wmXExpr}':y='${wmYExpr}':eval=frame:format=auto[vwm]`
    );
    composedLabel = 'vwm';
  }

  // Burn ASS karaoke subtitles directly on top via libass!
  let finalVideoLabel = composedLabel;
  if (hasSubs) {
    filters.push(`[${composedLabel}]ass=${assFilename},format=yuv420p[vfinal]`);
    finalVideoLabel = 'vfinal';
  } else {
    filters.push(`[${composedLabel}]format=yuv420p[vfinal]`);
    finalVideoLabel = 'vfinal';
  }

  const outChunk = path.join(jobDir, `chunk_${chunkIndex}.mp4`);
  args.push('-filter_complex', filters.join(';'), '-map', `[${finalVideoLabel}]`, '-an', '-map_metadata', '-1', '-map_chapters', '-1', '-t', chunkDur.toFixed(3));

  if (useNvenc) {
    // Turbo NVIDIA RTX NVENC (p1 VBR without slow CUDA lookahead pass) + bf=0 for seamless zero-overlap chunk concat!
    args.push(
      '-c:v', 'h264_nvenc',
      '-preset', 'p1',
      '-rc', 'vbr',
      '-cq', '22',
      '-b:v', `${bitrateK}k`,
      '-maxrate', `${Math.round(bitrateK * 1.5)}k`,
      '-bufsize', `${Math.round(bitrateK * 2)}k`,
      '-bf', '0',
      '-video_track_timescale', '90000',
      '-fflags', '+genpts',
      '-avoid_negative_ts', 'make_zero',
      '-g', String(fps * 2),
      '-r', String(fps),
      '-pix_fmt', 'yuv420p'
    );
  } else {
    args.push(
      '-c:v', 'libx264',
      '-preset', 'superfast',
      '-crf', '22',
      '-bf', '0',
      '-video_track_timescale', '90000',
      '-fflags', '+genpts',
      '-avoid_negative_ts', 'make_zero',
      '-g', String(fps * 2),
      '-r', String(fps),
      '-pix_fmt', 'yuv420p'
    );
  }

  args.push(outChunk);
  await runFfmpeg(args, { cwd: jobDir, onTimeSec: onProgressSec, job });
  return outChunk;
}

// Detect silence gaps > minGapSec (0.35s) via subtitle word intervals (or FFmpeg silencedetect fallback)
// Detect REAL audio silence gaps > minGapSec (0.35s) via FFmpeg silencedetect,
// cross-checked against subtitle word spans so spoken words & B-roll are NEVER accidentally cut!
async function detectAudioSilenceIntervals(videoPath, startSec, spanSec, minGapSec = 0.35) {
  return new Promise((resolve) => {
    const args = [
      '-hide_banner', '-loglevel', 'info',
      '-ss', Math.max(0, startSec).toFixed(3),
      '-t', Math.max(0.2, spanSec).toFixed(3),
      '-i', videoPath,
      '-vn', '-af', `silencedetect=noise=-36dB:d=${minGapSec.toFixed(2)}`,
      '-f', 'null', '-'
    ];
    const proc = spawn(FFMPEG_EXE, args, { windowsHide: true });
    const silences = [];
    let curStart = null;
    let buf = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      resolve(silences);
    }, 20000);
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const ms = line.match(/silence_start:\s*([0-9.]+)/);
        if (ms) curStart = Number(ms[1]);
        const me = line.match(/silence_end:\s*([0-9.]+)/);
        if (me && curStart !== null) {
          const endVal = Number(me[1]);
          if (Number.isFinite(endVal) && endVal - curStart > minGapSec) {
            silences.push([curStart, endVal]);
          }
          curStart = null;
        }
      }
    });
    proc.on('error', () => { clearTimeout(timer); resolve(silences); });
    proc.on('close', () => { clearTimeout(timer); resolve(silences); });
  });
}

async function applyAutoSilenceTrimForWindow({
  computedVideos,
  textClips = [],
  beepRanges = [],
  winStartGlobal,
  winEndGlobal,
  minGapSec = 0.35,
  targetGapSec = 0.12
}) {
  const halfKeep = targetGapSec / 2; // 0.06s on each side -> 0.12s natural breath!
  const windowSpan = Math.max(0.1, winEndGlobal - winStartGlobal);

  // 1. Collect spoken word intervals from subtitles as a PROTECTION shield (never cut over any word Whisper heard!)
  const speechSpans = [];
  for (const tc of (textClips || [])) {
    const s = Number(tc.start) || 0;
    const e = s + Math.max(0.06, Number(tc.duration) || 0.2);
    if (e <= winStartGlobal + 0.02 || s >= winEndGlobal - 0.02) continue;
    if (Array.isArray(tc.words) && tc.words.length > 0) {
      for (const w of tc.words) {
        const ws = Math.max(winStartGlobal, (Number(w.start) || s) - 0.04);
        const we = Math.min(winEndGlobal, (Number(w.end) || (ws + 0.15)) + 0.04);
        if (we > ws + 0.02) speechSpans.push([ws, we]);
      }
    } else {
      speechSpans.push([Math.max(winStartGlobal, s - 0.04), Math.min(winEndGlobal, e + 0.04)]);
    }
  }
  speechSpans.sort((a, b) => a[0] - b[0]);
  const mergedSpeech = [];
  for (const [s, e] of speechSpans) {
    if (mergedSpeech.length > 0 && s <= mergedSpeech[mergedSpeech.length - 1][1] + 0.02) {
      mergedSpeech[mergedSpeech.length - 1][1] = Math.max(mergedSpeech[mergedSpeech.length - 1][1], e);
    } else {
      mergedSpeech.push([s, e]);
    }
  }

  // 2. ALWAYS measure REAL audio silence via FFmpeg silencedetect (never blindly trust subtitle gaps!)
  const rawSilences = [];
  for (const item of computedVideos) {
    const s = Math.max(winStartGlobal, item.start);
    const e = Math.min(winEndGlobal, item.end);
    if (e - s <= 0.6) continue;
    const media = getUploadedMedia(item.clip.mediaId);
    if (!media || media.kind !== 'video' || !media.hasAudio) continue;
    const localStart = s - item.start;
    const srcStart = (Number(item.clip.trimStart) || 0) + localStart * item.speed;
    const srcSpan = (e - s) * item.speed;
    const sils = await detectAudioSilenceIntervals(media.filePath, srcStart, srcSpan, minGapSec);
    for (const [ss, se] of sils) {
      const tS = Math.max(s, s + ss / item.speed);
      const tE = Math.min(e, s + se / item.speed);
      if (tE - tS > minGapSec) {
        rawSilences.push([tS, tE]);
      }
    }
  }

  if (rawSilences.length === 0) return null;

  // 3. Subtract any spoken subtitle intervals from each detected silence so quiet speech is NEVER clipped!
  const removeRanges = [];
  const MAX_SINGLE_SILENCE_GAP = 3.5; // Never wipe long intentional music/B-roll/dramatic pauses > 3.5s
  for (const [silS, silE] of rawSilences) {
    if (silE - silS > MAX_SINGLE_SILENCE_GAP) continue;
    // Clip against mergedSpeech
    let pieces = [[silS, silE]];
    for (const [spS, spE] of mergedSpeech) {
      if (spE <= silS) continue;
      if (spS >= silE) break;
      const nextPieces = [];
      for (const [pS, pE] of pieces) {
        if (spE <= pS || spS >= pE) {
          nextPieces.push([pS, pE]);
        } else {
          if (spS > pS) nextPieces.push([pS, spS]);
          if (spE < pE) nextPieces.push([spE, pE]);
        }
      }
      pieces = nextPieces;
      if (pieces.length === 0) break;
    }
    for (const [pS, pE] of pieces) {
      if (pE - pS > minGapSec) {
        const remS = pS + halfKeep;
        const remE = pE - halfKeep;
        if (remE - remS > 0.06) removeRanges.push([remS, remE]);
      }
    }
  }

  // Never cut inside a Group A/B transition window (±0.45s around any clip join)
  const transitionZones = computedVideos
    .slice(1)
    .filter((it) => it.transSpec && it.transSpec.type !== 'none')
    .map((it) => [it.start - 0.45, it.start + 0.45]);

  const candidateRemovals = removeRanges
    .filter(([rs, re]) => !transitionZones.some(([zs, ze]) => re > zs && rs < ze))
    .sort((a, b) => a[0] - b[0]);

  // Safety cap: total silence removed can never exceed 20% of the Part's duration
  const maxTotalCut = windowSpan * 0.20;
  let accumCut = 0;
  const safeRemovals = [];
  for (const [rs, re] of candidateRemovals) {
    const cutLen = re - rs;
    if (accumCut + cutLen > maxTotalCut) continue;
    safeRemovals.push([rs, re]);
    accumCut += cutLen;
  }

  if (safeRemovals.length === 0) return null;

  // Invert safeRemovals inside [winStartGlobal, winEndGlobal] -> keptRanges
  const keptRanges = [];
  let cur = winStartGlobal;
  for (const [rs, re] of safeRemovals) {
    if (rs > cur + 0.06) keptRanges.push([cur, rs]);
    cur = Math.max(cur, re);
  }
  if (winEndGlobal > cur + 0.06) keptRanges.push([cur, winEndGlobal]);
  if (keptRanges.length <= 1) return null;

  // Build compacted clips, subtitles & beeps starting at 0
  const newVideoClips = [];
  const rangeMap = []; // { origS, origE, newS }
  let newCursor = 0;

  for (let ri = 0; ri < keptRanges.length; ri++) {
    const [ks, ke] = keptRanges[ri];
    const rangeStartNew = newCursor;
    rangeMap.push({ origS: ks, origE: ke, newS: rangeStartNew });
    for (let ci = 0; ci < computedVideos.length; ci++) {
      const item = computedVideos[ci];
      const ovS = Math.max(ks, item.start);
      const ovE = Math.min(ke, item.end);
      if (ovE - ovS <= 0.03) continue;
      const isOriginalClipStart = Math.abs(ovS - item.start) <= 0.02 && newVideoClips.length > 0;
      const cCopy = structuredClone(item.clip);
      cCopy.id = `${item.clip.id}_st_${ri}_${ci}`;
      cCopy.trimStart = Number(((Number(item.clip.trimStart) || 0) + (ovS - item.start) * item.speed).toFixed(3));
      cCopy.trimEnd = Number(((Number(item.clip.trimStart) || 0) + (ovE - item.start) * item.speed).toFixed(3));
      if (!isOriginalClipStart) {
        cCopy.transitionIn = { type: 'none', duration: 0 };
      }
      newVideoClips.push(cCopy);
    }
    newCursor += (ke - ks);
  }

  const mapTime = (t) => {
    for (const r of rangeMap) {
      if (t >= r.origS && t <= r.origE) return r.newS + (t - r.origS);
      if (t < r.origS) return r.newS;
    }
    return newCursor;
  };

  const newTextClips = [];
  for (const tc of (textClips || [])) {
    const ts = Number(tc.start) || 0;
    const te = ts + Math.max(0.06, Number(tc.duration) || 0.2);
    if (te <= winStartGlobal || ts >= winEndGlobal) continue;
    const ns = mapTime(Math.max(winStartGlobal, ts));
    const ne = mapTime(Math.min(winEndGlobal, te));
    if (ne - ns <= 0.03) continue;
    const copy = structuredClone(tc);
    copy.start = Number(ns.toFixed(3));
    copy.duration = Number(Math.max(0.06, ne - ns).toFixed(3));
    if (Array.isArray(copy.words)) {
      copy.words = copy.words
        .map((w) => {
          const ws = mapTime(Math.max(winStartGlobal, Number(w.start) || ts));
          const we = mapTime(Math.min(winEndGlobal, Number(w.end) || te));
          return { ...w, start: Number(ws.toFixed(3)), end: Number(Math.max(ws + 0.04, we).toFixed(3)) };
        })
        .filter((w) => w.end > w.start);
    }
    newTextClips.push(copy);
  }

  const newBeeps = [];
  for (const b of (beepRanges || [])) {
    const bs = Number(b.start) || 0;
    const be = Number(b.end) || 0;
    if (be <= winStartGlobal || bs >= winEndGlobal) continue;
    const ns = mapTime(Math.max(winStartGlobal, bs));
    const ne = mapTime(Math.min(winEndGlobal, be));
    if (ne - ns <= 0.03) continue;
    newBeeps.push({ ...b, start: Number(ns.toFixed(3)), end: Number(ne.toFixed(3)) });
  }

  const newComputed = computeTimelineVideoClips(newVideoClips);
  const newDur = newComputed.reduce((acc, it) => Math.max(acc, it.end), 0);
  if (newDur <= 0.1) return null;

  return {
    computedVideos: newComputed,
    textClips: newTextClips,
    beepRanges: newBeeps,
    winStartGlobal: 0,
    winEndGlobal: newDur,
    trimmedCount: safeRemovals.length,
    savedSec: Number(((winEndGlobal - winStartGlobal) - newDur).toFixed(2))
  };
}

export async function startGpuExportJob(payload) {
  const {
    project = {},
    quality = '720p',
    fps = 30,
    width: reqWidth,
    height: reqHeight,
    templatePngBase64 = '',
    watermarkSpritePngBase64 = '',
    gpuWorkers = 5,
    exportStart = 0,
    exportEnd = null,
    exportSpeed = 1,
    antiHash = true,
    antiUnoriginal: reqAntiUnoriginal = null,
    bgVideoOffsetSec = 0,
    partLabel = ''
  } = payload;

  const antiUnoriginal = {
    enabled: Boolean(antiHash),
    autoSilenceTrim: Boolean(reqAntiUnoriginal?.autoSilenceTrim ?? project?.antiUnoriginal?.autoSilenceTrim ?? false),
    autoSmartFlip: Boolean(reqAntiUnoriginal?.autoSmartFlip ?? project?.antiUnoriginal?.autoSmartFlip ?? false),
    ambientLayerVolume: Number.isFinite(Number(reqAntiUnoriginal?.ambientLayerVolume ?? project?.antiUnoriginal?.ambientLayerVolume))
      ? clamp(Number(reqAntiUnoriginal?.ambientLayerVolume ?? project?.antiUnoriginal?.ambientLayerVolume), 0, 0.12)
      : 0.025,
    audioPitchShift: Number.isFinite(Number(reqAntiUnoriginal?.audioPitchShift ?? project?.antiUnoriginal?.audioPitchShift))
      ? clamp(Number(reqAntiUnoriginal?.audioPitchShift ?? project?.antiUnoriginal?.audioPitchShift), 0.90, 1.10)
      : 1.02
  };

  const cap = await checkNvencSupport();
  const useNvenc = Boolean(cap.nvenc);

  const computedVideos = computeTimelineVideoClips(project.videoClips || []);
  let videoDur = computedVideos.reduce((acc, it) => Math.max(acc, it.end), 0);
  let fullDuration = videoDur;
  for (const t of (project.textClips || [])) {
    fullDuration = Math.max(fullDuration, (Number(t.start) || 0) + (Number(t.duration) || 0));
  }
  if (videoDur <= 0.05) {
    for (const a of (project.audioClips || [])) {
      fullDuration = Math.max(fullDuration, (Number(a.start) || 0) + (Number(a.duration) || 0));
    }
  }
  if (fullDuration <= 0.05) {
    throw new Error('Timeline đang trống, không có nội dung để xuất.');
  }

  const winStartGlobal = clamp(Number(exportStart) || 0, 0, Math.max(0, fullDuration - 0.1));
  const winEndGlobal = exportEnd !== null && exportEnd !== undefined
    ? clamp(Number(exportEnd), winStartGlobal + 0.1, fullDuration)
    : fullDuration;

  // Khi bật Phá Hash TikTok (antiHash): bảo đảm tốc độ hiệu dụng tối thiểu 1.07x–1.15x (mặc định nâng lên 1.08x nếu đang để 1.0x!)
  let spd = clamp(Number(exportSpeed) || 1, 0.25, 4);
  if (antiHash) {
    const activeClips = computedVideos.filter((it) => it.end > winStartGlobal + 0.02 && it.start < winEndGlobal - 0.02);
    const minClipSpd = activeClips.length > 0
      ? Math.min(...activeClips.map((it) => clamp(Number(it.speed) || 1, 0.25, 4)))
      : 1;
    if (minClipSpd * spd < 1.07) {
      spd = clamp(Number((1.08 / minClipSpd).toFixed(3)), 1.07, 4);
    }
  }
  const rawSpan = Math.max(0.1, winEndGlobal - winStartGlobal);
  const totalDuration = Math.max(0.1, rawSpan / spd);

  const hd = quality === '1080' || quality === '1080p';
  const width = (Number(reqWidth) || (hd ? 1080 : 720)) & ~1;
  const height = (Number(reqHeight) || (hd ? 1920 : 1280)) & ~1;
  const safeFps = clamp(Number(fps) || 30, 15, 60);
  const bitrateK = hd ? 7500 : 4200;

  const jobId = `exp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const jobDir = path.join(TEMP_ROOT, jobId);
  await fsp.mkdir(jobDir, { recursive: true });

  // Write static 4:3 viral template PNG overlay if provided
  let templatePngPath = '';
  if (templatePngBase64) {
    const b64 = templatePngBase64.replace(/^data:image\/\w+;base64,/, '');
    templatePngPath = path.join(jobDir, 'template_overlay.png');
    await fsp.writeFile(templatePngPath, Buffer.from(b64, 'base64'));
  }

  // Write moving watermark PNG sprite if provided
  let watermarkSpritePath = '';
  if (watermarkSpritePngBase64 && project?.template?.watermarkMove !== false && String(project?.template?.watermark || '').trim()) {
    const b64 = watermarkSpritePngBase64.replace(/^data:image\/\w+;base64,/, '');
    watermarkSpritePath = path.join(jobDir, 'watermark_sprite.png');
    await fsp.writeFile(watermarkSpritePath, Buffer.from(b64, 'base64'));
  }

  // Pick optimal parallel GPU worker count to saturate 70-80% of RTX 2060 without starving
  const desiredWorkers = useNvenc ? clamp(Number(gpuWorkers) || 5, 1, 8) : 2;
  const numWorkers = totalDuration >= 12
    ? desiredWorkers
    : totalDuration >= 5
      ? Math.min(3, desiredWorkers)
      : 1;

  const safePartSuffix = partLabel ? `_${String(partLabel).replace(/[^a-zA-Z0-9_-]+/g, '')}` : '';
  const speedSuffix = Math.abs(spd - 1) > 0.005 ? `_${spd.toFixed(2).replace(/\.?0+$/, '')}x` : '';
  const job = {
    id: jobId,
    status: 'running',
    progress: 0.02,
    elapsedSec: 0,
    totalDuration,
    speedX: 0,
    gpuUtil: 0,
    encUtil: 0,
    workers: numWorkers,
    encoder: useNvenc ? `NVIDIA NVENC (${cap.gpuName || 'GPU'})` : 'CPU libx264',
    label: `Đang khởi chạy ${numWorkers} luồng GPU ${useNvenc ? 'NVENC' : 'CPU'} (${spd}x) + ghép ASS...`,
    outputPath: '',
    filename: `${(project.title || 'promptcut_video').replace(/[^a-zA-Z0-9_\-\u00C0-\u024F\u1E00-\u1EFF]+/g, '_')}${safePartSuffix}${speedSuffix}_${(project.aspectRatio || '9:16').replace(':', 'x')}.mp4`,
    sizeMB: '0',
    error: '',
    cancelled: false,
    procs: new Set(),
    startWall: Date.now()
  };
  exportJobs.set(jobId, job);

  // Run asynchronously so client can poll live progress + GPU%
  (async () => {
    let gpuTimer = null;
    if (useNvenc) {
      gpuTimer = setInterval(async () => {
        if (job.status !== 'running') return;
        const st = await queryGpuStats();
        if (st) {
          job.gpuUtil = Math.max(st.gpu, st.enc);
          job.encUtil = st.enc;
        }
      }, 450);
    }

    try {
      const workerDoneSec = new Array(numWorkers).fill(0);
      const updateProgress = () => {
        const doneSum = workerDoneSec.reduce((a, b) => a + b, 0);
        const wallSec = Math.max(0.08, (Date.now() - job.startWall) / 1000);
        const curTotal = Math.max(0.1, job.totalDuration || totalDuration);
        job.elapsedSec = Math.min(curTotal, doneSum);
        job.progress = clamp((doneSum / curTotal) * 0.94, 0.02, 0.95);
        job.speedX = Number((doneSum / wallSec).toFixed(1));
        const gpuTag = useNvenc && job.gpuUtil > 0 ? ` • GPU ${job.gpuUtil}%` : '';
        job.label = `Render ${numWorkers} luồng ${useNvenc ? 'NVENC' : 'CPU'}${gpuTag}${job.v53Summary || ''} • ${job.speedX}x (${job.elapsedSec.toFixed(1)}s/${curTotal.toFixed(1)}s)`;
      };

      // Pre-bake high-speed / high-res video overlays ONCE (cached across all Parts!) -> 10x-40x faster GPU export!
      const prebakedOverlays = new Map();
      const activeOverlays = Array.isArray(project.overlayClips) ? project.overlayClips : [];
      if (activeOverlays.length > 0) {
        const prepTasks = [];
        for (const ov of activeOverlays) {
          if (!ov || ov.enabled === false) continue;
          const media = getUploadedMedia(ov.mediaId);
          if (!media || media.kind !== 'video') continue;
          const clipSpd = clamp(Number(ov.speed) || 1, 0.25, 16);
          const effOvSpd = clamp(clipSpd * spd, 0.25, 24);
          const ovOpacity = clamp(Number(ov.opacity ?? 0.15), 0.001, 1);
          const isStealth = ovOpacity <= 0.06;
          const maxKfScale = Array.isArray(ov.keyframes) && ov.keyframes.length
            ? Math.max(0.15, ...ov.keyframes.map((k) => Number(k?.scale) || Number(ov.scale) || 0.48))
            : Math.max(0.15, Number(ov.scale) || 0.48);
          const rawTargetW = clamp(Math.round(width * maxKfScale) & ~1, 32, Math.round(width * 1.6) & ~1);
          const targetW = isStealth ? Math.min(rawTargetW, 320) & ~1 : rawTargetW;
          if (effOvSpd > 1.2 || (media.width && media.width > targetW * 1.25)) {
            prepTasks.push(
              preparePrebakedOverlay({ media, targetW, effOvSpd, fps: safeFps, useNvenc, job })
                .then((res) => { prebakedOverlays.set(ov.id, res); })
                .catch(() => { /* fallback to direct input */ })
            );
          }
        }
        if (prepTasks.length > 0) {
          job.label = 'Đang tối ưu cache lớp phủ Keyframe (chỉ 0.5s lần đầu)...';
          await Promise.all(prepTasks);
          if (job.cancelled) throw new Error('Đã hủy xuất video.');
        }
      }

      // Optional v5.3 Auto Smart-Flip (Cảnh không chữ): run BEFORE silence trim so scene cuts & alternating flip stay continuous in 1 pass!
      let effComputedVideos = computedVideos;
      let effTextClips = project.textClips || [];
      let effBeepRanges = project.beepRanges || [];
      let effWinStartGlobal = winStartGlobal;
      let effWinEndGlobal = winEndGlobal;
      const v53Tags = [];

      const activeClipsInWin = effComputedVideos.filter((it) => it.end > effWinStartGlobal + 0.02 && it.start < effWinEndGlobal - 0.02);
      const explicitRemixCount = activeClipsInWin.reduce((acc, it) => acc + (Array.isArray(it.clip?.visualRemixes) ? it.clip.visualRemixes.length : 0), 0);
      if (explicitRemixCount > 0) {
        v53Tags.push(`Remix:${explicitRemixCount}`);
        console.log(`[PromptCut v5.3 Remix] Dùng ${explicitRemixCount} lệnh visual_remix từ JSON${antiUnoriginal.autoSmartFlip ? ' (bỏ qua Auto Smart-Flip cho clip đã có remix)' : ''}.`);
      }

      if (antiUnoriginal.autoSmartFlip) {
        const clipsNeedingSmartFlip = activeClipsInWin.filter((it) => {
          const hasExplicit = Array.isArray(it.clip?.visualRemixes) && it.clip.visualRemixes.length > 0;
          return !hasExplicit;
        });
        if (clipsNeedingSmartFlip.length > 0) {
          job.label = 'Auto Smart-Flip: Đang quét chuyển cảnh & nhận diện chữ (OCR)...';
          let sfShots = 0;
          let sfText = 0;
          let sfFlipped = 0;
          for (const it of clipsNeedingSmartFlip) {
            const media = getUploadedMedia(it.clip.mediaId);
            if (!media || media.kind !== 'video') continue;
            const s = Math.max(effWinStartGlobal, it.start);
            const e = Math.min(effWinEndGlobal, it.end);
            const srcS = (Number(it.clip.trimStart) || 0) + (s - it.start) * it.speed;
            const srcE = (Number(it.clip.trimStart) || 0) + (e - it.start) * it.speed;
            const excludeRanges = Array.isArray(it.clip.visualCensors)
              ? it.clip.visualCensors.filter((v) => v && v.action === 'freeze_zoom').map((v) => ({ start: v.start, end: v.end }))
              : [];
            const sfRes = await analyzeAutoSmartFlip({
              ffmpegExe: FFMPEG_EXE,
              videoPath: media.filePath,
              startSec: srcS,
              endSec: srcE,
              minShotSec: 2.0,
              zoom: 1.06,
              excludeRanges
            }).catch((err) => {
              console.warn('[PromptCut v5.3 SmartFlip] Lỗi quét:', err?.message || err);
              return null;
            });
            if (sfRes) {
              sfShots += sfRes.shotsTotal || 0;
              sfText += sfRes.textShots || 0;
              sfFlipped += sfRes.flippedShots || 0;
              if (sfRes.remixes.length > 0) {
                it.clip = { ...it.clip, visualRemixes: sfRes.remixes };
              }
            }
          }
          console.log(`[PromptCut v5.3 SmartFlip] Quét ${sfShots} shot (${sfText} cảnh có chữ giữ nguyên) -> tự lật ${sfFlipped} cảnh sạch.`);
          v53Tags.push(`SmartFlip:${sfFlipped}/${sfShots}`);
          if (job.cancelled) throw new Error('Đã hủy xuất video.');
        }
      }

      // Optional v5.3 Auto Silence Trim: compress silences > 0.35s down to 0.12s (synced video + audio + subs + beeps!)
      // Inherits visualRemixes (source timestamps) into every trimmed sub-clip automatically!
      if (antiUnoriginal.autoSilenceTrim) {
        job.label = 'Đang rút gọn khoảng im lặng (>0.35s → 0.12s) đồng bộ hình + tiếng + sub...';
        const trimmed = await applyAutoSilenceTrimForWindow({
          computedVideos: effComputedVideos,
          textClips: effTextClips,
          beepRanges: effBeepRanges,
          winStartGlobal: effWinStartGlobal,
          winEndGlobal: effWinEndGlobal,
          minGapSec: 0.35,
          targetGapSec: 0.12
        }).catch(() => null);
        if (trimmed) {
          effComputedVideos = trimmed.computedVideos;
          effTextClips = trimmed.textClips;
          effBeepRanges = trimmed.beepRanges;
          effWinStartGlobal = trimmed.winStartGlobal;
          effWinEndGlobal = trimmed.winEndGlobal;
          job.totalDuration = Math.max(0.1, (effWinEndGlobal - effWinStartGlobal) / spd);
          v53Tags.push(`Silence:-${trimmed.savedSec}s`);
          console.log(`[PromptCut v5.3 SilenceTrim] Rút gọn ${trimmed.trimmedCount} khoảng im lặng (tiết kiệm ${trimmed.savedSec}s).`);
        }
        if (job.cancelled) throw new Error('Đã hủy xuất video.');
      }
      job.v53Summary = v53Tags.length ? ` • ${v53Tags.join(' | ')}` : '';

      const effRawSpan = Math.max(0.1, effWinEndGlobal - effWinStartGlobal);

      // Launch audio mix + N parallel GPU video chunk workers covering [effWinStartGlobal, effWinEndGlobal] at exportSpeed!
      const audioPromise = renderAudioMix({
        computedVideos: effComputedVideos,
        audioClips: project.audioClips || [],
        beepRanges: effBeepRanges,
        beepVolume: project.censorConfig?.beepVolume ?? 0.4,
        voiceFilter: project.voiceFilter || null,
        antiHash: Boolean(antiHash),
        antiUnoriginal,
        winStart: effWinStartGlobal,
        winEnd: effWinEndGlobal,
        exportSpeed: spd,
        jobDir,
        job
      });

      // Compute transition-safe chunk boundaries so no chunk split lands inside a Group A/B transition window!
      const transitionCuts = effComputedVideos
        .slice(1)
        .filter((it) => it.transSpec && it.transSpec.type !== 'none' && it.start > effWinStartGlobal + 0.1 && it.start < effWinEndGlobal - 0.1)
        .map((it) => it.start);

      const splitPoints = [effWinStartGlobal];
      const chunkRawLen = effRawSpan / numWorkers;
      for (let w = 1; w < numWorkers; w++) {
        let pt = effWinStartGlobal + w * chunkRawLen;
        for (const cutT of transitionCuts) {
          if (Math.abs(pt - cutT) < 0.75) {
            pt = pt <= cutT ? cutT - 0.80 : cutT + 0.80;
          }
        }
        const prevPt = splitPoints[splitPoints.length - 1];
        if (pt > prevPt + 1.0 && pt < effWinEndGlobal - 1.0) {
          splitPoints.push(pt);
        }
      }
      splitPoints.push(effWinEndGlobal);

      const chunkPromises = [];
      for (let w = 0; w < splitPoints.length - 1; w++) {
        const winStart = splitPoints[w];
        const winEnd = splitPoints[w + 1];
        const chunkOutExpected = (winEnd - winStart) / spd;
        const chunkGlobalOutOffsetSec = Math.max(0, (winStart - effWinStartGlobal) / spd);
        chunkPromises.push(
          renderVideoChunk({
            chunkIndex: w,
            winStart,
            winEnd,
            partWindowStart: effWinStartGlobal,
            partWindowEnd: effWinEndGlobal,
            chunkGlobalOutOffsetSec,
            exportSpeed: spd,
            antiHash: Boolean(antiHash),
            bgVideo: project.bgVideo || null,
            bgVideoOffsetSec: Number(bgVideoOffsetSec) || 0,
            computedVideos: effComputedVideos,
            overlayClips: project.overlayClips || [],
            prebakedOverlays,
            textClips: effTextClips,
            template: project.template || null,
            templatePngPath,
            watermarkSpritePath,
            globalFitMode: project.globalFitMode || 'cover',
            width,
            height,
            fps: safeFps,
            bitrateK,
            useNvenc,
            jobDir,
            job,
            onProgressSec: (sec) => {
              workerDoneSec[w] = Math.min(chunkOutExpected, sec);
              updateProgress();
            }
          })
        );
      }

      const [audioPath, ...chunkPaths] = await Promise.all([audioPromise, ...chunkPromises]);
      if (job.cancelled) throw new Error('Đã hủy xuất video.');

      job.progress = 0.97;
      job.label = 'Đang ghép nối hoàn thiện MP4 (faststart)...';

      const finalPath = path.join(jobDir, 'final.mp4');
      const stripMetaArgs = ['-map_metadata', '-1', '-map_chapters', '-1', '-fflags', '+bitexact'];
      if (chunkPaths.length === 1 && !audioPath) {
        await runFfmpeg(
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', chunkPaths[0], '-c', 'copy', ...stripMetaArgs, '-movflags', '+faststart', finalPath],
          { cwd: jobDir, job }
        );
      } else if (chunkPaths.length === 1 && audioPath) {
        await runFfmpeg(
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', chunkPaths[0], '-i', audioPath, '-c:v', 'copy', '-c:a', 'copy', '-shortest', ...stripMetaArgs, '-movflags', '+faststart', finalPath],
          { cwd: jobDir, job }
        );
      } else {
        const listPath = path.join(jobDir, 'chunks.txt');
        const listText = chunkPaths.map((p) => `file '${path.basename(p)}'`).join('\n');
        await fsp.writeFile(listPath, listText, 'utf-8');
        const muxArgs = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', 'chunks.txt'];
        if (audioPath) {
          muxArgs.push('-i', audioPath, '-c:v', 'copy', '-c:a', 'copy', '-shortest');
        } else {
          muxArgs.push('-c:v', 'copy');
        }
        muxArgs.push(...stripMetaArgs, '-movflags', '+faststart', finalPath);
        await runFfmpeg(muxArgs, { cwd: jobDir, job });
      }

      const stat = await fsp.stat(finalPath);
      const totalWall = Math.max(0.1, (Date.now() - job.startWall) / 1000);
      job.outputPath = finalPath;
      job.sizeMB = (stat.size / (1024 * 1024)).toFixed(2);
      job.speedX = Number((Math.max(0.1, job.totalDuration || totalDuration) / totalWall).toFixed(1));

      if (!process.env.RENDER && payload.saveToDisk !== false) {
        const saved = await saveExportedFileToOutputDir({
          sourcePath: finalPath,
          filename: job.filename,
          outputDir: payload.outputDir || getExportOutputDir()
        });
        job.savedPath = saved.savedPath;
        job.savedDir = saved.savedDir;
        job.filename = saved.filename;
        job.sizeMB = saved.sizeMB;
      }

      job.progress = 1;
      job.status = 'done';
      job.label = job.savedDir
        ? `Hoàn tất trong ${totalWall.toFixed(1)}s (${job.speedX}x) • Đã lưu vào ${job.savedDir}`
        : `Hoàn tất trong ${totalWall.toFixed(1)}s (${job.speedX}x • ${job.encoder})!`;
    } catch (err) {
      job.status = job.cancelled ? 'cancelled' : 'error';
      job.error = err.message || 'Lỗi xuất video FFmpeg GPU.';
      job.label = job.error;
    } finally {
      if (gpuTimer) clearInterval(gpuTimer);
    }
  })();

  return {
    jobId,
    encoder: job.encoder,
    workers: job.workers,
    totalDuration
  };
}

export function getExportJobStatus(jobId) {
  const job = exportJobs.get(jobId);
  if (!job) return null;
  return {
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    elapsedSec: job.elapsedSec,
    totalDuration: job.totalDuration,
    speedX: job.speedX,
    gpuUtil: job.gpuUtil,
    encUtil: job.encUtil,
    workers: job.workers,
    encoder: job.encoder,
    label: job.label,
    filename: job.filename,
    savedPath: job.savedPath || '',
    savedDir: job.savedDir || '',
    sizeMB: job.sizeMB,
    error: job.error
  };
}

export function getExportJobFile(jobId) {
  const job = exportJobs.get(jobId);
  if (!job || job.status !== 'done' || !job.outputPath || !fs.existsSync(job.outputPath)) return null;
  return { filePath: job.outputPath, filename: job.filename };
}

export function cancelExportJob(jobId) {
  const job = exportJobs.get(jobId);
  if (!job) return false;
  job.cancelled = true;
  for (const proc of job.procs) {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  }
  job.procs.clear();
  job.status = 'cancelled';
  return true;
}

export async function extractAudioSliceWav({ mediaId, startSec = 0, durationSec = 60, sampleRate = 16000 }) {
  const media = getUploadedMedia(mediaId);
  if (!media) {
    throw new Error('Media chưa được tải lên máy chủ.');
  }
  if (!media.hasAudio) {
    throw new Error('File media không có track âm thanh.');
  }
  const safeStart = Math.max(0, Number(startSec) || 0);
  const safeDur = Math.max(0.1, Math.min(900, Number(durationSec) || 60));
  const safeRate = Math.max(8000, Math.min(48000, Number(sampleRate) || 16000));
  const coarse = Math.max(0, safeStart - 1.5);
  const fine = Math.max(0, safeStart - coarse);

  const outPath = path.join(TEMP_ROOT, `aslice_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.wav`);
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  if (coarse > 0.01) args.push('-ss', coarse.toFixed(3));
  args.push(
    '-t', (fine + safeDur + 0.3).toFixed(3),
    '-i', media.filePath,
    '-vn',
    '-af', `atrim=start=${fine.toFixed(3)}:duration=${safeDur.toFixed(3)},asetpts=PTS-STARTPTS`,
    '-ac', '1',
    '-ar', String(safeRate),
    '-c:a', 'pcm_s16le',
    outPath
  );
  try {
    await runFfmpeg(args, { cwd: TEMP_ROOT });
    return await fsp.readFile(outPath);
  } finally {
    fsp.unlink(outPath).catch(() => {});
  }
}

export function getTempDir() {
  return TEMP_ROOT;
}
