import { store, nextId, createVideoClipFromMedia, createAudioClipFromMedia, createOverlayClipFromMedia } from './state.js';

function captureVideoMetadata(url) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    video.src = url;

    let settled = false;
    let fallbackTimer = null;
    const cleanup = () => {
      clearTimeout(fallbackTimer);
      video.onloadedmetadata = null;
      video.onseeked = null;
      video.onerror = null;
    };
    const finish = (meta) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(meta);
    };
    video.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Không thể đọc file video này.'));
    };

    video.onloadedmetadata = () => {
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 5;
      const width = video.videoWidth || 1280;
      const height = video.videoHeight || 720;
      const base = { duration, width, height, thumbnail: '' };
      const seekTo = Math.min(0.4, duration * 0.15);

      fallbackTimer = setTimeout(() => finish(base), 1200);
      video.onseeked = () => {
        let thumbnail = '';
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 240;
          canvas.height = Math.round((240 * height) / Math.max(1, width));
          const ctx = canvas.getContext('2d');
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          thumbnail = canvas.toDataURL('image/jpeg', 0.72);
        } catch { /* thumbnail optional */ }
        finish({ ...base, thumbnail });
      };
      try {
        video.currentTime = seekTo;
      } catch {
        finish(base);
      }
    };
  });
}

function captureImageMetadata(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      resolve({
        duration: 5,
        width: img.naturalWidth || 1080,
        height: img.naturalHeight || 1920,
        thumbnail: url
      });
    };
    img.onerror = () => reject(new Error('Không thể đọc file ảnh này.'));
    img.src = url;
  });
}

function captureAudioMetadata(url) {
  return new Promise((resolve, reject) => {
    const audio = document.createElement('audio');
    audio.preload = 'metadata';
    audio.src = url;
    audio.onloadedmetadata = () => {
      resolve({
        duration: Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 10,
        width: 0,
        height: 0,
        thumbnail: ''
      });
    };
    audio.onerror = () => reject(new Error('Không thể đọc file âm thanh này.'));
  });
}

export async function importFiles(fileList, { autoAddToTimeline = true, metadataOverride = null } = {}) {
  const files = Array.from(fileList || []);
  const added = [];

  for (const file of files) {
    const mime = file.type || '';
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    let kind = '';
    if (mime.startsWith('video/') || ['mp4', 'webm', 'mov', 'mkv', 'm4v'].includes(ext)) kind = 'video';
    else if (mime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) kind = 'image';
    else if (mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg', 'aac'].includes(ext)) kind = 'audio';
    else continue;

    const url = URL.createObjectURL(file);
    let meta;
    if (metadataOverride) meta = metadataOverride;
    else if (kind === 'video') meta = await captureVideoMetadata(url);
    else if (kind === 'image') meta = await captureImageMetadata(url);
    else meta = await captureAudioMetadata(url);

    const mediaItem = {
      id: nextId('media'),
      name: file.name,
      kind,
      url,
      blob: file,
      duration: meta.duration,
      width: meta.width,
      height: meta.height,
      thumbnail: meta.thumbnail
    };

    store.mediaPool.push(mediaItem);
    added.push(mediaItem);

    if (autoAddToTimeline) {
      addMediaToTimeline(mediaItem);
    }
  }

  store.emit('media');
  return added;
}

export function addMediaToTimeline(media) {
  if (!media) return null;
  store.pushUndo();
  if (media.kind === 'audio') {
    const clip = createAudioClipFromMedia(media, store.currentTime);
    store.project.audioClips.push(clip);
    store.selected = { track: 'audio', id: clip.id };
    store.emit('timeline');
    return clip;
  }
  const clip = createVideoClipFromMedia(media, store.project.globalFitMode);
  store.project.videoClips.push(clip);
  store.selected = { track: 'video', id: clip.id };
  store.emit('timeline');
  return clip;
}

export function addMediaAsOverlay(media, opts = {}) {
  if (!media || (media.kind !== 'video' && media.kind !== 'image')) return null;
  if (!Array.isArray(store.project.overlayClips)) store.project.overlayClips = [];
  if (opts.pushUndo !== false) store.pushUndo();
  const videoDur = store.getVideoDuration();
  const dur = videoDur > 0.05 ? videoDur : Math.max(8, media.duration || 15);
  const layerIndex = store.project.overlayClips.length;
  const clip = createOverlayClipFromMedia(media, {
    duration: dur,
    fitToVideo: true,
    loop: true,
    layerIndex,
    preset: opts.preset || 'turbo_spin',
    intervalSec: opts.intervalSec ?? 0.5,
    maxRotation: opts.maxRotation ?? 360,
    opacity: opts.opacity ?? 0.15,
    scale: opts.scale ?? 0.48,
    speed: opts.speed ?? 2.5
  });
  store.project.overlayClips.push(clip);
  store.selected = { track: 'overlay', id: clip.id };
  store.emit('timeline');
  return clip;
}

export async function importOverlayFiles(fileList, opts = {}) {
  const files = Array.from(fileList || []).filter((f) => {
    const mime = f.type || '';
    const ext = f.name.split('.').pop()?.toLowerCase() || '';
    return (
      mime.startsWith('video/') ||
      mime.startsWith('image/') ||
      ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)
    );
  });
  if (!files.length) {
    throw new Error('Vui lòng chọn file video hoặc ảnh (MP4, MOV, WEBM, PNG, JPG).');
  }

  const importedMedia = await importFiles(files, { autoAddToTimeline: false });
  if (!importedMedia.length) return [];

  store.pushUndo();
  if (!Array.isArray(store.project.overlayClips)) store.project.overlayClips = [];
  const videoDur = store.getVideoDuration();
  const created = [];

  for (const media of importedMedia) {
    const layerIndex = store.project.overlayClips.length;
    const dur = videoDur > 0.05 ? videoDur : Math.max(8, media.duration || 15);
    const clip = createOverlayClipFromMedia(media, {
      duration: dur,
      fitToVideo: true,
      loop: true,
      layerIndex,
      preset: opts.preset || 'turbo_spin',
      intervalSec: opts.intervalSec ?? 0.5,
      maxRotation: opts.maxRotation ?? 360,
      opacity: opts.opacity ?? 0.15,
      scale: opts.scale ?? 0.48,
      speed: opts.speed ?? 2.5
    });
    store.project.overlayClips.push(clip);
    created.push(clip);
  }

  if (created.length) {
    store.selected = { track: 'overlay', id: created[created.length - 1].id };
  }
  store.emit('timeline');
  return created;
}

export async function restoreOverlayLayersFromDefault(savedLayers, { replaceExisting = true } = {}) {
  if (!Array.isArray(savedLayers) || !savedLayers.length) return [];
  if (replaceExisting) {
    store.project.overlayClips = [];
  } else if (!Array.isArray(store.project.overlayClips)) {
    store.project.overlayClips = [];
  }

  const videoDur = store.getVideoDuration();
  const restored = [];

  for (let i = 0; i < savedLayers.length; i++) {
    const layer = savedLayers[i];
    if (!layer?.url || !layer?.fileName) continue;

    let mediaItem = store.mediaPool.find((m) => m.savedFileName === layer.fileName && m.url === layer.url);
    if (!mediaItem) {
      let meta = {
        duration: Number(layer.duration) || 10,
        width: Number(layer.width) || 1080,
        height: Number(layer.height) || 1920,
        thumbnail: layer.kind === 'image' ? layer.url : ''
      };
      try {
        if (layer.kind === 'image') {
          meta = await captureImageMetadata(layer.url);
        } else {
          meta = await captureVideoMetadata(layer.url);
        }
      } catch {
        // fallback to saved metadata if thumbnail probe times out
      }
      mediaItem = {
        id: nextId('media'),
        name: layer.name || layer.fileName,
        kind: layer.kind === 'image' ? 'image' : 'video',
        url: layer.url,
        blob: null,
        savedFileName: layer.fileName,
        duration: meta.duration || Number(layer.duration) || 10,
        width: meta.width || Number(layer.width) || 1080,
        height: meta.height || Number(layer.height) || 1920,
        thumbnail: meta.thumbnail || (layer.kind === 'image' ? layer.url : '')
      };
      store.mediaPool.push(mediaItem);
    }

    const savedClip = layer.clip && typeof layer.clip === 'object' ? layer.clip : {};
    const clipDur = videoDur > 0.05 && savedClip.fitToVideo !== false
      ? videoDur
      : Math.max(2, Number(savedClip.duration) || mediaItem.duration || 15);

    const clip = createOverlayClipFromMedia(mediaItem, {
      duration: clipDur,
      fitToVideo: savedClip.fitToVideo !== false,
      loop: savedClip.loop !== false,
      layerIndex: Number.isFinite(Number(savedClip.layerIndex)) ? Number(savedClip.layerIndex) : i,
      preset: savedClip.preset || 'turbo_spin',
      intervalSec: Number(savedClip.intervalSec) || 0.5,
      maxRotation: Number.isFinite(Number(savedClip.maxRotation)) ? Number(savedClip.maxRotation) : 360,
      opacity: Number.isFinite(Number(savedClip.opacity)) ? Number(savedClip.opacity) : 0.15,
      scale: Number.isFinite(Number(savedClip.scale)) ? Number(savedClip.scale) : 0.48,
      speed: Number.isFinite(Number(savedClip.speed)) ? Number(savedClip.speed) : 2.5
    });

    clip.enabled = savedClip.enabled !== false;
    clip.autoKeyframe = savedClip.autoKeyframe !== false;
    if (Number.isFinite(Number(savedClip.x))) clip.x = Number(savedClip.x);
    if (Number.isFinite(Number(savedClip.y))) clip.y = Number(savedClip.y);
    if (Number.isFinite(Number(savedClip.rotation))) clip.rotation = Number(savedClip.rotation);
    if (Array.isArray(savedClip.keyframes) && savedClip.keyframes.length > 0) {
      clip.keyframes = savedClip.keyframes.map((kf) => ({
        id: kf.id || nextId('kf'),
        time: Number(kf.time) || 0,
        x: Number.isFinite(Number(kf.x)) ? Number(kf.x) : clip.x,
        y: Number.isFinite(Number(kf.y)) ? Number(kf.y) : clip.y,
        scale: Number.isFinite(Number(kf.scale)) ? Number(kf.scale) : clip.scale,
        rotation: Number.isFinite(Number(kf.rotation)) ? Number(kf.rotation) : clip.rotation,
        opacity: Number.isFinite(Number(kf.opacity)) ? Number(kf.opacity) : clip.opacity
      }));
    }

    store.project.overlayClips.push(clip);
    restored.push(clip);
  }

  store.syncOverlayDurations();
  store.emit('timeline');
  return restored;
}

export const DEFAULT_BGM_VOL = 0.06;

export async function importBgmFiles(fileList, { volumeOverride = null, bgmSetId = '' } = {}) {
  const files = Array.from(fileList || []);
  const audioFile = files.find((f) => {
    const mime = f.type || '';
    const ext = f.name.split('.').pop()?.toLowerCase() || '';
    return mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac'].includes(ext);
  });
  if (!audioFile) {
    throw new Error('Vui lòng chọn file âm thanh hợp lệ (MP3, WAV, M4A, OGG, AAC).');
  }

  const url = URL.createObjectURL(audioFile);
  const meta = await captureAudioMetadata(url);
  const mediaItem = {
    id: nextId('media'),
    name: audioFile.name,
    kind: 'audio',
    url,
    blob: audioFile,
    duration: meta.duration,
    width: 0,
    height: 0,
    thumbnail: ''
  };
  store.mediaPool.push(mediaItem);

  store.pushUndo();
  const prevBgm = store.getBgmClip();
  const vol = volumeOverride !== null && Number.isFinite(Number(volumeOverride))
    ? Math.max(0, Math.min(1, Number(volumeOverride)))
    : (prevBgm ? prevBgm.volume : DEFAULT_BGM_VOL);
  const loop = prevBgm ? prevBgm.loop : true;
  // Replace previous BGM slot cleanly while keeping non-BGM SFX/voice audio clips intact
  store.project.audioClips = store.project.audioClips.filter((a) => !a.isBgm);

  const videoDur = store.getVideoDuration();
  const dur = videoDur > 0.05 ? (loop ? videoDur : Math.min(meta.duration, videoDur)) : meta.duration;
  const bgmClip = createAudioClipFromMedia(mediaItem, 0, {
    isBgm: true,
    bgmSetId: bgmSetId || '',
    loop,
    volume: vol,
    duration: dur
  });
  store.project.audioClips.unshift(bgmClip);
  store.selected = { track: 'audio', id: bgmClip.id };
  store.emit('timeline');
  return bgmClip;
}

export async function applyBgmFromUrl({
  url,
  name,
  duration = 16,
  volume = DEFAULT_BGM_VOL,
  loop = true,
  bgmSetId = '',
  pushUndo = false,
  selectClip = false
}) {
  if (!url) throw new Error('Thiếu đường dẫn nhạc nền.');
  let mediaItem = store.mediaPool.find((m) => m.kind === 'audio' && m.url === url);
  if (!mediaItem) {
    let realDur = Number(duration) || 0;
    if (realDur <= 0) {
      try {
        const meta = await captureAudioMetadata(url);
        realDur = meta.duration || 16;
      } catch {
        realDur = 16;
      }
    }
    mediaItem = {
      id: nextId('media'),
      name: name || 'Nhạc nền BGM',
      kind: 'audio',
      url,
      blob: null,
      duration: realDur,
      width: 0,
      height: 0,
      thumbnail: ''
    };
    store.mediaPool.push(mediaItem);
  } else if (name && mediaItem.name !== name) {
    mediaItem.name = name;
  }

  if (pushUndo) store.pushUndo();
  const prevBgm = store.getBgmClip();
  const safeVol = Number.isFinite(Number(volume)) ? Math.max(0, Math.min(1, Number(volume))) : DEFAULT_BGM_VOL;
  const safeLoop = prevBgm ? Boolean(prevBgm.loop) : Boolean(loop);
  store.project.audioClips = store.project.audioClips.filter((a) => !a.isBgm);

  const videoDur = store.getVideoDuration();
  const dur = videoDur > 0.05 ? (safeLoop ? videoDur : Math.min(mediaItem.duration, videoDur)) : mediaItem.duration;
  const bgmClip = createAudioClipFromMedia(mediaItem, 0, {
    isBgm: true,
    bgmSetId: bgmSetId || '',
    loop: safeLoop,
    volume: safeVol,
    duration: dur
  });
  store.project.audioClips.unshift(bgmClip);
  if (selectClip) store.selected = { track: 'audio', id: bgmClip.id };
  store.emit('timeline');
  return bgmClip;
}

// Generates a real 6-second 720p animated video with beat audio so users can test AI prompts immediately
async function generateDemoVideoLegacy(onProgress) {
  const width = 1280;
  const height = 720;
  const durationSec = 6;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  const stream = canvas.captureStream(30);

  // Synthesize an upbeat 120BPM electronic drum/synth pulse
  let audioCtx = null;
  try {
    audioCtx = new AudioContext();
    const dest = audioCtx.createMediaStreamDestination();
    const now = audioCtx.currentTime;
    const notes = [261.63, 329.63, 392.0, 523.25, 392.0, 329.63, 440.0, 493.88, 523.25, 659.25, 587.33, 523.25];
    for (let i = 0; i < 12; i++) {
      const t = now + i * 0.5;
      // Kick
      const kickOsc = audioCtx.createOscillator();
      const kickGain = audioCtx.createGain();
      kickOsc.frequency.setValueAtTime(140, t);
      kickOsc.frequency.exponentialRampToValueAtTime(42, t + 0.14);
      kickGain.gain.setValueAtTime(0.35, t);
      kickGain.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
      kickOsc.connect(kickGain).connect(dest);
      kickOsc.start(t);
      kickOsc.stop(t + 0.2);

      // Pluck synth
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(notes[i % notes.length], t);
      gain.gain.setValueAtTime(0.14, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
      osc.connect(gain).connect(dest);
      osc.start(t);
      osc.stop(t + 0.38);
    }
    const audioTrack = dest.stream.getAudioTracks()[0];
    if (audioTrack) stream.addTrack(audioTrack);
  } catch { /* audio optional */ }

  const mimeCandidates = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 3500000 } : undefined);
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };

  const donePromise = new Promise((resolve) => {
    recorder.onstop = () => {
      if (audioCtx) audioCtx.close().catch(() => {});
      resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
    };
  });

  recorder.start(100);
  const startMs = performance.now();

  await new Promise((resolve) => {
    const draw = () => {
      const elapsed = (performance.now() - startMs) / 1000;
      const pct = Math.min(1, elapsed / durationSec);
      if (onProgress) onProgress(pct);

      const scene = elapsed < 2 ? 0 : elapsed < 4 ? 1 : 2;
      const beat = Math.sin(elapsed * Math.PI * 4) * 0.5 + 0.5;

      // Dynamic background per scene
      const grad = ctx.createLinearGradient(0, 0, width, height);
      if (scene === 0) {
        grad.addColorStop(0, '#09152b');
        grad.addColorStop(0.5, '#0c3b5e');
        grad.addColorStop(1, '#00c4cc');
      } else if (scene === 1) {
        grad.addColorStop(0, '#2a0845');
        grad.addColorStop(0.5, '#641e73');
        grad.addColorStop(1, '#ff3366');
      } else {
        grad.addColorStop(0, '#130f40');
        grad.addColorStop(0.5, '#f0932b');
        grad.addColorStop(1, '#eb4d4b');
      }
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      // Animated geometric grid / waves
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.14)';
      ctx.lineWidth = 2;
      for (let i = 0; i < 8; i++) {
        const radius = 80 + i * 75 + beat * 28;
        ctx.beginPath();
        ctx.arc(width / 2 + Math.cos(elapsed * 1.4 + i) * 140, height / 2 + Math.sin(elapsed * 1.1 + i) * 80, radius, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();

      // Floating glowing orb
      const ox = width * (0.25 + 0.5 * (0.5 + 0.5 * Math.sin(elapsed * 1.6)));
      const oy = height * (0.35 + 0.25 * Math.cos(elapsed * 2.1));
      const orb = ctx.createRadialGradient(ox, oy, 10, ox, oy, 160 + beat * 40);
      orb.addColorStop(0, 'rgba(255,255,255,0.9)');
      orb.addColorStop(0.35, scene === 1 ? 'rgba(255,80,180,0.55)' : 'rgba(0,240,255,0.55)');
      orb.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = orb;
      ctx.beginPath();
      ctx.arc(ox, oy, 200, 0, Math.PI * 2);
      ctx.fill();

      // Center visual card so 9:16 crop looks super clear & sharp
      ctx.save();
      ctx.fillStyle = 'rgba(8, 12, 22, 0.45)';
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
      ctx.lineWidth = 3;
      const boxW = 540;
      const boxH = 260;
      const bx = (width - boxW) / 2;
      const by = (height - boxH) / 2;
      ctx.beginPath();
      ctx.roundRect(bx, by, boxW, boxH, 24);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.font = '800 54px "Segoe UI", sans-serif';
      const labels = ['SCENE 01 • INTRO', 'SCENE 02 • DROP', 'SCENE 03 • FINALE'];
      ctx.fillText(labels[scene], width / 2, height / 2 - 12);

      ctx.fillStyle = '#00f0b5';
      ctx.font = '700 32px Consolas, monospace';
      ctx.fillText(`DEMO CLIP  00:0${elapsed.toFixed(2)}s`, width / 2, height / 2 + 48);

      // Animated equalizer bars
      const barCount = 16;
      const barSpan = 340;
      for (let b = 0; b < barCount; b++) {
        const h = 14 + Math.abs(Math.sin(elapsed * 8 + b * 0.7)) * 36 * (0.6 + beat * 0.5);
        ctx.fillStyle = b % 2 === 0 ? '#00e5ff' : '#ffffff';
        ctx.fillRect(width / 2 - barSpan / 2 + b * (barSpan / barCount), height / 2 + 78, 12, h);
      }
      ctx.restore();

      if (elapsed < durationSec) {
        requestAnimationFrame(draw);
      } else {
        recorder.stop();
        resolve();
      }
    };
    requestAnimationFrame(draw);
  });

  const blob = await donePromise;
  const file = new File([blob], `PromptCut_Demo_${Math.floor(Math.random() * 90 + 10)}.webm`, { type: blob.type });
  const imported = await importFiles([file], {
    autoAddToTimeline: true,
    metadataOverride: { duration: durationSec, width, height, thumbnail: '' }
  });
  return imported[0];
}

export async function generateDemoVideo(onProgress) {
  const width = 1280;
  const height = 720;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  const gradient = ctx.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, '#09152b');
  gradient.addColorStop(0.48, '#0c3b5e');
  gradient.addColorStop(1, '#00c4cc');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  ctx.strokeStyle = 'rgba(255,255,255,.16)';
  ctx.lineWidth = 3;
  for (let i = 0; i < 8; i += 1) {
    ctx.beginPath();
    ctx.arc(width / 2, height / 2, 90 + i * 72, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();

  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.font = '800 66px "Segoe UI", sans-serif';
  ctx.fillText('PROMPTCUT DEMO', width / 2, height / 2 - 32);
  ctx.fillStyle = '#00f0b5';
  ctx.font = '700 34px Consolas, monospace';
  ctx.fillText('AI VIDEO EDITOR • 6 GIÂY', width / 2, height / 2 + 38);

  if (onProgress) onProgress(0.5);
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((result) => result ? resolve(result) : reject(new Error('Không thể tạo ảnh demo.')), 'image/png');
  });
  if (onProgress) onProgress(1);

  const file = new File([blob], `PromptCut_Demo_${Math.floor(Math.random() * 90 + 10)}.png`, { type: 'image/png' });
  const imported = await importFiles([file], {
    autoAddToTimeline: true,
    metadataOverride: {
      duration: 6,
      width,
      height,
      thumbnail: canvas.toDataURL('image/png')
    }
  });
  return imported[0];
}
