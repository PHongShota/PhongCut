import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { buildAssSubtitles, computeTemplateViewport } from './ass_builder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const BIN_DIR = path.join(ROOT_DIR, 'bin');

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
      ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-of', 'json', filePath],
      { windowsHide: true, timeout: 20000 },
      (err, stdout) => {
        if (err) return resolve({ hasAudio: false, width: 0, height: 0 });
        try {
          const parsed = JSON.parse(stdout || '{}');
          const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
          const hasAudio = streams.some((s) => s.codec_type === 'audio');
          const vStream = streams.find((s) => s.codec_type === 'video');
          resolve({
            hasAudio,
            width: Number(vStream?.width) || 0,
            height: Number(vStream?.height) || 0
          });
        } catch {
          resolve({ hasAudio: false, width: 0, height: 0 });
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
    height: info.height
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

// Compute sequential timeline video clips
function computeTimelineVideoClips(videoClips) {
  let cursor = 0;
  return (videoClips || []).map((clip) => {
    const speed = clamp(Number(clip.speed) || 1, 0.25, 4);
    const span = Math.max(0.1, (Number(clip.trimEnd) || 1) - (Number(clip.trimStart) || 0));
    const duration = span / speed;
    const start = cursor;
    const end = cursor + duration;
    cursor = end;
    return { clip, start, end, duration, speed };
  });
}

// Render audio mix cleanly for any export window [winStart, winEnd] with optional exportSpeed (BGM stays natural 1x!)
async function renderAudioMix({ computedVideos, audioClips, winStart = 0, winEnd, exportSpeed = 1, jobDir, job }) {
  const spd = clamp(Number(exportSpeed) || 1, 0.25, 4);
  const outDuration = Math.max(0.05, (winEnd - winStart) / spd);
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  const filterParts = [];
  const mixLabels = [];
  let inputIdx = 0;

  for (const item of computedVideos) {
    const { clip, start, end, speed } = item;
    if (clip.muted || (clip.volume ?? 1) <= 0.01) continue;
    const s = Math.max(winStart, start);
    const e = Math.min(winEnd, end);
    if (e - s <= 0.02) continue;

    const media = getUploadedMedia(clip.mediaId);
    if (!media || media.kind !== 'video' || !media.hasAudio) continue;

    const localStart = s - start;
    const sliceTimelineDur = e - s;
    const effSpeed = clamp(speed * spd, 0.25, 4);
    const sliceOutDur = sliceTimelineDur / spd;
    const srcStart = Math.max(0, (Number(clip.trimStart) || 0) + localStart * speed);
    const srcSpan = Math.max(0.05, sliceTimelineDur * speed);
    const coarse = Math.max(0, srcStart - 1.5);
    const fine = Math.max(0, srcStart - coarse);
    if (coarse > 0.01) args.push('-ss', coarse.toFixed(3));
    args.push('-t', (fine + srcSpan + 0.25).toFixed(3), '-i', media.filePath);

    const chain = [
      `[${inputIdx}:a]atrim=start=${fine.toFixed(3)}:duration=${srcSpan.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo`
    ];
    const atempos = buildAtempoChain(effSpeed);
    if (atempos.length) chain.push(...atempos);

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

    const delayMs = Math.round(((s - winStart) / spd) * 1000);
    if (delayMs > 0) chain.push(`adelay=${delayMs}|${delayMs}`);
    chain.push(`atrim=0:${outDuration.toFixed(3)}`);
    const lbl = `av${inputIdx}`;
    filterParts.push(`${chain.join(',')}[${lbl}]`);
    mixLabels.push(`[${lbl}]`);
    inputIdx += 1;
  }

  for (const aClip of (audioClips || [])) {
    if (aClip.muted || (aClip.volume ?? 0.8) <= 0.01) continue;
    const media = getUploadedMedia(aClip.mediaId);
    if (!media || !media.hasAudio) continue;

    const aStart = Math.max(0, Number(aClip.start) || 0);
    const aEnd = aClip.isBgm ? winEnd : aStart + (Number(aClip.duration) || (winEnd - winStart));
    const s = Math.max(winStart, aStart);
    const e = Math.min(winEnd, aEnd);
    const playDur = aClip.isBgm ? (e - s) / spd : (e - s) / spd;
    if (playDur <= 0.05) continue;

    if (aClip.loop) {
      args.push('-stream_loop', '-1');
    }
    const trimS = Math.max(0, Number(aClip.trimStart) || 0) + (aClip.loop ? 0 : (s - aStart));
    if (trimS > 0.01 && !aClip.loop) {
      args.push('-ss', trimS.toFixed(3));
    }
    args.push('-t', playDur.toFixed(3), '-i', media.filePath);

    const vol = clamp(aClip.volume ?? 0.8, 0, 2);
    const chain = [`[${inputIdx}:a]aresample=48000,aformat=channel_layouts=stereo`];
    if (!aClip.isBgm && Math.abs(spd - 1) > 0.005) {
      chain.push(...buildAtempoChain(spd));
    }
    if (Math.abs(vol - 1) > 0.01) chain.push(`volume=${vol.toFixed(3)}`);
    const delayMs = Math.round(((s - winStart) / spd) * 1000);
    if (delayMs > 0) chain.push(`adelay=${delayMs}|${delayMs}`);
    chain.push(`atrim=0:${outDuration.toFixed(3)}`);
    const lbl = `aa${inputIdx}`;
    filterParts.push(`${chain.join(',')}[${lbl}]`);
    mixLabels.push(`[${lbl}]`);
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
  args.push('-t', outDuration.toFixed(3), '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', outAudio);

  await runFfmpeg(args, { cwd: jobDir, job });
  return outAudio;
}

// Render one time-slice [winStart, winEnd] of the video using NVIDIA GPU (CUDA decode + NVENC encode + ASS burn-in)
async function renderVideoChunk({
  chunkIndex,
  winStart,
  winEnd,
  exportSpeed = 1,
  computedVideos,
  textClips,
  template,
  templatePngPath,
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
      speedScale: spd
    });
    await fsp.writeFile(path.join(jobDir, assFilename), assContent, 'utf-8');
  }

  // Collect all clips overlapping [winStart, winEnd]
  const activeSlices = [];
  for (const item of computedVideos) {
    const s = Math.max(winStart, item.start);
    const e = Math.min(winEnd, item.end);
    if (e - s <= 0.015) continue;
    const localStart = s - item.start;
    const sliceTimelineDur = e - s;
    const sliceOutDur = sliceTimelineDur / spd;
    const effSpeed = clamp(item.speed * spd, 0.25, 4);
    const srcStart = (Number(item.clip.trimStart) || 0) + localStart * item.speed;
    const srcDur = sliceTimelineDur * item.speed;
    activeSlices.push({
      ...item,
      speed: effSpeed,
      sliceOutDur,
      srcStart,
      srcDur
    });
  }

  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1'];
  const filters = [];
  let inputIdx = 0;
  const segLabels = [];

  const allFullCanvasBlur = vp.enabled && activeSlices.length > 0 && activeSlices.every((sl) => (sl.clip.fitMode || globalFitMode || 'cover') === 'blur_bg');

  for (let i = 0; i < activeSlices.length; i++) {
    const sl = activeSlices[i];
    const media = getUploadedMedia(sl.clip.mediaId);
    if (!media) continue;

    let fineTrimSec = 0;
    if (media.kind === 'image') {
      args.push('-loop', '1', '-t', sl.sliceOutDur.toFixed(3), '-i', media.filePath);
    } else {
      // Frame-accurate hybrid seek: fast coarse input seek before -i + exact filtergraph trim (zero output -ss bug, zero keyframe overlap!)
      const coarse = Math.max(0, sl.srcStart - 1.5);
      fineTrimSec = Math.max(0, sl.srcStart - coarse);
      if (useNvenc) {
        args.push('-hwaccel', 'cuda');
      }
      if (coarse > 0.01) {
        args.push('-ss', coarse.toFixed(3));
      }
      args.push('-t', Math.max(0.1, fineTrimSec + sl.srcDur + 0.25).toFixed(3), '-i', media.filePath);
    }

    const fitMode = sl.clip.fitMode || globalFitMode || 'cover';
    const trimPrefix = media.kind === 'video' && fineTrimSec > 0.005
      ? `[${inputIdx}:v]trim=start=${fineTrimSec.toFixed(3)}:duration=${sl.srcDur.toFixed(3)},setpts=(PTS-STARTPTS)/${sl.speed.toFixed(4)},fps=${fps}`
      : `[${inputIdx}:v]setpts=(PTS-STARTPTS)/${sl.speed.toFixed(4)},fps=${fps}`;
    const baseChain = [trimPrefix];

    if (sl.clip.flipH) baseChain.push('hflip');
    if (sl.clip.flipV) baseChain.push('vflip');
    const colorFilters = buildColorFilterChain(sl.clip);
    if (colorFilters.length) baseChain.push(...colorFilters);

    const lbl = `vseg${i}`;
    const wantsOuterBlur = allFullCanvasBlur;
    if (fitMode === 'blur_bg') {
      // Exact 2-layer Reference Image 1 blur:
      // 1) Inner 4:3 box: bright creamy Gaussian blur + sharp centered foreground
      // 2) Outer 9:16 canvas: full-screen darker frosted Gaussian blur behind Top Title & Bottom Part!
      const srcW = media.width || 16;
      const srcH = media.height || 9;
      const cScale = Math.min(vp.w / srcW, vp.h / srcH);
      const fillsBoth = (srcW * cScale) / vp.w > 0.92 && (srcH * cScale) / vp.h > 0.92;
      const fgMaxW = (fillsBoth ? Math.round(vp.w * 0.86) : vp.w) & ~1;
      const fgMaxH = (fillsBoth ? Math.round(vp.h * 0.86) : vp.h) & ~1;
      const blurSmallW = Math.max(64, Math.round(vp.w / 4) & ~1);
      const blurSmallH = Math.max(64, Math.round(vp.h / 4) & ~1);

      if (wantsOuterBlur) {
        const outSmallW = Math.max(64, Math.round(width / 6) & ~1);
        const outSmallH = Math.max(64, Math.round(height / 6) & ~1);
        filters.push(`${baseChain.join(',')},split=3[obg${i}][bg${i}][fg${i}]`);
        filters.push(`[obg${i}]scale=${width}:${height}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${width}:${height},scale=${outSmallW}:${outSmallH}:flags=fast_bilinear,gblur=sigma=14,scale=${width}:${height}:flags=bicubic,eq=brightness=-0.30:saturation=1.10,setsar=1[ob${i}]`);
        filters.push(`[bg${i}]scale=${vp.w}:${vp.h}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${vp.w}:${vp.h},scale=${blurSmallW}:${blurSmallH}:flags=fast_bilinear,gblur=sigma=8,scale=${vp.w}:${vp.h}:flags=bicubic,eq=brightness=-0.03:saturation=1.08,setsar=1[b${i}]`);
        filters.push(`[fg${i}]scale=${fgMaxW}:${fgMaxH}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bicubic,setsar=1[f${i}]`);
        filters.push(`[b${i}][f${i}]overlay=(W-w)/2:(H-h)/2:shortest=1[box${i}]`);
        filters.push(`[ob${i}][box${i}]overlay=${vp.x}:${vp.y}:shortest=1,setsar=1,trim=duration=${sl.sliceOutDur.toFixed(3)},setpts=PTS-STARTPTS[${lbl}]`);
      } else {
        filters.push(`${baseChain.join(',')},split=2[bg${i}][fg${i}]`);
        filters.push(`[bg${i}]scale=${vp.w}:${vp.h}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${vp.w}:${vp.h},scale=${blurSmallW}:${blurSmallH}:flags=fast_bilinear,gblur=sigma=8,scale=${vp.w}:${vp.h}:flags=bicubic,eq=brightness=-0.03:saturation=1.08,setsar=1[b${i}]`);
        filters.push(`[fg${i}]scale=${fgMaxW}:${fgMaxH}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bicubic,setsar=1[f${i}]`);
        filters.push(`[b${i}][f${i}]overlay=(W-w)/2:(H-h)/2:shortest=1,setsar=1,trim=duration=${sl.sliceOutDur.toFixed(3)},setpts=PTS-STARTPTS[${lbl}]`);
      }
    } else if (fitMode === 'contain') {
      baseChain.push(`scale=${vp.w}:${vp.h}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bicubic`);
      baseChain.push(`pad=${vp.w}:${vp.h}:(ow-iw)/2:(oh-ih)/2:color=black`);
      baseChain.push(`setsar=1,trim=duration=${sl.sliceOutDur.toFixed(3)},setpts=PTS-STARTPTS`);
      filters.push(`${baseChain.join(',')}[${lbl}]`);
    } else {
      // cover
      baseChain.push(`scale=${vp.w}:${vp.h}:force_original_aspect_ratio=increase:flags=bicubic`);
      baseChain.push(`crop=${vp.w}:${vp.h}`);
      baseChain.push(`setsar=1,trim=duration=${sl.sliceOutDur.toFixed(3)},setpts=PTS-STARTPTS`);
      filters.push(`${baseChain.join(',')}[${lbl}]`);
    }

    segLabels.push(`[${lbl}]`);
    inputIdx += 1;
  }

  // Optional static 4:3 viral template PNG overlay (exact match to canvas header/footer!)
  let tplIdx = -1;
  if (template?.enabled && templatePngPath && fs.existsSync(templatePngPath)) {
    args.push('-i', templatePngPath);
    tplIdx = inputIdx;
    inputIdx += 1;
  }

  let composedLabel = 'vcomposed';
  if (segLabels.length === 0) {
    filters.push(`color=c=${bgHex}:s=${width}x${height}:r=${fps}:d=${chunkDur.toFixed(3)}[${composedLabel}]`);
  } else {
    let boxStream = segLabels[0];
    if (segLabels.length > 1) {
      filters.push(`${segLabels.join('')}concat=n=${segLabels.length}:v=1:a=0[vbox]`);
      boxStream = '[vbox]';
    }
    if (vp.enabled) {
      if (allFullCanvasBlur) {
        if (tplIdx !== -1) {
          filters.push(`${boxStream}[${tplIdx}:v]overlay=0:0:format=auto[${composedLabel}]`);
        } else {
          composedLabel = boxStream.slice(1, -1);
        }
      } else {
        filters.push(`color=c=${bgHex}:s=${width}x${height}:r=${fps}:d=${chunkDur.toFixed(3)}[bgcan]`);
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
  args.push('-filter_complex', filters.join(';'), '-map', `[${finalVideoLabel}]`, '-an', '-t', chunkDur.toFixed(3));

  if (useNvenc) {
    // High-throughput NVIDIA RTX NVENC + CUDA AQ with uniform timescale & bf=0 for seamless zero-overlap chunk concat!
    args.push(
      '-c:v', 'h264_nvenc',
      '-preset', 'p1',
      '-tune', 'hq',
      '-rc', 'vbr',
      '-cq', '21',
      '-b:v', `${bitrateK}k`,
      '-maxrate', `${Math.round(bitrateK * 1.5)}k`,
      '-bufsize', `${Math.round(bitrateK * 2)}k`,
      '-bf', '0',
      '-spatial-aq', '1',
      '-temporal-aq', '1',
      '-rc-lookahead', '16',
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
      '-preset', 'veryfast',
      '-crf', '21',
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

export async function startGpuExportJob(payload) {
  const {
    project = {},
    quality = '720p',
    fps = 30,
    width: reqWidth,
    height: reqHeight,
    templatePngBase64 = '',
    gpuWorkers = 5,
    exportStart = 0,
    exportEnd = null,
    exportSpeed = 1,
    partLabel = ''
  } = payload;

  const spd = clamp(Number(exportSpeed) || 1, 0.25, 4);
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
        job.elapsedSec = Math.min(totalDuration, doneSum);
        job.progress = clamp((doneSum / totalDuration) * 0.94, 0.02, 0.95);
        job.speedX = Number((doneSum / wallSec).toFixed(1));
        const gpuTag = useNvenc && job.gpuUtil > 0 ? ` • GPU ${job.gpuUtil}%` : '';
        job.label = `Render ${numWorkers} luồng ${useNvenc ? 'NVENC' : 'CPU'}${gpuTag} • ${job.speedX}x (${job.elapsedSec.toFixed(1)}s/${totalDuration.toFixed(1)}s)`;
      };

      // Launch audio mix + N parallel GPU video chunk workers covering [winStartGlobal, winEndGlobal] at exportSpeed!
      const audioPromise = renderAudioMix({
        computedVideos,
        audioClips: project.audioClips || [],
        winStart: winStartGlobal,
        winEnd: winEndGlobal,
        exportSpeed: spd,
        jobDir,
        job
      });

      const chunkRawLen = rawSpan / numWorkers;
      const chunkPromises = [];
      for (let w = 0; w < numWorkers; w++) {
        const winStart = winStartGlobal + w * chunkRawLen;
        const winEnd = w === numWorkers - 1 ? winEndGlobal : winStartGlobal + (w + 1) * chunkRawLen;
        const chunkOutExpected = (winEnd - winStart) / spd;
        chunkPromises.push(
          renderVideoChunk({
            chunkIndex: w,
            winStart,
            winEnd,
            exportSpeed: spd,
            computedVideos,
            textClips: project.textClips || [],
            template: project.template || null,
            templatePngPath,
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
      if (chunkPaths.length === 1 && !audioPath) {
        await runFfmpeg(
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', chunkPaths[0], '-c', 'copy', '-movflags', '+faststart', finalPath],
          { cwd: jobDir, job }
        );
      } else if (chunkPaths.length === 1 && audioPath) {
        await runFfmpeg(
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', chunkPaths[0], '-i', audioPath, '-c:v', 'copy', '-c:a', 'copy', '-shortest', '-movflags', '+faststart', finalPath],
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
        muxArgs.push('-movflags', '+faststart', finalPath);
        await runFfmpeg(muxArgs, { cwd: jobDir, job });
      }

      const stat = await fsp.stat(finalPath);
      const totalWall = Math.max(0.1, (Date.now() - job.startWall) / 1000);
      job.outputPath = finalPath;
      job.sizeMB = (stat.size / (1024 * 1024)).toFixed(2);
      job.speedX = Number((totalDuration / totalWall).toFixed(1));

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
