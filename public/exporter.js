import { store, ASPECT_RATIOS, clamp } from './state.js';

let mediabunnyPromise = null;
function loadMediabunny() {
  if (!mediabunnyPromise) {
    mediabunnyPromise = import('./vendor/mediabunny.min.mjs');
  }
  return mediabunnyPromise;
}

const uploadedMediaIds = new Set();
const decodedAudioCache = new Map(); // mediaId -> AudioBuffer (for small audio/BGM or fallback)
let cachedSystemCaps = null;

export async function getSystemCapabilities() {
  if (cachedSystemCaps) return cachedSystemCaps;
  try {
    const res = await fetch('/api/system/capabilities');
    const data = await res.json();
    if (res.ok && data.ok) {
      cachedSystemCaps = data;
      return data;
    }
  } catch { /* ignore */ }
  return { isRender: false, fasterWhisper: false, ffmpeg: false, nvenc: false, gpuName: '' };
}

export function supportsFastWebCodecsExport() {
  return (
    typeof VideoEncoder !== 'undefined' &&
    typeof VideoFrame !== 'undefined' &&
    typeof AudioEncoder !== 'undefined'
  );
}

export function detectBestExportFormat() {
  if (supportsFastWebCodecsExport()) {
    return {
      mime: 'video/mp4',
      ext: 'mp4',
      label: 'MP4 (H.264 + AAC • Render Nhanh GPU)',
      fastWebCodecs: true
    };
  }
  const candidates = [
    { mime: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4', label: 'MP4 (H.264 + AAC)' },
    { mime: 'video/mp4', ext: 'mp4', label: 'MP4' },
    { mime: 'video/webm;codecs=vp8,opus', ext: 'webm', label: 'WebM (VP8 + Opus)' },
    { mime: 'video/webm;codecs=vp9,opus', ext: 'webm', label: 'WebM (VP9 + Opus)' },
    { mime: 'video/webm', ext: 'webm', label: 'WebM' }
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c.mime)) {
      return c;
    }
  }
  return { mime: '', ext: 'webm', label: 'WebM (Default)' };
}

function seekVideoElement(video, targetTime) {
  return new Promise((resolve) => {
    const safeT = clamp(targetTime, 0, Math.max(0, (video.duration || targetTime) - 0.01));
    if (Math.abs(video.currentTime - safeT) < 0.015 && video.readyState >= 2) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', finish);
      resolve();
    };
    const timer = setTimeout(finish, 350);
    video.addEventListener('seeked', finish, { once: true });
    try {
      video.currentTime = safeT;
    } catch {
      finish();
    }
  });
}

async function decodeAudioSliceWithMediabunny(media, srcStart, srcEnd) {
  if (!media || srcEnd <= srcStart + 0.01) return null;
  let input = null;
  try {
    const mb = await loadMediabunny();
    const { Input, BlobSource, ALL_FORMATS, AudioBufferSink } = mb;
    if (!AudioBufferSink) return null;
    const blob = media.blob || await (await fetch(media.url)).blob();
    input = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
    const aTrack = await input.getPrimaryAudioTrack();
    if (!aTrack || !(await aTrack.canDecode())) return null;

    const sink = new AudioBufferSink(aTrack);
    const sliceDur = Math.max(0.05, srcEnd - srcStart);
    let outBuf = null;
    let outSr = 48000;
    let outCh = 2;
    let totalFrames = 0;
    let copiedAny = false;

    const queryStart = Math.max(0, srcStart - 0.12);
    const queryEnd = srcEnd + 0.12;
    for await (const wrapped of sink.buffers(queryStart, queryEnd)) {
      const chunk = wrapped?.buffer;
      if (!chunk || chunk.length === 0) continue;
      if (!outBuf) {
        outSr = chunk.sampleRate || 48000;
        outCh = Math.min(2, Math.max(1, chunk.numberOfChannels || 2));
        totalFrames = Math.max(1, Math.ceil(sliceDur * outSr));
        outBuf = new AudioBuffer({ length: totalFrames, numberOfChannels: outCh, sampleRate: outSr });
      }
      const chunkStart = Number(wrapped.timestamp) || 0;
      const chunkEnd = chunkStart + chunk.duration;
      const ovStart = Math.max(srcStart, chunkStart);
      const ovEnd = Math.min(srcEnd, chunkEnd);
      if (ovEnd <= ovStart + 0.0002) continue;

      const srcSampleStart = Math.max(0, Math.floor((ovStart - chunkStart) * outSr));
      const dstSampleStart = Math.max(0, Math.floor((ovStart - srcStart) * outSr));
      const copyCount = Math.min(
        chunk.length - srcSampleStart,
        totalFrames - dstSampleStart,
        Math.ceil((ovEnd - ovStart) * outSr)
      );
      if (copyCount <= 0) continue;

      for (let ch = 0; ch < outCh; ch++) {
        const srcCh = Math.min(ch, chunk.numberOfChannels - 1);
        const srcData = chunk.getChannelData(srcCh).subarray(srcSampleStart, srcSampleStart + copyCount);
        outBuf.getChannelData(ch).set(srcData, dstSampleStart);
      }
      copiedAny = true;
    }

    return copiedAny ? outBuf : null;
  } catch {
    return null;
  } finally {
    if (input) {
      try { input.dispose(); } catch { /* ignore */ }
    }
  }
}

async function renderExportAudioBuffer(winStart, winEnd, exportSpeed = 1, onStage = null) {
  const spd = clamp(Number(exportSpeed) || 1, 0.25, 4);
  const outDuration = Math.max(0.05, (winEnd - winStart) / spd);
  const sampleRate = 48000;
  const frameCount = Math.max(1, Math.ceil(outDuration * sampleRate));
  const offlineCtx = new OfflineAudioContext(2, frameCount, sampleRate);

  async function decodeFullMediaCached(media) {
    if (!media) return null;
    if (decodedAudioCache.has(media.id)) return decodedAudioCache.get(media.id);
    try {
      const ab = media.blob ? await media.blob.arrayBuffer() : await (await fetch(media.url)).arrayBuffer();
      const buf = await offlineCtx.decodeAudioData(ab);
      // Only keep reasonable audio buffers (< ~200s) in long-lived cache to avoid memory bloat
      if (buf && buf.duration <= 600) {
        decodedAudioCache.set(media.id, buf);
      }
      return buf;
    } catch {
      return null;
    }
  }

  let scheduled = 0;
  const computedVideos = store.getComputedVideoClips();
  for (const { clip, start, end } of computedVideos) {
    if (clip.muted || (clip.volume ?? 1) <= 0.01) continue;
    const s = Math.max(winStart, start);
    const e = Math.min(winEnd, end);
    if (e - s <= 0.02) continue;

    const media = store.getMediaById(clip.mediaId);
    if (!media || media.kind !== 'video') continue;

    if (onStage) onStage(`Đang tách âm thanh (${Math.round(e - s)}s)...`);

    const clipSpd = clamp(clip.speed || 1, 0.25, 4);
    const effSpeed = clamp(clipSpd * spd, 0.25, 4);
    const localStart = s - start;
    const srcOffset = Math.max(0, (clip.trimStart || 0) + localStart * clipSpd);
    const srcDurNeeded = Math.max(0.05, (e - s) * clipSpd);
    const srcEnd = srcOffset + srcDurNeeded;

    // Prefer range-only Mediabunny AudioBufferSink so 500MB / 20-min MP4s never load fully into RAM!
    let slicedBuf = await decodeAudioSliceWithMediabunny(media, srcOffset, srcEnd);
    let buf = slicedBuf;
    let useSliced = Boolean(slicedBuf);

    if (!buf) {
      buf = await decodeFullMediaCached(media);
      useSliced = false;
    }
    if (!buf) continue;

    const safeSrcOffset = useSliced ? 0 : clamp(srcOffset, 0, Math.max(0, buf.duration - 0.05));
    const availSrcDur = useSliced ? buf.duration : Math.max(0.05, buf.duration - safeSrcOffset);
    const playOutDur = Math.min((e - s) / spd, availSrcDur / effSpeed);
    if (playOutDur <= 0.02) continue;

    const outStart = Math.max(0, (s - winStart) / spd);
    const src = offlineCtx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = effSpeed;

    const gain = offlineCtx.createGain();
    const baseVol = clamp(clip.volume ?? 1, 0, 2);
    gain.gain.setValueAtTime(baseVol, outStart);

    const activeBeeps = (store.project.beepRanges || []).filter(
      (b) => b && b.enabled !== false && Number(b.end) > winStart && Number(b.start) < winEnd
    );

    if (Array.isArray(clip.muteRanges)) {
      for (const [ms, me] of clip.muteRanges) {
        const t1 = outStart + Math.max(0, (ms - srcOffset) / effSpeed);
        const t2 = outStart + Math.max(0, (me - srcOffset) / effSpeed);
        if (t2 > outStart && t1 < outStart + playOutDur) {
          gain.gain.setValueAtTime(0, Math.max(outStart, t1));
          gain.gain.setValueAtTime(baseVol, Math.min(outStart + playOutDur, t2));
        }
      }
    }
    for (const b of activeBeeps) {
      const ovS = Math.max(s, Number(b.start) || 0);
      const ovE = Math.min(e, Number(b.end) || 0);
      if (ovE - ovS <= 0.01) continue;
      const t1 = Math.max(outStart, (ovS - winStart) / spd);
      const t2 = Math.min(outStart + playOutDur, (ovE - winStart) / spd);
      if (t2 > t1) {
        gain.gain.setValueAtTime(0, t1);
        gain.gain.setValueAtTime(baseVol, t2);
      }
    }

    src.connect(gain).connect(offlineCtx.destination);
    if (useSliced) {
      // Exact slice length -> plays exactly availSrcDur / effSpeed without duration unit ambiguity
      src.start(outStart, 0);
    } else {
      src.start(outStart, safeSrcOffset, Math.min(availSrcDur, playOutDur * effSpeed));
    }
    scheduled += 1;
  }

  for (const aClip of store.project.audioClips) {
    if (aClip.muted || (aClip.volume ?? 0.8) <= 0.01) continue;
    const aStart = Math.max(0, Number(aClip.start) || 0);
    const aEnd = aClip.isBgm ? winEnd : aStart + (Number(aClip.duration) || (winEnd - winStart));
    const s = Math.max(winStart, aStart);
    const e = Math.min(winEnd, aEnd);
    const playDur = (e - s) / spd;
    if (playDur <= 0.02) continue;

    const media = store.getMediaById(aClip.mediaId);
    if (!media) continue;
    if (onStage) onStage('Đang trộn nhạc nền & âm thanh...');
    const buf = await decodeFullMediaCached(media);
    if (!buf) continue;

    const rawTrim = clamp(aClip.trimStart || 0, 0, Math.max(0, buf.duration - 0.05));
    const srcOffset = aClip.loop ? rawTrim : clamp(rawTrim + (s - aStart), 0, Math.max(0, buf.duration - 0.05));

    const src = offlineCtx.createBufferSource();
    src.buffer = buf;
    if (!aClip.isBgm) src.playbackRate.value = spd;
    if (aClip.loop) {
      src.loop = true;
      src.loopStart = rawTrim;
      src.loopEnd = buf.duration;
    }

    const gain = offlineCtx.createGain();
    gain.gain.value = clamp(aClip.volume ?? 0.8, 0, 2);
    src.connect(gain).connect(offlineCtx.destination);
    src.start(Math.max(0, (s - winStart) / spd), srcOffset, aClip.loop ? playDur : Math.min(playDur, buf.duration - srcOffset));
    scheduled += 1;
  }

  // Schedule 1000Hz TV censor beep tones for detected sensitive words inside [winStart, winEnd]
  const beepVol = clamp(Number(store.project.censorConfig?.beepVolume ?? 0.4), 0.05, 1.2);
  const exportBeeps = (store.project.beepRanges || []).filter(
    (b) => b && b.enabled !== false && Number(b.end) > winStart && Number(b.start) < winEnd
  );
  for (const b of exportBeeps) {
    const bS = Math.max(0, (Math.max(winStart, Number(b.start) || 0) - winStart) / spd);
    const bE = Math.min(outDuration, (Math.min(winEnd, Number(b.end) || 0) - winStart) / spd);
    if (bE - bS < 0.03) continue;
    const osc = offlineCtx.createOscillator();
    const g = offlineCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 1000;
    const fade = Math.min(0.01, (bE - bS) * 0.2);
    g.gain.setValueAtTime(0.0001, bS);
    g.gain.linearRampToValueAtTime(beepVol, bS + fade);
    g.gain.setValueAtTime(beepVol, Math.max(bS + fade, bE - fade));
    g.gain.linearRampToValueAtTime(0.0001, bE);
    osc.connect(g).connect(offlineCtx.destination);
    osc.start(bS);
    osc.stop(bE + 0.01);
    scheduled += 1;
  }

  if (scheduled === 0) return null;
  if (onStage) onStage('Đang kết xuất bản trộn âm thanh...');
  return offlineCtx.startRendering();
}

export class VideoExporter {
  constructor(engine) {
    this.engine = engine;
    this.aborted = false;
    this.recorder = null;
    this.activeServerJobId = null;
    this.activeUploadXhr = null;
  }

  cancel() {
    this.aborted = true;
    if (this.activeUploadXhr) {
      try { this.activeUploadXhr.abort(); } catch { /* ignore */ }
      this.activeUploadXhr = null;
    }
    if (this.activeServerJobId) {
      const id = this.activeServerJobId;
      this.activeServerJobId = null;
      fetch(`/api/export/cancel/${encodeURIComponent(id)}`, { method: 'POST' }).catch(() => {});
    }
    if (this.recorder && this.recorder.state !== 'inactive') {
      try { this.recorder.stop(); } catch { /* ignore */ }
    }
  }

  uploadMediaWithProgress(media, blob, onUploadProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      this.activeUploadXhr = xhr;
      xhr.open('POST', '/api/media/upload', true);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('x-media-id', media.id);
      xhr.setRequestHeader('x-media-name', encodeURIComponent(media.name || 'media.mp4'));
      xhr.setRequestHeader('x-media-kind', media.kind || 'video');

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0 && onUploadProgress) {
          onUploadProgress(ev.loaded / ev.total, ev.loaded, ev.total);
        }
      };
      xhr.onerror = () => {
        this.activeUploadXhr = null;
        reject(new Error(`Lỗi kết nối khi gửi file ${media.name} sang máy chủ.`));
      };
      xhr.onabort = () => {
        this.activeUploadXhr = null;
        reject(new Error('Đã hủy xuất video.'));
      };
      xhr.onload = () => {
        this.activeUploadXhr = null;
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve();
          return;
        }
        let msg = `Không thể gửi file ${media.name} sang FFmpeg (HTTP ${xhr.status}).`;
        try {
          const parsed = JSON.parse(xhr.responseText || '{}');
          if (parsed?.error) msg = parsed.error;
        } catch { /* ignore */ }
        const err = new Error(msg);
        err.status = xhr.status;
        reject(err);
      };
      xhr.send(blob);
    });
  }

  async exportVideo({
    quality = '720p',
    fps = 30,
    mode = 'gpu_ffmpeg',
    gpuWorkers = 5,
    exportStart = 0,
    exportEnd = null,
    exportSpeed = 1,
    antiHash = true,
    antiUnoriginal = null,
    bgVideoOffsetSec = 0,
    partLabel = '',
    outputDir = '',
    overridePartText = '',
    overrideTitleTop = '',
    overrideTitleBottom = '',
    overrideTitleHighlights = null,
    overrideSubtitleHighlights = null,
    overrideTemplate = null,
    onProgress
  }) {
    store.syncBgmDurations();
    const fullDuration = store.getTotalDuration();
    if (fullDuration <= 0.05) {
      throw new Error('Timeline đang trống, hãy thêm video trước khi xuất.');
    }

    const spd = clamp(Number(exportSpeed) || 1, 0.25, 4);
    const winStart = clamp(Number(exportStart) || 0, 0, Math.max(0, fullDuration - 0.1));
    const winEnd = exportEnd !== null && exportEnd !== undefined
      ? clamp(Number(exportEnd), winStart + 0.1, fullDuration)
      : fullDuration;
    const totalDuration = Math.max(0.1, (winEnd - winStart) / spd);

    this.aborted = false;
    this.engine.pause();
    this.engine.isExporting = true;
    this.engine.syncMediaPool();

    const spec = ASPECT_RATIOS[store.project.aspectRatio] || ASPECT_RATIOS['9:16'];
    const hd = quality === '1080' || quality === '1080p';
    // Even dimensions required by H.264 encoders
    const width = (hd ? spec.hdWidth : spec.width) & ~1;
    const height = (hd ? spec.hdHeight : spec.height) & ~1;
    const safeFps = clamp(Number(fps) || 30, 15, 60);

    // Temporarily override per-Part template/title settings while exporting a specific Part, always restoring cleanly in finally
    const prevTemplateSnapshot = overrideTemplate && store.project.template
      ? structuredClone(store.project.template)
      : null;
    const prevPartText = store.project.template?.partText;
    const prevTitleTop = store.project.template?.titleTop;
    const prevTitleBottom = store.project.template?.titleBottom;
    const prevTitleHighlights = store.project.template?.titleHighlights;
    const prevSubtitleHighlights = store.project.template?.subtitleHighlights;
    if (overrideTemplate && store.project.template) {
      const skipKeys = new Set(['partText', 'titleTop', 'titleBottom', 'titleHighlights', 'subtitleHighlights']);
      for (const [k, v] of Object.entries(overrideTemplate)) {
        if (skipKeys.has(k)) continue;
        store.project.template[k] = structuredClone(v);
      }
    }
    if (overridePartText && store.project.template) {
      store.project.template.partText = overridePartText;
    }
    if (overrideTitleTop && store.project.template) {
      store.project.template.titleTop = overrideTitleTop;
    }
    if (overrideTitleBottom && store.project.template) {
      store.project.template.titleBottom = overrideTitleBottom;
    }
    if (Array.isArray(overrideTitleHighlights) && store.project.template) {
      store.project.template.titleHighlights = overrideTitleHighlights;
    }
    if (Array.isArray(overrideSubtitleHighlights) && store.project.template) {
      store.project.template.subtitleHighlights = overrideSubtitleHighlights;
    }

    try {
      if (mode === 'gpu_ffmpeg') {
        const caps = await getSystemCapabilities();
        // On Render Free (CPU-only, 512MB RAM, no GPU), never block uploading big MP4s — use browser GPU WebCodecs automatically!
        const neededSizes = [...store.project.videoClips, ...store.project.audioClips]
          .map((c) => store.getMediaById(c.mediaId)?.blob?.size || 0);
        const maxFileSize = neededSizes.length ? Math.max(...neededSizes) : 0;
        const shouldPreferBrowserWebCodecs =
          caps.isRender && !caps.nvenc && supportsFastWebCodecsExport() && maxFileSize > 50 * 1024 * 1024;

        if (caps.ffmpeg && !shouldPreferBrowserWebCodecs) {
          try {
            return await this.exportWithFfmpegGpu({
              width, height, quality, fps: safeFps, gpuWorkers, winStart, winEnd, exportSpeed: spd, antiHash, antiUnoriginal, bgVideoOffsetSec, totalDuration, partLabel, outputDir, onProgress
            });
          } catch (gpuErr) {
            if (this.aborted) throw gpuErr;
            if ((caps.isRender || gpuErr?.status === 413) && supportsFastWebCodecsExport()) {
              console.warn('[Export] Server FFmpeg rejected/unavailable on cloud, switching to WebCodecs GPU:', gpuErr);
              if (onProgress) onProgress(0.02, 0, totalDuration, 'Chuyển sang Render GPU trình duyệt (WebCodecs • không cần upload)...');
            } else {
              throw gpuErr;
            }
          }
        }
      }
      if (supportsFastWebCodecsExport()) {
        try {
          return await this.exportFastWebCodecs({
            width, height, hd, fps: safeFps, winStart, winEnd, exportSpeed: spd, bgVideoOffsetSec, totalDuration, partLabel, outputDir, onProgress
          });
        } catch (err) {
          if (this.aborted) throw err;
          console.warn('[Export] Fast WebCodecs failed, falling back to MediaRecorder:', err);
        }
      }
      return await this.exportMediaRecorderFallback({ width, height, hd, fps: safeFps, totalDuration, partLabel, outputDir, onProgress });
    } finally {
      if (prevTemplateSnapshot && store.project.template) {
        for (const k of Object.keys(store.project.template)) {
          if (!(k in prevTemplateSnapshot)) delete store.project.template[k];
        }
        Object.assign(store.project.template, prevTemplateSnapshot);
      }
      if (overridePartText && store.project.template) {
        store.project.template.partText = prevPartText;
      }
      if (overrideTitleTop && store.project.template) {
        store.project.template.titleTop = prevTitleTop;
      }
      if (overrideTitleBottom && store.project.template) {
        store.project.template.titleBottom = prevTitleBottom;
      }
      if (Array.isArray(overrideTitleHighlights) && store.project.template) {
        store.project.template.titleHighlights = prevTitleHighlights;
      }
      if (Array.isArray(overrideSubtitleHighlights) && store.project.template) {
        store.project.template.subtitleHighlights = prevSubtitleHighlights;
      }
      this.activeServerJobId = null;
      this.activeUploadXhr = null;
      this.engine.pauseAllMedia();
      this.engine.isExporting = false;
      this.recorder = null;
      this.engine.seek(0);
    }
  }

  async exportWithFfmpegGpu({ width, height, quality, fps, gpuWorkers, winStart, winEnd, exportSpeed = 1, antiHash = true, antiUnoriginal = null, bgVideoOffsetSec = 0, totalDuration, partLabel, outputDir = '', onProgress }) {
    // 1. Verify which timeline media files are ACTUALLY present on server (never trust stale client set!)
    const neededMediaIds = new Set();
    for (const v of store.project.videoClips) neededMediaIds.add(v.mediaId);
    for (const ov of (store.project.overlayClips || [])) {
      if (ov && ov.enabled !== false && ov.mediaId) neededMediaIds.add(ov.mediaId);
    }
    if (store.project.bgVideo?.enabled && store.project.bgVideo?.mediaId) {
      neededMediaIds.add(store.project.bgVideo.mediaId);
    }
    for (const a of store.project.audioClips) neededMediaIds.add(a.mediaId);

    let serverPresent = new Set();
    try {
      const chkRes = await fetch('/api/media/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mediaIds: [...neededMediaIds] })
      });
      const chkData = await chkRes.json().catch(() => ({}));
      if (chkRes.ok && Array.isArray(chkData.present)) {
        serverPresent = new Set(chkData.present);
      }
    } catch { /* fallback to re-uploading */ }

    const toUpload = [...neededMediaIds]
      .map((id) => store.getMediaById(id))
      .filter((m) => m && !serverPresent.has(m.id));

    for (let i = 0; i < toUpload.length; i++) {
      if (this.aborted) throw new Error('Đã hủy xuất video.');
      const m = toUpload[i];
      const blob = m.blob || await (await fetch(m.url)).blob();
      const totalMB = (blob.size / (1024 * 1024)).toFixed(1);
      if (onProgress) {
        onProgress(0.01, 0, totalDuration, `Đang nạp file (${i + 1}/${toUpload.length}): ${m.name} (0 / ${totalMB} MB)...`);
      }
      await this.uploadMediaWithProgress(m, blob, (ratio, loaded, total) => {
        if (!onProgress) return;
        const pct = Math.min(0.05, 0.01 + ((i + ratio) / Math.max(1, toUpload.length)) * 0.04);
        const loadedMB = (loaded / (1024 * 1024)).toFixed(1);
        const totMB = (total / (1024 * 1024)).toFixed(1);
        const upPct = Math.round(ratio * 100);
        onProgress(pct, 0, totalDuration, `Đang nạp file (${i + 1}/${toUpload.length}): ${upPct}% (${loadedMB}/${totMB} MB)...`);
      });
      uploadedMediaIds.add(m.id);
    }

    if (this.aborted) throw new Error('Đã hủy xuất video.');
    if (onProgress) onProgress(0.05, 0, totalDuration, 'Đang tạo phụ đề ASS Karaoke & khởi động GPU NVENC...');

    // 2. Capture exact 4:3 viral template overlay PNG (+ moving watermark sprite PNG when enabled) so FFmpeg matches preview pixel-for-pixel
    const templatePngBase64 = this.engine.renderTemplateOverlayPng(width, height);
    const watermarkSpritePngBase64 = this.engine.renderWatermarkSpritePng(width, height);

    // 3. Start multi-worker NVIDIA GPU FFmpeg render + ASS burn-in for [winStart, winEnd]
    const startRes = await fetch('/api/export/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: store.project,
        quality,
        fps,
        width,
        height,
        gpuWorkers,
        exportStart: winStart,
        exportEnd: winEnd,
        exportSpeed,
        antiHash,
        antiUnoriginal,
        bgVideoOffsetSec,
        partLabel,
        outputDir,
        templatePngBase64,
        watermarkSpritePngBase64
      })
    });
    const startData = await startRes.json().catch(() => ({}));
    if (!startRes.ok || !startData.jobId) {
      throw new Error(startData.error || 'Không thể khởi chạy FFmpeg GPU.');
    }

    const jobId = startData.jobId;
    this.activeServerJobId = jobId;

    // 4. Poll real-time progress + live NVIDIA GPU %
    while (!this.aborted) {
      await new Promise((r) => setTimeout(r, 250));
      const stRes = await fetch(`/api/export/status/${encodeURIComponent(jobId)}`);
      const st = await stRes.json().catch(() => ({}));
      if (!stRes.ok) throw new Error(st.error || 'Mất kết nối với tiến trình render GPU.');

      if (onProgress) {
        onProgress(st.progress || 0.05, st.elapsedSec || 0, st.totalDuration || totalDuration, st.label);
      }

      if (st.status === 'done') {
        if (st.savedPath) {
          return {
            filename: st.filename,
            savedPath: st.savedPath,
            savedDir: st.savedDir || '',
            sizeMB: st.sizeMB,
            format: `${st.encoder} • ${st.speedX}x`,
            speedX: st.speedX,
            gpuUtil: st.gpuUtil
          };
        }
        // Cloud fallback: trigger browser download of final MP4
        const a = document.createElement('a');
        a.href = `/api/export/download/${encodeURIComponent(jobId)}`;
        a.download = st.filename || 'promptcut_gpu.mp4';
        document.body.appendChild(a);
        a.click();
        a.remove();
        await new Promise((r) => setTimeout(r, 700));
        return {
          filename: st.filename,
          sizeMB: st.sizeMB,
          format: `${st.encoder} • ${st.speedX}x`,
          speedX: st.speedX,
          gpuUtil: st.gpuUtil
        };
      }
      if (st.status === 'cancelled') {
        throw new Error('Đã hủy xuất video.');
      }
      if (st.status === 'error') {
        throw new Error(st.error || 'Lỗi khi render video bằng FFmpeg GPU.');
      }
    }
    throw new Error('Đã hủy xuất video.');
  }

  async exportFastWebCodecs({ width, height, hd, fps, winStart = 0, winEnd, exportSpeed = 1, bgVideoOffsetSec = 0, totalDuration, partLabel = '', outputDir = '', onProgress }) {
    const spd = clamp(Number(exportSpeed) || 1, 0.25, 4);
    const endTime = winEnd ?? (winStart + totalDuration * spd);
    const mb = await loadMediabunny();
    const {
      Input,
      BlobSource,
      ALL_FORMATS,
      VideoSampleSink,
      Output,
      BufferTarget,
      Mp4OutputFormat,
      CanvasSource,
      AudioBufferSource,
      getFirstEncodableVideoCodec,
      getFirstEncodableAudioCodec
    } = mb;

    const videoCodec = await getFirstEncodableVideoCodec(['avc', 'vp9', 'vp8'], { width, height });
    if (!videoCodec) {
      throw new Error('Trình duyệt không hỗ trợ mã hóa video WebCodecs.');
    }

    if (onProgress) onProgress(0.02, 0, totalDuration, 'Đang chuẩn bị âm thanh & bộ giải mã GPU trình duyệt...');

    const exportCanvas = document.createElement('canvas');
    exportCanvas.width = width;
    exportCanvas.height = height;
    const ctx = exportCanvas.getContext('2d', { alpha: false });

    const totalFrames = Math.max(1, Math.ceil(totalDuration * fps));
    const frameDur = 1 / fps;
    const computed = store.getComputedVideoClips();

    // 1. Pre-mix audio offline for [winStart, endTime] at exportSpeed (range-only slice, zero RAM bloat!)
    const audioBuffer = await renderExportAudioBuffer(winStart, endTime, spd, (stageMsg) => {
      if (onProgress) onProgress(0.03, 0, totalDuration, stageMsg);
    });
    if (this.aborted) throw new Error('Đã hủy xuất video.');
    if (onProgress) onProgress(0.05, 0, totalDuration, 'Đang khởi tạo bộ giải mã GPU WebCodecs...');

    // 2. Build per-frame schedule of which clips need decoded source frames
    const clipFrameReqs = new Map(); // clipId -> [{ frameIdx, srcTime }]
    const frameToClips = Array.from({ length: totalFrames }, () => []);

    for (let f = 0; f < totalFrames; f++) {
      const t = Math.min(endTime, winStart + f * frameDur * spd);
      let activeIdx = computed.findIndex((item) => t >= item.start && t < item.end);
      if (activeIdx === -1 && computed.length > 0 && t >= computed[computed.length - 1].end - 0.02) {
        activeIdx = computed.length - 1;
      }
      if (activeIdx === -1) continue;

      const cur = computed[activeIdx];
      const prev = activeIdx > 0 ? computed[activeIdx - 1] : null;
      const localTime = clamp(t - cur.start, 0, cur.duration);
      let curSrcTime = clamp(cur.clip.trimStart + localTime * (cur.clip.speed || 1), cur.clip.trimStart, cur.clip.trimEnd);
      const activeFreeze = Array.isArray(cur.clip.visualCensors)
        ? cur.clip.visualCensors.find((vc) => vc && vc.enabled !== false && vc.action === 'freeze_zoom' && curSrcTime >= vc.start && curSrcTime < vc.end)
        : null;
      if (activeFreeze) {
        curSrcTime = clamp(activeFreeze.freeze_at ?? (activeFreeze.start - 0.15), 0, Math.max(0, cur.clip.trimEnd));
      }

      const addReq = (clipObj, srcTime) => {
        const media = store.getMediaById(clipObj.mediaId);
        if (!media || media.kind !== 'video') return;
        let arr = clipFrameReqs.get(clipObj.id);
        if (!arr) {
          arr = [];
          clipFrameReqs.set(clipObj.id, arr);
        }
        arr.push({ frameIdx: f, srcTime });
        frameToClips[f].push(clipObj.id);
      };

      addReq(cur.clip, curSrcTime);

      const trans = cur.clip.transitionIn;
      const transType = trans?.type || 'none';
      if (prev && transType !== 'none') {
        const maxTransDur = Math.min(cur.duration * 0.85, prev.duration * 0.85);
        const transDur = clamp(trans?.duration || 0.6, 0.1, Math.max(0.1, maxTransDur));
        if (localTime < transDur) {
          const prevSrcTime = clamp(prev.clip.trimEnd - 0.02, prev.clip.trimStart, prev.clip.trimEnd);
          addReq(prev.clip, prevSrcTime);
        }
      }

      // Schedule active keyframe overlay video frames too
      for (const ov of (store.project.overlayClips || [])) {
        if (!ov || ov.enabled === false) continue;
        const ovS = Number(ov.start) || 0;
        const ovD = Math.max(0.1, Number(ov.duration) || 1);
        if (t < ovS || t >= ovS + ovD) continue;
        const ovMedia = store.getMediaById(ov.mediaId);
        if (!ovMedia || ovMedia.kind !== 'video') continue;
        const ovSpd = clamp(Number(ov.speed) || 1, 0.25, 16);
        const rawDur = Math.max(0.1, Number(ovMedia.duration) || 10);
        const rawPos = (Number(ov.trimStart) || 0) + (t - ovS) * ovSpd;
        const ovSrcT = ov.loop !== false ? (rawPos % rawDur) : clamp(rawPos, 0, Math.max(0.05, rawDur - 0.04));
        addReq(ov, ovSrcT);
      }

      // Schedule persistent Background Video frame across ALL cut Parts!
      const bgCfg = store.project.bgVideo;
      if (bgCfg?.enabled && bgCfg?.mediaId) {
        const bgMedia = store.getMediaById(bgCfg.mediaId);
        if (bgMedia && bgMedia.kind === 'video') {
          const bgSpd = clamp(Number(bgCfg.speed) || 1, 0.5, 2);
          const bgDur = Math.max(0.1, Number(bgMedia.duration) || 10);
          const bgTimelineSec = Math.max(0, t + (Number(bgVideoOffsetSec) || 0));
          const bgSrcT = (bgTimelineSec * bgSpd) % bgDur;
          addReq({ id: '__bg_video__', mediaId: bgCfg.mediaId }, bgSrcT);
        }
      }
    }

    // 3. Initialize sequential GPU decoders (VideoSampleSink) per video clip
    const openInputs = [];
    const clipDecoders = new Map(); // clipId -> { mode: 'sink'|'video', iter, lastSample, videoEl, reqs, cursor }

    try {
      const mediaTrackCache = new Map(); // mediaId -> { sink, firstTs, maxTs } | null

      for (const [clipId, reqs] of clipFrameReqs.entries()) {
        const clipObj =
          clipId === '__bg_video__'
            ? { id: '__bg_video__', mediaId: store.project.bgVideo?.mediaId }
            : (store.project.videoClips.find((c) => c.id === clipId) ||
              (store.project.overlayClips || []).find((o) => o.id === clipId));
        const media = clipObj ? store.getMediaById(clipObj.mediaId) : null;
        if (!media) continue;

        let trackInfo = mediaTrackCache.get(media.id);
        if (trackInfo === undefined) {
          trackInfo = null;
          try {
            const blob = media.blob || await (await fetch(media.url)).blob();
            const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
            openInputs.push(input);
            const vTrack = await input.getPrimaryVideoTrack();
            if (vTrack && await vTrack.canDecode()) {
              const firstTs = (await vTrack.getFirstTimestamp()) || 0;
              const trackDur = (await vTrack.computeDuration()) || media.duration || 10;
              const sink = new VideoSampleSink(vTrack);
              trackInfo = { sink, firstTs, maxTs: Math.max(firstTs, trackDur - 0.004) };
            }
          } catch {
            trackInfo = null;
          }
          mediaTrackCache.set(media.id, trackInfo);
        }

        if (trackInfo) {
          const timestamps = reqs.map((r) => clamp(r.srcTime, trackInfo.firstTs, trackInfo.maxTs));
          const iter = trackInfo.sink.samplesAtTimestamps(timestamps);
          clipDecoders.set(clipId, { mode: 'sink', iter, lastSample: null, reqs, cursor: 0 });
        } else {
          const entry =
            clipId === '__bg_video__'
              ? this.engine.bgVideoElement
              : (this.engine.mediaElements.get(clipId) || this.engine.overlayElements.get(clipId));
          clipDecoders.set(clipId, { mode: 'video', videoEl: entry?.el || null, reqs, cursor: 0 });
        }
      }

      // 4. Setup MP4 Output + Hardware VideoEncoder + AAC AudioEncoder
      const target = new BufferTarget();
      const output = new Output({
        format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
        target
      });

      const bitrate = hd ? 6_500_000 : 3_800_000;
      const videoSource = new CanvasSource(exportCanvas, {
        codec: videoCodec,
        bitrate,
        hardwareAcceleration: 'prefer-hardware',
        keyFrameInterval: 2
      });
      output.addVideoTrack(videoSource, { frameRate: fps });

      let audioSource = null;
      if (audioBuffer) {
        const audioCodec = await getFirstEncodableAudioCodec(['aac', 'opus']);
        if (audioCodec) {
          audioSource = new AudioBufferSource({ codec: audioCodec, bitrate: 128_000 });
          output.addAudioTrack(audioSource);
        }
      }

      await output.start();

      // Encode entire audio buffer up front (< 0.3s)
      if (audioSource && audioBuffer) {
        await audioSource.add(audioBuffer);
        audioSource.close();
      }

      // 5. Render & encode every frame as fast as GPU allows (no real-time wait!)
      const renderStartWall = performance.now();
      const frameOverrides = new Map();

      for (let f = 0; f < totalFrames; f++) {
        if (this.aborted) {
          await output.cancel().catch(() => {});
          throw new Error('Đã hủy xuất video.');
        }

        const outT = Math.min(totalDuration, f * frameDur);
        const timelineT = Math.min(endTime, winStart + outT * spd);
        frameOverrides.clear();

        const neededClipIds = frameToClips[f];
        for (const cid of neededClipIds) {
          const dec = clipDecoders.get(cid);
          if (!dec) continue;

          if (dec.mode === 'sink') {
            const next = await dec.iter.next();
            const sample = next.done ? null : next.value;
            if (sample) {
              if (dec.lastSample) {
                try { dec.lastSample.close(); } catch { /* ignore */ }
              }
              dec.lastSample = sample;
            }
            if (dec.lastSample) {
              frameOverrides.set(cid, dec.lastSample);
            }
          } else if (dec.mode === 'video' && dec.videoEl) {
            const req = dec.reqs[dec.cursor];
            if (req) await seekVideoElement(dec.videoEl, req.srcTime);
          }
          dec.cursor += 1;
        }

        this.engine.renderFrameAt(ctx, width, height, timelineT, frameOverrides);
        await videoSource.add(outT, frameDur);

        if (f % 3 === 0 || f === totalFrames - 1) {
          const pct = Math.min(0.98, 0.06 + ((f + 1) / totalFrames) * 0.92);
          const wallSec = Math.max(0.05, (performance.now() - renderStartWall) / 1000);
          const speedX = (outT / wallSec).toFixed(1);
          if (onProgress) {
            onProgress(pct, outT, totalDuration, `Render GPU ${speedX}x (${f + 1}/${totalFrames} khung hình)...`);
          }
          // Yield briefly so UI stays responsive and Cancel works instantly
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      videoSource.close();
      if (onProgress) onProgress(0.99, totalDuration, totalDuration, 'Đang đóng gói file MP4...');
      await output.finalize();

      const blob = new Blob([target.buffer], { type: 'video/mp4' });
      if (onProgress) onProgress(1, totalDuration, totalDuration, 'Đang lưu file MP4...');
      const res = await this.saveOrDownloadBlob(blob, 'mp4', 'MP4 (H.264 + AAC • WebCodecs GPU trình duyệt)', partLabel, outputDir);
      return res;
    } finally {
      for (const dec of clipDecoders.values()) {
        if (dec.lastSample) {
          try { dec.lastSample.close(); } catch { /* ignore */ }
        }
        if (dec.iter && typeof dec.iter.return === 'function') {
          try { await dec.iter.return(); } catch { /* ignore */ }
        }
      }
      for (const input of openInputs) {
        try { input.dispose(); } catch { /* ignore */ }
      }
    }
  }

  async exportMediaRecorderFallback({ width, height, hd, fps, totalDuration, partLabel = '', outputDir = '', onProgress }) {
    const exportCanvas = document.createElement('canvas');
    exportCanvas.width = width;
    exportCanvas.height = height;
    const ctx = exportCanvas.getContext('2d', { alpha: false });
    const stream = exportCanvas.captureStream(fps);

    let audioCtx = null;
    const connectedNodes = [];
    try {
      audioCtx = new AudioContext();
      const dest = audioCtx.createMediaStreamDestination();
      for (const entry of this.engine.mediaElements.values()) {
        if (entry.kind === 'video') {
          if (!entry.el._exportSrcNode) {
            entry.el._exportSrcNode = audioCtx.createMediaElementSource(entry.el);
          }
          entry.el._exportSrcNode.connect(dest);
          connectedNodes.push(entry.el._exportSrcNode);
        }
      }
      for (const entry of this.engine.audioElements.values()) {
        if (!entry.el._exportSrcNode) {
          entry.el._exportSrcNode = audioCtx.createMediaElementSource(entry.el);
        }
        entry.el._exportSrcNode.connect(dest);
        connectedNodes.push(entry.el._exportSrcNode);
      }
      const audioTrack = dest.stream.getAudioTracks()[0];
      if (audioTrack) stream.addTrack(audioTrack);
    } catch {
      // Fallback to video-only stream
    }

    const candidates = [
      { mime: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4', label: 'MP4 (H.264 + AAC)' },
      { mime: 'video/mp4', ext: 'mp4', label: 'MP4' },
      { mime: 'video/webm;codecs=vp8,opus', ext: 'webm', label: 'WebM (VP8 + Opus)' },
      { mime: 'video/webm', ext: 'webm', label: 'WebM' }
    ];
    const format = candidates.find((c) => MediaRecorder.isTypeSupported(c.mime)) || { mime: '', ext: 'webm', label: 'WebM' };
    const bitrate = hd ? 6_500_000 : 3_800_000;
    const options = format.mime
      ? { mimeType: format.mime, videoBitsPerSecond: bitrate }
      : { videoBitsPerSecond: bitrate };

    const recorder = new MediaRecorder(stream, options);
    this.recorder = recorder;
    const chunks = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    const finished = new Promise((resolve, reject) => {
      recorder.onerror = (ev) => reject(ev.error || new Error('Lỗi MediaRecorder khi xuất video.'));
      recorder.onstop = () => {
        if (this.aborted) reject(new Error('Đã hủy xuất video.'));
        else resolve(new Blob(chunks, { type: format.mime || 'video/webm' }));
      };
    });

    this.engine.syncElementsAtTime(0, false);
    await new Promise((r) => setTimeout(r, 120));

    recorder.start(250);
    const startWall = performance.now();
    const frameIntervalMs = 1000 / fps;

    // Timer-driven loop capped at exact target FPS (doesn't waste CPU redrawing at 144Hz)
    await new Promise((resolve) => {
      const tick = () => {
        if (this.aborted) {
          clearInterval(timer);
          resolve();
          return;
        }
        const elapsed = (performance.now() - startWall) / 1000;
        const pct = Math.min(1, elapsed / totalDuration);
        if (onProgress) onProgress(pct, elapsed, totalDuration);

        this.engine.syncElementsAtTime(elapsed, true);
        this.engine.renderFrameAt(ctx, width, height, elapsed);

        if (elapsed >= totalDuration) {
          clearInterval(timer);
          this.engine.pauseAllMedia();
          recorder.stop();
          resolve();
        }
      };
      const timer = setInterval(tick, frameIntervalMs);
      tick();
    });

    let blob;
    try {
      blob = await finished;
    } finally {
      if (audioCtx) {
        for (const node of connectedNodes) {
          try { node.disconnect(); node.connect(audioCtx.destination); } catch { /* ignore */ }
        }
      }
    }

    return await this.saveOrDownloadBlob(blob, format.ext, format.label, partLabel, outputDir);
  }

  buildExportFilename(ext, partLabel = '') {
    const safeTitle = (store.project.title || 'promptcut_video').replace(/[^a-zA-Z0-9_\-\u00C0-\u024F\u1E00-\u1EFF]+/g, '_');
    const safePart = partLabel ? `_${String(partLabel).replace(/[^a-zA-Z0-9_-]+/g, '')}` : '';
    return `${safeTitle}${safePart}_${store.project.aspectRatio.replace(':', 'x')}.${ext}`;
  }

  async saveOrDownloadBlob(blob, ext, label, partLabel = '', outputDir = '') {
    const filename = this.buildExportFilename(ext, partLabel);
    const caps = await getSystemCapabilities();
    if (!caps.isRender) {
      try {
        const res = await fetch('/api/export/save-file', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'x-filename': encodeURIComponent(filename),
            ...(outputDir ? { 'x-output-dir': encodeURIComponent(outputDir) } : {})
          },
          body: blob
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok && data.savedPath) {
          return {
            filename: data.filename || filename,
            savedPath: data.savedPath,
            savedDir: data.savedDir || outputDir || '',
            sizeMB: data.sizeMB || (blob.size / (1024 * 1024)).toFixed(2),
            format: label
          };
        }
      } catch { /* fall back to browser download */ }
    }
    const res = this.triggerDownload(blob, ext, label, partLabel);
    await new Promise((r) => setTimeout(r, 600));
    return res;
  }

  triggerDownload(blob, ext, label, partLabel = '') {
    const filename = this.buildExportFilename(ext, partLabel);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return { filename, sizeMB: (blob.size / (1024 * 1024)).toFixed(2), format: label };
  }
}
