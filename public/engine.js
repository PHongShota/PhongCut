import { store, ASPECT_RATIOS, COLOR_FILTERS, TITLE_FONTS, STICKER_ASSETS, clamp } from './state.js';

const BUILTIN_STICKER_SET = new Set(STICKER_ASSETS.map((s) => s.id));

function easeOutCubic(t) {
  return 1 - Math.pow(1 - clamp(t, 0, 1), 3);
}

function easeInOutQuad(t) {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
}

export class VideoEngine {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.mediaElements = new Map(); // clipId -> { el, mediaId, kind }
    this.audioElements = new Map(); // audioClipId -> { el, mediaId }
    this.rafId = null;
    this.lastFrameMs = 0;
    this.onTimeUpdate = null;
    this.onHudUpdate = null;
    this.isExporting = false;
    this._beepCtx = null;
    this._beepOsc = null;
    this._beepGain = null;
    this._beepActive = false;
    this._vcCanvas = null;
    this._vcZoomCanvas = null;
    this._vcPixCanvas = null;
    this._stickerImages = new Map(); // assetId -> { img, loaded, failed }
    this._freezeFrameCache = new Map(); // key -> HTMLCanvasElement
    this._freezePending = new Set();
  }

  getStickerImage(assetId) {
    if (!BUILTIN_STICKER_SET.has(assetId)) return null;
    let rec = this._stickerImages.get(assetId);
    if (!rec) {
      const img = new Image();
      rec = { img, loaded: false, failed: false };
      img.onload = () => {
        rec.loaded = true;
        if (!this.isExporting) this.renderCurrentFrame();
      };
      img.onerror = () => {
        rec.failed = true;
      };
      img.src = `/stickers/${assetId}.png`;
      this._stickerImages.set(assetId, rec);
    }
    return rec.loaded && !rec.failed ? rec.img : null;
  }

  captureCleanFreezeFrameAsync(clip, freezeSec, cacheKey) {
    if (this._freezePending.has(cacheKey) || this._freezeFrameCache.has(cacheKey)) return;
    const media = store.getMediaById(clip.mediaId);
    if (!media || media.kind !== 'video' || !media.url) return;
    this._freezePending.add(cacheKey);

    const v = document.createElement('video');
    v.src = media.url;
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.crossOrigin = 'anonymous';

    const cleanup = () => {
      this._freezePending.delete(cacheKey);
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch { /* ignore */ }
    };

    const grab = () => {
      try {
        const vw = v.videoWidth || 640;
        const vh = v.videoHeight || 360;
        const scale = Math.min(1, 1280 / Math.max(vw, vh));
        const cw = Math.max(2, Math.round(vw * scale));
        const ch = Math.max(2, Math.round(vh * scale));
        const c = document.createElement('canvas');
        c.width = cw;
        c.height = ch;
        c.getContext('2d').drawImage(v, 0, 0, cw, ch);
        this._freezeFrameCache.set(cacheKey, c);
        if (!this.isExporting) this.renderCurrentFrame();
      } catch { /* ignore */ }
      cleanup();
    };

    const timer = setTimeout(cleanup, 4000);
    v.addEventListener('seeked', () => { clearTimeout(timer); grab(); }, { once: true });
    v.addEventListener('error', () => { clearTimeout(timer); cleanup(); }, { once: true });
    v.addEventListener('loadeddata', () => {
      const safeT = clamp(freezeSec, 0, Math.max(0, (v.duration || freezeSec) - 0.04));
      if (Math.abs(v.currentTime - safeT) < 0.03) {
        clearTimeout(timer);
        grab();
      } else {
        try { v.currentTime = safeT; } catch { clearTimeout(timer); grab(); }
      }
    }, { once: true });
    v.load();
  }

  sampleBorderColor(vcCtx, workW, workH, x, y, w, h) {
    try {
      const pad = 4;
      const pts = [
        [x - pad, y + h * 0.25], [x - pad, y + h * 0.75],
        [x + w + pad, y + h * 0.25], [x + w + pad, y + h * 0.75],
        [x + w * 0.25, y - pad], [x + w * 0.75, y - pad],
        [x + w * 0.25, y + h + pad], [x + w * 0.75, y + h + pad]
      ];
      let r = 0; let g = 0; let b = 0; let cnt = 0;
      for (const [px, py] of pts) {
        const ix = Math.round(clamp(px, 0, workW - 1));
        const iy = Math.round(clamp(py, 0, workH - 1));
        const d = vcCtx.getImageData(ix, iy, 1, 1).data;
        r += d[0]; g += d[1]; b += d[2]; cnt += 1;
      }
      if (cnt > 0) {
        return `rgb(${Math.round(r / cnt)}, ${Math.round(g / cnt)}, ${Math.round(b / cnt)})`;
      }
    } catch { /* ignore */ }
    return '#FFFFFF';
  }

  getActiveVisualCensors(clip, localTime) {
    const list = clip?.visualCensors;
    if (!Array.isArray(list) || list.length === 0) return [];
    const speed = clamp(clip.speed || 1, 0.25, 4);
    const srcTime = (Number(clip.trimStart) || 0) + localTime * speed;
    return list.filter((vc) => vc && vc.enabled !== false && srcTime >= vc.start && srcTime < vc.end);
  }

  composeVisualCensoredFrame(clip, localTime, srcW, srcH, rawDrawFn, sampleOverride, el) {
    const list = clip?.visualCensors;
    if (!Array.isArray(list) || list.length === 0) return null;
    const speed = clamp(clip.speed || 1, 0.25, 4);
    const srcTime = (Number(clip.trimStart) || 0) + localTime * speed;

    // Opportunistically snapshot clean frame right before entering any freeze_zoom window during playback
    if (!sampleOverride && el && el.videoWidth > 0) {
      for (const vc of list) {
        if (!vc || vc.enabled === false || vc.action !== 'freeze_zoom') continue;
        const freezeSec = Math.max(0, vc.freeze_at ?? (vc.start - 0.08));
        const cacheKey = `${clip.mediaId}_${freezeSec.toFixed(2)}`;
        if (!this._freezeFrameCache.has(cacheKey) && Math.abs(srcTime - freezeSec) <= 0.28) {
          const scale = Math.min(1, 1280 / Math.max(srcW, srcH));
          const c = document.createElement('canvas');
          c.width = Math.max(2, Math.round(srcW * scale));
          c.height = Math.max(2, Math.round(srcH * scale));
          try {
            c.getContext('2d').drawImage(el, 0, 0, c.width, c.height);
            this._freezeFrameCache.set(cacheKey, c);
          } catch { /* ignore */ }
        }
      }
    }

    const activeVcs = list.filter((vc) => vc && vc.enabled !== false && srcTime >= vc.start && srcTime < vc.end);
    if (activeVcs.length === 0) return null;

    const workScale = Math.min(1, 1280 / Math.max(srcW, srcH));
    const workW = Math.max(2, Math.round(srcW * workScale));
    const workH = Math.max(2, Math.round(srcH * workScale));

    if (!this._vcCanvas) this._vcCanvas = document.createElement('canvas');
    if (this._vcCanvas.width !== workW || this._vcCanvas.height !== workH) {
      this._vcCanvas.width = workW;
      this._vcCanvas.height = workH;
    }
    const vcCtx = this._vcCanvas.getContext('2d');
    vcCtx.save();
    vcCtx.setTransform(1, 0, 0, 1, 0, 0);
    vcCtx.filter = 'none';
    vcCtx.globalAlpha = 1;
    vcCtx.clearRect(0, 0, workW, workH);

    // 1. Check freeze_zoom first (replaces sensitive frames with clean frozen frame + smooth zoom)
    const activeFreeze = activeVcs.find((vc) => vc.action === 'freeze_zoom');
    if (activeFreeze) {
      const progress = clamp((srcTime - activeFreeze.start) / Math.max(0.05, activeFreeze.end - activeFreeze.start), 0, 1);
      const zFrom = clamp(Number(activeFreeze.zoom_from) || 1.0, 1.0, 1.5);
      const zTo = clamp(Number(activeFreeze.zoom_to) || 1.08, 1.0, 1.5);
      const z = zFrom + (zTo - zFrom) * progress;
      const fx = clamp(Number(activeFreeze.focus_x ?? 0.5), 0, 1);
      const fy = clamp(Number(activeFreeze.focus_y ?? 0.5), 0, 1);

      if (sampleOverride) {
        // WebCodecs export already decoded the exact clean frame at freezeSec!
        rawDrawFn(vcCtx, 0, 0, workW, workH);
        const cw = workW / z;
        const ch = workH / z;
        const cx = clamp(fx * workW - cw / 2, 0, workW - cw);
        const cy = clamp(fy * workH - ch / 2, 0, workH - ch);
        if (!this._vcZoomCanvas) this._vcZoomCanvas = document.createElement('canvas');
        if (this._vcZoomCanvas.width !== workW || this._vcZoomCanvas.height !== workH) {
          this._vcZoomCanvas.width = workW;
          this._vcZoomCanvas.height = workH;
        }
        const zCtx = this._vcZoomCanvas.getContext('2d');
        zCtx.clearRect(0, 0, workW, workH);
        zCtx.drawImage(this._vcCanvas, cx, cy, cw, ch, 0, 0, workW, workH);
        vcCtx.restore();
        return this._vcZoomCanvas;
      }

      const freezeSec = Math.max(0, activeFreeze.freeze_at ?? (activeFreeze.start - 0.08));
      const cacheKey = `${clip.mediaId}_${freezeSec.toFixed(2)}`;
      const cachedFrame = this._freezeFrameCache.get(cacheKey);
      if (cachedFrame) {
        const cw = cachedFrame.width / z;
        const ch = cachedFrame.height / z;
        const cx = clamp(fx * cachedFrame.width - cw / 2, 0, cachedFrame.width - cw);
        const cy = clamp(fy * cachedFrame.height - ch / 2, 0, cachedFrame.height - ch);
        vcCtx.drawImage(cachedFrame, cx, cy, cw, ch, 0, 0, workW, workH);
      } else {
        // Trigger clean background frame grab and keep sensitive frame safely blurred until ready
        this.captureCleanFreezeFrameAsync(clip, freezeSec, cacheKey);
        vcCtx.filter = 'blur(28px) brightness(0.45)';
        rawDrawFn(vcCtx, 0, 0, workW, workH);
        vcCtx.filter = 'none';
      }
      vcCtx.restore();
      return this._vcCanvas;
    }

    // 2. Draw raw source frame onto scratch canvas
    rawDrawFn(vcCtx, 0, 0, workW, workH);

    // 3. Apply all active spatial overlays (patch, box_blur, sticker) in source-video space
    for (const vc of activeVcs) {
      if (vc.action === 'patch') {
        const px = vc.x * workW;
        const py = vc.y * workH;
        const pw = Math.max(4, vc.w * workW);
        const ph = Math.max(4, vc.h * workH);
        const fill = vc.color === 'auto'
          ? this.sampleBorderColor(vcCtx, workW, workH, px, py, pw, ph)
          : (vc.color || '#FFFFFF');
        const rad = Math.min(pw, ph) * clamp(Number(vc.radius ?? 0.12), 0, 0.5);
        vcCtx.save();
        vcCtx.fillStyle = fill;
        vcCtx.beginPath();
        vcCtx.roundRect(px, py, pw, ph, rad);
        vcCtx.fill();
        if (vc.text) {
          const isDark = /^#0[0-5]|^rgb\(\s*[0-8]?\d\s*,/i.test(fill);
          vcCtx.fillStyle = vc.text_color || (isDark ? '#FFFFFF' : '#111111');
          const fs = Math.max(12, Math.min(ph * 0.55, pw / Math.max(1, vc.text.length * 0.62)));
          vcCtx.font = `900 ${Math.round(fs)}px Impact, "Arial Black", sans-serif`;
          vcCtx.textAlign = 'center';
          vcCtx.textBaseline = 'middle';
          vcCtx.fillText(vc.text, px + pw / 2, py + ph / 2);
        }
        vcCtx.restore();
      } else if (vc.action === 'box_blur') {
        const bx = Math.max(0, Math.round(vc.x * workW));
        const by = Math.max(0, Math.round(vc.y * workH));
        const bw = Math.min(workW - bx, Math.max(8, Math.round(vc.w * workW)));
        const bh = Math.min(workH - by, Math.max(8, Math.round(vc.h * workH)));
        vcCtx.save();
        vcCtx.beginPath();
        vcCtx.roundRect(bx, by, bw, bh, Math.min(bw, bh) * 0.08);
        vcCtx.clip();
        if (vc.mode === 'pixelate') {
          const pw = Math.max(4, Math.round(bw / 12));
          const ph = Math.max(4, Math.round(bh / 12));
          if (!this._vcPixCanvas) this._vcPixCanvas = document.createElement('canvas');
          this._vcPixCanvas.width = pw;
          this._vcPixCanvas.height = ph;
          const pCtx = this._vcPixCanvas.getContext('2d');
          pCtx.imageSmoothingEnabled = true;
          pCtx.clearRect(0, 0, pw, ph);
          pCtx.drawImage(this._vcCanvas, bx, by, bw, bh, 0, 0, pw, ph);
          vcCtx.imageSmoothingEnabled = false;
          vcCtx.drawImage(this._vcPixCanvas, 0, 0, pw, ph, bx, by, bw, bh);
        } else {
          const blurPx = Math.max(4, Math.round((Number(vc.sigma) || 18) * (workW / 1280) * 0.85));
          vcCtx.filter = `blur(${blurPx}px)`;
          rawDrawFn(vcCtx, 0, 0, workW, workH);
        }
        vcCtx.restore();
      } else if (vc.action === 'sticker') {
        const sx = vc.x * workW;
        const sy = vc.y * workH;
        const sw = Math.max(12, vc.w * workW);
        const sh = Math.max(12, vc.h * workH);
        const img = this.getStickerImage(vc.asset);
        vcCtx.save();
        if (img) {
          // Preserve native image aspect ratio (1:1 for emojis) centered inside [x, y, w, h] so stickers never stretch wide!
          const natW = img.naturalWidth || 256;
          const natH = img.naturalHeight || 256;
          const fit = Math.min(sw / natW, sh / natH);
          const drawW = Math.max(12, natW * fit);
          const drawH = Math.max(12, natH * fit);
          const drawX = sx + (sw - drawW) / 2;
          const drawY = sy + (sh - drawH) / 2;
          vcCtx.drawImage(img, drawX, drawY, drawW, drawH);
        } else {
          // Custom emoji or text fallback sticker (centered 1:1 square)
          const side = Math.max(12, Math.min(sw, sh));
          const drawX = sx + (sw - side) / 2;
          const drawY = sy + (sh - side) / 2;
          vcCtx.fillStyle = '#ffd60a';
          vcCtx.strokeStyle = '#111111';
          vcCtx.lineWidth = Math.max(3, Math.round(side * 0.06));
          vcCtx.beginPath();
          vcCtx.roundRect(drawX, drawY, side, side, side * 0.22);
          vcCtx.fill();
          vcCtx.stroke();
          const label = BUILTIN_STICKER_SET.has(vc.asset) ? '🤬' : (vc.asset || '🤬');
          const fs = Math.max(14, Math.round(side * 0.62));
          vcCtx.font = `900 ${fs}px "Segoe UI Emoji", "Apple Color Emoji", Impact, sans-serif`;
          vcCtx.fillStyle = '#111111';
          vcCtx.textAlign = 'center';
          vcCtx.textBaseline = 'middle';
          vcCtx.fillText(label, drawX + side / 2, drawY + side / 2);
        }
        vcCtx.restore();
      }
    }

    // 4. Apply zoom_crop last (crops zoomed safe focus window out of source space, pushing banned edge off-screen!)
    const activeZoom = activeVcs.find((vc) => vc.action === 'zoom_crop');
    if (activeZoom) {
      const z = clamp(Number(activeZoom.zoom) || 1.32, 1.05, 3.0);
      const cw = workW / z;
      const ch = workH / z;
      const cx = clamp((activeZoom.focus_x ?? 0.5) * workW - cw / 2, 0, workW - cw);
      const cy = clamp((activeZoom.focus_y ?? 0.5) * workH - ch / 2, 0, workH - ch);
      if (!this._vcZoomCanvas) this._vcZoomCanvas = document.createElement('canvas');
      if (this._vcZoomCanvas.width !== workW || this._vcZoomCanvas.height !== workH) {
        this._vcZoomCanvas.width = workW;
        this._vcZoomCanvas.height = workH;
      }
      const zCtx = this._vcZoomCanvas.getContext('2d');
      zCtx.clearRect(0, 0, workW, workH);
      zCtx.drawImage(this._vcCanvas, cx, cy, cw, ch, 0, 0, workW, workH);
      vcCtx.restore();
      return this._vcZoomCanvas;
    }

    vcCtx.restore();
    return this._vcCanvas;
  }

  syncBeepAudio(t, playing) {
    const beeps = store.project.beepRanges || [];
    const shouldBeep = Boolean(
      playing &&
      !store.masterMuted &&
      !this.isExporting &&
      beeps.some((b) => b && b.enabled !== false && t >= Number(b.start) && t <= Number(b.end))
    );
    if (shouldBeep) {
      try {
        if (!this._beepCtx) {
          const AudioCtx = window.AudioContext || window.webkitAudioContext;
          if (!AudioCtx) return;
          this._beepCtx = new AudioCtx();
          this._beepOsc = this._beepCtx.createOscillator();
          this._beepGain = this._beepCtx.createGain();
          this._beepOsc.type = 'sine';
          this._beepOsc.frequency.value = 1000;
          this._beepGain.gain.setValueAtTime(0.0001, this._beepCtx.currentTime);
          this._beepOsc.connect(this._beepGain).connect(this._beepCtx.destination);
          this._beepOsc.start();
        }
        if (this._beepCtx.state === 'suspended') {
          this._beepCtx.resume().catch(() => {});
        }
        if (!this._beepActive) {
          const vol = clamp(Number(store.project.censorConfig?.beepVolume ?? 0.4), 0.05, 1.0);
          const now = this._beepCtx.currentTime;
          this._beepGain.gain.cancelScheduledValues(now);
          this._beepGain.gain.setTargetAtTime(vol, now, 0.008);
          this._beepActive = true;
        }
      } catch { /* ignore Web Audio errors */ }
    } else if (this._beepActive && this._beepCtx && this._beepGain) {
      try {
        const now = this._beepCtx.currentTime;
        this._beepGain.gain.cancelScheduledValues(now);
        this._beepGain.gain.setTargetAtTime(0.0001, now, 0.008);
      } catch { /* ignore */ }
      this._beepActive = false;
    }
  }

  getCanvasDimensions(hd = false) {
    const spec = ASPECT_RATIOS[store.project.aspectRatio] || ASPECT_RATIOS['9:16'];
    return {
      width: hd ? spec.hdWidth : spec.width,
      height: hd ? spec.hdHeight : spec.height
    };
  }

  resizeCanvasToAspect() {
    const { width, height } = this.getCanvasDimensions(false);
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
  }

  syncMediaPool() {
    const activeVideoIds = new Set(store.project.videoClips.map((c) => c.id));
    for (const [id, entry] of this.mediaElements.entries()) {
      if (!activeVideoIds.has(id)) {
        if (entry.kind === 'video') {
          entry.el.pause();
          entry.el.removeAttribute('src');
          entry.el.load();
        }
        this.mediaElements.delete(id);
      }
    }

    for (const clip of store.project.videoClips) {
      const media = store.getMediaById(clip.mediaId);
      if (!media) continue;
      const existing = this.mediaElements.get(clip.id);
      if (existing && existing.mediaId === media.id) continue;

      if (media.kind === 'image') {
        const img = new Image();
        img.src = media.url;
        img.onload = () => { if (!store.isPlaying) this.renderCurrentFrame(); };
        this.mediaElements.set(clip.id, { el: img, mediaId: media.id, kind: 'image' });
      } else {
        const video = document.createElement('video');
        video.src = media.url;
        video.preload = 'auto';
        video.playsInline = true;
        video.crossOrigin = 'anonymous';
        video.addEventListener('seeked', () => {
          if (!store.isPlaying && !this.isExporting) this.renderCurrentFrame();
        });
        video.addEventListener('loadeddata', () => {
          if (!store.isPlaying && !this.isExporting) this.renderCurrentFrame();
        });
        this.mediaElements.set(clip.id, { el: video, mediaId: media.id, kind: 'video' });
      }
    }

    const activeAudioIds = new Set(store.project.audioClips.map((a) => a.id));
    for (const [id, entry] of this.audioElements.entries()) {
      if (!activeAudioIds.has(id)) {
        entry.el.pause();
        entry.el.removeAttribute('src');
        this.audioElements.delete(id);
      }
    }

    for (const aClip of store.project.audioClips) {
      const media = store.getMediaById(aClip.mediaId);
      if (!media) continue;
      const existing = this.audioElements.get(aClip.id);
      if (existing && existing.mediaId === media.id) continue;
      const audio = document.createElement('audio');
      audio.src = media.url;
      audio.preload = 'auto';
      this.audioElements.set(aClip.id, { el: audio, mediaId: media.id, kind: 'audio' });
    }
  }

  pauseAllMedia() {
    for (const { el, kind } of this.mediaElements.values()) {
      if (kind === 'video' && !el.paused) el.pause();
    }
    for (const { el } of this.audioElements.values()) {
      if (!el.paused) el.pause();
    }
  }

  play() {
    const total = store.getTotalDuration();
    if (total <= 0) return;
    if (store.currentTime >= total - 0.03) {
      store.currentTime = 0;
    }
    store.isPlaying = true;
    this.syncMediaPool();
    this.lastFrameMs = performance.now();
    store.emit('playback');
    this.tick();
  }

  pause() {
    store.isPlaying = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.pauseAllMedia();
    this.syncBeepAudio(store.currentTime, false);
    store.emit('playback');
    this.renderCurrentFrame();
  }

  togglePlay() {
    if (store.isPlaying) this.pause();
    else this.play();
  }

  seek(timeSec) {
    const total = store.getTotalDuration();
    store.currentTime = clamp(timeSec, 0, Math.max(0, total));
    this.syncMediaPool();
    this.syncElementsAtTime(store.currentTime, store.isPlaying);
    this.renderCurrentFrame();
    if (this.onTimeUpdate) this.onTimeUpdate(store.currentTime);
  }

  tick = () => {
    if (!store.isPlaying) return;
    const now = performance.now();
    const rawDt = Math.max(0, (now - this.lastFrameMs) / 1000);
    this.lastFrameMs = now;

    const total = store.getTotalDuration();
    let nextTime = store.currentTime + Math.min(0.25, rawDt);

    // Master audio/video clock sync: keep subtitles & playhead locked to the actual spoken video audio!
    const computed = store.getComputedVideoClips();
    const curItem = computed.find((item) => store.currentTime >= item.start && store.currentTime < item.end);
    if (curItem) {
      const entry = this.mediaElements.get(curItem.clip.id);
      if (entry && entry.kind === 'video') {
        const video = entry.el;
        if (!video.paused && !video.seeking && video.readyState >= 2) {
          const speed = clamp(curItem.clip.speed || 1, 0.25, 4);
          const mediaTimelineTime = curItem.start + (video.currentTime - curItem.clip.trimStart) / speed;
          // Follow video's real audio clock whenever it is valid inside this clip
          if (
            Number.isFinite(mediaTimelineTime) &&
            mediaTimelineTime >= curItem.start - 0.05 &&
            mediaTimelineTime <= curItem.end + 0.05 &&
            mediaTimelineTime >= store.currentTime - 0.04
          ) {
            nextTime = clamp(mediaTimelineTime, curItem.start, curItem.end);
          }
        }
      }
    }

    store.currentTime = nextTime;
    if (store.currentTime >= total) {
      store.currentTime = total;
      this.pause();
      if (this.onTimeUpdate) this.onTimeUpdate(store.currentTime);
      return;
    }

    this.syncElementsAtTime(store.currentTime, true);
    this.renderCurrentFrame();
    if (this.onTimeUpdate) this.onTimeUpdate(store.currentTime);
    this.rafId = requestAnimationFrame(this.tick);
  };

  // Syncs video & audio DOM elements to timeline time t
  syncElementsAtTime(t, playing) {
    const computed = store.getComputedVideoClips();
    const activeIds = new Set();

    // Find current clip and potentially outgoing clip during transition
    for (let i = 0; i < computed.length; i++) {
      const item = computed[i];
      const { clip, start, end, duration } = item;
      const inRange = t >= start && t < end;
      const nextItem = computed[i + 1];
      let inNextTransition = false;
      if (nextItem && nextItem.clip.transitionIn?.type && nextItem.clip.transitionIn.type !== 'none') {
        const td = Math.min(nextItem.clip.transitionIn.duration || 0.6, nextItem.duration * 0.85, duration * 0.85);
        if (t >= nextItem.start && t < nextItem.start + td) {
          inNextTransition = true;
        }
      }

      if (!inRange && !inNextTransition) continue;
      activeIds.add(clip.id);

      const entry = this.mediaElements.get(clip.id);
      if (!entry || entry.kind !== 'video') continue;
      const video = entry.el;

      const localTime = inRange ? t - start : Math.min(duration, t - start);
      const targetSrcTime = clamp(clip.trimStart + localTime * clip.speed, clip.trimStart, clip.trimEnd);

      const inMuteRange =
        Array.isArray(clip.muteRanges) &&
        clip.muteRanges.some(([ms, me]) => targetSrcTime >= ms && targetSrcTime <= me);
      const inBeepRange = (store.project.beepRanges || []).some(
        (b) => b && b.enabled !== false && t >= Number(b.start) && t <= Number(b.end)
      );

      // Use zero-latency volume ducking for beep/mute ranges instead of toggling video.muted,
      // which avoids Chrome's 200-400ms audio pipeline dropout after unmuting!
      video.muted = Boolean(store.masterMuted || clip.muted || !inRange);
      video.volume = (inMuteRange || inBeepRange) ? 0 : clamp(clip.volume ?? 1, 0, 1);
      video.playbackRate = clamp(clip.speed || 1, 0.25, 4);

      if (playing && inRange) {
        if (Math.abs(video.currentTime - targetSrcTime) > 0.14) {
          try { video.currentTime = targetSrcTime; } catch { /* ignore */ }
        }
        if (video.paused && video.readyState >= 2) {
          video.play().catch(() => {});
        }
      } else {
        if (!video.paused) video.pause();
        if (Math.abs(video.currentTime - targetSrcTime) > 0.025) {
          try { video.currentTime = targetSrcTime; } catch { /* ignore */ }
        }
      }
    }

    for (const [id, entry] of this.mediaElements.entries()) {
      if (entry.kind === 'video' && !activeIds.has(id) && !entry.el.paused) {
        entry.el.pause();
      }
    }

    // Audio tracks (including looping BGM!)
    for (const aClip of store.project.audioClips) {
      const entry = this.audioElements.get(aClip.id);
      if (!entry) continue;
      const audio = entry.el;
      const inRange = t >= aClip.start && t < aClip.start + aClip.duration;
      if (inRange) {
        const rawDur = Number.isFinite(audio.duration) && audio.duration > 0.1 ? audio.duration : 0;
        const rawPos = (aClip.trimStart || 0) + (t - aClip.start);
        const targetTime = aClip.loop && rawDur > 0 ? rawPos % rawDur : rawPos;
        audio.loop = Boolean(aClip.loop);
        audio.muted = Boolean(store.masterMuted || aClip.muted);
        audio.volume = clamp(aClip.volume ?? 0.8, 0, 1);
        if (playing) {
          if (Math.abs(audio.currentTime - targetTime) > 0.18) {
            try { audio.currentTime = targetTime; } catch { /* ignore */ }
          }
          if (audio.paused && audio.readyState >= 2) {
            audio.play().catch(() => {});
          }
        } else {
          if (!audio.paused) audio.pause();
          try { audio.currentTime = targetTime; } catch { /* ignore */ }
        }
      } else if (!audio.paused) {
        audio.pause();
      }
    }

    this.syncBeepAudio(t, playing);
  }

  renderCurrentFrame() {
    this.resizeCanvasToAspect();
    const hudTags = this.renderFrameAt(this.ctx, this.canvas.width, this.canvas.height, store.currentTime);
    if (this.onHudUpdate) this.onHudUpdate(hudTags);
  }

  buildCssFilter(clip) {
    const preset = COLOR_FILTERS.find((f) => f.id === clip.filter);
    const parts = [];
    if (preset && preset.css) parts.push(preset.css);
    if (clip.brightness !== 1) parts.push(`brightness(${clip.brightness})`);
    if (clip.contrast !== 1) parts.push(`contrast(${clip.contrast})`);
    if (clip.saturation !== 1) parts.push(`saturate(${clip.saturation})`);
    return parts.length ? parts.join(' ') : 'none';
  }

  computeMotionTransform(clip, localTime, duration, width, height) {
    const progress = clamp(localTime / Math.max(0.05, duration), 0, 1);
    const intensity = clamp(clip.effectIntensity ?? 0.7, 0.1, 1);
    let extraScale = 1;
    let dx = 0;
    let dy = 0;
    let dRot = 0;

    switch (clip.effect) {
      case 'zoom_in':
        extraScale = 1 + 0.34 * intensity * easeOutCubic(progress);
        break;
      case 'zoom_out':
        extraScale = 1 + 0.34 * intensity * (1 - easeOutCubic(progress));
        break;
      case 'zoom_punch': {
        const punchT = clamp(localTime / 0.45, 0, 1);
        extraScale = 1 + 0.38 * intensity * (1 - easeOutCubic(punchT));
        break;
      }
      case 'ken_burns':
        extraScale = 1.08 + 0.24 * intensity * progress;
        dx = (progress - 0.5) * width * 0.08 * intensity;
        dy = (progress - 0.5) * height * 0.05 * intensity;
        break;
      case 'shake_light':
        extraScale = 1.07;
        dx = Math.sin(localTime * 34) * 8 * intensity + Math.cos(localTime * 51) * 4 * intensity;
        dy = Math.cos(localTime * 29) * 7 * intensity;
        dRot = Math.sin(localTime * 23) * 0.9 * intensity;
        break;
      case 'shake_heavy':
        extraScale = 1.15;
        dx = Math.sin(localTime * 55) * 24 * intensity + Math.cos(localTime * 87) * 14 * intensity;
        dy = Math.cos(localTime * 49) * 22 * intensity + Math.sin(localTime * 73) * 10 * intensity;
        dRot = Math.sin(localTime * 42) * 2.8 * intensity;
        break;
      case 'handheld':
        extraScale = 1.06;
        dx = Math.sin(localTime * 2.3) * 12 * intensity + Math.sin(localTime * 5.7) * 4 * intensity;
        dy = Math.cos(localTime * 1.9) * 10 * intensity;
        dRot = Math.sin(localTime * 1.4) * 1.1 * intensity;
        break;
      case 'pulse_beat': {
        // 120 BPM = 2 beats/sec
        const beatPhase = (localTime * 2) % 1;
        const kick = Math.pow(1 - beatPhase, 3);
        extraScale = 1 + 0.16 * intensity * kick;
        break;
      }
      default:
        break;
    }
    return { extraScale, dx, dy, dRot };
  }

  drawMediaLayer(ctx, clip, localTime, duration, width, height, extra = {}, frameOverrides = null) {
    const sampleOverride = frameOverrides?.get(clip.id) || null;
    const entry = sampleOverride ? null : this.mediaElements.get(clip.id);
    if (!sampleOverride && !entry) return;
    const el = entry?.el;
    const srcW = sampleOverride ? sampleOverride.displayWidth : (entry.kind === 'video' ? el.videoWidth : el.naturalWidth);
    const srcH = sampleOverride ? sampleOverride.displayHeight : (entry.kind === 'video' ? el.videoHeight : el.naturalHeight);
    if (!srcW || !srcH) return;

    const rawDrawSource = (targetCtx, dx, dy, dw, dh) => {
      if (sampleOverride) {
        sampleOverride.draw(targetCtx, dx, dy, dw, dh);
      } else {
        targetCtx.drawImage(el, dx, dy, dw, dh);
      }
    };

    const censoredCanvas = this.composeVisualCensoredFrame(
      clip,
      localTime,
      srcW,
      srcH,
      rawDrawSource,
      sampleOverride,
      el
    );

    const drawSource = (dx, dy, dw, dh) => {
      if (censoredCanvas) {
        ctx.drawImage(censoredCanvas, dx, dy, dw, dh);
      } else {
        rawDrawSource(ctx, dx, dy, dw, dh);
      }
    };

    const fitMode = clip.fitMode || store.project.globalFitMode || 'cover';
    const motion = this.computeMotionTransform(clip, localTime, duration, width, height);

    const alpha = extra.alpha ?? 1;
    const tx = (extra.tx || 0) + (clip.x || 0) + motion.dx;
    const ty = (extra.ty || 0) + (clip.y || 0) + motion.dy;
    const totalScale = (clip.scale || 1) * motion.extraScale * (extra.scale || 1);
    const totalRot = ((clip.rotation || 0) + motion.dRot) * (Math.PI / 180);

    ctx.save();
    ctx.globalAlpha = clamp(alpha, 0, 1);

    // Fit modes: 'cover' (lấp đầy), 'contain' (vừa khung không cắt), 'blur_bg' (blur nền sáng kiểu TikTok Hình 1)
    if (fitMode === 'blur_bg') {
      const coverScale = Math.max(width / srcW, height / srcH);
      const bw = srcW * coverScale * 1.16;
      const bh = srcH * coverScale * 1.16;
      ctx.save();
      ctx.translate(width / 2, height / 2);
      ctx.scale(clip.flipH ? -1 : 1, clip.flipV ? -1 : 1);
      // Bright, creamy Gaussian blur filling the 4:3 middle box (matching reference Image 1)
      ctx.filter = 'blur(18px) brightness(0.92) saturate(1.08)';
      drawSource(-bw / 2, -bh / 2, bw, bh);
      ctx.restore();
    } else if (fitMode === 'contain') {
      ctx.save();
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, width, height);
      ctx.restore();
    }

    const containScale = Math.min(width / srcW, height / srcH);
    let baseScale = fitMode === 'cover'
      ? Math.max(width / srcW, height / srcH)
      : containScale;

    // For blur_bg: if video fills >92% of both width & height (e.g. 4:3 source in 4:3 box), frame foreground at 86% so blur sides/bars stay visible!
    if (fitMode === 'blur_bg') {
      const fillW = (srcW * containScale) / Math.max(1, width);
      const fillH = (srcH * containScale) / Math.max(1, height);
      if (fillW > 0.92 && fillH > 0.92) {
        baseScale = containScale * 0.86;
      }
    }

    const drawW = srcW * baseScale;
    const drawH = srcH * baseScale;

    ctx.translate(width / 2 + tx, height / 2 + ty);
    ctx.rotate(totalRot);
    ctx.scale(totalScale * (clip.flipH ? -1 : 1), totalScale * (clip.flipV ? -1 : 1));
    ctx.filter = this.buildCssFilter(clip);
    drawSource(-drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();
  }

  wrapTextLines(ctx, text, maxWidth) {
    const paragraphs = String(text || '').split('\n');
    const out = [];
    for (const para of paragraphs) {
      const words = para.trim().split(/\s+/).filter(Boolean);
      if (words.length === 0) continue;
      let line = words[0];
      for (let i = 1; i < words.length; i++) {
        const candidate = `${line} ${words[i]}`;
        if (ctx.measureText(candidate).width <= maxWidth) {
          line = candidate;
        } else {
          out.push(line);
          line = words[i];
        }
      }
      out.push(line);
    }
    return out.length ? out : [''];
  }

  getTemplateViewport(width, height) {
    const tpl = store.project.template;
    if (!tpl?.enabled) {
      return { enabled: false, x: 0, y: 0, w: width, h: height };
    }
    // Exact 4:3 video window centered horizontally inside the vertical canvas
    const ratio = 4 / 3;
    let boxW = width;
    let boxH = Math.round(boxW / ratio);
    if (boxH > height * 0.62) {
      boxH = Math.round(height * 0.62);
      boxW = Math.round(boxH * ratio);
    }
    const boxX = Math.round((width - boxW) / 2);
    const baseBoxY = Math.round((height - boxH) * 0.49);
    const offsetPx = Math.round(((tpl.boxOffsetY || 0) / 100) * height * 0.25);
    const boxY = clamp(baseBoxY + offsetPx, Math.round(height * 0.14), Math.round(height - boxH - height * 0.12));
    return { enabled: true, x: boxX, y: boxY, w: boxW, h: boxH, tpl };
  }

  fitFontSize(ctx, text, maxWidth, baseSize, fontTemplate) {
    let size = baseSize;
    ctx.font = fontTemplate(size);
    const measured = ctx.measureText(text).width;
    if (measured > maxWidth && measured > 0) {
      size = Math.max(18, Math.floor(size * (maxWidth / measured)));
      ctx.font = fontTemplate(size);
    }
    return size;
  }

  // Parse inline *highlighted* segments in Title Top / Title Bottom
  parseHighlightedSegments(rawText) {
    const str = String(rawText || '');
    const parts = [];
    const re = /\*([^*]+)\*/g;
    let last = 0;
    let m;
    while ((m = re.exec(str)) !== null) {
      if (m.index > last) parts.push({ text: str.slice(last, m.index), hi: false });
      parts.push({ text: m[1], hi: true });
      last = m.index + m[0].length;
    }
    if (last < str.length) parts.push({ text: str.slice(last), hi: false });
    return parts.length ? parts : [{ text: str, hi: false }];
  }

  getTitleFontCss(tpl) {
    const id = tpl?.titleFont || 'Anton';
    const found = TITLE_FONTS.find((f) => f.id === id);
    return found ? found.css : '"Anton", Impact, "Arial Black", sans-serif';
  }

  drawHighlightedTitleLine(ctx, rawText, cx, cy, baseColor, hiColor, strokeColor = '', strokeWidth = 0, hardShadow = null) {
    const segments = this.parseHighlightedSegments(rawText);
    const hasInlineHi = segments.some((s) => s.hi);

    const drawPass = (text, x, y, fill, doStroke, isLeft) => {
      if (hardShadow) {
        ctx.save();
        ctx.shadowBlur = 0;
        ctx.fillStyle = hardShadow.color;
        ctx.fillText(text, x + hardShadow.dx, y + hardShadow.dy);
        ctx.restore();
      }
      if (doStroke && strokeColor && strokeWidth > 0) {
        ctx.lineJoin = 'round';
        ctx.lineWidth = strokeWidth;
        ctx.strokeStyle = strokeColor;
        ctx.strokeText(text, x, y);
      }
      ctx.fillStyle = fill;
      ctx.fillText(text, x, y);
    };

    if (!hasInlineHi) {
      drawPass(rawText, cx, cy, baseColor, true, false);
      return;
    }
    const widths = segments.map((s) => ctx.measureText(s.text).width);
    const totalW = widths.reduce((a, b) => a + b, 0);
    let cursorX = cx - totalW / 2;
    ctx.save();
    ctx.textAlign = 'left';
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      drawPass(seg.text, cursorX, cy, seg.hi ? hiColor : baseColor, true, true);
      cursorX += widths[i];
    }
    ctx.restore();
  }

  drawTemplateOverlay(ctx, width, height, viewport, hasVideo) {
    const tpl = viewport.tpl;
    if (!tpl) return;
    this.titleDefaultAnchors = {};
    this.textHitBoxes = this.textHitBoxes || [];

    const maxTextW = width * 0.92;
    const scaleMul = clamp(Number(tpl.titleScale) || 1, 0.65, 1.4);
    const topColor = tpl.titleTopColor || '#ffffff';
    const accent = tpl.accentColor || '#f02229';
    const hiColor = tpl.highlightColor || accent;

    // If no video clip yet, render an inviting 4:3 slot placeholder right inside the frame
    if (!hasVideo) {
      ctx.save();
      ctx.fillStyle = '#141720';
      ctx.fillRect(viewport.x, viewport.y, viewport.w, viewport.h);
      ctx.strokeStyle = 'rgba(0, 229, 255, 0.55)';
      ctx.lineWidth = Math.max(3, Math.round(width * 0.005));
      ctx.setLineDash([14, 10]);
      ctx.strokeRect(viewport.x + 8, viewport.y + 8, viewport.w - 16, viewport.h - 16);
      ctx.setLineDash([]);
      ctx.fillStyle = '#e2e8f0';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `700 ${Math.round(width * 0.044)}px "Segoe UI", sans-serif`;
      ctx.fillText('KHUNG VIDEO 4:3 MẶC ĐỊNH', width / 2, viewport.y + viewport.h / 2 - width * 0.035);
      ctx.fillStyle = '#94a3b8';
      ctx.font = `500 ${Math.round(width * 0.03)}px "Segoe UI", sans-serif`;
      ctx.fillText('Kéo thả hoặc Import video vào đây', width / 2, viewport.y + viewport.h / 2 + width * 0.03);
      ctx.restore();
    }

    // TOP HEADER (above the 4:3 box)
    const topSpace = viewport.y;
    const line1 = String(tpl.titleTop || '').trim().toUpperCase();
    const line2 = String(tpl.titleBottom || '').trim().toUpperCase();
    const line1Plain = line1.replace(/\*/g, '');
    const line2Plain = line2.replace(/\*/g, '');

    if (line1Plain || line2Plain) {
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const titleFontCss = this.getTitleFontCss(tpl);
      const tStyle = tpl.titleStyle || 'viral_red_outline';
      const isYellow3D = tStyle === 'yellow_red_3d';
      const isTallWhite = tStyle === 'tall_white_outline';
      const isCcRedGlow = tStyle === 'cc_red_glow';
      const isCcWhiteStroke = tStyle === 'cc_white_stroke';
      const isCcCyanHi = tStyle === 'cc_cyan_hi';
      const isCcYellowHi = tStyle === 'cc_yellow_hi';
      const isCcGreenHi = tStyle === 'cc_green_hi';
      const isCcGoldBold = tStyle === 'cc_gold_bold';
      const isCcLemonStroke = tStyle === 'cc_lemon_stroke';
      const isCcMintItalic = tStyle === 'cc_mint_italic';
      const isVtStyle = tStyle.startsWith('vt_');
      const isItalicTitle = isCcRedGlow || isCcMintItalic || tStyle === 'vt_lime_aqua';
      const isBlackStroke =
        tStyle === 'white_black_stroke' ||
        isTallWhite ||
        isCcWhiteStroke ||
        isCcCyanHi ||
        isCcYellowHi ||
        isCcGreenHi ||
        isCcGoldBold ||
        isCcLemonStroke ||
        isCcMintItalic;
      const baseSize1 = Math.round(width * (isTallWhite || isCcCyanHi ? 0.105 : 0.098) * scaleMul);
      const baseSize2 = Math.round(width * (isYellow3D ? 0.088 : (isTallWhite || isCcCyanHi) ? 0.105 : 0.102) * scaleMul);
      const makeTitleFont = (sz) => `${isItalicTitle ? 'italic ' : ''}900 ${sz}px ${titleFontCss}`;

      // Position nicely right above the 4:3 video box (matching reference proportions)
      const bottomHeaderY = Math.max(topSpace - Math.round(width * 0.085), Math.round(topSpace * 0.72));
      const topHeaderY = bottomHeaderY - Math.round(Math.max(baseSize1, baseSize2) * 0.96);

      const renderStyledTitleLine = (rawLine, x, y, sz, isBottomLine) => {
        if (isVtStyle) {
          this.drawViralNeonText(ctx, tStyle, rawLine.replace(/\*/g, ''), x, y, sz, { isBottomLine, isActive: true });
          return;
        }
        if (isYellow3D) {
          const d = Math.max(3, Math.round(sz * 0.075));
          ctx.shadowBlur = 0;
          const fill = isBottomLine ? (accent === '#f02229' ? '#ffd400' : accent) : (topColor === '#ffffff' ? '#ffd400' : topColor);
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, fill, hiColor, '', 0, { dx: d, dy: d, color: '#dc2626' });
          return;
        }
        if (isCcRedGlow) {
          const sw = Math.max(7, Math.round(sz * 0.18));
          ctx.save();
          ctx.shadowColor = '#ff2b2b';
          ctx.shadowBlur = Math.max(14, Math.round(sz * 0.34));
          ctx.shadowOffsetX = 0;
          ctx.shadowOffsetY = 0;
          const fill = isBottomLine ? '#ff1e1e' : (topColor === '#ffffff' ? '#ff1e1e' : topColor);
          // Draw glowing white sticker stroke first, then crisp red fill inside
          ctx.lineJoin = 'round';
          ctx.lineWidth = sw;
          ctx.strokeStyle = '#ffffff';
          ctx.strokeText(rawLine.replace(/\*/g, ''), x, y);
          ctx.shadowBlur = 0;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, fill, '#ffe600', '', 0);
          ctx.restore();
          return;
        }
        if (isCcMintItalic) {
          const sw = Math.max(7, Math.round(sz * 0.21));
          const d = Math.max(3, Math.round(sz * 0.06));
          ctx.shadowColor = 'rgba(0,0,0,0.9)';
          ctx.shadowBlur = 4;
          ctx.shadowOffsetY = d;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, '#2ee89a', '#ffffff', '#000000', sw, { dx: 0, dy: d, color: '#000000' });
          return;
        }
        if (isCcGoldBold) {
          const sw = Math.max(5, Math.round(sz * 0.14));
          const d = Math.max(3, Math.round(sz * 0.07));
          ctx.shadowColor = 'rgba(0,0,0,0.85)';
          ctx.shadowBlur = 6;
          ctx.shadowOffsetY = d;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, '#ffe45e', '#ffffff', '#000000', sw, { dx: 0, dy: d, color: 'rgba(0,0,0,0.92)' });
          return;
        }
        if (isCcLemonStroke) {
          const sw = Math.max(7, Math.round(sz * 0.20));
          ctx.shadowColor = 'rgba(0,0,0,0.85)';
          ctx.shadowBlur = 6;
          ctx.shadowOffsetY = 3;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, '#f2ff00', '#ffffff', '#000000', sw);
          return;
        }
        if (isCcCyanHi) {
          const sw = Math.max(5, Math.round(sz * 0.13));
          ctx.shadowColor = 'rgba(0,0,0,0.85)';
          ctx.shadowBlur = 5;
          const fill = isBottomLine ? '#00c8ff' : '#ffffff';
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, fill, '#00c8ff', '#000000', sw);
          return;
        }
        if (isCcYellowHi) {
          const sw = Math.max(6, Math.round(sz * 0.16));
          ctx.shadowColor = 'rgba(0,0,0,0.85)';
          ctx.shadowBlur = 6;
          ctx.shadowOffsetY = 3;
          const fill = isBottomLine ? '#ffffff' : '#ffe600';
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, fill, '#ffe600', '#000000', sw);
          return;
        }
        if (isCcGreenHi) {
          const sw = Math.max(6, Math.round(sz * 0.16));
          ctx.shadowColor = 'rgba(0,0,0,0.85)';
          ctx.shadowBlur = 6;
          ctx.shadowOffsetY = 3;
          const fill = isBottomLine ? '#ffffff' : '#4ade80';
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, fill, '#4ade80', '#000000', sw);
          return;
        }
        if (isCcWhiteStroke) {
          const sw = Math.max(7, Math.round(sz * 0.18));
          ctx.shadowColor = 'rgba(0,0,0,0.85)';
          ctx.shadowBlur = 8;
          ctx.shadowOffsetY = 4;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, '#ffffff', hiColor, '#000000', sw);
          return;
        }

        // Default built-in styles (viral_red_outline, tall_white_outline, white_black_stroke)
        if (!isBottomLine) {
          ctx.shadowColor = 'rgba(0,0,0,0.65)';
          ctx.shadowBlur = isTallWhite ? 4 : 10;
          const topStroke = isBlackStroke ? '#000000' : '';
          const topStrokeW = topStroke ? Math.max(5, Math.round(sz * (isTallWhite ? 0.11 : 0.14))) : 0;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, topColor, hiColor, topStroke, topStrokeW);
        } else {
          const sw = Math.max(5, Math.round(sz * (isTallWhite ? 0.11 : 0.14)));
          const strokeCol = isBlackStroke ? '#000000' : (tpl.titleBottomStroke || '#ffffff');
          ctx.shadowColor = 'rgba(0,0,0,0.55)';
          ctx.shadowBlur = isTallWhite ? 4 : 8;
          const fill2 = isTallWhite && accent === '#f02229' ? '#ffffff' : accent;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, fill2, hiColor, strokeCol, sw);
        }
      };

      if (line1Plain) {
        const s1 = this.fitFontSize(ctx, line1Plain, maxTextW, baseSize1, makeTitleFont);
        const defY1 = line2Plain ? topHeaderY : bottomHeaderY - Math.round(s1 * 0.25);
        this.titleDefaultAnchors.titleTop = { x: 0.5, y: defY1 / Math.max(1, height) };
        const hasTopX = tpl.titleTopX !== null && tpl.titleTopX !== undefined && Number.isFinite(Number(tpl.titleTopX));
        const hasTopY = tpl.titleTopY !== null && tpl.titleTopY !== undefined && Number.isFinite(Number(tpl.titleTopY));
        const x1 = hasTopX ? clamp(Number(tpl.titleTopX), 0, 1) * width : width / 2;
        const y1 = hasTopY ? clamp(Number(tpl.titleTopY), 0, 1) * height : defY1;
        const w1 = ctx.measureText(line1Plain).width;
        this.textHitBoxes = this.textHitBoxes || [];
        this.textHitBoxes.push({
          id: 'tpl:titleTop',
          cx: x1,
          cy: y1,
          halfW: w1 / 2 + Math.max(14, s1 * 0.35),
          halfH: Math.max(16, s1 * 0.72)
        });
        ctx.save();
        renderStyledTitleLine(line1, x1, y1, s1, false);
        ctx.restore();
      }

      if (line2Plain) {
        const s2 = this.fitFontSize(ctx, line2Plain, maxTextW, baseSize2, makeTitleFont);
        const hasBotX = tpl.titleBottomX !== null && tpl.titleBottomX !== undefined && Number.isFinite(Number(tpl.titleBottomX));
        this.titleDefaultAnchors.titleBottom = { x: 0.5, y: bottomHeaderY / Math.max(1, height) };
        const hasBotY = tpl.titleBottomY !== null && tpl.titleBottomY !== undefined && Number.isFinite(Number(tpl.titleBottomY));
        const x2 = hasBotX ? clamp(Number(tpl.titleBottomX), 0, 1) * width : width / 2;
        const y2 = hasBotY ? clamp(Number(tpl.titleBottomY), 0, 1) * height : bottomHeaderY;
        const w2 = ctx.measureText(line2Plain).width;
        this.textHitBoxes = this.textHitBoxes || [];
        this.textHitBoxes.push({
          id: 'tpl:titleBottom',
          cx: x2,
          cy: y2,
          halfW: w2 / 2 + Math.max(14, s2 * 0.35),
          halfH: Math.max(16, s2 * 0.72)
        });
        ctx.save();
        renderStyledTitleLine(line2, x2, y2, s2, true);
        ctx.restore();
      }
      ctx.restore();
    }

    // BOTTOM FOOTER (below the 4:3 box: PART X [underline | white_box | pill_outline] + @Watermark)
    const boxBottom = viewport.y + viewport.h;
    const bottomSpace = height - boxBottom;
    const rawPart = String(tpl.partText || '').trim();
    const partStyle = tpl.partStyle || 'underline';
    const partText = partStyle === 'white_box' ? rawPart : rawPart.toUpperCase();
    const watermark = String(tpl.watermark || '').trim();

    if (partText || watermark) {
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const partY = boxBottom + Math.round(bottomSpace * 0.42);

      if (partText) {
        if (partStyle === 'white_box') {
          const partSize = this.fitFontSize(
            ctx,
            partText,
            width * 0.48,
            Math.round(width * 0.082),
            (sz) => `900 ${sz}px Impact, "Arial Black", "Segoe UI", sans-serif`
          );
          const tw = ctx.measureText(partText).width;
          const bw = Math.max(tw + width * 0.12, width * 0.28);
          const bh = Math.round(partSize * 1.55);
          ctx.fillStyle = '#ffffff';
          ctx.shadowColor = 'rgba(0,0,0,0.45)';
          ctx.shadowBlur = 14;
          ctx.beginPath();
          ctx.roundRect(width / 2 - bw / 2, partY - bh / 2, bw, bh, Math.round(bh * 0.24));
          ctx.fill();
          ctx.shadowBlur = 0;
          ctx.fillStyle = '#09090b';
          ctx.fillText(partText, width / 2, partY + 2);
        } else if (partStyle === 'pill_outline') {
          const partSize = this.fitFontSize(
            ctx,
            partText,
            width * 0.45,
            Math.round(width * 0.058),
            (sz) => `900 ${sz}px Impact, "Arial Black", "Segoe UI", sans-serif`
          );
          const tw = ctx.measureText(partText).width;
          const bw = Math.max(tw + width * 0.13, width * 0.28);
          const bh = Math.round(partSize * 1.55);
          ctx.fillStyle = 'rgba(10, 12, 18, 0.72)';
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = Math.max(3, Math.round(width * 0.0045));
          ctx.beginPath();
          ctx.roundRect(width / 2 - bw / 2, partY - bh / 2, bw, bh, bh / 2);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#ffffff';
          ctx.fillText(partText, width / 2, partY + 1);
        } else {
          const partSize = this.fitFontSize(
            ctx,
            partText,
            width * 0.6,
            Math.round(width * 0.088),
            (sz) => `900 ${sz}px Impact, "Arial Black", "Segoe UI", sans-serif`
          );
          ctx.fillStyle = '#ffffff';
          ctx.fillText(partText, width / 2, partY);

          if (tpl.showPartUnderline !== false) {
            const textW = ctx.measureText(partText).width;
            const barW = Math.max(textW * 1.12, width * 0.2);
            const barH = Math.max(5, Math.round(partSize * 0.11));
            const barY = partY + Math.round(partSize * 0.56);
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.roundRect(width / 2 - barW / 2, barY, barW, barH, barH / 2);
            ctx.fill();
          }
        }
      }

      if (watermark) {
        const wmSize = Math.round(width * 0.044);
        const wmY = partText ? partY + Math.round(width * 0.14) : boxBottom + Math.round(bottomSpace * 0.48);
        ctx.font = `700 ${wmSize}px "Segoe UI", Arial, sans-serif`;
        if (partStyle === 'white_box') {
          ctx.lineWidth = Math.max(4, Math.round(wmSize * 0.14));
          ctx.strokeStyle = 'rgba(0,0,0,0.65)';
          ctx.strokeText(watermark, width / 2, wmY);
          ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
        } else {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.34)';
        }
        ctx.fillText(watermark, width / 2, wmY);
      }
      ctx.restore();
    }
  }

  hitTestTextAt(canvasX, canvasY) {
    const boxes = this.textHitBoxes || [];
    for (let i = boxes.length - 1; i >= 0; i--) {
      const b = boxes[i];
      if (Math.abs(canvasX - b.cx) <= b.halfW && Math.abs(canvasY - b.cy) <= b.halfH) return b;
    }
    return null;
  }

  // Export transparent PNG containing ONLY the 4:3 viral template header/footer for pixel-identical FFmpeg GPU overlay
  renderTemplateOverlayPng(width, height) {
    const viewport = this.getTemplateViewport(width, height);
    if (!viewport.enabled) return '';
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, width, height);
    this.drawTemplateOverlay(ctx, width, height, viewport, true);
    return c.toDataURL('image/png');
  }

  // Shared renderer for the 8 Viral Neon / Glow Typography presets (Titles, Text Overlays & Subtitles)
  drawViralNeonText(ctx, style, text, cx, cy, sz, { isBottomLine = false, isActive = true } = {}) {
    const clean = String(text || '');
    if (!clean) return;
    ctx.save();
    ctx.lineJoin = 'round';
    const w = Math.max(20, ctx.measureText(clean).width);
    const makeVertGrad = (stops) => {
      const g = ctx.createLinearGradient(cx, cy - sz * 0.55, cx, cy + sz * 0.55);
      stops.forEach(([pos, col]) => g.addColorStop(pos, col));
      return g;
    };
    const makeHorizGrad = (stops) => {
      const g = ctx.createLinearGradient(cx - w / 2, cy, cx + w / 2, cy);
      stops.forEach(([pos, col]) => g.addColorStop(pos, col));
      return g;
    };

    if (style === 'vt_crimson_pill') {
      if (isBottomLine || isActive) {
        const padX = Math.round(sz * 0.34);
        const padY = Math.round(sz * 0.18);
        const pw = w + padX * 2;
        const ph = sz * 1.12 + padY;
        const pGrad = ctx.createLinearGradient(cx - pw / 2, cy, cx + pw / 2, cy);
        pGrad.addColorStop(0, 'rgba(235, 38, 56, 0.94)');
        pGrad.addColorStop(1, 'rgba(185, 22, 42, 0.94)');
        ctx.save();
        ctx.shadowColor = '#ff2a40';
        ctx.shadowBlur = Math.max(14, Math.round(sz * 0.36));
        ctx.fillStyle = pGrad;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.lineWidth = Math.max(2.5, Math.round(sz * 0.055));
        ctx.beginPath();
        ctx.roundRect(cx - pw / 2, cy - ph / 2, pw, ph, Math.round(ph * 0.24));
        ctx.fill();
        ctx.stroke();
        ctx.restore();
        ctx.fillStyle = '#ffffff';
        ctx.shadowColor = 'rgba(0,0,0,0.45)';
        ctx.shadowBlur = 4;
        ctx.fillText(clean, cx, cy + 1);
      } else {
        ctx.lineWidth = Math.max(5, Math.round(sz * 0.14));
        ctx.strokeStyle = '#240407';
        ctx.shadowColor = '#ff1e38';
        ctx.shadowBlur = Math.max(16, Math.round(sz * 0.38));
        ctx.strokeText(clean, cx, cy);
        ctx.fillStyle = makeVertGrad([[0, '#ff6b78'], [0.5, '#ff1f36'], [1, '#b80a1c']]);
        ctx.fillText(clean, cx, cy);
      }
      ctx.restore();
      return;
    }

    let fill = '#ffffff';
    let stroke = '#050814';
    let strokeW = Math.max(5, Math.round(sz * 0.14));
    let glowColor = '#00b4ff';
    let glowBlur = Math.max(16, Math.round(sz * 0.38));

    if (style === 'vt_electric_cyan') {
      fill = isActive
        ? makeVertGrad([[0, '#d8fcff'], [0.45, '#38e8ff'], [1, '#1a75ff']])
        : '#d6f4ff';
      stroke = '#041a40';
      glowColor = '#00b4ff';
    } else if (style === 'vt_hot_pink_mint') {
      if (isBottomLine || isActive) {
        fill = makeVertGrad([[0, '#a7ffdc'], [0.5, '#2ef5a0'], [1, '#08b874']]);
        stroke = '#04261a';
        glowColor = '#2ef5a0';
      } else {
        fill = makeVertGrad([[0, '#ff9ec8'], [0.5, '#ff3385'], [1, '#d60d63']]);
        stroke = '#2b0416';
        glowColor = '#ff2a85';
      }
    } else if (style === 'vt_gold_luxury') {
      fill = isActive
        ? makeVertGrad([[0, '#fff7ba'], [0.45, '#ffd42e'], [1, '#cc7a00']])
        : '#f7e6b0';
      stroke = '#1f1200';
      glowColor = '#ffb700';
    } else if (style === 'vt_magenta_velvet') {
      fill = makeHorizGrad([[0, '#ede9fe'], [0.52, '#f59eff'], [1, '#e84ce8']]);
      stroke = '#1e0624';
      glowColor = '#e879f9';
    } else if (style === 'vt_ice_crimson') {
      if (isBottomLine || isActive) {
        fill = makeVertGrad([[0, '#ff7588'], [0.5, '#ff2640'], [1, '#c40c24']]);
        stroke = '#240308';
        glowColor = '#ff2942';
      } else {
        fill = makeVertGrad([[0, '#f0fdff'], [0.5, '#a8f0ff'], [1, '#4cd3f5']]);
        stroke = '#061a24';
        glowColor = '#38bdf8';
      }
    } else if (style === 'vt_emerald_nature') {
      fill = makeVertGrad([[0, '#e2ffe0'], [0.45, '#4ade80'], [1, '#0f7a38']]);
      stroke = '#052e16';
      glowColor = '#22c55e';
    } else if (style === 'vt_lime_aqua') {
      fill = makeHorizGrad([[0, '#d9ff2e'], [0.5, '#66ff99'], [1, '#38f2ff']]);
      stroke = '#041f1a';
      glowColor = '#22d3ee';
    }

    // Pass 1: Vibrant neon outer aura + crisp rim stroke
    ctx.lineWidth = strokeW;
    ctx.strokeStyle = stroke;
    ctx.shadowColor = glowColor;
    ctx.shadowBlur = glowBlur;
    ctx.strokeText(clean, cx, cy);

    // Pass 2: Crisp gradient core with subtle inner glow
    ctx.shadowBlur = Math.max(6, Math.round(glowBlur * 0.45));
    ctx.fillStyle = fill;
    ctx.fillText(clean, cx, cy);
    ctx.restore();
  }

  drawTextOverlays(ctx, width, height, t, viewport = null) {
    for (const tc of store.project.textClips) {
      if (t < tc.start || t > tc.start + tc.duration) continue;
      const local = t - tc.start;
      // Snappy 0.10s pop-in so subtitles never feel delayed behind spoken voice
      const inP = clamp(local / 0.10, 0, 1);
      const outP = clamp((tc.duration - local) / 0.12, 0, 1);

      let alpha = 1;
      let scale = 1;
      let offsetY = 0;

      if (tc.animation === 'pop') {
        scale = 0.88 + 0.12 * easeOutCubic(inP);
        alpha = Math.min(1, 0.85 + inP * 0.15, Math.max(0.2, outP * 2.5));
      } else if (tc.animation === 'fade') {
        alpha = Math.min(inP, outP);
      } else if (tc.animation === 'slide_up') {
        offsetY = (1 - easeOutCubic(inP)) * 22;
        alpha = Math.min(1, 0.7 + inP * 0.3, Math.max(0.2, outP * 2.5));
      }

      const style = tc.style || 'capcut_bold';
      const isVtStyle = style.startsWith('vt_');
      const isSub =
        tc.isSubtitle ||
        style === 'viral_red' ||
        style === 'subtitle' ||
        style === 'capcut_box' ||
        style === 'capcut_yellow' ||
        style === 'capcut_karaoke' ||
        style.startsWith('cc_') ||
        isVtStyle;

      const rawWordList = String(tc.text || '').trim().split(/\s+/).filter(Boolean);
      const isSingleWordSub = Boolean(tc.isSubtitle && rawWordList.length === 1);
      // Punchy 1-word TikTok pop-in bounce (118% -> 100% over first 90ms)
      if (isSingleWordSub && local < 0.11) {
        const popP = clamp(local / 0.095, 0, 1);
        scale = 1.18 - 0.18 * easeOutCubic(popP);
        alpha = Math.min(1, 0.72 + popP * 0.28);
      }

      const inTemplateBox = Boolean(viewport?.enabled);
      const boxX = inTemplateBox ? viewport.x : 0;
      const boxY = inTemplateBox ? viewport.y : 0;
      const boxW = inTemplateBox ? viewport.w : width;
      const boxH = inTemplateBox ? viewport.h : height;

      const buildFont = (sz) => {
        if (style === 'capcut_box' || style === 'subtitle') return `700 ${sz}px "Segoe UI", sans-serif`;
        if (style === 'minimal') return `600 ${Math.round(sz * 0.85)}px "Segoe UI", sans-serif`;
        if (style === 'viral_red') return `900 ${Math.round(sz * 1.06)}px Impact, "Arial Black", "Segoe UI", sans-serif`;
        if (style === 'cc_red_glow') return `italic 900 ${Math.round(sz * 1.08)}px "Anton", Impact, "Arial Black", sans-serif`;
        if (style === 'cc_cyan_hi' || style === 'vt_ice_crimson') return `900 ${Math.round(sz * 1.08)}px "Anton", "Bebas Neue", Impact, sans-serif`;
        if (style === 'cc_yellow_hi' || style === 'cc_green_hi') return `900 ${Math.round(sz * 1.02)}px "Montserrat", "Arial Black", Impact, sans-serif`;
        if (style === 'cc_mint_italic' || style === 'vt_lime_aqua') return `italic 900 ${Math.round(sz * 1.06)}px "Montserrat", "Arial Black", Impact, sans-serif`;
        if (isVtStyle) return `900 ${Math.round(sz * 1.04)}px "Montserrat", "Arial Black", "Segoe UI", sans-serif`;
        if (style === 'cc_white_stroke' || style === 'cc_gold_bold' || style === 'cc_lemon_stroke') {
          return `900 ${Math.round(sz * 1.0)}px "Montserrat", "Arial Black", "Segoe UI", sans-serif`;
        }
        return `900 ${sz}px "Segoe UI", Impact, sans-serif`;
      };

      const wantsUpper =
        style === 'viral_red' ||
        style === 'cc_red_glow' ||
        style === 'cc_cyan_hi' ||
        style === 'cc_yellow_hi' ||
        style === 'cc_green_hi' ||
        style === 'cc_mint_italic' ||
        isVtStyle;
      const renderText = wantsUpper ? String(tc.text || '').toUpperCase() : String(tc.text || '');
      // Always keep horizontal subtitle width cleanly inside the video width (90% max) for aesthetics
      const maxTextWidth = width * 0.90;
      const userFontScale = clamp(Number(tc.fontScale) || 1, 0.45, 2.2);
      const singleWordBoost = isSingleWordSub ? 1.24 : 1;
      let baseFontSize = Math.round(Math.min(boxW, boxH) * (isSub ? (inTemplateBox ? 0.072 : 0.056) : 0.072));
      if (inTemplateBox && isSub) {
        // Match reference 4:3 subtitle proportion (~5.4% of width = ~39px on 720px)
        baseFontSize = Math.round(width * 0.054);
      }
      let fontSize = Math.max(12, Math.round(baseFontSize * userFontScale * singleWordBoost));

      ctx.save();
      // Do NOT clip subtitles inside the 4:3 box so X/Y & fontScale can extend freely above/below the 4:3 frame!
      // Horizontal width is enforced below by maxTextWidth + centerX clamping inside [0, width].

      ctx.font = buildFont(fontSize);
      const singleLineText = renderText.replace(/\s+/g, ' ').trim();
      const singleLineW = ctx.measureText(singleLineText).width;
      const minOneLineSize = Math.max(12, Math.round(width * 0.024));
      const minTwoLineSize = Math.max(12, Math.round(width * 0.020));

      let lines;
      if (isSub && !renderText.includes('\n') && singleLineW <= maxTextWidth * 1.38 && userFontScale <= 1.25) {
        // Auto-fit short/medium subtitles cleanly onto 1 single line when at normal scale
        if (singleLineW > maxTextWidth) {
          const fitted = Math.max(minOneLineSize, Math.floor(fontSize * (maxTextWidth / singleLineW)));
          fontSize = fitted;
          ctx.font = buildFont(fontSize);
        }
        lines = this.wrapTextLines(ctx, singleLineText, maxTextWidth);
      } else {
        lines = this.wrapTextLines(ctx, renderText, maxTextWidth);
      }

      // Keep subtitles aesthetically clean (max 2-3 lines when enlarged) and NEVER wider than maxTextWidth!
      if (isSub) {
        const maxLines = userFontScale > 1.35 ? 3 : 2;
        while (lines.length > maxLines && fontSize > minTwoLineSize) {
          fontSize = Math.max(minTwoLineSize, fontSize - 2);
          ctx.font = buildFont(fontSize);
          lines = this.wrapTextLines(ctx, renderText, maxTextWidth);
        }
        if (lines.length > maxLines) {
          const words = singleLineText.split(/\s+/).filter(Boolean);
          const perLine = Math.ceil(words.length / maxLines);
          lines = [];
          for (let li = 0; li < words.length; li += perLine) {
            lines.push(words.slice(li, li + perLine).join(' '));
          }
        }
        const widest = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
        if (widest > maxTextWidth) {
          fontSize = Math.max(12, Math.floor(fontSize * (maxTextWidth / widest)));
          ctx.font = buildFont(fontSize);
        }
      }

      const lineHeight = Math.round(fontSize * 1.18);
      const halfSpan = ((lines.length - 1) * lineHeight) / 2;
      const strokePad = Math.ceil(fontSize * 0.18);
      const boxPadY = (style === 'capcut_box' || style === 'subtitle') ? Math.round(fontSize * 0.34) : strokePad;
      const halfBlockH = halfSpan + fontSize * 0.56 + boxPadY;
      const widestLineFinal = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
      const halfBlockW = widestLineFinal / 2 + strokePad;

      // Free positioning: tc.posX / tc.posY (0..1 across FULL 9:16 canvas height & width — NOT trapped in 4:3 box!).
      // Horizontal centerX is always clamped by halfBlockW so subtitle text NEVER clips outside the video's horizontal edges.
      const hasFreePos = Number.isFinite(Number(tc.posX)) && Number.isFinite(Number(tc.posY)) &&
        tc.posX !== null && tc.posY !== null;
      const safeMarginX = Math.max(12, Math.round(width * 0.04));
      const minCenterX = Math.min(width / 2, safeMarginX + halfBlockW);
      const maxCenterX = Math.max(width / 2, width - safeMarginX - halfBlockW);
      let centerX = width / 2;
      let yPos;
      if (hasFreePos) {
        const fx = clamp(Number(tc.posX), 0, 1);
        const fy = clamp(Number(tc.posY), 0, 1);
        centerX = clamp(width * fx, minCenterX, maxCenterX);
        const padY = Math.max(10, Math.round(height * 0.015));
        const minY = Math.min(height / 2, halfBlockH + padY);
        const maxY = Math.max(height / 2, height - halfBlockH - padY);
        yPos = clamp(height * fy, minY, maxY);
      } else if (inTemplateBox) {
        const edgeMargin = Math.max(8, Math.round(boxH * 0.032));
        if (tc.position === 'top') {
          yPos = boxY + edgeMargin + halfBlockH;
        } else if (tc.position === 'center') {
          yPos = boxY + boxH * 0.5;
        } else {
          yPos = boxY + boxH - edgeMargin - halfBlockH;
        }
      } else {
        if (tc.position === 'top') yPos = height * 0.14 + halfBlockH;
        else if (tc.position === 'center') yPos = height * 0.5;
        else yPos = height * 0.88 - halfBlockH;
      }

      // Store approximate hit-box so the preview canvas can drag subtitles/text anywhere with the mouse
      try {
        const widestLine = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
        this.textHitBoxes.push({
          id: tc.id,
          cx: centerX,
          cy: yPos,
          halfW: widestLine / 2 + Math.max(10, fontSize * 0.25),
          halfH: halfBlockH + Math.max(6, lineHeight * 0.18),
          fontSize
        });
      } catch { /* ignore */ }

      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.translate(centerX, yPos + offsetY);
      ctx.scale(scale, scale);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const startY = -halfSpan;

      // Compute active word index using exact word timestamps if available, else tight linear progress
      const computeActiveWordIdx = (wordCount) => {
        if (wordCount <= 1) return 0;
        if (Array.isArray(tc.words) && tc.words.length === wordCount) {
          let found = 0;
          for (let wi = 0; wi < tc.words.length; wi++) {
            if (t >= (tc.words[wi].start ?? tc.start) - 0.04) found = wi;
          }
          return found;
        }
        const progress = clamp(local / Math.max(0.08, tc.duration * 0.92), 0, 0.999);
        return Math.min(wordCount - 1, Math.floor(progress * wordCount));
      };

      if (isVtStyle) {
        // 8 Viral Neon / Glow Typography Presets (both 1-word punch AND multi-word active highlight!)
        const allWords = lines.flatMap((l) => l.split(/\s+/).filter(Boolean));
        const multiHighlight = allWords.length > 1 && (
          style === 'vt_crimson_pill' ||
          style === 'vt_hot_pink_mint' ||
          style === 'vt_ice_crimson' ||
          style === 'vt_electric_cyan'
        );
        if (multiHighlight) {
          const activeIdx = computeActiveWordIdx(allWords.length);
          let globalIdx = 0;
          const spaceW = ctx.measureText(' ').width;
          lines.forEach((line, lineIdx) => {
            const ly = startY + lineIdx * lineHeight;
            const words = line.split(/\s+/).filter(Boolean);
            const widths = words.map((w) => ctx.measureText(w).width);
            const totalW = widths.reduce((a, b) => a + b, 0) + spaceW * Math.max(0, words.length - 1);
            let cursorX = -totalW / 2;
            words.forEach((word, wi) => {
              const w = widths[wi];
              const cx = cursorX + w / 2;
              const isAct = globalIdx === activeIdx;
              ctx.save();
              if (isAct) {
                ctx.translate(cx, ly);
                ctx.scale(1.07, 1.07);
                this.drawViralNeonText(ctx, style, word, 0, 0, fontSize, { isActive: true, isBottomLine: false });
              } else {
                this.drawViralNeonText(ctx, style, word, cx, ly, fontSize, { isActive: false, isBottomLine: false });
              }
              ctx.restore();
              cursorX += w + spaceW;
              globalIdx += 1;
            });
          });
        } else {
          lines.forEach((line, idx) => {
            const ly = startY + idx * lineHeight;
            this.drawViralNeonText(ctx, style, line, 0, ly, fontSize, { isActive: true, isBottomLine: idx > 0 });
          });
        }
      } else if (style === 'viral_red' || style === 'cc_cyan_hi' || style === 'cc_yellow_hi' || style === 'cc_green_hi') {
        // Active-word highlight styles: Viral Red, CapCut Cyan, CapCut Yellow, CapCut Neon Green!
        const activeColor =
          style === 'cc_cyan_hi'
            ? '#00c8ff'
            : style === 'cc_yellow_hi'
              ? '#ffe600'
              : style === 'cc_green_hi'
                ? '#4ade80'
                : (store.project.template?.highlightColor || store.project.template?.accentColor || '#ff2424');
        const allWords = lines.flatMap((l) => l.split(/\s+/).filter(Boolean));
        const activeIdx = computeActiveWordIdx(allWords.length);
        let globalIdx = 0;

        ctx.lineWidth = Math.max(6, Math.round(fontSize * (style === 'cc_cyan_hi' ? 0.15 : 0.18)));
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.85)';
        ctx.shadowBlur = 6;
        ctx.shadowOffsetY = 3;
        const spaceW = ctx.measureText(' ').width;

        lines.forEach((line, lineIdx) => {
          const ly = startY + lineIdx * lineHeight;
          const words = line.split(/\s+/).filter(Boolean);
          const widths = words.map((w) => ctx.measureText(w).width);
          const totalW = widths.reduce((a, b) => a + b, 0) + spaceW * Math.max(0, words.length - 1);
          let cursorX = -totalW / 2;

          words.forEach((word, wi) => {
            const w = widths[wi];
            const cx = cursorX + w / 2;
            const isHi = allWords.length > 1 ? globalIdx === activeIdx : true;
            ctx.strokeText(word, cx, ly);
            ctx.fillStyle = isHi ? activeColor : '#ffffff';
            ctx.fillText(word, cx, ly);
            cursorX += w + spaceW;
            globalIdx += 1;
          });
        });
      } else if (style === 'cc_red_glow') {
        // Tile 1 ("THE"): Italic bold red with thick white sticker border + soft red outer glow!
        ctx.lineWidth = Math.max(7, Math.round(fontSize * 0.22));
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#ffffff';
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          ctx.save();
          ctx.shadowColor = '#ff2b2b';
          ctx.shadowBlur = Math.max(16, Math.round(fontSize * 0.42));
          ctx.strokeText(line, 0, ly);
          ctx.shadowBlur = 0;
          ctx.fillStyle = '#ff1e1e';
          ctx.fillText(line, 0, ly);
          ctx.restore();
        });
      } else if (style === 'cc_white_stroke') {
        // Tile 2 ("quick"): Clean bold white with heavy black outline + crisp dark drop shadow
        ctx.lineWidth = Math.max(7, Math.round(fontSize * 0.20));
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.85)';
        ctx.shadowBlur = 8;
        ctx.shadowOffsetY = 4;
        ctx.fillStyle = '#ffffff';
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          ctx.strokeText(line, 0, ly);
          ctx.fillText(line, 0, ly);
        });
      } else if (style === 'cc_gold_bold') {
        // Tile 6 ("The"): Warm creamy gold bold text with crisp black outline & solid drop shadow
        ctx.lineWidth = Math.max(5, Math.round(fontSize * 0.14));
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.92)';
        ctx.shadowBlur = 6;
        ctx.shadowOffsetY = 5;
        ctx.fillStyle = '#ffe45e';
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          ctx.strokeText(line, 0, ly);
          ctx.fillText(line, 0, ly);
        });
      } else if (style === 'cc_lemon_stroke') {
        // Tile 7 ("quick"): Bright neon lemon yellow with extra thick black outline
        ctx.lineWidth = Math.max(7, Math.round(fontSize * 0.22));
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.85)';
        ctx.shadowBlur = 6;
        ctx.shadowOffsetY = 3;
        ctx.fillStyle = '#f2ff00';
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          ctx.strokeText(line, 0, ly);
          ctx.fillText(line, 0, ly);
        });
      } else if (style === 'cc_mint_italic') {
        // Tile 8 ("QUICK"): Bold italic mint/emerald green with extra thick black outline + hard shadow
        ctx.lineWidth = Math.max(8, Math.round(fontSize * 0.23));
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.95)';
        ctx.shadowBlur = 4;
        ctx.shadowOffsetY = 4;
        ctx.fillStyle = '#2ee89a';
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          ctx.strokeText(line, 0, ly);
          ctx.fillText(line, 0, ly);
        });
      } else if (style === 'capcut_box' || style === 'subtitle') {
        const maxW = Math.max(...lines.map((l) => ctx.measureText(l).width));
        const padX = Math.round(fontSize * 0.55);
        const padY = Math.round(fontSize * 0.30);
        const bgH = (lines.length - 1) * lineHeight + fontSize + padY * 2;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.74)';
        ctx.beginPath();
        ctx.roundRect(
          -maxW / 2 - padX,
          -bgH / 2,
          maxW + padX * 2,
          bgH,
          12
        );
        ctx.fill();
        ctx.fillStyle = tc.color || '#ffffff';
        lines.forEach((line, idx) => ctx.fillText(line, 0, startY + idx * lineHeight));
      } else if (style === 'capcut_karaoke') {
        const allWords = lines.flatMap((l) => l.split(/\s+/).filter(Boolean));
        const activeWordIdx = computeActiveWordIdx(allWords.length);
        let globalWordIdx = 0;

        ctx.lineWidth = Math.max(5, Math.round(fontSize * 0.13));
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        const spaceW = ctx.measureText(' ').width;

        lines.forEach((line, lineIdx) => {
          const ly = startY + lineIdx * lineHeight;
          const words = line.split(/\s+/).filter(Boolean);
          const widths = words.map((w) => ctx.measureText(w).width);
          const totalW = widths.reduce((a, b) => a + b, 0) + spaceW * Math.max(0, words.length - 1);
          let cursorX = -totalW / 2;

          words.forEach((word, wi) => {
            const w = widths[wi];
            const cx = cursorX + w / 2;
            const isActive = globalWordIdx === activeWordIdx;

            if (isActive) {
              const karHi = store.project.template?.highlightColor || '#00e5ff';
              ctx.save();
              ctx.fillStyle = karHi;
              ctx.beginPath();
              ctx.roundRect(cursorX - 8, ly - fontSize * 0.56, w + 16, fontSize * 1.12, 10);
              ctx.fill();
              ctx.fillStyle = '#07111a';
              ctx.fillText(word, cx, ly);
              ctx.restore();
            } else {
              ctx.strokeText(word, cx, ly);
              ctx.fillStyle = globalWordIdx < activeWordIdx ? '#ffe600' : (tc.color || '#ffffff');
              ctx.fillText(word, cx, ly);
            }
            cursorX += w + spaceW;
            globalWordIdx += 1;
          });
        });
      } else if (style === 'neon') {
        ctx.shadowColor = '#00e5ff';
        ctx.shadowBlur = 24;
        ctx.fillStyle = tc.color || '#ffffff';
        lines.forEach((line, idx) => ctx.fillText(line, 0, startY + idx * lineHeight));
      } else if (style === 'minimal') {
        ctx.shadowColor = 'rgba(0,0,0,0.75)';
        ctx.shadowBlur = 10;
        ctx.fillStyle = tc.color || '#ffffff';
        lines.forEach((line, idx) => ctx.fillText(line, 0, startY + idx * lineHeight));
      } else {
        ctx.lineWidth = Math.max(6, Math.round(fontSize * 0.15));
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.65)';
        ctx.shadowBlur = 8;
        ctx.shadowOffsetY = 4;
        ctx.fillStyle = style === 'capcut_yellow' ? (tc.color || '#ffe600') : (tc.color || '#ffffff');
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          ctx.strokeText(line, 0, ly);
          ctx.fillText(line, 0, ly);
        });
      }
      ctx.restore();
    }
  }

  renderFrameAt(ctx, width, height, t, frameOverrides = null) {
    ctx.save();
    this.textHitBoxes = [];
    const viewport = this.getTemplateViewport(width, height);
    ctx.fillStyle = viewport.enabled ? (viewport.tpl.bgColor || '#09090b') : '#000000';
    ctx.fillRect(0, 0, width, height);

    const computed = store.getComputedVideoClips();
    const hudTags = [];

    let activeIdx = computed.findIndex((item) => t >= item.start && t < item.end);
    if (activeIdx === -1 && computed.length > 0 && t >= computed[computed.length - 1].end - 0.01) {
      activeIdx = computed.length - 1;
    }

    if (activeIdx !== -1) {
      const cur = computed[activeIdx];
      const prev = activeIdx > 0 ? computed[activeIdx - 1] : null;
      const localTime = clamp(t - cur.start, 0, cur.duration);

      if (cur.clip.speed !== 1) hudTags.push(`${cur.clip.speed}x`);
      if (cur.clip.effect !== 'none') hudTags.push(`FX: ${cur.clip.effect}`);
      if (cur.clip.filter !== 'none') hudTags.push(`Màu: ${cur.clip.filter}`);
      const activeVcTags = this.getActiveVisualCensors(cur.clip, localTime);
      if (activeVcTags.length > 0) {
        const iconMap = { zoom_crop: '🔍 Zoom', patch: '⬜ Patch', sticker: '🤬 Sticker', box_blur: '🌫️ Blur', freeze_zoom: '🧊 Freeze' };
        const uniq = [...new Set(activeVcTags.map((v) => iconMap[v.action] || v.action))];
        hudTags.push(uniq.join(' + '));
      }

      // Full-frame frosted dark blur backdrop behind Top Title & Bottom Part when blur_bg (or template.outerBlur) is active (matching Reference Image 1!)
      const activeFit = cur.clip.fitMode || store.project.globalFitMode || 'cover';
      if (viewport.enabled && (activeFit === 'blur_bg' || viewport.tpl?.outerBlur)) {
        const sampleOverride = frameOverrides?.get(cur.clip.id) || null;
        const entry = sampleOverride ? null : this.mediaElements.get(cur.clip.id);
        const el = entry?.el;
        const srcW = sampleOverride ? sampleOverride.displayWidth : (entry?.kind === 'video' ? el?.videoWidth : el?.naturalWidth);
        const srcH = sampleOverride ? sampleOverride.displayHeight : (entry?.kind === 'video' ? el?.videoHeight : el?.naturalHeight);
        if (srcW && srcH) {
          const outerScale = Math.max(width / srcW, height / srcH) * 1.22;
          const ow = srcW * outerScale;
          const oh = srcH * outerScale;
          ctx.save();
          ctx.translate(width / 2, height / 2);
          ctx.scale(cur.clip.flipH ? -1 : 1, cur.clip.flipV ? -1 : 1);
          ctx.filter = 'blur(34px) brightness(0.42) saturate(1.12)';
          if (sampleOverride) sampleOverride.draw(ctx, -ow / 2, -oh / 2, ow, oh);
          else ctx.drawImage(el, -ow / 2, -oh / 2, ow, oh);
          ctx.restore();
        }
      }

      const trans = cur.clip.transitionIn;
      const transType = trans?.type || 'none';
      const maxTransDur = prev ? Math.min(cur.duration * 0.85, prev.duration * 0.85) : cur.duration * 0.85;
      const transDur = clamp(trans?.duration || 0.6, 0.1, Math.max(0.1, maxTransDur));
      const inTransition = transType !== 'none' && localTime < transDur;

      // Clip & translate all video rendering cleanly inside the 4:3 template box (or full canvas when off)
      ctx.save();
      if (viewport.enabled) {
        ctx.beginPath();
        ctx.rect(viewport.x, viewport.y, viewport.w, viewport.h);
        ctx.clip();
        ctx.translate(viewport.x, viewport.y);
      }

      const vw = viewport.w;
      const vh = viewport.h;

      if (inTransition) {
        const p = easeInOutQuad(localTime / transDur);
        hudTags.push(`Chuyển cảnh: ${transType}`);

        if (transType === 'fade') {
          if (prev && p < 0.5) {
            this.drawMediaLayer(ctx, prev.clip, prev.duration, prev.duration, vw, vh, { alpha: 1 - p * 2 }, frameOverrides);
          } else {
            const a = prev ? (p - 0.5) * 2 : p;
            this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { alpha: a }, frameOverrides);
          }
        } else if (transType === 'dissolve') {
          if (prev) this.drawMediaLayer(ctx, prev.clip, prev.duration, prev.duration, vw, vh, { alpha: 1 - p }, frameOverrides);
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { alpha: p }, frameOverrides);
        } else if (transType === 'zoom_in') {
          if (prev && p < 0.5) {
            this.drawMediaLayer(ctx, prev.clip, prev.duration, prev.duration, vw, vh, { scale: 1 + p * 1.1, alpha: 1 - p * 1.6 }, frameOverrides);
          }
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { scale: 0.7 + 0.3 * p, alpha: Math.min(1, p * 1.5) }, frameOverrides);
        } else if (transType === 'zoom_out') {
          if (prev) this.drawMediaLayer(ctx, prev.clip, prev.duration, prev.duration, vw, vh, { scale: 1 - p * 0.35, alpha: 1 - p }, frameOverrides);
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { scale: 1.45 - 0.45 * p, alpha: p }, frameOverrides);
        } else if (transType === 'slide_left') {
          if (prev) this.drawMediaLayer(ctx, prev.clip, prev.duration, prev.duration, vw, vh, { tx: -vw * p }, frameOverrides);
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { tx: vw * (1 - p) }, frameOverrides);
        } else if (transType === 'slide_right') {
          if (prev) this.drawMediaLayer(ctx, prev.clip, prev.duration, prev.duration, vw, vh, { tx: vw * p }, frameOverrides);
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { tx: -vw * (1 - p) }, frameOverrides);
        } else if (transType === 'wipe_left') {
          if (prev) this.drawMediaLayer(ctx, prev.clip, prev.duration, prev.duration, vw, vh, {}, frameOverrides);
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, 0, vw * p, vh);
          ctx.clip();
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, {}, frameOverrides);
          ctx.restore();
        } else if (transType === 'flash_white') {
          if (prev && p < 0.5) {
            this.drawMediaLayer(ctx, prev.clip, prev.duration, prev.duration, vw, vh, {}, frameOverrides);
          } else {
            this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, {}, frameOverrides);
          }
          const flashAlpha = 1 - Math.abs(p - 0.5) * 2;
          ctx.fillStyle = `rgba(255, 255, 255, ${clamp(flashAlpha * 1.15, 0, 1)})`;
          ctx.fillRect(0, 0, vw, vh);
        } else if (transType === 'glitch') {
          const base = p < 0.5 && prev ? prev : cur;
          const baseLocal = base === cur ? localTime : prev.duration;
          this.drawMediaLayer(ctx, base.clip, baseLocal, base.duration, vw, vh, {}, frameOverrides);
          const slices = 7;
          const strength = Math.sin(p * Math.PI) * vw * 0.08;
          for (let s = 0; s < slices; s++) {
            const sy = (vh / slices) * s;
            const sh = vh / slices;
            const shift = Math.sin(s * 13.7 + localTime * 70) * strength;
            ctx.save();
            ctx.beginPath();
            ctx.rect(0, sy, vw, sh);
            ctx.clip();
            this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { tx: shift, alpha: 0.85 }, frameOverrides);
            ctx.restore();
          }
        } else {
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, {}, frameOverrides);
        }
      } else {
        this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, {}, frameOverrides);
      }
      ctx.restore();
    }

    if (viewport.enabled) {
      this.drawTemplateOverlay(ctx, width, height, viewport, activeIdx !== -1);
    }

    this.drawTextOverlays(ctx, width, height, t, viewport);
    ctx.restore();
    return hudTags;
  }
}
