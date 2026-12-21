import { store, getClipDuration, nextId, clamp } from './state.js';

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
}

function formatDuration(sec) {
  const value = Math.max(0, Number(sec) || 0);
  return value >= 60
    ? `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, '0')}`
    : `${value.toFixed(1)}s`;
}

function formatRulerTime(sec) {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}:${String(rem).padStart(2, '0')}` : `${rem}s`;
}

export function splitVideoAtTime(atTime) {
  const time = Number(atTime);
  if (!Number.isFinite(time)) return false;
  const computed = store.getComputedVideoClips();
  const item = computed.find(({ start, end }) => time > start + 0.05 && time < end - 0.05);
  if (!item) return false;

  const clip = item.clip;
  const local = time - item.start;
  const sourceSplit = clip.trimStart + local * clip.speed;
  if (sourceSplit <= clip.trimStart + 0.1 || sourceSplit >= clip.trimEnd - 0.1) return false;

  store.pushUndo();
  const second = structuredClone(clip);
  second.id = nextId('vclip');
  second.trimStart = sourceSplit;
  clip.trimEnd = sourceSplit;
  store.project.videoClips.splice(item.index + 1, 0, second);
  store.selected = { track: 'video', id: second.id };
  store.ensureValidSelection();
  store.emit('split');
  return true;
}

// CapCut-style Q: trim left of playhead inside active video clip
export function trimVideoLeftAtTime(atTime) {
  const time = Number(atTime);
  if (!Number.isFinite(time)) return false;
  const computed = store.getComputedVideoClips();
  const item = computed.find(({ start, end }) => time > start + 0.05 && time < end - 0.05);
  if (!item) return false;
  const clip = item.clip;
  const sourceSplit = clip.trimStart + (time - item.start) * clip.speed;
  if (sourceSplit >= clip.trimEnd - 0.15) return false;
  store.pushUndo();
  clip.trimStart = sourceSplit;
  store.currentTime = item.start;
  store.selected = { track: 'video', id: clip.id };
  store.emit('trim');
  return true;
}

// CapCut-style W: trim right of playhead inside active video clip
export function trimVideoRightAtTime(atTime) {
  const time = Number(atTime);
  if (!Number.isFinite(time)) return false;
  const computed = store.getComputedVideoClips();
  const item = computed.find(({ start, end }) => time > start + 0.05 && time < end - 0.05);
  if (!item) return false;
  const clip = item.clip;
  const sourceSplit = clip.trimStart + (time - item.start) * clip.speed;
  if (sourceSplit <= clip.trimStart + 0.15) return false;
  store.pushUndo();
  clip.trimEnd = sourceSplit;
  store.selected = { track: 'video', id: clip.id };
  store.emit('trim');
  return true;
}

export function splitClipEqualParts(index, parts) {
  const count = Math.max(2, Math.floor(Number(parts) || 2));
  const clip = store.project.videoClips[index];
  if (!clip) return false;
  const span = clip.trimEnd - clip.trimStart;
  if (span < count * 0.1) return false;

  store.pushUndo();
  const copies = [];
  for (let i = 0; i < count; i += 1) {
    const copy = structuredClone(clip);
    copy.id = nextId('vclip');
    copy.trimStart = clip.trimStart + (span * i) / count;
    copy.trimEnd = clip.trimStart + (span * (i + 1)) / count;
    copies.push(copy);
  }
  store.project.videoClips.splice(index, 1, ...copies);
  store.ensureValidSelection();
  store.emit('split');
  return true;
}

export function cutGlobalTimeRange(from, to) {
  const start = Number(from);
  const end = Number(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return false;
  const items = store.getComputedVideoClips();
  const affected = items.filter(({ start: clipStart, end: clipEnd }) =>
    clipEnd > start && clipStart < end
  );
  if (!affected.length) return false;

  store.pushUndo();
  const replacements = [];
  for (const item of items) {
    const clip = item.clip;
    const cutStart = Math.max(start, item.start);
    const cutEnd = Math.min(end, item.end);
    if (cutStart >= cutEnd) {
      replacements.push(clip);
      continue;
    }
    const sourceCutStart = clip.trimStart + (cutStart - item.start) * clip.speed;
    const sourceCutEnd = clip.trimStart + (cutEnd - item.start) * clip.speed;
    const left = structuredClone(clip);
    left.id = nextId('vclip');
    left.trimEnd = sourceCutStart;
    if (getClipDuration(left) > 0.1) replacements.push(left);
    const right = structuredClone(clip);
    right.id = nextId('vclip');
    right.trimStart = sourceCutEnd;
    if (getClipDuration(right) > 0.1) replacements.push(right);
  }
  store.project.videoClips = replacements;
  store.ensureValidSelection();
  store.emit('cut');
  return true;
}

export class TimelineUI {
  constructor(engine) {
    this.engine = engine;
    this.scrollEl = document.querySelector('.timeline-scroll');
    this.canvas = document.getElementById('timelineCanvas');
    this.ruler = document.getElementById('timeRuler');
    this.lanes = {
      overlay: document.getElementById('trackOverlay'),
      video: document.getElementById('trackVideo'),
      text: document.getElementById('trackText'),
      audio: document.getElementById('trackAudio')
    };
    this.playhead = document.getElementById('playhead');
    this.dragState = null;
    this.bind();
  }

  clientXToTime(clientX) {
    if (!this.canvas) return 0;
    const rect = this.canvas.getBoundingClientRect();
    const x = Math.max(0, clientX - rect.left);
    const total = Math.max(0.1, store.getTotalDuration());
    return clamp(x / store.pxPerSec, 0, total);
  }

  bind() {
    // 1. Drag scrubbing on Ruler or Playhead Head
    const startScrub = (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      if (store.isPlaying) this.engine.pause();
      this.dragState = { mode: 'scrub' };
      this.engine.seek(this.clientXToTime(event.clientX));
    };

    if (this.ruler) {
      this.ruler.addEventListener('pointerdown', startScrub);
    }
    const phHead = this.playhead?.querySelector('.playhead-head');
    if (phHead) {
      phHead.addEventListener('pointerdown', startScrub);
    }

    // Clicking empty space on any track lane also scrubs playhead immediately
    if (this.canvas) {
      this.canvas.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        if (event.target.closest('.tl-clip') || event.target.closest('.time-ruler') || event.target.closest('.playhead-head')) return;
        startScrub(event);
      });
    }

    // Ctrl + Mouse Wheel on timeline zooms smoothly around cursor
    if (this.scrollEl) {
      this.scrollEl.addEventListener('wheel', (event) => {
        if (!event.ctrlKey) return;
        event.preventDefault();
        const factor = event.deltaY < 0 ? 1.2 : 0.84;
        store.pxPerSec = clamp(Math.round(store.pxPerSec * factor), 4, 180);
        const zoomInp = document.getElementById('timelineZoom');
        if (zoomInp) zoomInp.value = String(store.pxPerSec);
        this.render();
      }, { passive: false });
    }

    // 2. Global pointermove / pointerup for scrubbing, trimming, and moving clips
    window.addEventListener('pointermove', (event) => {
      if (!this.dragState) return;
      const st = this.dragState;

      if (st.mode === 'scrub') {
        this.engine.seek(this.clientXToTime(event.clientX));
        return;
      }

      const dxSec = (event.clientX - st.startX) / store.pxPerSec;

      if (st.mode === 'trim-left') {
        if (st.track === 'video') {
          const clip = st.clip;
          const speed = clamp(clip.speed || 1, 0.25, 4);
          const nextTrimStart = clamp(st.origTrimStart + dxSec * speed, 0, st.origTrimEnd - 0.15);
          clip.trimStart = Number(nextTrimStart.toFixed(3));
          this.render();
          this.engine.seek(st.clipStart + 0.01);
        } else {
          const clip = st.clip;
          const maxShift = st.origDuration - 0.2;
          const delta = clamp(dxSec, -st.origStart, maxShift);
          clip.start = Number((st.origStart + delta).toFixed(3));
          clip.duration = Number((st.origDuration - delta).toFixed(3));
          if (st.track === 'audio') {
            clip.trimStart = Math.max(0, Number(((st.origTrimStart || 0) + delta).toFixed(3)));
          }
          if (st.track === 'overlay') {
            clip.fitToVideo = false;
          }
          this.render();
          this.engine.renderCurrentFrame();
        }
        return;
      }

      if (st.mode === 'trim-right') {
        if (st.track === 'video') {
          const clip = st.clip;
          const speed = clamp(clip.speed || 1, 0.25, 4);
          const maxMedia = st.mediaDuration || (st.origTrimEnd + 60);
          const nextTrimEnd = clamp(st.origTrimEnd + dxSec * speed, st.origTrimStart + 0.15, maxMedia);
          clip.trimEnd = Number(nextTrimEnd.toFixed(3));
          this.render();
          const newDur = (clip.trimEnd - clip.trimStart) / speed;
          this.engine.seek(st.clipStart + Math.max(0, newDur - 0.05));
        } else {
          const clip = st.clip;
          const maxDur = st.track === 'audio' && !clip.loop && st.mediaDuration
            ? Math.max(0.25, st.mediaDuration - (clip.trimStart || 0))
            : 3600;
          clip.duration = Number(clamp(st.origDuration + dxSec, 0.2, maxDur).toFixed(3));
          if (st.track === 'overlay') {
            clip.fitToVideo = false;
          }
          this.render();
          this.engine.renderCurrentFrame();
        }
        return;
      }

      if (st.mode === 'move-clip') {
        if (Math.abs(event.clientX - st.startX) > 3) st.moved = true;
        if (!st.moved) return;
        const clip = st.clip;
        const newStart = Math.max(0, Number((st.origStart + dxSec).toFixed(3)));
        const delta = newStart - clip.start;
        clip.start = newStart;
        if (st.track === 'overlay') {
          clip.fitToVideo = false;
        }
        if (st.track === 'text' && Array.isArray(clip.words)) {
          clip.words = clip.words.map((w) => ({
            ...w,
            start: Math.max(0, Number((w.start + delta).toFixed(3))),
            end: Math.max(0, Number((w.end + delta).toFixed(3)))
          }));
        }
        this.render();
        this.engine.renderCurrentFrame();
      }
    });

    window.addEventListener('pointerup', () => {
      if (!this.dragState) return;
      const prev = this.dragState;
      this.dragState = null;
      if (prev.mode !== 'scrub') {
        store.emit('timeline');
      }
    });
  }

  fitToView() {
    if (!this.scrollEl) return;
    const total = Math.max(6, store.getTotalDuration());
    const availW = Math.max(360, this.scrollEl.clientWidth - 40);
    store.pxPerSec = clamp(Math.floor(availW / total), 4, 140);
    const zoomInp = document.getElementById('timelineZoom');
    if (zoomInp) zoomInp.value = String(store.pxPerSec);
    this.render();
  }

  render() {
    if (!this.canvas) return;
    const total = Math.max(10, store.getTotalDuration());
    const minW = this.scrollEl ? Math.max(720, this.scrollEl.clientWidth - 8) : 720;
    const width = Math.max(minW, Math.ceil((total + 2) * store.pxPerSec));
    this.canvas.style.width = `${width}px`;
    this.renderRuler(width);
    this.renderLane('overlay', width);
    this.renderLane('video', width);
    this.renderLane('text', width);
    this.renderLane('audio', width);
    this.updatePlayhead();
  }

  renderRuler(width) {
    if (!this.ruler) return;
    this.ruler.style.width = `${width}px`;
    this.ruler.innerHTML = '';

    // Adaptive tick interval so labels never overlap even on 15-minute videos!
    const px = store.pxPerSec;
    const stepCandidates = [1, 2, 5, 10, 15, 30, 60, 120];
    const step = stepCandidates.find((s) => s * px >= 54) || 120;
    const seconds = Math.ceil(width / px);

    const frag = document.createDocumentFragment();
    for (let i = 0; i <= seconds; i += step) {
      const tick = document.createElement('span');
      tick.className = 'ruler-tick';
      tick.style.left = `${i * px}px`;
      tick.textContent = formatRulerTime(i);
      frag.appendChild(tick);
    }
    this.ruler.appendChild(frag);
  }

  renderLane(track, width) {
    const lane = this.lanes[track];
    if (!lane) return;
    lane.style.width = `${width}px`;
    lane.innerHTML = '';
    const clips = track === 'video'
      ? store.getComputedVideoClips().map(({ clip, start, duration }) => ({ clip, start, duration }))
      : track === 'overlay'
        ? (store.project.overlayClips || []).map((clip) => ({ clip, start: clip.start, duration: clip.duration }))
        : track === 'text'
          ? store.project.textClips.map((clip) => ({ clip, start: clip.start, duration: clip.duration }))
          : store.project.audioClips.map((clip) => ({ clip, start: clip.start, duration: clip.duration }));

    // Stack multiple overlay clips vertically like CapCut (O1, O2, O3...)
    const isOverlay = track === 'overlay';
    const rowH = 26;
    if (isOverlay) {
      const rowCount = Math.max(1, clips.length);
      const laneH = rowCount === 1 ? 38 : Math.max(38, rowCount * (rowH + 4) + 6);
      lane.style.height = `${laneH}px`;
      const headerEl = document.querySelector('.track-header.overlay-track');
      if (headerEl) headerEl.style.height = `${laneH}px`;
    }

    const frag = document.createDocumentFragment();
    for (let idx = 0; idx < clips.length; idx += 1) {
      const item = clips[idx];
      const el = document.createElement('div');
      const selected = store.selected?.track === track && store.selected.id === item.clip.id;
      const trackCls = track === 'text'
        ? 'text-clip'
        : track === 'audio'
          ? 'audio-clip'
          : isOverlay
            ? `overlay-clip${item.clip.enabled === false ? ' muted-ov' : ''}`
            : '';
      el.className = `tl-clip ${trackCls}${selected ? ' selected' : ''}`;
      el.style.left = `${item.start * store.pxPerSec}px`;
      el.style.width = `${Math.max(18, item.duration * store.pxPerSec)}px`;
      if (isOverlay && clips.length > 1) {
        el.style.top = `${3 + idx * (rowH + 4)}px`;
        el.style.bottom = 'auto';
        el.style.height = `${rowH}px`;
      }
      el.dataset.track = track;
      el.dataset.id = item.clip.id;

      const media = item.clip.mediaId ? store.getMediaById(item.clip.mediaId) : null;
      const thumbBg = (track === 'video' || isOverlay) && media?.thumbnail
        ? `<div class="clip-thumb-bg" style="background-image:url('${media.thumbnail}')"></div>`
        : '';

      const badges = [];
      if (track === 'video') {
        if (item.clip.speed && item.clip.speed !== 1) badges.push(`<span class="c-badge spd">${item.clip.speed}x</span>`);
        if (item.clip.effect && item.clip.effect !== 'none') badges.push(`<span class="c-badge fx">${escapeHtml(item.clip.effect)}</span>`);
      } else if (isOverlay) {
        const kfCount = Array.isArray(item.clip.keyframes) ? item.clip.keyframes.length : 0;
        if (kfCount > 0) badges.push(`<span class="c-badge ov-kf">◆ ${kfCount} KF</span>`);
        const opPct = Number(((item.clip.opacity ?? 0.15) * 100).toFixed(1));
        badges.push(`<span class="c-badge">${opPct}%</span>`);
      } else if (track === 'audio' && item.clip.isBgm) {
        badges.push(`<span class="c-badge">🎵 BGM ${Math.round((item.clip.volume ?? 0.2) * 100)}%</span>`);
      }

      // Render clickable ◆ diamond keyframe markers along the overlay clip (just like CapCut!)
      let kfDiamondsHtml = '';
      if (isOverlay && Array.isArray(item.clip.keyframes) && item.clip.keyframes.length > 0) {
        const kfs = item.clip.keyframes;
        const dots = kfs.map((kf) => {
          const leftPx = Math.max(4, Math.min(Math.max(18, item.duration * store.pxPerSec) - 6, kf.time * store.pxPerSec));
          const absT = item.start + kf.time;
          const isNear = Math.abs(store.currentTime - absT) <= 0.12;
          return `<button type="button" class="tl-kf-diamond${isNear ? ' active' : ''}" data-kf-time="${kf.time}" style="left:${leftPx.toFixed(1)}px" title="Keyframe ${kf.time.toFixed(2)}s • X:${Math.round(kf.x * 100)}% Y:${Math.round(kf.y * 100)}% • ${Math.round(kf.rotation)}° • ${Math.round(kf.scale * 100)}%"></button>`;
        }).join('');
        kfDiamondsHtml = `<div class="tl-kf-rail">${dots}</div>`;
      }

      el.innerHTML = `
        ${thumbBg}
        <div class="trim-handle left" title="Kéo để cắt đầu"></div>
        <div class="clip-top-row">
          <span class="clip-title">${isOverlay ? `O${idx + 1} · ` : ''}${escapeHtml(item.clip.name || item.clip.text || 'Clip')}</span>
          <span class="clip-dur">${formatDuration(item.duration)}</span>
        </div>
        ${badges.length && !(isOverlay && clips.length > 1) ? `<div class="clip-badges">${badges.join('')}</div>` : ''}
        ${kfDiamondsHtml}
        <div class="trim-handle right" title="Kéo để cắt cuối"></div>
      `;

      // Clicking a ◆ keyframe diamond selects this overlay and jumps playhead straight to that keyframe
      if (isOverlay) {
        el.querySelectorAll('.tl-kf-diamond').forEach((dot) => {
          dot.addEventListener('pointerdown', (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            if (store.isPlaying) this.engine.pause();
            store.selected = { track: 'overlay', id: item.clip.id };
            const kfTime = Number(dot.dataset.kfTime) || 0;
            this.engine.seek(item.start + kfTime);
            store.emit('select');
          });
        });
      }

      // Trim Left Handle
      el.querySelector('.trim-handle.left').addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        event.preventDefault();
        if (store.isPlaying) this.engine.pause();
        store.pushUndo();
        store.selected = { track, id: item.clip.id };
        this.dragState = {
          mode: 'trim-left',
          track,
          clip: item.clip,
          clipStart: item.start,
          startX: event.clientX,
          origTrimStart: item.clip.trimStart || 0,
          origTrimEnd: item.clip.trimEnd || item.duration,
          origStart: item.clip.start || 0,
          origDuration: item.clip.duration || item.duration,
          mediaDuration: media?.duration || 0
        };
      });

      // Trim Right Handle
      el.querySelector('.trim-handle.right').addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        event.preventDefault();
        if (store.isPlaying) this.engine.pause();
        store.pushUndo();
        store.selected = { track, id: item.clip.id };
        this.dragState = {
          mode: 'trim-right',
          track,
          clip: item.clip,
          clipStart: item.start,
          startX: event.clientX,
          origTrimStart: item.clip.trimStart || 0,
          origTrimEnd: item.clip.trimEnd || item.duration,
          origStart: item.clip.start || 0,
          origDuration: item.clip.duration || item.duration,
          mediaDuration: media?.duration || 0
        };
      });

      // Click to select (and scrub on video clip / drag-move on overlay, text & audio clips!)
      el.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || event.target.closest('.trim-handle') || event.target.closest('.tl-kf-diamond')) return;
        event.stopPropagation();
        store.selected = { track, id: item.clip.id };
        store.emit('select');

        if (track === 'text' || track === 'overlay' || (track === 'audio' && !item.clip.isBgm)) {
          if (store.isPlaying) this.engine.pause();
          store.pushUndo();
          this.dragState = {
            mode: 'move-clip',
            track,
            clip: item.clip,
            startX: event.clientX,
            origStart: item.clip.start || 0,
            moved: false
          };
        } else if (track === 'video') {
          // Clicking/dragging inside video clip also lets you scrub playhead smoothly!
          if (store.isPlaying) this.engine.pause();
          this.dragState = { mode: 'scrub' };
          this.engine.seek(this.clientXToTime(event.clientX));
        }
      });

      frag.appendChild(el);
    }
    lane.appendChild(frag);
  }

  updatePlayhead() {
    if (!this.playhead) return;
    this.playhead.style.left = `${store.currentTime * store.pxPerSec}px`;
  }
}
