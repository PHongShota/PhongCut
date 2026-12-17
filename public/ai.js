import {
  store,
  ASPECT_RATIOS,
  MOTION_EFFECTS,
  COLOR_FILTERS,
  TRANSITIONS,
  clamp,
  nextId,
  createVideoClipFromMedia,
  createTextClip
} from './state.js';
import { splitVideoAtTime, splitClipEqualParts, cutGlobalTimeRange } from './timeline.js';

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

// Split timeline into ~partSeconds chunks snapped cleanly to subtitle sentence boundaries!
function splitByMinutesAndSubtitles(partSeconds = 60) {
  const totalDur = store.getVideoDuration();
  const step = Math.max(10, Number(partSeconds) || 60);
  if (totalDur <= step + 3) return 0;

  const subs = [...store.project.textClips].sort((a, b) => a.start - b.start);
  const splitTimes = [];
  let cursor = 0;

  while (cursor + step < totalDur - 4) {
    const target = cursor + step;
    let bestSplit = target;

    if (subs.length > 0) {
      // Search window [target - 10s, target + 10s] for the cleanest sentence end or pause between subtitles
      const winMin = Math.max(cursor + 8, target - 10);
      const winMax = Math.min(totalDur - 3, target + 10);
      let bestScore = -Infinity;

      for (let i = 0; i < subs.length; i++) {
        const subEnd = subs[i].start + subs[i].duration;
        if (subEnd < winMin || subEnd > winMax) continue;
        const nextStart = i < subs.length - 1 ? subs[i + 1].start : totalDur;
        const gap = Math.max(0, nextStart - subEnd);
        const endsSentence = /[.!?。！？]$/.test(String(subs[i].text || '').trim());
        const distPenalty = Math.abs(subEnd - target) * 0.15;
        const score = (endsSentence ? 5 : 0) + Math.min(3, gap * 2) - distPenalty;
        if (score > bestScore) {
          bestScore = score;
          bestSplit = Number(Math.min(nextStart, subEnd + Math.min(0.15, gap / 2)).toFixed(2));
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

// Parse time token like "1:30", "01:20", "2 phút 15", "1p30", "45s", "2 phút" into seconds
function parseTimeToken(str) {
  const s = String(str || '').trim().toLowerCase();
  let m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (m) {
    return m[3] !== undefined
      ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
      : Number(m[1]) * 60 + Number(m[2]);
  }
  m = s.match(/^(\d+(?:\.\d+)?)\s*(?:phút|phut|p|min|m)\s*(\d+(?:\.\d+)?)?\s*(?:giây|giay|s)?$/);
  if (m) {
    return Number(m[1]) * 60 + (m[2] ? Number(m[2]) : 0);
  }
  m = s.match(/^(\d+(?:\.\d+)?)\s*(?:giây|giay|sec|s)$/);
  if (m) return Number(m[1]);
  return null;
}

// Offline instant smart parser for minute-based & subtitle-based auto-cut commands (NO API key required!)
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

  // 3. Split video into Parts by minutes/seconds aligned to subtitle sentence ends ("cắt thành các part 1 phút theo sub")
  if (/(part|phần|phan|chia|tách|tach)/i.test(low) && /(phút|phut|giây|giay|s\b|p\b|sub|phụ đề|phu de)/i.test(low)) {
    const durMatch = low.match(/(\d+(?:\.\d+)?)\s*(phút|phut|p|giây|giay|sec|s)\b/);
    if (durMatch) {
      const val = Number(durMatch[1]);
      const unit = durMatch[2];
      const partSec = unit.startsWith('p') ? val * 60 : val;
      if (partSec >= 10) {
        return {
          localSmart: true,
          summary: `Đã tự động chia video thành các Part ~${Math.round(partSec)}s khớp đúng cuối câu phụ đề (không cắt ngang chữ).`,
          operations: [{ op: 'split_by_subtitles', partSeconds: partSec }]
        };
      }
    }
  }

  // 4. Keep or Cut exact minute/MM:SS range ("giữ lại từ 00:30 đến 01:30", "cắt bỏ từ phút 1 đến phút 2")
  const timeTokenRe = /(\d{1,2}:\d{2}(?::\d{2})?|\d+(?:\.\d+)?\s*(?:phút|phut|p|min|m)\s*(?:\d+(?:\.\d+)?\s*(?:giây|giay|s)?)?|\d+(?:\.\d+)?\s*(?:giây|giay|sec|s))/gi;
  const rangeMatch = low.match(new RegExp(`(?:từ|tu|from)?\\s*(?:phút|phut)?\\s*${timeTokenRe.source}\\s*(?:đến|den|tới|toi|-|–|→|to)\\s*(?:phút|phut)?\\s*${timeTokenRe.source}`, 'i'));
  if (rangeMatch) {
    const t1 = parseTimeToken(rangeMatch[1]);
    const t2 = parseTimeToken(rangeMatch[2]);
    if (t1 !== null && t2 !== null && t2 > t1 + 0.2) {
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
          ? `Đã giữ lại đoạn ${t1.toFixed(1)}s → ${t2.toFixed(1)}s và căn lại toàn bộ phụ đề.`
          : `Đã cắt bỏ đoạn ${t1.toFixed(1)}s → ${t2.toFixed(1)}s và tự động dịch khớp phụ đề.`,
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
