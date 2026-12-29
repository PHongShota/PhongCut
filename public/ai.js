import {
  store,
  ASPECT_RATIOS,
  MOTION_EFFECTS,
  COLOR_FILTERS,
  TRANSITIONS,
  TRANSITION_META_MAP,
  CLEAN_RANDOM_TRANSITIONS,
  clamp,
  nextId,
  createVideoClipFromMedia,
  createTextClip
} from './state.js';
import { splitVideoAtTime, splitClipEqualParts, cutGlobalTimeRange } from './timeline.js';
import { remapBeepRangesForKeptRanges } from './subtitles.js';

// Remap all textClips (and per-word timestamps) cleanly onto a compacted list of kept [start, end] timeline ranges
function remapSubtitlesForKeptRanges(keptRanges) {
  if (!Array.isArray(keptRanges) || keptRanges.length === 0) return;
  const sortedRanges = keptRanges
    .map(([s, e]) => [Math.max(0, Number(s) || 0), Math.max(0, Number(e) || 0)])
    .filter(([s, e]) => e - s > 0.05)
    .sort((a, b) => a[0] - b[0]);

  const mapped = [];
  let cursor = 0;
  for (const [rs, re] of sortedRanges) {
    const segDur = re - rs;
    for (const tc of store.project.textClips) {
      const ts = Number(tc.start) || 0;
      const te = ts + Math.max(0.1, Number(tc.duration) || 1);
      const ovS = Math.max(rs, ts);
      const ovE = Math.min(re, te);
      if (ovE - ovS < 0.08) continue;

      const copy = structuredClone(tc);
      copy.id = nextId('tclip');
      copy.start = Number((cursor + (ovS - rs)).toFixed(3));
      copy.duration = Number((ovE - ovS).toFixed(3));
      if (Array.isArray(tc.words)) {
        copy.words = tc.words
          .filter((w) => (Number(w.end) || 0) > ovS && (Number(w.start) || 0) < ovE)
          .map((w) => ({
            word: w.word,
            start: Number(Math.max(copy.start, cursor + ((Number(w.start) || ovS) - rs)).toFixed(3)),
            end: Number(Math.min(copy.start + copy.duration, cursor + ((Number(w.end) || ovE) - rs)).toFixed(3))
          }));
      }
      mapped.push(copy);
    }
    cursor += segDur;
  }
  store.project.textClips = mapped.sort((a, b) => a.start - b.start);
  remapBeepRangesForKeptRanges(sortedRanges);
}

// Keep ONLY the specified timeline ranges [[s1, e1], [s2, e2], ...] from videoClips & sync subtitles!
function keepGlobalRanges(ranges) {
  const computed = store.getComputedVideoClips();
  const totalDur = store.getVideoDuration();
  if (computed.length === 0 || totalDur <= 0.1) return false;

  const cleanRanges = (ranges || [])
    .map(([s, e]) => [clamp(Number(s) || 0, 0, totalDur), clamp(Number(e) || 0, 0, totalDur)])
    .filter(([s, e]) => e - s >= 0.12)
    .sort((a, b) => a[0] - b[0]);
  if (cleanRanges.length === 0) return false;

  // Merge overlapping/adjacent ranges
  const merged = [cleanRanges[0]];
  for (let i = 1; i < cleanRanges.length; i++) {
    const prev = merged[merged.length - 1];
    if (cleanRanges[i][0] <= prev[1] + 0.05) {
      prev[1] = Math.max(prev[1], cleanRanges[i][1]);
    } else {
      merged.push(cleanRanges[i]);
    }
  }

  const nextClips = [];
  for (const [rs, re] of merged) {
    for (const item of computed) {
      const ovS = Math.max(rs, item.start);
      const ovE = Math.min(re, item.end);
      if (ovE - ovS < 0.08) continue;
      const copy = structuredClone(item.clip);
      copy.id = nextId('vclip');
      copy.trimStart = Number((item.clip.trimStart + (ovS - item.start) * item.clip.speed).toFixed(3));
      copy.trimEnd = Number((item.clip.trimStart + (ovE - item.start) * item.clip.speed).toFixed(3));
      nextClips.push(copy);
    }
  }
  if (nextClips.length === 0) return false;

  store.project.videoClips = nextClips;
  remapSubtitlesForKeptRanges(merged);
  return true;
}

// Split timeline into ~partSeconds chunks snapped cleanly to subtitle sentence boundaries (second-precision!)
function splitByMinutesAndSubtitles(partSeconds = 60) {
  const totalDur = store.getVideoDuration();
  const step = Math.max(2, Number(partSeconds) || 60);
  if (totalDur <= step + 1) return 0;

  const subs = [...store.project.textClips].sort((a, b) => a.start - b.start);
  const splitTimes = [];
  let cursor = 0;
  const snapWin = Math.min(5, Math.max(0.8, step * 0.16));

  while (cursor + step < totalDur - 1.5) {
    const target = cursor + step;
    let bestSplit = target;

    if (subs.length > 0) {
      // Search tight window [target - snapWin, target + snapWin] for the cleanest sentence end or pause
      const winMin = Math.max(cursor + Math.min(2, step * 0.4), target - snapWin);
      const winMax = Math.min(totalDur - 0.8, target + snapWin);
      let bestScore = -Infinity;

      for (let i = 0; i < subs.length; i++) {
        const subEnd = subs[i].start + subs[i].duration;
        if (subEnd < winMin || subEnd > winMax) continue;
        const nextStart = i < subs.length - 1 ? subs[i + 1].start : totalDur;
        const gap = Math.max(0, nextStart - subEnd);
        const endsSentence = /[.!?。！？]$/.test(String(subs[i].text || '').trim());
        const distPenalty = Math.abs(subEnd - target) * 0.35;
        const score = (endsSentence ? 5 : 0) + Math.min(3, gap * 2) - distPenalty;
        if (score > bestScore) {
          bestScore = score;
          bestSplit = Number(Math.min(nextStart, subEnd + Math.min(0.12, gap / 2)).toFixed(2));
        }
      }
    }

    splitTimes.push(bestSplit);
    cursor = bestSplit;
  }

  let count = 0;
  // Split from right to left so earlier split times remain exact!
  for (let i = splitTimes.length - 1; i >= 0; i--) {
    if (splitVideoAtTime(splitTimes[i])) count += 1;
  }
  return count;
}

// Parse time token with full millisecond precision:
//   "00:01:30.250", "00:01:30,250", "1:30.080", "01:20", "2 phút 15.5", "1p30.25s", "75.250s", "12500ms", or plain seconds "75.25"
export function parseTimeToken(str, { allowPlainNumber = false } = {}) {
  if (typeof str === 'number') {
    if (!allowPlainNumber) return null;
    return Number.isFinite(str) && str >= 0 ? Number(str.toFixed(3)) : null;
  }
  const s = String(str ?? '').trim().toLowerCase().replace(/,/g, '.');
  if (!s) return null;
  // Milliseconds token: "12500ms"
  let m = s.match(/^(\d+(?:\.\d+)?)\s*(?:ms|msec|mili\s*giây|miligiay)$/);
  if (m) return Number((Number(m[1]) / 1000).toFixed(3));
  // HH:MM:SS(.mmm) or MM:SS(.mmm)
  m = s.match(/^(\d{1,2}):(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?(\.\d+)?$/);
  if (m) {
    if (m[3] !== undefined) {
      return Number((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])).toFixed(3));
    }
    const secPart = Number(m[2] + (m[4] || ''));
    return Number((Number(m[1]) * 60 + secPart).toFixed(3));
  }
  // X phút Y giây / XpYs / XmYs
  m = s.match(/^(\d+(?:\.\d+)?)\s*(?:phút|phut|p|min|m)\s*(\d+(?:\.\d+)?)?\s*(?:giây|giay|sec|s)?$/);
  if (m) {
    return Number((Number(m[1]) * 60 + (m[2] ? Number(m[2]) : 0)).toFixed(3));
  }
  // X giây / Xs / Xsec
  m = s.match(/^(\d+(?:\.\d+)?)\s*(?:giây|giay|sec|s)$/);
  if (m) return Number(Number(m[1]).toFixed(3));
  if (allowPlainNumber) {
    const num = Number(s);
    if (Number.isFinite(num) && num >= 0) return Number(num.toFixed(3));
  }
  return null;
}

export function formatExactSecTime(sec, { alwaysMs = false } = {}) {
  const safe = Math.max(0, Number(sec) || 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const whole = Math.floor(totalMs / 1000);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const msStr = (alwaysMs || ms > 0) ? `.${String(ms).padStart(3, '0')}` : '';
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${msStr}`;
  }
  return `${m}:${String(s).padStart(2, '0')}${msStr}`;
}

// Parse a single Part line in ANY common format with full MILLISECOND precision:
//   "Part 1: 00:06:00.250 -> 00:07:23.800 / TOP / BOTTOM"
//   "**Part 2** [01:15,250 - 02:30,500]: Tiêu đề"
//   "Phần 3 (75.250s -> 135.800s) | Tiêu đề"
//   "- 1. 00:15.120 -> 00:48.450 / Tiêu đề"
export function parseSinglePartSpec(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return null;
  // Strip markdown bold/bullets/leading numbering noise
  text = text
    .replace(/^[-*•]+\s*/, '')
    .replace(/\*\*/g, '')
    .replace(/__/g, '')
    .trim();

  const timeTok = '(?:\\d{1,2}:\\d{2}(?::\\d{2})?(?:[.,]\\d{1,3})?|\\d+(?:[.,]\\d+)?\\s*(?:phút|phut|p|min|m)\\s*(?:\\d+(?:[.,]\\d+)?\\s*(?:giây|giay|sec|s)?)?|\\d+(?:[.,]\\d+)?\\s*(?:ms|msec|mili\\s*giây|miligiay|giây|giay|sec|s))';
  const re = new RegExp(
    `^(?:(?:part|phần|phan|clip|đoạn|doan|#)\\s*(\\d+)|(\\d+)\\s*[.)])?\\s*[:：.\\-]?\\s*[\\[\\(]?\\s*(${timeTok})\\s*(?:-->|->|→|=>|–|—|-|~|to|đến|den|tới|toi)\\s*(${timeTok})\\s*[\\]\\)]?(?:\\s*(?:[\\/|]|[:：]|\\s-\\s)\\s*(.+?))?\\s*$`,
    'i'
  );
  const m = text.match(re);
  if (!m) return null;

  const partNum = m[1] ? Number(m[1]) : (m[2] ? Number(m[2]) : null);
  let s = parseTimeToken(m[3]);
  let e = parseTimeToken(m[4]);
  if (s === null || e === null) return null;
  s = Math.max(0, Number(s.toFixed(3)));
  e = Number(e.toFixed(3));
  if (e <= s + 0.05) return null;

  const rawTitles = String(m[5] || '').replace(/\s+/g, ' ').trim();
  const segs = rawTitles ? rawTitles.split(/\s*[\/|]\s*/).map((x) => x.trim()).filter(Boolean) : [];
  const hasTopTitle = segs.length >= 2;
  const titleTop = hasTopTitle ? segs[0] : '';
  const titleBottom = hasTopTitle ? segs.slice(1).join(' / ') : (segs[0] || '');

  return {
    partNum,
    start: s,
    end: e,
    duration: Number((e - s).toFixed(3)),
    startText: formatExactSecTime(s),
    endText: formatExactSecTime(e),
    titleTop,
    titleBottom,
    hasTopTitle
  };
}

// Normalize a single visual_censor rule from JSON or UI into a strict millisecond-accurate object.
// Supports all 5 actions: zoom_crop, patch, sticker, box_blur, freeze_zoom.
export function normalizeVisualCensorItem(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const rawAction = String(raw.action || raw.type || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const actionMap = {
    zoom_crop: 'zoom_crop',
    zoomcrop: 'zoom_crop',
    punch_zoom: 'zoom_crop',
    patch: 'patch',
    fill: 'patch',
    cover_box: 'patch',
    sticker: 'sticker',
    emoji: 'sticker',
    box_blur: 'box_blur',
    boxblur: 'box_blur',
    blur: 'box_blur',
    pixelate: 'box_blur',
    freeze_zoom: 'freeze_zoom',
    freezezoom: 'freeze_zoom',
    freeze: 'freeze_zoom'
  };
  const action = actionMap[rawAction];
  if (!action) return null;

  const s = parseTimeToken(raw.start, { allowPlainNumber: true });
  const e = parseTimeToken(raw.end, { allowPlainNumber: true });
  if (s === null || e === null || e <= s + 0.03) return null;

  const base = {
    id: String(raw.id || `vc_${idx + 1}_${Math.round(s * 1000)}`),
    action,
    start: Number(Math.max(0, s).toFixed(3)),
    end: Number(e.toFixed(3)),
    enabled: raw.enabled !== false
  };

  if (action === 'zoom_crop') {
    const zoom = clamp(Number(raw.zoom ?? raw.scale) || 1.32, 1.05, 3.0);
    let focusX = raw.focus_x ?? raw.focusX;
    let focusY = raw.focus_y ?? raw.focusY;
    if (focusX === undefined && (raw.offset_x !== undefined || raw.offsetX !== undefined)) {
      const ox = clamp(Number(raw.offset_x ?? raw.offsetX) || 0, 0, 1);
      focusX = ox + 0.5 / zoom;
    }
    if (focusY === undefined && (raw.offset_y !== undefined || raw.offsetY !== undefined)) {
      const oy = clamp(Number(raw.offset_y ?? raw.offsetY) || 0, 0, 1);
      focusY = oy + 0.5 / zoom;
    }
    return {
      ...base,
      zoom: Number(zoom.toFixed(3)),
      focus_x: Number(clamp(Number.isFinite(Number(focusX)) ? Number(focusX) : 0.5, 0, 1).toFixed(4)),
      focus_y: Number(clamp(Number.isFinite(Number(focusY)) ? Number(focusY) : 0.5, 0, 1).toFixed(4))
    };
  }

  if (action === 'patch') {
    const x = clamp(Number(raw.x) || 0, 0, 0.98);
    const y = clamp(Number(raw.y) || 0, 0, 0.98);
    const w = clamp(Number(raw.w ?? raw.width) || 0.2, 0.02, 1 - x);
    const h = clamp(Number(raw.h ?? raw.height) || 0.15, 0.02, 1 - y);
    const rawColor = String(raw.color || '#FFFFFF').trim();
    const color = rawColor.toLowerCase() === 'auto'
      ? 'auto'
      : (/^#[0-9a-fA-F]{3,6}$/.test(rawColor) ? rawColor.toUpperCase() : '#FFFFFF');
    const text = String(raw.text ?? raw.label ?? '').trim();
    const textColor = /^#[0-9a-fA-F]{3,6}$/.test(String(raw.text_color || raw.textColor || '').trim())
      ? String(raw.text_color || raw.textColor).trim()
      : '';
    return {
      ...base,
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      w: Number(w.toFixed(4)),
      h: Number(h.toFixed(4)),
      color,
      text,
      text_color: textColor,
      radius: clamp(Number(raw.radius ?? 0.12), 0, 0.5)
    };
  }

  if (action === 'sticker') {
    const x = clamp(Number(raw.x) || 0.35, 0, 0.96);
    const y = clamp(Number(raw.y) || 0.35, 0, 0.96);
    const w = clamp(Number(raw.w ?? raw.width) || 0.22, 0.04, 1 - x);
    const h = clamp(Number(raw.h ?? raw.height) || 0.18, 0.04, 1 - y);
    const rawAsset = String(raw.asset || raw.sticker || raw.emoji || 'curse_emoji').trim();
    const aliasKey = rawAsset.toLowerCase().replace(/[\s-]+/g, '_');
    const assetAlias = {
      curse_emoji: 'curse_emoji',
      curse: 'curse_emoji',
      swear: 'curse_emoji',
      angry: 'curse_emoji',
      '🤬': 'curse_emoji',
      censored_bar: 'censored_bar',
      censored: 'censored_bar',
      censor_bar: 'censored_bar',
      tape: 'censored_bar',
      banner: 'censored_bar',
      skull: 'skull',
      '💀': 'skull',
      no_entry: 'no_entry',
      ban: 'no_entry',
      prohibit: 'no_entry',
      '🚫': 'no_entry',
      warning: 'warning',
      alert: 'warning',
      '⚠️': 'warning',
      bleep_bubble: 'bleep_bubble',
      bleep: 'bleep_bubble'
    };
    const asset = assetAlias[aliasKey] || assetAlias[rawAsset] || rawAsset || 'curse_emoji';
    return {
      ...base,
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      w: Number(w.toFixed(4)),
      h: Number(h.toFixed(4)),
      asset
    };
  }

  if (action === 'box_blur') {
    const x = clamp(Number(raw.x) || 0.15, 0, 0.96);
    const y = clamp(Number(raw.y) || 0.15, 0, 0.96);
    const w = clamp(Number(raw.w ?? raw.width) || 0.3, 0.03, 1 - x);
    const h = clamp(Number(raw.h ?? raw.height) || 0.18, 0.03, 1 - y);
    const mode = rawAction === 'pixelate' || String(raw.mode || '').toLowerCase() === 'pixelate' ? 'pixelate' : 'blur';
    const sigma = clamp(Number(raw.sigma ?? raw.strength) || 18, 4, 40);
    return {
      ...base,
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      w: Number(w.toFixed(4)),
      h: Number(h.toFixed(4)),
      sigma: Number(sigma.toFixed(1)),
      mode
    };
  }

  // freeze_zoom
  const zoomTo = clamp(Number(raw.zoom_to ?? raw.zoomTo ?? raw.zoom) || 1.08, 1.0, 1.5);
  const zoomFrom = clamp(Number(raw.zoom_from ?? raw.zoomFrom) || 1.0, 1.0, 1.5);
  const freezeAtRaw = raw.freeze_at ?? raw.freezeAt;
  const freezeAt = freezeAtRaw !== undefined && freezeAtRaw !== null && freezeAtRaw !== ''
    ? parseTimeToken(freezeAtRaw, { allowPlainNumber: true })
    : null;
  return {
    ...base,
    zoom_from: Number(zoomFrom.toFixed(3)),
    zoom_to: Number(zoomTo.toFixed(3)),
    focus_x: Number(clamp(Number.isFinite(Number(raw.focus_x ?? raw.focusX)) ? Number(raw.focus_x ?? raw.focusX) : 0.5, 0, 1).toFixed(4)),
    focus_y: Number(clamp(Number.isFinite(Number(raw.focus_y ?? raw.focusY)) ? Number(raw.focus_y ?? raw.focusY) : 0.5, 0, 1).toFixed(4)),
    freeze_at: freezeAt !== null ? Number(Math.max(0, freezeAt).toFixed(3)) : null
  };
}

export function normalizeVisualCensorList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const item = normalizeVisualCensorItem(list[i], i);
    if (item) out.push(item);
  }
  return out;
}

// Normalize `visual_remix` actions (source-video timestamps, applied AFTER visual_censor & BEFORE 9:16 canvas/titles/subs):
// - hflip: horizontal flip + subtle zoom (default 1.06)
// - hflip_pan: horizontal flip + zoom (default 1.07) + smooth crop pan ("left_to_right" | "right_to_left")
// - micro_zoom_in: NO hflip (safe for text scenes), smooth zoom from `from` (1.0) to `to` (1.07)
// - micro_zoom_out: NO hflip (safe for text scenes), smooth zoom from `from` (1.07) to `to` (1.0)
export function normalizeVisualRemixItem(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const rawAction = String(raw.action || raw.type || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const actionMap = {
    hflip: 'hflip',
    flip: 'hflip',
    mirror: 'hflip',
    hflip_zoom: 'hflip',
    hflip_pan: 'hflip_pan',
    flip_pan: 'hflip_pan',
    mirror_pan: 'hflip_pan',
    micro_zoom_in: 'micro_zoom_in',
    zoom_in: 'micro_zoom_in',
    micro_zoom_out: 'micro_zoom_out',
    zoom_out: 'micro_zoom_out'
  };
  const action = actionMap[rawAction];
  if (!action) return null;

  const s = parseTimeToken(raw.start, { allowPlainNumber: true });
  const e = parseTimeToken(raw.end, { allowPlainNumber: true });
  if (s === null || e === null || e <= s + 0.05) return null;

  const base = {
    id: String(raw.id || `vr_${idx + 1}_${Math.round(s * 1000)}`),
    action,
    start: Number(Math.max(0, s).toFixed(3)),
    end: Number(e.toFixed(3)),
    enabled: raw.enabled !== false
  };

  if (action === 'hflip') {
    const zoom = clamp(Number(raw.zoom ?? raw.scale) || 1.06, 1.0, 1.35);
    return { ...base, zoom: Number(zoom.toFixed(3)) };
  }
  if (action === 'hflip_pan') {
    const zoom = clamp(Number(raw.zoom ?? raw.scale) || 1.07, 1.03, 1.35);
    const rawPan = String(raw.pan || raw.direction || 'left_to_right').trim().toLowerCase().replace(/[\s-]+/g, '_');
    const pan = rawPan === 'right_to_left' || rawPan === 'rtl' || rawPan === 'left' ? 'right_to_left' : 'left_to_right';
    return { ...base, zoom: Number(zoom.toFixed(3)), pan };
  }
  if (action === 'micro_zoom_in') {
    const from = clamp(Number(raw.from ?? raw.zoom_from ?? raw.zoomFrom) || 1.0, 1.0, 1.35);
    const to = clamp(Number(raw.to ?? raw.zoom_to ?? raw.zoomTo ?? raw.zoom) || 1.07, 1.0, 1.40);
    return { ...base, from: Number(from.toFixed(3)), to: Number(Math.max(from + 0.01, to).toFixed(3)) };
  }
  // micro_zoom_out
  const from = clamp(Number(raw.from ?? raw.zoom_from ?? raw.zoomFrom ?? raw.zoom) || 1.07, 1.0, 1.40);
  const to = clamp(Number(raw.to ?? raw.zoom_to ?? raw.zoomTo) || 1.0, 1.0, 1.35);
  return { ...base, from: Number(Math.max(to + 0.01, from).toFixed(3)), to: Number(to.toFixed(3)) };
}

export function normalizeTitleHighlightSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const hexOk = (v, fb) => (/^#[0-9a-fA-F]{3,8}$/.test(String(v || '').trim()) ? String(v).trim() : fb);
  return {
    enabled: src.enabled !== false,
    default_scale: Number.isFinite(Number(src.default_scale ?? src.defaultScale))
      ? clamp(Number(src.default_scale ?? src.defaultScale), 0.7, 2.0)
      : 1.22,
    default_color: hexOk(src.default_color ?? src.defaultColor, '#FFE600'),
    stroke_width: Number.isFinite(Number(src.stroke_width ?? src.strokeWidth))
      ? clamp(Number(src.stroke_width ?? src.strokeWidth), 0, 12)
      : 3,
    stroke_color: hexOk(src.stroke_color ?? src.strokeColor, '#000000')
  };
}

export function normalizeKeywordHighlightList(list, settings = null) {
  if (!Array.isArray(list)) return [];
  const cfg = normalizeTitleHighlightSettings(settings);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (!raw) continue;
    let text = '';
    let color = cfg.default_color;
    let scale = cfg.default_scale;
    if (typeof raw === 'string') {
      text = raw.trim();
    } else if (typeof raw === 'object') {
      text = String(raw.text ?? raw.word ?? raw.keyword ?? '').trim();
      if (/^#[0-9a-fA-F]{3,8}$/.test(String(raw.color || '').trim())) {
        color = String(raw.color).trim();
      }
      if (Number.isFinite(Number(raw.scale))) {
        scale = clamp(Number(raw.scale), 0.7, 2.0);
      }
    }
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ text, color, scale: Number(scale.toFixed(2)) });
  }
  return out;
}

export function normalizeVisualRemixList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const item = normalizeVisualRemixItem(list[i], i);
    if (item) out.push(item);
  }
  return out;
}

// Normalize JSON transition specs according to strict schema:
// type: "whip_pan" | "zoom_punch" | "flash_white" | "tv_static" | "glitch_rgb" | "film_burn" | "none" | "random"
// duration: 0.12..0.35s (clamped to <= 1/3 of shorter segment at stitch time)
// direction (whip_pan): "left" | "right" | "up" | "down" (default "left")
// sfx: filename without extension or "none" to mute
// sfx_volume: 0.0..1.0 (default 0.25 ≈ -12dB so SFX doesn't overpower voiceover)
export function normalizeTransitionSpec(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (!key) return null;
    if (key === 'none' || key === 'cut' || key === 'straight' || key === 'hard_cut') {
      return { type: 'none', duration: 0, direction: 'left', sfx: '', sfxVolume: 0.25, explicitNone: true };
    }
    return normalizeTransitionSpec({ type: key });
  }
  if (typeof raw !== 'object') return null;
  const rawType = String(raw.type || raw.name || raw.effect || raw.transition || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!rawType) return null;
  if (rawType === 'none' || rawType === 'cut' || rawType === 'straight' || rawType === 'hard_cut') {
    return { type: 'none', duration: 0, direction: 'left', sfx: '', sfxVolume: 0.25, explicitNone: true };
  }

  const aliasMap = {
    random: 'random',
    auto: 'random',
    whip_pan: 'whip_pan',
    whip: 'whip_pan',
    whip_left: 'whip_pan',
    whip_right: 'whip_pan',
    whip_up: 'whip_pan',
    whip_down: 'whip_pan',
    smoothleft: 'whip_pan',
    smoothright: 'whip_pan',
    smoothup: 'whip_pan',
    smoothdown: 'whip_pan',
    pan: 'whip_pan',
    zoom_punch: 'zoom_punch',
    punch_zoom: 'zoom_punch',
    zoomin: 'zoom_punch',
    flash_white: 'flash_white',
    fadewhite: 'flash_white',
    white_flash: 'flash_white',
    flash: 'flash_white',
    tv_static: 'tv_static',
    crt: 'tv_static',
    static: 'tv_static',
    noise: 'tv_static',
    glitch_rgb: 'glitch_rgb',
    rgb_glitch: 'glitch_rgb',
    chromatic: 'glitch_rgb',
    glitch: 'glitch_rgb',
    film_burn: 'film_burn',
    light_leak: 'film_burn',
    lightleak: 'film_burn',
    burn: 'film_burn'
  };

  let mapped = aliasMap[rawType] || (TRANSITION_META_MAP.has(rawType) ? rawType : '');
  if (!mapped) return null;
  if (mapped === 'random') {
    mapped = CLEAN_RANDOM_TRANSITIONS[Math.floor(Math.random() * CLEAN_RANDOM_TRANSITIONS.length)];
  }
  const meta = TRANSITION_META_MAP.get(mapped);
  const rawDur = Number(raw.duration ?? raw.dur);
  const duration = Number.isFinite(rawDur) && rawDur > 0.04
    ? clamp(rawDur, 0.12, 0.35)
    : (meta?.defaultDur || 0.20);

  const rawDir = String(
    raw.direction ?? raw.dir ?? (
      rawType.includes('right') ? 'right'
        : rawType.includes('up') ? 'up'
          : rawType.includes('down') ? 'down'
            : 'left'
    )
  ).trim().toLowerCase();
  const dir = ['left', 'right', 'up', 'down'].includes(rawDir) ? rawDir : 'left';

  let sfx = meta?.sfx || '';
  if (raw.sfx !== undefined) {
    const cleanedSfx = String(raw.sfx ?? '').trim();
    sfx = (!cleanedSfx || cleanedSfx.toLowerCase() === 'none') ? '' : cleanedSfx.replace(/\.wav$/i, '');
  }

  const rawVol = raw.sfx_volume ?? raw.sfxVolume;
  const sfxVolume = rawVol !== undefined && Number.isFinite(Number(rawVol))
    ? clamp(Number(rawVol), 0, 1)
    : 0.25;

  return {
    type: mapped,
    duration: Number(duration.toFixed(3)),
    direction: dir,
    sfx,
    sfxVolume
  };
}

// Parse structured JSON cut plans (supports { parts: [...] }, full { video_url, source_title, target_channel, render_settings, parts: [...] },
// bare array [...], or JSON wrapped in ```json ... ``` markdown fences).
// Supports multi-segment parts, exact milliseconds, titles, speed, Group A/B transitions + SFX, audio censor, visual_censor (5 actions), caption & hashtags!
export function parseJsonPartsPlan(rawText) {
  let text = String(rawText || '').trim();
  if (!text) return null;

  // Strip markdown code fence if present
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  } else {
    // Extract outermost {...} or [...] if user pasted extra text around JSON
    const firstObj = text.indexOf('{');
    const firstArr = text.indexOf('[');
    if (firstObj === -1 && firstArr === -1) return null;
    if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
      const lastObj = text.lastIndexOf('}');
      if (lastObj <= firstObj) return null;
      text = text.slice(firstObj, lastObj + 1);
    } else {
      const lastArr = text.lastIndexOf(']');
      if (lastArr <= firstArr) return null;
      text = text.slice(firstArr, lastArr + 1);
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  const rawParts = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.parts) ? parsed.parts : null);
  if (!rawParts || rawParts.length === 0) return null;

  const globalDefaultTransition = !Array.isArray(parsed)
    ? normalizeTransitionSpec(
        parsed?.default_transition ??
        parsed?.transition ??
        parsed?.transitions ??
        parsed?.render_settings?.default_transition ??
        parsed?.render_settings?.transition ??
        parsed?.render_settings?.transitions
      )
    : null;

  const items = [];
  const rsObjEarly = !Array.isArray(parsed) && parsed.render_settings && typeof parsed.render_settings === 'object'
    ? parsed.render_settings
    : null;
  const rawThSettings = rsObjEarly?.title_highlight_settings ?? rsObjEarly?.titleHighlightSettings ?? (!Array.isArray(parsed) ? (parsed.title_highlight_settings ?? parsed.titleHighlightSettings) : null);
  const titleHighlightSettings = normalizeTitleHighlightSettings(rawThSettings);
  const globalTitleHighlights = !Array.isArray(parsed) && Array.isArray(parsed?.title_highlights ?? parsed?.titleHighlights)
    ? (parsed.title_highlights ?? parsed.titleHighlights)
    : [];
  const globalSubHighlights = !Array.isArray(parsed) && Array.isArray(parsed?.subtitle_highlights ?? parsed?.subtitleHighlights)
    ? (parsed.subtitle_highlights ?? parsed.subtitleHighlights)
    : [];

  for (let idx = 0; idx < rawParts.length; idx++) {
    const p = rawParts[idx];
    if (!p || typeof p !== 'object') continue;

    const partDefaultTransition =
      normalizeTransitionSpec(p.default_transition ?? p.transition ?? p.segment_transition ?? p.transition_out ?? p.transitionOut) ||
      globalDefaultTransition;

    const rawSegs = Array.isArray(p.segments) && p.segments.length > 0
      ? p.segments
      : (p.start !== undefined && p.end !== undefined ? [{ start: p.start, end: p.end }] : []);

    const segments = [];
    for (let si = 0; si < rawSegs.length; si++) {
      const seg = rawSegs[si];
      if (!seg || typeof seg !== 'object') continue;
      const s = parseTimeToken(seg.start, { allowPlainNumber: true });
      const e = parseTimeToken(seg.end, { allowPlainNumber: true });
      if (s === null || e === null || e <= s + 0.05) continue;
      const rawIn = seg.transition_in ?? seg.transitionIn ?? seg.in_transition ?? seg.transition_before;
      const rawOut = seg.transition_out ?? seg.transitionOut ?? seg.out_transition ?? seg.transition_after;
      const prevHasOut = segments.length > 0 && Boolean(segments[segments.length - 1].transitionOut);
      const transIn = normalizeTransitionSpec(
        rawIn !== undefined ? rawIn : (si > 0 && rawOut === undefined && !prevHasOut ? seg.transition : null)
      );
      const transOut = normalizeTransitionSpec(
        rawOut !== undefined ? rawOut : ((si === 0 || prevHasOut) && rawIn === undefined ? seg.transition : null)
      );
      segments.push({
        start: Number(Math.max(0, s).toFixed(3)),
        end: Number(e.toFixed(3)),
        startText: formatExactSecTime(s),
        endText: formatExactSecTime(e),
        transitionIn: transIn,
        transitionOut: transOut
      });
    }
    if (segments.length === 0) continue;

    // Resolve final transitionIn on segment[1..N-1]: explicit seg.transitionIn > prevSeg.transitionOut > partDefaultTransition
    for (let si = 1; si < segments.length; si++) {
      const explicitIn = segments[si].transitionIn;
      const prevOut = segments[si - 1].transitionOut;
      const resolved = explicitIn || prevOut || partDefaultTransition || null;
      segments[si].transitionIn = (resolved && resolved.type && resolved.type !== 'none') ? resolved : null;
    }

    const partNum = Number.isFinite(Number(p.part ?? p.part_number ?? p.index))
      ? Number(p.part ?? p.part_number ?? p.index)
      : (idx + 1);
    const speed = clamp(Number(p.speed) || 1, 0.25, 4);
    const titleTop = String(p.title_line_1 ?? p.titleTop ?? p.title_top ?? '').trim();
    const titleBottom = String(p.title_line_2 ?? p.titleBottom ?? p.title_bottom ?? p.title ?? '').trim();
    const caption = String(p.caption ?? '').trim();
    const hashtags = Array.isArray(p.hashtags)
      ? p.hashtags.map((h) => String(h || '').trim()).filter(Boolean).join(' ')
      : String(p.hashtags ?? '').trim();
    const censor = Array.isArray(p.censor) ? p.censor : [];
    const globalVisuals = !Array.isArray(parsed) && Array.isArray(parsed?.visual_censor) ? parsed.visual_censor : [];
    const partVisuals = Array.isArray(p.visual_censor)
      ? p.visual_censor
      : (Array.isArray(p.visualCensor) ? p.visualCensor : []);
    const visualCensor = normalizeVisualCensorList([...globalVisuals, ...partVisuals]).filter((vc) =>
      segments.some((seg) => vc.end > seg.start + 0.02 && vc.start < seg.end - 0.02)
    );
    const globalRemixes = !Array.isArray(parsed) && Array.isArray(parsed?.visual_remix) ? parsed.visual_remix : [];
    const partRemixes = Array.isArray(p.visual_remix)
      ? p.visual_remix
      : (Array.isArray(p.visualRemix) ? p.visualRemix : []);
    const visualRemix = normalizeVisualRemixList([...globalRemixes, ...partRemixes]).filter((vr) =>
      segments.some((seg) => vr.end > seg.start + 0.02 && vr.start < seg.end - 0.02)
    );
    const partTitleHis = Array.isArray(p.title_highlights)
      ? p.title_highlights
      : (Array.isArray(p.titleHighlights) ? p.titleHighlights : []);
    const titleHighlights = normalizeKeywordHighlightList(
      partTitleHis.length > 0 ? partTitleHis : globalTitleHighlights,
      titleHighlightSettings
    );
    const partSubHis = Array.isArray(p.subtitle_highlights)
      ? p.subtitle_highlights
      : (Array.isArray(p.subtitleHighlights) ? p.subtitleHighlights : []);
    const subtitleHighlights = normalizeKeywordHighlightList(
      partSubHis.length > 0 ? partSubHis : globalSubHighlights,
      titleHighlightSettings
    );
    const totalRawDur = segments.reduce((sum, seg) => sum + (seg.end - seg.start), 0);
    const segSummary = segments.map((seg) => `${seg.startText} -> ${seg.endText}`).join(' + ');
    const titleSummary = titleTop && titleBottom
      ? ` / ${titleTop} / ${titleBottom}`
      : (titleBottom ? ` / ${titleBottom}` : (titleTop ? ` / ${titleTop}` : ''));

    items.push({
      line: `Part ${partNum}: ${segSummary}${titleSummary}`,
      spec: {
        partNum,
        priority: Boolean(p.priority),
        segments,
        start: segments[0].start,
        end: segments[segments.length - 1].end,
        duration: Number(totalRawDur.toFixed(3)),
        startText: segments[0].startText,
        endText: segments[segments.length - 1].endText,
        speed,
        titleTop,
        titleBottom,
        hasTopTitle: Boolean(titleTop),
        titleHighlights,
        subtitleHighlights,
        censor,
        visualCensor,
        visualRemix,
        defaultTransition: partDefaultTransition,
        caption,
        hashtags
      }
    });
  }

  if (items.length === 0) return null;

  const rsObj = !Array.isArray(parsed) && parsed.render_settings && typeof parsed.render_settings === 'object'
    ? parsed.render_settings
    : null;
  const rawAnti = rsObj?.anti_unoriginal ?? rsObj?.antiUnoriginal ?? (!Array.isArray(parsed) ? (parsed.anti_unoriginal ?? parsed.antiUnoriginal) : null);
  const antiUnoriginal = rawAnti && typeof rawAnti === 'object' ? {
    enabled: rawAnti.enabled !== false,
    autoSilenceTrim: Boolean(rawAnti.auto_silence_trim ?? rawAnti.autoSilenceTrim ?? false),
    autoSmartFlip: rawAnti.auto_smart_flip !== undefined ? Boolean(rawAnti.auto_smart_flip) : (rawAnti.autoSmartFlip !== undefined ? Boolean(rawAnti.autoSmartFlip) : undefined),
    ambientLayerVolume: Number.isFinite(Number(rawAnti.ambient_layer_volume ?? rawAnti.ambientLayerVolume))
      ? clamp(Number(rawAnti.ambient_layer_volume ?? rawAnti.ambientLayerVolume), 0, 0.12)
      : 0.025,
    audioPitchShift: Number.isFinite(Number(rawAnti.audio_pitch_shift ?? rawAnti.audioPitchShift))
      ? clamp(Number(rawAnti.audio_pitch_shift ?? rawAnti.audioPitchShift), 0.90, 1.10)
      : 1.02
  } : null;

  const meta = Array.isArray(parsed)
    ? {}
    : {
        videoUrl: String(parsed.video_url || parsed.videoUrl || '').trim(),
        sourceTitle: String(parsed.source_title || parsed.sourceTitle || '').trim(),
        targetChannel: String(parsed.target_channel || parsed.targetChannel || '').trim(),
        renderSettings: rsObj,
        antiUnoriginal,
        titleHighlightSettings
      };

  // Build formatted Caption & Hashtag Note text for the Note (.txt) box
  const noteBlocks = [];
  for (const { spec } of items) {
    if (!spec.caption && !spec.hashtags) continue;
    const star = spec.priority ? ' ⭐' : '';
    const titleStr = [spec.titleTop, spec.titleBottom].filter(Boolean).join(' — ');
    const header = titleStr ? `PART ${spec.partNum}${star} | ${titleStr}` : `PART ${spec.partNum}${star}`;
    const lines = [header];
    if (spec.caption) lines.push(spec.caption);
    if (spec.hashtags) lines.push(spec.hashtags);
    noteBlocks.push(lines.join('\n'));
  }

  return {
    isJsonPlan: true,
    meta,
    items,
    noteText: noteBlocks.join('\n\n'),
    noteFilename: meta.sourceTitle
      ? meta.sourceTitle.replace(/[<>:"/\\|?*\x00-\x1F]+/g, '').trim().replace(/\s+/g, '_').slice(0, 64)
      : ''
  };
}

// Parse a multi-line pasted AI block (supports JSON plans, single-line parts, AND multi-line "Part X: 0:15->0:50\nTITLE: ...")
export function parseMultiPartFormBlock(rawText) {
  const jsonPlan = parseJsonPartsPlan(rawText);
  if (jsonPlan && jsonPlan.items.length > 0) {
    return jsonPlan.items;
  }
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const spec = parseSinglePartSpec(line);
    if (spec) {
      let fullLine = line;
      // Check if following lines carry TITLE / TOP / BOTTOM metadata for this Part
      while (i + 1 < lines.length && !parseSinglePartSpec(lines[i + 1])) {
        const nextLine = lines[i + 1].replace(/^[-*•]+\s*/, '').replace(/\*\*/g, '').trim();
        const topM = nextLine.match(/^(?:title\s*top|tiêu đề trên|tieu de tren|top)\s*[:：]\s*(.+)$/i);
        const botM = nextLine.match(/^(?:title\s*bottom|tiêu đề dưới|tieu de duoi|bottom|title|tiêu đề|tieu de)\s*[:：]\s*(.+)$/i);
        const spdM = nextLine.match(/^(?:speed|tốc độ|toc do)\s*[:：]\s*(\d+(?:\.\d+)?)x?$/i);
        if (topM) {
          spec.titleTop = topM[1].trim();
          spec.hasTopTitle = true;
          fullLine += ` / ${spec.titleTop}`;
          i += 1;
        } else if (botM) {
          const val = botM[1].trim();
          if (val.includes('/')) {
            const parts = val.split(/\s*\/\s*/).filter(Boolean);
            spec.titleTop = parts[0] || spec.titleTop;
            spec.titleBottom = parts.slice(1).join(' / ');
            spec.hasTopTitle = Boolean(spec.titleTop);
          } else {
            spec.titleBottom = val;
          }
          fullLine += ` / ${val}`;
          i += 1;
        } else if (spdM) {
          spec.speed = Math.max(0.25, Math.min(4, Number(spdM[1]) || 1));
          i += 1;
        } else {
          break;
        }
      }
      items.push({ line: fullLine, spec });
    }
  }
  return items;
}

// Offline instant smart parser for second/minute-based & subtitle-based auto-cut commands (NO API key required!)
export function tryLocalSmartCutPlan(rawPrompt) {
  const prompt = String(rawPrompt || '').trim();
  const low = prompt.toLowerCase();
  const totalDur = store.getVideoDuration();
  if (totalDur <= 0.1) return null;

  // 1. Cut silence gaps using faster-whisper subtitles ("cắt đoạn im lặng", "xóa khoảng trống không có sub")
  if (/(im lặng|im lang|khoảng trống|khoang trong|không có sub|khong co sub|silence|dead air)/i.test(low)) {
    const gapMatch = low.match(/(\d+(?:\.\d+)?)\s*(?:s|giây|giay)/);
    const minGap = gapMatch ? Math.max(0.25, Number(gapMatch[1])) : 0.65;
    return {
      localSmart: true,
      summary: `Đã tự động cắt bỏ các khoảng im lặng (> ${minGap}s) dựa trên phụ đề & đồng bộ lại mốc thời gian.`,
      operations: [{ op: 'remove_silence_by_subs', minGap }]
    };
  }

  // 2. Cut or keep segments matching a keyword in subtitles ("cắt bỏ câu có từ 'subscribe'", "giữ lại đoạn có từ 'vegeta'")
  const kwMatch = prompt.match(/(?:từ|tu|chữ|chu|keyword|câu|cau|nhắc đến|nhac den)\s*["'“”‘’]([^"'“”‘’]+)["'“”‘’]/i)
    || prompt.match(/(?:có từ|co tu|chứa|chua)\s+([a-zA-Z0-9\u00C0-\u1EFF ]{2,24})$/i);
  if (kwMatch && (/(cắt|cat|xóa|xoa|bỏ|bo|giữ|giu|lấy|lay)/i.test(low))) {
    const keyword = kwMatch[1].trim();
    const isKeep = /(giữ|giu|chỉ lấy|chi lay|keep)/i.test(low);
    return {
      localSmart: true,
      summary: isKeep
        ? `Đã lọc và giữ lại các đoạn phụ đề chứa "${keyword}".`
        : `Đã cắt bỏ các đoạn phụ đề chứa "${keyword}" và đồng bộ lại sub.`,
      operations: [{ op: 'cut_by_sub_keyword', keyword, mode: isKeep ? 'keep' : 'remove' }]
    };
  }

  // 3. Split video into Parts by exact seconds/minutes aligned to subtitle sentence ends ("cắt thành các part 45s theo sub")
  if (/(part|phần|phan|chia|tách|tach)/i.test(low) && /(phút|phut|giây|giay|sec|s\b|p\b|sub|phụ đề|phu de)/i.test(low)) {
    const durMatch = low.match(/(\d+(?:\.\d+)?)\s*(phút|phut|p|giây|giay|sec|s)\b/);
    if (durMatch) {
      const val = Number(durMatch[1]);
      const unit = durMatch[2];
      const partSec = unit.startsWith('p') ? val * 60 : val;
      if (partSec >= 2) {
        return {
          localSmart: true,
          summary: `Đã tự động chia video thành các Part ~${Number(partSec.toFixed(1))}s khớp cuối câu phụ đề.`,
          operations: [{ op: 'split_by_subtitles', partSeconds: partSec }]
        };
      }
    }
  }

  // 4. Keep or Cut exact millisecond / MM:SS.mmm range ("giữ lại từ 00:15.250 đến 00:48.800", "cắt bỏ từ 12.150s đến 25.400s")
  const timeTokenRe = /(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?|\d+(?:[.,]\d+)?\s*(?:phút|phut|p|min|m)\s*(?:\d+(?:[.,]\d+)?\s*(?:giây|giay|sec|s)?)?|\d+(?:[.,]\d+)?\s*(?:ms|msec|mili\s*giây|miligiay|giây|giay|sec|s))/gi;
  const rangeMatch = low.match(new RegExp(`(?:từ|tu|from)?\\s*(?:phút|phut|giây|giay)?\\s*${timeTokenRe.source}\\s*(?:đến|den|tới|toi|-->|->|-|–|→|to)\\s*(?:phút|phut|giây|giay)?\\s*${timeTokenRe.source}`, 'i'));
  if (rangeMatch) {
    const t1 = parseTimeToken(rangeMatch[1]);
    const t2 = parseTimeToken(rangeMatch[2]);
    if (t1 !== null && t2 !== null && t2 > t1 + 0.05) {
      const isKeep = /(giữ|giu|lấy|lay|keep|chỉ lấy|chi lay)/i.test(low);
      const ops = isKeep
        ? [{ op: 'keep_ranges', ranges: [[t1, t2]] }]
        : [{ op: 'cut_range', from: t1, to: t2 }];
      if (/(chuyển cảnh|chuyen canh|fade|dissolve)/i.test(low)) {
        ops.push({ op: 'set_transition', target: 'all', type: 'dissolve', duration: 0.5 });
      }
      return {
        localSmart: true,
        summary: isKeep
          ? `Đã giữ lại đúng đoạn ${formatExactSecTime(t1)} (${t1.toFixed(3)}s) → ${formatExactSecTime(t2)} (${t2.toFixed(3)}s) và đồng bộ phụ đề.`
          : `Đã cắt bỏ đúng đoạn ${formatExactSecTime(t1)} (${t1.toFixed(3)}s) → ${formatExactSecTime(t2)} (${t2.toFixed(3)}s) và đồng bộ phụ đề.`,
        operations: ops
      };
    }
  }

  return null;
}

const VALID_EFFECTS = new Set(MOTION_EFFECTS.map((e) => e.id));
const VALID_FILTERS = new Set(COLOR_FILTERS.map((f) => f.id));
const VALID_TRANSITIONS = new Set(TRANSITIONS.map((t) => t.id));
const VALID_FIT = new Set(['cover', 'contain', 'blur_bg']);

export async function testAiConnection(config) {
  const res = await fetch('/api/ai/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Lỗi kết nối (${res.status})`);
  }
  return data;
}

export async function requestAiEditPlan(prompt) {
  const cfg = store.apiConfig;
  const hasKey = Boolean((cfg.apiKey && cfg.apiKey.trim()) || store.serverCapabilities?.serverHasApiKey);
  if (!hasKey) {
    throw new Error('Bạn chưa nhập API Key (Gemini hoặc OpenAI). Hãy bấm "Cài đặt API Key" ở góc trên phải.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 65000);
  let res;
  try {
    res = await fetch('/api/ai/edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        apiKey: cfg.apiKey,
        prompt,
        projectState: store.getAiContextSnapshot(),
        history: store.promptHistory.slice(-4).map((h) => ({ prompt: h.prompt, summary: h.summary }))
      })
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('Hết thời gian chờ (65s) từ AI API. Kiểm tra lại kết nối mạng rồi bấm chạy lại nhé.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `AI API trả về lỗi (${res.status})`);
  }
  return data;
}

function resolveTargets(target, length) {
  if (length <= 0) return [];
  if (target === 'all' || target === undefined || target === null) {
    return Array.from({ length }, (_, i) => i);
  }
  if (Array.isArray(target)) {
    const out = [];
    for (const t of target) {
      const idx = Number(t);
      if (Number.isInteger(idx)) {
        const norm = idx < 0 ? length + idx : idx;
        if (norm >= 0 && norm < length && !out.includes(norm)) out.push(norm);
      }
    }
    return out;
  }
  const idx = Number(target);
  if (Number.isInteger(idx)) {
    const norm = idx < 0 ? length + idx : idx;
    if (norm >= 0 && norm < length) return [norm];
  }
  return [];
}

function describeOp(op) {
  switch (op.op) {
    case 'set_aspect_ratio': return `Crop ${op.ratio} (${op.fitMode || 'cover'})`;
    case 'cut_start': return `Cắt đầu ${op.seconds}s`;
    case 'cut_end': return `Cắt cuối ${op.seconds}s`;
    case 'trim_clip': return `Trim ${op.start}s→${op.end}s`;
    case 'cut_range': return `Cắt đoạn ${op.from}s–${op.to}s`;
    case 'keep_ranges': return `Giữ ${Array.isArray(op.ranges) ? op.ranges.length : 0} đoạn`;
    case 'split_by_subtitles': return `Chia Part ${op.partSeconds || 60}s theo Sub`;
    case 'remove_silence_by_subs': return `Cắt đoạn im lặng theo Sub`;
    case 'cut_by_sub_keyword': return `${op.mode === 'keep' ? 'Giữ' : 'Cắt'} sub "${op.keyword || ''}"`;
    case 'split_clip': return `Tách @${op.atTime}s`;
    case 'split_equal': return `Chia ${op.parts} đoạn`;
    case 'delete_clip': return `Xóa clip`;
    case 'duplicate_clip': return `Nhân đôi clip`;
    case 'reorder_clips': return `Sắp xếp lại clip`;
    case 'set_speed': return `Tốc độ ${op.speed}x`;
    case 'set_transform': return `Zoom ${Math.round((op.scale || 1) * 100)}%`;
    case 'set_effect': return `FX: ${op.effect}`;
    case 'set_transition': return `Chuyển cảnh: ${op.type}`;
    case 'set_filter': return `Màu: ${op.filter}`;
    case 'set_audio': return op.muted ? 'Tắt tiếng' : `Âm lượng ${Math.round((op.volume ?? 1) * 100)}%`;
    case 'mute_ranges': return `Che tiếng (${Array.isArray(op.ranges) ? op.ranges.length : 0} đoạn)`;
    case 'add_text': return `Chữ: "${String(op.text || '').slice(0, 16)}"`;
    case 'set_template': return op.enabled === false ? 'Tắt Form 4:3' : 'Cập nhật Form 4:3';
    case 'set_subtitles': return `Phụ đề (${Array.isArray(op.items) ? op.items.length : 0} dòng)`;
    case 'style_all_subtitles': return `Style Sub: ${op.style || 'cập nhật'}`;
    case 'clear_texts': return `Xóa chữ/sub`;
    case 'add_media_to_timeline': return `Thêm Media`;
    case 'reset_edits': return `Reset hiệu ứng`;
    default: return op.op;
  }
}

export function executeAiOperations(operations) {
  if (!Array.isArray(operations) || operations.length === 0) {
    return { appliedCount: 0, labels: [] };
  }

  store.pushUndo();
  const labels = [];
  let appliedCount = 0;

  for (const op of operations) {
    if (!op || typeof op !== 'object') continue;
    const clips = store.project.videoClips;
    let didApply = false;

    switch (op.op) {
      case 'add_media_to_timeline': {
        if (op.mediaIndex === 'all') {
          for (const m of store.mediaPool) {
            if (m.kind !== 'audio') {
              clips.push(createVideoClipFromMedia(m, store.project.globalFitMode));
              didApply = true;
            }
          }
        } else {
          const m = store.mediaPool[Number(op.mediaIndex) || 0];
          if (m && m.kind !== 'audio') {
            clips.push(createVideoClipFromMedia(m, store.project.globalFitMode));
            didApply = true;
          }
        }
        break;
      }

      case 'set_aspect_ratio': {
        if (ASPECT_RATIOS[op.ratio]) {
          store.project.aspectRatio = op.ratio;
          didApply = true;
        }
        if (VALID_FIT.has(op.fitMode)) {
          store.project.globalFitMode = op.fitMode;
          for (const c of clips) c.fitMode = op.fitMode;
          didApply = true;
        }
        break;
      }

      case 'cut_start': {
        const indices = resolveTargets(op.target ?? 0, clips.length);
        const sec = Math.max(0, Number(op.seconds) || 0);
        for (const i of indices) {
          const c = clips[i];
          const srcCut = sec * c.speed;
          c.trimStart = clamp(c.trimStart + srcCut, 0, c.trimEnd - 0.25);
          didApply = true;
        }
        break;
      }

      case 'cut_end': {
        const indices = resolveTargets(op.target ?? -1, clips.length);
        const sec = Math.max(0, Number(op.seconds) || 0);
        for (const i of indices) {
          const c = clips[i];
          const srcCut = sec * c.speed;
          c.trimEnd = clamp(c.trimEnd - srcCut, c.trimStart + 0.25, c.trimEnd);
          didApply = true;
        }
        break;
      }

      case 'trim_clip': {
        const indices = resolveTargets(op.target ?? 0, clips.length);
        for (const i of indices) {
          const c = clips[i];
          const media = store.getMediaById(c.mediaId);
          const maxDur = media?.duration || c.trimEnd;
          const s = op.start !== undefined ? clamp(Number(op.start), 0, maxDur - 0.25) : c.trimStart;
          const e = op.end !== undefined ? clamp(Number(op.end), s + 0.25, maxDur) : c.trimEnd;
          c.trimStart = s;
          c.trimEnd = e;
          didApply = true;
        }
        break;
      }

      case 'cut_range': {
        const totalDur = store.getVideoDuration();
        const from = clamp(Number(op.from) || 0, 0, totalDur);
        const to = clamp(Number(op.to) || 0, from, totalDur);
        if (to - from > 0.1) {
          const kept = [];
          if (from > 0.05) kept.push([0, from]);
          if (to < totalDur - 0.05) kept.push([to, totalDur]);
          if (kept.length > 0 && keepGlobalRanges(kept)) didApply = true;
          else if (cutGlobalTimeRange(from, to)) didApply = true;
        }
        break;
      }

      case 'keep_ranges': {
        if (Array.isArray(op.ranges) && keepGlobalRanges(op.ranges)) didApply = true;
        break;
      }

      case 'split_by_subtitles': {
        const n = splitByMinutesAndSubtitles(op.partSeconds || 60);
        if (n > 0) didApply = true;
        break;
      }

      case 'remove_silence_by_subs': {
        const subs = [...store.project.textClips].sort((a, b) => a.start - b.start);
        if (subs.length === 0) break;
        const pad = 0.14;
        const minGap = Math.max(0.25, Number(op.minGap) || 0.65);
        const totalDur = store.getVideoDuration();
        const kept = [];
        for (const s of subs) {
          const a = Math.max(0, s.start - pad);
          const b = Math.min(totalDur, s.start + s.duration + pad);
          if (kept.length > 0 && a - kept[kept.length - 1][1] < minGap) {
            kept[kept.length - 1][1] = Math.max(kept[kept.length - 1][1], b);
          } else {
            kept.push([a, b]);
          }
        }
        if (keepGlobalRanges(kept)) didApply = true;
        break;
      }

      case 'cut_by_sub_keyword': {
        const kw = String(op.keyword || '').trim().toLowerCase();
        if (!kw) break;
        const subs = [...store.project.textClips].sort((a, b) => a.start - b.start);
        const matches = subs.filter((s) => String(s.text || '').toLowerCase().includes(kw));
        if (matches.length === 0) break;
        const totalDur = store.getVideoDuration();
        if (op.mode === 'keep') {
          const ranges = matches.map((s) => [Math.max(0, s.start - 0.15), Math.min(totalDur, s.start + s.duration + 0.15)]);
          if (keepGlobalRanges(ranges)) didApply = true;
        } else {
          const cutRanges = matches.map((s) => [Math.max(0, s.start - 0.05), Math.min(totalDur, s.start + s.duration + 0.05)]).sort((a, b) => a[0] - b[0]);
          const kept = [];
          let cur = 0;
          for (const [cs, ce] of cutRanges) {
            if (cs > cur + 0.08) kept.push([cur, cs]);
            cur = Math.max(cur, ce);
          }
          if (cur < totalDur - 0.08) kept.push([cur, totalDur]);
          if (kept.length > 0 && keepGlobalRanges(kept)) didApply = true;
        }
        break;
      }

      case 'split_clip': {
        const atTime = Number(op.atTime ?? op.atTimelineTime ?? store.currentTime);
        if (splitVideoAtTime(atTime)) didApply = true;
        break;
      }

      case 'split_equal': {
        const idx = resolveTargets(op.target ?? 0, clips.length)[0];
        if (idx !== undefined && splitClipEqualParts(idx, op.parts || 3)) didApply = true;
        break;
      }

      case 'delete_clip': {
        const indices = resolveTargets(op.target, clips.length).sort((a, b) => b - a);
        for (const i of indices) {
          clips.splice(i, 1);
          didApply = true;
        }
        break;
      }

      case 'duplicate_clip': {
        const idx = resolveTargets(op.target ?? 0, clips.length)[0];
        if (idx !== undefined) {
          const copy = structuredClone(clips[idx]);
          copy.id = nextId('vclip');
          clips.splice(idx + 1, 0, copy);
          didApply = true;
        }
        break;
      }

      case 'reorder_clips': {
        if (Array.isArray(op.order) && op.order.length === clips.length) {
          const valid = op.order.every((idx) => Number.isInteger(idx) && idx >= 0 && idx < clips.length);
          if (valid) {
            store.project.videoClips = op.order.map((idx) => clips[idx]);
            didApply = true;
          }
        }
        break;
      }

      case 'set_speed': {
        const speed = clamp(Number(op.speed) || 1, 0.25, 4.0);
        for (const i of resolveTargets(op.target ?? 'all', clips.length)) {
          clips[i].speed = speed;
          didApply = true;
        }
        break;
      }

      case 'set_transform': {
        for (const i of resolveTargets(op.target ?? 'all', clips.length)) {
          const c = clips[i];
          if (op.scale !== undefined) c.scale = clamp(Number(op.scale), 0.5, 3.0);
          if (op.x !== undefined) c.x = clamp(Number(op.x), -500, 500);
          if (op.y !== undefined) c.y = clamp(Number(op.y), -500, 500);
          if (op.rotation !== undefined) c.rotation = clamp(Number(op.rotation), -180, 180);
          if (op.flipH !== undefined) c.flipH = Boolean(op.flipH);
          if (op.flipV !== undefined) c.flipV = Boolean(op.flipV);
          if (VALID_FIT.has(op.fitMode)) c.fitMode = op.fitMode;
          didApply = true;
        }
        break;
      }

      case 'set_effect': {
        const effect = VALID_EFFECTS.has(op.effect) ? op.effect : 'none';
        for (const i of resolveTargets(op.target ?? 'all', clips.length)) {
          clips[i].effect = effect;
          if (op.intensity !== undefined) {
            clips[i].effectIntensity = clamp(Number(op.intensity), 0.1, 1.0);
          }
          didApply = true;
        }
        break;
      }

      case 'set_transition': {
        const type = VALID_TRANSITIONS.has(op.type) ? op.type : 'none';
        const duration = clamp(Number(op.duration) || 0.6, 0.2, 2.0);
        const indices = resolveTargets(op.target ?? 'all', clips.length);
        for (const i of indices) {
          // If target is "all" and there are multiple clips, apply to cuts (index >= 1) unless type is fade
          if (op.target === 'all' && clips.length > 1 && i === 0 && type !== 'fade') continue;
          clips[i].transitionIn = { type, duration };
          didApply = true;
        }
        break;
      }

      case 'set_filter': {
        for (const i of resolveTargets(op.target ?? 'all', clips.length)) {
          const c = clips[i];
          if (VALID_FILTERS.has(op.filter)) c.filter = op.filter;
          if (op.brightness !== undefined) c.brightness = clamp(Number(op.brightness), 0.5, 1.6);
          if (op.contrast !== undefined) c.contrast = clamp(Number(op.contrast), 0.5, 1.8);
          if (op.saturation !== undefined) c.saturation = clamp(Number(op.saturation), 0, 2.0);
          didApply = true;
        }
        break;
      }

      case 'set_audio': {
        for (const i of resolveTargets(op.target ?? 'all', clips.length)) {
          const c = clips[i];
          if (op.volume !== undefined) c.volume = clamp(Number(op.volume), 0, 2.0);
          if (op.muted !== undefined) c.muted = Boolean(op.muted);
          didApply = true;
        }
        break;
      }

      case 'mute_ranges': {
        if (Array.isArray(op.ranges)) {
          const clean = op.ranges
            .filter((r) => Array.isArray(r) && r.length >= 2)
            .map(([s, e]) => [Math.max(0, Number(s) || 0), Math.max(0, Number(e) || 0)])
            .filter(([s, e]) => e > s);
          for (const i of resolveTargets(op.target ?? 'all', clips.length)) {
            clips[i].muteRanges = clean;
            didApply = true;
          }
        }
        break;
      }

      case 'set_template': {
        const tpl = store.project.template;
        if (op.enabled !== undefined) tpl.enabled = Boolean(op.enabled);
        if (op.titleTop !== undefined) tpl.titleTop = String(op.titleTop);
        if (op.titleBottom !== undefined) tpl.titleBottom = String(op.titleBottom);
        if (op.partText !== undefined) tpl.partText = String(op.partText);
        if (op.watermark !== undefined) tpl.watermark = String(op.watermark);
        if (op.accentColor) tpl.accentColor = String(op.accentColor);
        if (op.bgColor) tpl.bgColor = String(op.bgColor);
        if (op.titleScale !== undefined) tpl.titleScale = clamp(Number(op.titleScale) || 1, 0.65, 1.4);
        if (op.boxOffsetY !== undefined) tpl.boxOffsetY = clamp(Number(op.boxOffsetY) || 0, -50, 50);
        if (tpl.enabled) store.project.aspectRatio = '9:16';
        didApply = true;
        break;
      }

      case 'add_text': {
        const validStyles = ['viral_red', 'capcut_bold', 'capcut_yellow', 'capcut_box', 'capcut_karaoke', 'neon', 'subtitle', 'minimal'];
        const style = validStyles.includes(op.style) ? op.style : 'capcut_bold';
        const tc = createTextClip({
          text: op.text || 'HIGHLIGHT',
          start: op.start ?? 0,
          duration: op.duration ?? 3,
          position: ['top', 'center', 'bottom'].includes(op.position) ? op.position : 'center',
          style,
          animation: ['pop', 'fade', 'slide_up', 'none'].includes(op.animation) ? op.animation : 'pop',
          color: op.color || (style === 'capcut_yellow' ? '#ffe600' : '#ffffff'),
          isSubtitle: Boolean(op.isSubtitle)
        });
        store.project.textClips.push(tc);
        didApply = true;
        break;
      }

      case 'set_subtitles': {
        const validStyles = ['viral_red', 'capcut_bold', 'capcut_yellow', 'capcut_box', 'capcut_karaoke', 'neon', 'subtitle', 'minimal'];
        const style = validStyles.includes(op.style) ? op.style : 'viral_red';
        const position = ['top', 'center', 'bottom'].includes(op.position) ? op.position : 'bottom';
        const animation = ['pop', 'fade', 'slide_up', 'none'].includes(op.animation) ? op.animation : 'pop';
        const color = op.color || (style === 'capcut_yellow' ? '#ffe600' : '#ffffff');
        if (Array.isArray(op.items)) {
          store.project.textClips = store.project.textClips.filter((t) => !t.isSubtitle);
          for (const item of op.items) {
            const text = String(item?.text || '').trim();
            if (!text) continue;
            const start = Math.max(0, Number(item.start) || 0);
            const end = Math.max(start + 0.35, Number(item.end ?? start + (Number(item.duration) || 2)));
            store.project.textClips.push(
              createTextClip({ text, start, duration: end - start, position, style, animation, color, isSubtitle: true })
            );
          }
          store.project.textClips.sort((a, b) => a.start - b.start);
          didApply = true;
        }
        break;
      }

      case 'style_all_subtitles': {
        const validStyles = ['viral_red', 'capcut_bold', 'capcut_yellow', 'capcut_box', 'capcut_karaoke', 'neon', 'subtitle', 'minimal'];
        const subs = store.project.textClips.filter((t) => t.isSubtitle);
        const targets = subs.length ? subs : store.project.textClips;
        for (const tc of targets) {
          if (validStyles.includes(op.style)) tc.style = op.style;
          if (['top', 'center', 'bottom'].includes(op.position)) tc.position = op.position;
          if (['pop', 'fade', 'slide_up', 'none'].includes(op.animation)) tc.animation = op.animation;
          if (op.color) tc.color = op.color;
          else if (op.style === 'capcut_yellow') tc.color = '#ffe600';
          didApply = true;
        }
        break;
      }

      case 'clear_texts': {
        store.project.textClips = [];
        didApply = true;
        break;
      }

      case 'reset_edits': {
        for (const c of clips) {
          c.speed = 1;
          c.scale = 1;
          c.x = 0;
          c.y = 0;
          c.rotation = 0;
          c.flipH = false;
          c.flipV = false;
          c.effect = 'none';
          c.transitionIn = { type: 'none', duration: 0.6 };
          c.filter = 'none';
          c.brightness = 1;
          c.contrast = 1;
          c.saturation = 1;
        }
        didApply = true;
        break;
      }

      default:
        break;
    }

    if (didApply) {
      appliedCount += 1;
      labels.push(describeOp(op));
    }
  }

  store.ensureValidSelection();
  if (!store.selected && store.project.videoClips[0]) {
    store.selected = { track: 'video', id: store.project.videoClips[0].id };
  }
  store.currentTime = Math.min(store.currentTime, store.getTotalDuration());
  store.emit('ai-edit');
  return { appliedCount, labels };
}
