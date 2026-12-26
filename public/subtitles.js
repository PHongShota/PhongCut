import { store, createTextClip } from './state.js';

// Encode Float32 mono PCM samples into a compact 16-bit WAV Uint8Array
function encodeWavMono16(samples, sampleRate) {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

function uint8ToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

const mediaDecodedAudioCache = new Map(); // mediaId -> AudioBuffer (only for small files <= 180MB)
let mediabunnySubPromise = null;
function loadMediabunnyForSubs() {
  if (!mediabunnySubPromise) {
    mediabunnySubPromise = import('./vendor/mediabunny.min.mjs');
  }
  return mediabunnySubPromise;
}

// Range-only WebCodecs audio slice decoder via Mediabunny (handles 300MB–4GB MP4s with minimal RAM!)
async function decodeAudioSliceWithMediabunny(media, srcStart, srcEnd) {
  if (!media || srcEnd <= srcStart + 0.01) return null;
  let input = null;
  try {
    const mb = await loadMediabunnyForSubs();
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
    let outCh = 1;
    let totalFrames = 0;
    let copiedAny = false;

    const queryStart = Math.max(0, srcStart - 0.15);
    const queryEnd = srcEnd + 0.15;
    for await (const wrapped of sink.buffers(queryStart, queryEnd)) {
      const chunk = wrapped?.buffer;
      if (!chunk || chunk.length === 0) continue;
      if (!outBuf) {
        outSr = chunk.sampleRate || 48000;
        outCh = Math.min(2, Math.max(1, chunk.numberOfChannels || 1));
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

async function ensureMediaUploadedForFfmpegAudio(media) {
  if (!media) return false;
  try {
    const chk = await fetch('/api/media/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds: [media.id] })
    });
    const chkData = await chk.json().catch(() => ({}));
    if (chk.ok && Array.isArray(chkData.present) && chkData.present.includes(media.id)) {
      return true;
    }
    const blob = media.blob || await (await fetch(media.url)).blob();
    const up = await fetch('/api/media/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-media-id': media.id,
        'x-media-name': encodeURIComponent(media.name || 'media.mp4'),
        'x-media-kind': media.kind || 'video'
      },
      body: blob
    });
    const upData = await up.json().catch(() => ({}));
    return Boolean(up.ok && upData.ok && upData.hasAudio !== false);
  } catch {
    return false;
  }
}

async function decodeAudioSliceWithServerFfmpeg(media, srcStart, srcDur, offlineCtx, targetRate = 16000) {
  if (!media || !store.serverCapabilities?.ffmpeg) return null;
  try {
    const ready = await ensureMediaUploadedForFfmpegAudio(media);
    if (!ready) return null;
    const res = await fetch('/api/audio/extract-wav', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaId: media.id,
        startSec: Math.max(0, srcStart),
        durationSec: Math.max(0.1, srcDur),
        sampleRate: targetRate
      })
    });
    if (!res.ok) return null;
    const wavBuf = await res.arrayBuffer();
    if (!wavBuf || wavBuf.byteLength <= 44) return null;
    return await offlineCtx.decodeAudioData(wavBuf);
  } catch {
    return null;
  }
}

// Extracts a timeline window [startSec, endSec] into speech-grade 16kHz mono Float32 PCM.
// Uses range-only Mediabunny decoding + FFmpeg fallback so 300MB–4GB videos NEVER fail or OOM!
async function renderTimelineMonoAudioRange(startSec = 0, endSec = null, { requireAudio = false } = {}) {
  const totalDuration = store.getTotalDuration();
  if (totalDuration <= 0.1) {
    throw new Error('Timeline đang trống, hãy thêm video hoặc audio trước.');
  }

  const targetRate = 16000;
  const winStart = Math.max(0, Math.min(startSec, totalDuration));
  const winEnd = Math.max(winStart + 0.05, Math.min(endSec ?? totalDuration, totalDuration));
  const winDur = winEnd - winStart;
  const offlineCtx = new OfflineAudioContext(1, Math.max(1, Math.ceil(winDur * targetRate)), targetRate);

  async function decodeFullMediaSmall(media) {
    if (!media) return null;
    if (mediaDecodedAudioCache.has(media.id)) return mediaDecodedAudioCache.get(media.id);
    // Avoid WebAudio OOM on >180MB files (those are decoded via Mediabunny or server FFmpeg)
    if (media.blob && media.blob.size > 180 * 1024 * 1024) return null;
    try {
      const arrayBuf = media.blob ? await media.blob.arrayBuffer() : await (await fetch(media.url)).arrayBuffer();
      const audioBuf = await offlineCtx.decodeAudioData(arrayBuf);
      mediaDecodedAudioCache.set(media.id, audioBuf);
      return audioBuf;
    } catch {
      return null;
    }
  }

  const computedVideos = store.getComputedVideoClips();
  const hasVideoAudio = computedVideos.some(({ clip }) => !clip.muted && (clip.volume ?? 1) > 0.01);

  let videoScheduled = 0;
  for (const { clip, start, duration } of computedVideos) {
    if (clip.muted || (clip.volume ?? 1) <= 0.01) continue;
    const clipEnd = start + duration;
    if (clipEnd <= winStart || start >= winEnd) continue;
    const media = store.getMediaById(clip.mediaId);
    if (!media || media.kind !== 'video') continue;

    const speed = Math.max(0.25, Math.min(4, clip.speed || 1));
    const overlapStart = Math.max(start, winStart);
    const overlapEnd = Math.min(clipEnd, winEnd);
    if (overlapEnd <= overlapStart) continue;

    const when = Math.max(0, overlapStart - winStart);
    const elapsedInClip = overlapStart - start;
    const trimStart = Math.max(0, Number(clip.trimStart) || 0);
    const outDur = Math.max(0.02, Math.min(overlapEnd - overlapStart, winDur - when));
    const rawSrcOffset = Math.max(0, trimStart + elapsedInClip * speed);
    const rawSrcDur = Math.max(0.02, outDur * speed);
    const rawSrcEnd = rawSrcOffset + rawSrcDur;

    // Tier 1: Mediabunny range-only slice (zero RAM bloat, works on 300MB–4GB MP4s!)
    let buf = await decodeAudioSliceWithMediabunny(media, rawSrcOffset, rawSrcEnd);
    let isSliced = Boolean(buf);

    // Tier 2: WebAudio full decode for smaller files
    if (!buf) {
      buf = await decodeFullMediaSmall(media);
      isSliced = false;
    }

    // Tier 3: Local FFmpeg server-side slice extraction (bulletproof for any codec/size!)
    if (!buf) {
      buf = await decodeAudioSliceWithServerFfmpeg(media, rawSrcOffset, rawSrcDur, offlineCtx, targetRate);
      isSliced = Boolean(buf);
    }

    if (!buf) continue;

    const srcOffset = isSliced ? 0 : Math.max(0, Math.min(rawSrcOffset, buf.duration - 0.02));
    const srcDur = isSliced
      ? Math.min(buf.duration, rawSrcDur)
      : Math.min(rawSrcDur, Math.max(0, buf.duration - srcOffset));
    if (srcDur <= 0.001) continue;

    const src = offlineCtx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = speed;
    const gain = offlineCtx.createGain();
    gain.gain.value = Math.min(2, clip.volume ?? 1);
    src.connect(gain).connect(offlineCtx.destination);
    if (isSliced) {
      src.start(when, 0);
    } else {
      src.start(when, srcOffset, srcDur);
    }
    videoScheduled += 1;
  }

  let audioScheduled = 0;
  for (const aClip of store.project.audioClips) {
    if (aClip.muted || (aClip.volume ?? 0.8) <= 0.01) continue;
    // Skip background music when video clips already carry spoken dialogue so BGM doesn't ruin speech sync!
    if (aClip.isBgm && hasVideoAudio) continue;
    const clipStart = aClip.start;
    const clipEnd = aClip.start + aClip.duration;
    if (clipEnd <= winStart || clipStart >= winEnd) continue;
    const media = store.getMediaById(aClip.mediaId);
    if (!media) continue;

    const overlapStart = Math.max(clipStart, winStart);
    const overlapEnd = Math.min(clipEnd, winEnd);
    if (overlapEnd <= overlapStart) continue;

    const when = Math.max(0, overlapStart - winStart);
    const elapsedInClip = overlapStart - clipStart;
    const trimStart = Math.max(0, Number(aClip.trimStart) || 0);
    const rawSrcOffset = Math.max(0, trimStart + elapsedInClip);
    const rawPlayDur = Math.max(0.02, Math.min(overlapEnd - overlapStart, winDur - when));

    let buf = await decodeFullMediaSmall(media);
    let isSliced = false;
    if (!buf) {
      buf = await decodeAudioSliceWithMediabunny(media, rawSrcOffset, rawSrcOffset + rawPlayDur);
      isSliced = Boolean(buf);
    }
    if (!buf) {
      buf = await decodeAudioSliceWithServerFfmpeg(media, rawSrcOffset, rawPlayDur, offlineCtx, targetRate);
      isSliced = Boolean(buf);
    }
    if (!buf) continue;

    const srcOffset = isSliced ? 0 : Math.max(0, Math.min(rawSrcOffset, buf.duration - 0.02));
    const playDur = isSliced
      ? Math.min(buf.duration, rawPlayDur)
      : Math.max(0.02, Math.min(rawPlayDur, buf.duration - srcOffset));

    const src = offlineCtx.createBufferSource();
    src.buffer = buf;
    const gain = offlineCtx.createGain();
    gain.gain.value = Math.min(2, aClip.volume ?? 0.8);
    src.connect(gain).connect(offlineCtx.destination);
    if (isSliced) {
      src.start(when, 0);
    } else {
      src.start(when, srcOffset, playDur);
    }
    audioScheduled += 1;
  }

  if (videoScheduled + audioScheduled === 0) {
    if (requireAudio) {
      throw new Error('Không tìm thấy âm thanh trong video (video có thể không có tiếng hoặc đang bị tắt tiếng).');
    }
    return { samples: new Float32Array(0), sampleRate: targetRate, durationSec: 0, scheduled: 0 };
  }

  const rendered = await offlineCtx.startRendering();
  return {
    samples: rendered.getChannelData(0),
    sampleRate: targetRate,
    durationSec: winDur,
    scheduled: videoScheduled + audioScheduled
  };
}

async function renderTimelineMonoAudio() {
  const totalDuration = store.getTotalDuration();
  if (totalDuration <= 0.1) {
    throw new Error('Timeline đang trống, hãy thêm video hoặc audio trước.');
  }
  const maxDuration = Math.min(totalDuration, 900);
  return renderTimelineMonoAudioRange(0, maxDuration, { requireAudio: true });
}

// Compute 20ms RMS energy envelope for voice-activity detection & silence boundary splitting
function computeRmsEnvelope(samples, sampleRate, frameSec = 0.02) {
  const frameLen = Math.max(1, Math.floor(sampleRate * frameSec));
  const numFrames = Math.ceil(samples.length / frameLen);
  const rms = new Float32Array(numFrames);
  let peak = 0;
  for (let i = 0; i < numFrames; i++) {
    const s0 = i * frameLen;
    const s1 = Math.min(samples.length, s0 + frameLen);
    let sumSq = 0;
    for (let j = s0; j < s1; j++) {
      const v = samples[j];
      sumSq += v * v;
    }
    const val = Math.sqrt(sumSq / Math.max(1, s1 - s0));
    rms[i] = val;
    if (val > peak) peak = val;
  }
  return { rms, peak, frameSec };
}

// Split long audio into short chunks (~10s for Cloud AI) at actual silence valleys to minimize timestamp drift
function computeSilenceAwareChunks(samples, sampleRate, durationSec, targetChunkSec = 10) {
  const safeTarget = Math.max(6, Number(targetChunkSec) || 10);
  const tailGrace = Math.min(3.5, safeTarget * 0.3);
  if (durationSec <= safeTarget + tailGrace) {
    return [{ startSec: 0, endSec: durationSec }];
  }
  const { rms, frameSec } = computeRmsEnvelope(samples, sampleRate, 0.02);
  const chunks = [];
  let cursor = 0;

  while (cursor < durationSec - 0.25) {
    const remaining = durationSec - cursor;
    if (remaining <= safeTarget + tailGrace) {
      chunks.push({ startSec: cursor, endSec: durationSec });
      break;
    }

    // Search for the quietest 60ms valley around [cursor + 0.72*target, cursor + 1.25*target]
    const spread = Math.min(3.0, safeTarget * 0.25);
    const searchStart = Math.max(cursor + safeTarget * 0.65, cursor + safeTarget - spread);
    const searchEnd = Math.min(durationSec - 0.8, cursor + safeTarget + spread);
    const fStart = Math.floor(searchStart / frameSec);
    const fEnd = Math.min(rms.length - 2, Math.ceil(searchEnd / frameSec));

    let bestFrame = Math.floor((cursor + safeTarget) / frameSec);
    let bestEnergy = Infinity;
    for (let f = fStart; f <= fEnd; f++) {
      const avg3 = (rms[Math.max(0, f - 1)] + rms[f] + rms[Math.min(rms.length - 1, f + 1)]) / 3;
      if (avg3 < bestEnergy) {
        bestEnergy = avg3;
        bestFrame = f;
      }
    }

    const splitSec = Math.min(durationSec, Math.max(cursor + 4, Number((bestFrame * frameSec).toFixed(2))));
    chunks.push({ startSec: cursor, endSec: splitSec });
    cursor = splitSec;
  }

  return chunks;
}

// Calibrate Cloud AI subtitle timestamps safely without letting BGM/SFX shift subtitles early!
function calibrateChunkSubtitles(items, slice, sampleRate, segDur, exactTimestamps = false) {
  if (!items || items.length === 0) return [];

  const cleaned = items
    .map((it) => {
      const text = String(it.text || '').trim();
      if (!text) return null;
      const rawStart = Math.max(0, Number(it.start) || 0);
      const rawEnd = Math.max(rawStart + 0.2, Number(it.end ?? rawStart + 1.5));
      return {
        text,
        start: rawStart,
        end: rawEnd,
        words: Array.isArray(it.words) ? it.words : null
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.start - b.start);

  if (cleaned.length === 0) return [];

  // OpenAI Whisper word-level timestamps are already forced-aligned; clamp cleanly into [0, segDur]
  if (exactTimestamps) {
    return cleaned.map((it) => ({
      ...it,
      start: Math.max(0, Math.min(segDur - 0.1, Number((it.start - 0.02).toFixed(3)))),
      end: Math.min(segDur, Number(it.end.toFixed(3)))
    }));
  }

  // Analyze actual speech envelope with adaptive background/BGM noise floor (20th percentile)
  // so constant BGM or intro SFX at t=0 NEVER tricks VAD into shifting the entire chunk early!
  const { rms, peak, frameSec } = computeRmsEnvelope(slice, sampleRate, 0.02);
  let bgFloor = 0;
  if (rms.length >= 10) {
    const sortedRms = Float32Array.from(rms).sort();
    bgFloor = sortedRms[Math.floor(sortedRms.length * 0.2)];
  }
  const hasClearSilence = peak > 0.015 && bgFloor < Math.max(0.012, peak * 0.09);

  let firstSpeech = 0;
  let lastSpeech = segDur;
  let foundSpeech = false;

  if (hasClearSilence) {
    const threshold = Math.max(0.014, bgFloor * 2.4, peak * 0.16);
    for (let i = 0; i < rms.length; i++) {
      if (rms[i] >= threshold) {
        firstSpeech = Math.max(0, i * frameSec - 0.03);
        foundSpeech = true;
        break;
      }
    }
    for (let i = rms.length - 1; i >= 0; i--) {
      if (rms[i] >= threshold) {
        lastSpeech = Math.min(segDur, (i + 1) * frameSec + 0.05);
        break;
      }
    }
  }

  const predFirst = cleaned[0].start;
  const predLast = cleaned[cleaned.length - 1].end;
  const predSpan = predLast - predFirst;
  const actualSpan = lastSpeech - firstSpeech;

  let scale = 1;
  let shift = 0;

  if (predLast > segDur + 0.15 && predLast > 0.5) {
    // Gemini returned timestamps running past the chunk duration -> proportionally fit back inside [0, segDur]
    scale = Math.max(0.75, Math.min(1.0, segDur / predLast));
  } else if (foundSpeech && hasClearSilence && actualSpan > 1.2 && predSpan > 1.2) {
    // Only apply onset/span calibration when there is genuine silence (no continuous BGM masking speech start)
    const rawScale = actualSpan / predSpan;
    const startsLate = predFirst - firstSpeech > 0.25 && firstSpeech > 0.12;
    const endsLate = predLast - lastSpeech > 0.28;
    if (startsLate || endsLate || rawScale < 0.90 || rawScale > 1.10) {
      scale = Math.max(0.88, Math.min(1.08, rawScale));
      shift = firstSpeech - predFirst * scale;
      shift = Math.max(-0.45, Math.min(0.35, shift));
    }
  }

  // Subtle -0.03s visual lead-in so sub locks onto voice without appearing prematurely
  const LEAD_IN = 0.03;
  return cleaned.map((it, idx) => {
    let s = it.start * scale + shift - LEAD_IN;
    let e = it.end * scale + shift - LEAD_IN * 0.5;
    s = Math.max(0, Math.min(segDur - 0.15, s));
    e = Math.max(s + 0.22, Math.min(segDur, e));
    // Prevent overlapping with next caption start
    if (idx < cleaned.length - 1) {
      const nextS = Math.max(0, cleaned[idx + 1].start * scale + shift - LEAD_IN);
      if (e > nextS && nextS > s + 0.18) e = nextS;
    }
    return {
      text: it.text,
      start: Number(s.toFixed(3)),
      end: Number(e.toFixed(3)),
      words: null
    };
  });
}

function getSubtitleChunkSpec(chunkMode = 'multi') {
  if (chunkMode === '1word' || chunkMode === 'single') {
    return { mode: '1word', maxWords: 1, maxChars: 18, minDur: 0.06, bridgeGap: 0.16 };
  }
  if (chunkMode === 'short' || chunkMode === '2-3') {
    return { mode: 'short', maxWords: 3, maxChars: 22, minDur: 0.14, bridgeGap: 0.12 };
  }
  return { mode: 'multi', maxWords: 6, maxChars: 36, minDur: 0.25, bridgeGap: 0 };
}

// Strip all special characters/punctuation from subtitles, keeping only letters, numbers, spaces (and censor masks like f***)
export function cleanSubtitlePlainText(raw) {
  return String(raw || '')
    .replace(/(?<=[\p{L}\p{N}])['’](?=[\p{L}\p{N}])/gu, '')
    .replace(/[^\p{L}\p{N}\s*]+/gu, ' ')
    .replace(/(?<![\p{L}\p{N}\*])\*+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Keep every caption concise (1-word viral punch, 2-3 word hook, or 6-word storytelling) with ZERO overlap!
function splitLongSubtitleItems(items, maxWords = 6, maxChars = 38) {
  const isSingleWord = maxWords <= 1;
  const minDur = isSingleWord ? 0.06 : (maxWords <= 3 ? 0.14 : 0.25);
  const result = [];

  for (const rawItem of items) {
    let item = rawItem;
    if (Array.isArray(rawItem.words) && rawItem.words.length > 0) {
      const cleanedWords = [];
      for (const wObj of rawItem.words) {
        const cleanedTok = cleanSubtitlePlainText(wObj.word ?? wObj.text ?? '');
        if (!cleanedTok) continue;
        const parts = cleanedTok.split(' ').filter(Boolean);
        const ws = Number(wObj.start) || Number(rawItem.start) || 0;
        const we = Math.max(ws + 0.04, Number(wObj.end) || (ws + 0.15));
        const step = (we - ws) / parts.length;
        for (let pi = 0; pi < parts.length; pi++) {
          cleanedWords.push({
            word: parts[pi],
            start: Number((ws + pi * step).toFixed(3)),
            end: Number((ws + (pi + 1) * step).toFixed(3))
          });
        }
      }
      if (cleanedWords.length === 0) continue;
      item = {
        ...rawItem,
        text: cleanedWords.map((w) => w.word).join(' '),
        words: cleanedWords
      };
    } else {
      const cleanedText = cleanSubtitlePlainText(rawItem.text);
      if (!cleanedText) continue;
      item = { ...rawItem, text: cleanedText };
    }

    const text = String(item.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const words = text.split(' ').filter(Boolean);
    if (!isSingleWord && words.length <= maxWords && text.length <= maxChars) {
      result.push(item);
      continue;
    }
    if (isSingleWord && words.length === 1) {
      const s = Number(item.start) || 0;
      const e = Math.max(s + minDur, Number(item.end) || s + 0.3);
      result.push({
        text: words[0],
        start: Number(s.toFixed(3)),
        end: Number(e.toFixed(3)),
        words: Array.isArray(item.words) && item.words.length === 1
          ? item.words
          : [{ word: words[0], start: Number(s.toFixed(3)), end: Number(e.toFixed(3)) }]
      });
      continue;
    }

    // Split into balanced chunks (or 1 word per cue in 1word mode!)
    const chunks = [];
    let cur = [];
    let curLen = 0;
    for (const w of words) {
      if (cur.length > 0 && (cur.length >= maxWords || (!isSingleWord && curLen + w.length + 1 > maxChars))) {
        chunks.push(cur);
        cur = [];
        curLen = 0;
      }
      cur.push(w);
      curLen += w.length + 1;
    }
    if (cur.length > 0) chunks.push(cur);

    // Distribute duration proportionally by character count (or exact Whisper word timestamps if available!)
    const totalChars = Math.max(1, chunks.reduce((acc, c) => acc + c.join(' ').length, 0));
    const itemStart = Number(item.start) || 0;
    const itemEnd = Math.max(itemStart + minDur * chunks.length, Number(item.end) || itemStart + 1.5);
    const span = Math.max(minDur, itemEnd - itemStart);
    let tCursor = itemStart;
    let wordOffset = 0;

    for (let i = 0; i < chunks.length; i++) {
      const cWords = chunks[i];
      const cText = cWords.join(' ');
      let cStart = tCursor;
      let cEnd;
      let subWords = null;

      if (Array.isArray(item.words) && item.words.length === words.length) {
        subWords = item.words.slice(wordOffset, wordOffset + cWords.length);
        cStart = Number(subWords[0].start) || cStart;
        const rawEnd = Number(subWords[subWords.length - 1].end) || (cStart + minDur);
        cEnd = Math.max(cStart + minDur, rawEnd);
        if (i < chunks.length - 1) {
          const nextWordStart = Number(item.words[wordOffset + cWords.length]?.start);
          if (Number.isFinite(nextWordStart) && nextWordStart > cStart + 0.04) {
            // Never overlap next word, and gently bridge tiny gaps (<0.16s) in 1-word mode to prevent flicker!
            if (cEnd > nextWordStart) cEnd = nextWordStart;
            else if (isSingleWord && nextWordStart - cEnd <= 0.16) cEnd = nextWordStart;
          }
        }
      } else {
        const weight = cText.length / totalChars;
        const segDur = i === chunks.length - 1 ? Math.max(minDur, itemEnd - cStart) : Math.max(minDur, span * weight);
        cEnd = Math.min(itemEnd, cStart + segDur);
        if (isSingleWord) {
          subWords = [{ word: cText, start: Number(cStart.toFixed(3)), end: Number(cEnd.toFixed(3)) }];
        }
      }

      result.push({
        text: cText,
        start: Number(cStart.toFixed(3)),
        end: Number(Math.max(cStart + minDur, cEnd).toFixed(3)),
        words: subWords
      });
      tCursor = cEnd;
      wordOffset += cWords.length;
    }
  }

  // Final non-overlap pass for snappy 1-word / short cues
  if (isSingleWord || maxWords <= 3) {
    result.sort((a, b) => a.start - b.start);
    for (let i = 0; i < result.length - 1; i++) {
      const cur = result[i];
      const nxt = result[i + 1];
      if (cur.end > nxt.start) {
        cur.end = Number(Math.max(cur.start + 0.05, nxt.start).toFixed(3));
      } else if (isSingleWord && nxt.start - cur.end <= 0.16) {
        cur.end = Number(nxt.start.toFixed(3));
      }
    }
  }
  return result;
}

// Instantly re-chunk ALL existing timeline subtitles between:
//   '1word' (Sub 1 chữ Viral Punch), 'short' (2–3 chữ nhanh), and 'multi' (5–6 chữ kể chuyện/explain)
// without re-running Whisper! Preserves style, position, scale, and word_timestamps.
export function rechunkExistingSubtitles(chunkMode = '1word') {
  const subs = store.project.textClips
    .filter((t) => t.isSubtitle)
    .sort((a, b) => a.start - b.start);
  if (subs.length === 0) return { count: 0, mode: chunkMode };

  const spec = getSubtitleChunkSpec(chunkMode);
  const templateSub = subs[0];
  const flatWords = [];

  for (const tc of subs) {
    const clean = cleanSubtitlePlainText(tc.text);
    if (!clean) continue;
    const tokens = clean.split(' ').filter(Boolean);
    const tcStart = Number(tc.start) || 0;
    const tcEnd = tcStart + Math.max(0.06, Number(tc.duration) || 0.4);

    if (Array.isArray(tc.words) && tc.words.length === tokens.length) {
      for (let i = 0; i < tokens.length; i++) {
        const ws = Math.max(0, Number(tc.words[i].start) ?? tcStart);
        const we = Math.max(ws + 0.05, Number(tc.words[i].end) ?? (ws + 0.15));
        flatWords.push({ word: tokens[i], start: ws, end: we });
      }
    } else {
      const totalChars = Math.max(1, tokens.reduce((a, w) => a + w.length, 0));
      let curT = tcStart;
      for (let i = 0; i < tokens.length; i++) {
        const frac = tokens[i].length / totalChars;
        const wEnd = i === tokens.length - 1 ? tcEnd : Math.min(tcEnd, curT + Math.max(0.05, (tcEnd - tcStart) * frac));
        flatWords.push({ word: tokens[i], start: Number(curT.toFixed(3)), end: Number(Math.max(curT + 0.05, wEnd).toFixed(3)) });
        curT = wEnd;
      }
    }
  }

  if (flatWords.length === 0) return { count: 0, mode: chunkMode };
  flatWords.sort((a, b) => a.start - b.start);

  const grouped = [];
  if (spec.mode === '1word') {
    for (let i = 0; i < flatWords.length; i++) {
      const w = flatWords[i];
      let end = Math.max(w.start + 0.06, w.end);
      if (i < flatWords.length - 1) {
        const nextS = flatWords[i + 1].start;
        if (end > nextS) end = Math.max(w.start + 0.05, nextS);
        else if (nextS - end <= spec.bridgeGap) end = nextS;
      }
      grouped.push({
        text: w.word,
        start: Number(w.start.toFixed(3)),
        end: Number(end.toFixed(3)),
        words: [{ word: w.word, start: Number(w.start.toFixed(3)), end: Number(end.toFixed(3)) }]
      });
    }
  } else {
    const pauseLimit = spec.mode === 'short' ? 0.42 : 0.55;
    let buf = [];
    let bufChars = 0;
    const flush = () => {
      if (buf.length === 0) return;
      const s = buf[0].start;
      const e = Math.max(s + spec.minDur, buf[buf.length - 1].end);
      grouped.push({
        text: buf.map((x) => x.word).join(' '),
        start: Number(s.toFixed(3)),
        end: Number(e.toFixed(3)),
        words: buf.map((x) => ({ word: x.word, start: Number(x.start.toFixed(3)), end: Number(x.end.toFixed(3)) }))
      });
      buf = [];
      bufChars = 0;
    };

    for (let i = 0; i < flatWords.length; i++) {
      const w = flatWords[i];
      const prev = buf[buf.length - 1];
      const gap = prev ? w.start - prev.end : 0;
      const prevEndsSent = prev && /[.!?。！？]$/.test(prev.word);
      if (
        buf.length > 0 &&
        (buf.length >= spec.maxWords || bufChars + w.word.length + 1 > spec.maxChars || gap > pauseLimit || prevEndsSent)
      ) {
        flush();
      }
      buf.push(w);
      bufChars += w.word.length + 1;
    }
    flush();

    for (let i = 0; i < grouped.length - 1; i++) {
      if (grouped[i].end > grouped[i + 1].start) {
        grouped[i].end = Number(Math.max(grouped[i].start + 0.08, grouped[i + 1].start).toFixed(3));
      }
    }
  }

  store.pushUndo();
  const nonSubs = store.project.textClips.filter((t) => !t.isSubtitle);
  const newSubClips = grouped.map((g) => createTextClip({
    text: g.text,
    start: g.start,
    duration: Number(Math.max(0.06, g.end - g.start).toFixed(3)),
    position: templateSub.position || 'bottom',
    posX: templateSub.posX ?? null,
    posY: templateSub.posY ?? null,
    fontScale: templateSub.fontScale ?? 1,
    style: templateSub.style || 'viral_red',
    animation: 'pop',
    color: templateSub.color || '#ffffff',
    isSubtitle: true,
    words: g.words
  }));
  store.project.textClips = [...nonSubs, ...newSubClips].sort((a, b) => a.start - b.start);
  store.emit('subtitles');
  return { count: newSubClips.length, mode: spec.mode };
}

export async function autoGenerateSubtitles({
  engine = 'faster_whisper',
  model = 'small.en',
  language = 'en',
  style = 'viral_red',
  position = 'bottom',
  chunkMode = 'multi',
  onProgress
} = {}) {
  const chunkSpec = getSubtitleChunkSpec(chunkMode);
  // Primary mode: local faster-whisper (CTranslate2 Batched, CPU int8, word_timestamps=True) with LIVE progress!
  // The timeline audio is rendered + transcribed in short chunks (~90s) so long videos stay well inside
  // low-RAM cloud hosts (Render Free 512MB) and are no longer cut off at 15 minutes.
  if (engine === 'faster_whisper') {
    const totalDuration = store.getTotalDuration();
    if (totalDuration <= 0.1) {
      throw new Error('Timeline đang trống, hãy thêm video hoặc audio trước.');
    }

    const effectiveModel = language === 'vi' && model.endsWith('.en') ? model.slice(0, -3) : model;
    const CHUNK_SEC = 90;
    const PAD_SEC = 1.0;
    const cores = [];
    for (let s = 0; s < totalDuration - 0.05; s += CHUNK_SEC) {
      cores.push({ start: s, end: Math.min(totalDuration, s + CHUNK_SEC) });
    }
    if (cores.length === 0) cores.push({ start: 0, end: totalDuration });

    if (onProgress) onProgress(`Đang tách âm thanh 16kHz từ video (${cores.length} đoạn)...`);

    store.pushUndo();
    store.project.textClips = store.project.textClips.filter((t) => !t.isSubtitle);
    store.emit('subtitles');

    const color = style === 'capcut_yellow' ? '#ffe600' : '#ffffff';
    let totalAdded = 0;
    let anyAudioFound = false;

    const pushBatch = (items) => {
      const fitted = splitLongSubtitleItems(items || [], chunkSpec.maxWords, chunkSpec.maxChars);
      if (fitted.length === 0) return;
      for (const item of fitted) {
        const start = Math.max(0, Number(item.start) || 0);
        const end = Math.max(start + chunkSpec.minDur, Number(item.end) || start + 0.6);
        store.project.textClips.push(
          createTextClip({
            text: item.text,
            start: Number(start.toFixed(3)),
            duration: Number((end - start).toFixed(3)),
            position,
            style,
            animation: 'pop',
            color,
            isSubtitle: true,
            words: Array.isArray(item.words) ? item.words : null
          })
        );
        totalAdded += 1;
      }
      store.project.textClips.sort((a, b) => a.start - b.start);
      store.emit('subtitles');
    };

    const fmtSec = (sec) => {
      const s = Math.max(0, Math.round(Number(sec) || 0));
      return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    };

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const qs = new URLSearchParams({
      model: effectiveModel,
      language,
      maxWords: '6',
      maxChars: '36',
      job: '1'
    });

    const startJob = async (wavBytes, chunkIndex) => {
      let lastErr = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          const res = await fetch(`/api/whisper/transcribe?${qs.toString()}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: wavBytes
          });
          const startData = await res.json().catch(() => ({}));
          if (res.ok && startData.jobId) return startData.jobId;
          lastErr = new Error(startData.error || `Lỗi faster-whisper (${res.status})`);
          if (![502, 503, 504].includes(res.status)) throw lastErr;
        } catch (err) {
          lastErr = err;
          if (!(err instanceof TypeError) && err?.message && !/fetch|network|failed|load/i.test(err.message)) throw err;
        }
        if (onProgress) {
          onProgress(`Máy chủ đang khởi động lại, thử lại (${attempt + 1}/6)...`);
        }
        await sleep(3000);
      }
      throw lastErr || new Error('Không khởi động được tiến trình faster-whisper.');
    };

    const runChunkJob = async (wavBytes, ci, core, sliceStart) => {
      let jobId = null;
      let restarts = 0;
      let pollFails = 0;
      const deadline = Date.now() + 15 * 60 * 1000;

      while (Date.now() < deadline) {
        if (!jobId) {
          jobId = await startJob(wavBytes, ci);
          pollFails = 0;
        }
        let pollRes = null;
        let data = null;
        try {
          pollRes = await fetch(`/api/whisper/job?id=${encodeURIComponent(jobId)}&cursor=0`, { cache: 'no-store' });
          data = await pollRes.json().catch(() => ({}));
        } catch {
          pollRes = null;
          data = null;
        }

        if (!pollRes || !pollRes.ok) {
          const status = pollRes?.status || 0;
          if (status === 404 && restarts < 3) {
            restarts += 1;
            jobId = null;
            if (onProgress) onProgress('Máy chủ vừa khởi động lại, tự động chạy lại đoạn phụ đề...');
            await sleep(2000);
            continue;
          }
          const retryable = status === 0 || status === 502 || status === 503 || status === 504;
          if (retryable && pollFails < 60) {
            pollFails += 1;
            if (onProgress) {
              onProgress(`Máy chủ đang bận/khởi động lại, thử kết nối lại (${pollFails}/60)...`);
            }
            await sleep(1500);
            continue;
          }
          if (status === 404) {
            throw new Error('Máy chủ đã khởi động lại giữa chừng. Hãy bấm tạo phụ đề lại.');
          }
          throw new Error(data?.error || `Mất kết nối tiến trình faster-whisper (${status || 'lỗi mạng'}).`);
        }
        pollFails = 0;

        if (data.status === 'done') {
          const subtitles = Array.isArray(data.result?.subtitles)
            ? data.result.subtitles
            : Array.isArray(data.subtitles)
              ? data.subtitles
              : [];
          return { note: data.note || '', subtitles };
        }
        if (data.status === 'error') {
          throw new Error(data.error || 'Lỗi faster-whisper.');
        }
        if (onProgress) {
          const chunkPct = Math.max(0, Math.min(100, Number(data.percent) || 0));
          const overallPct = Math.min(99, Math.round(((ci + chunkPct / 100) / cores.length) * 100));
          const absTime = sliceStart + (Number(data.timeSec) || 0);
          if (Number(data.percent) > 0 && Number(data.duration) > 0) {
            onProgress(`⚡ Sub ${overallPct}% • Đoạn ${ci + 1}/${cores.length} • ${fmtSec(absTime)}/${fmtSec(totalDuration)} (${totalAdded} câu)...`);
          } else if (data.message) {
            onProgress(`${data.message} • Đoạn ${ci + 1}/${cores.length}`);
          }
        }
        await sleep(1000);
      }
      throw new Error('Tiến trình faster-whisper chạy quá lâu. Hãy thử video ngắn hơn hoặc chọn model nhẹ hơn (tiny.en).');
    };

    let lastEmittedEnd = -1;
    for (let ci = 0; ci < cores.length; ci++) {
      const core = cores[ci];
      const sliceStart = Math.max(0, core.start - PAD_SEC);
      const sliceEnd = Math.min(totalDuration, core.end + PAD_SEC);

      if (onProgress) {
        onProgress(`Đang tách âm thanh đoạn ${ci + 1}/${cores.length} (${fmtSec(core.start)}/${fmtSec(totalDuration)})...`);
      }
      const sliceAudio = await renderTimelineMonoAudioRange(sliceStart, sliceEnd);
      if (!sliceAudio.samples || sliceAudio.samples.length === 0) continue;
      anyAudioFound = true;

      const wavBytes = encodeWavMono16(sliceAudio.samples, sliceAudio.sampleRate);
      if (onProgress) {
        onProgress(`Đang khởi chạy faster-whisper đoạn ${ci + 1}/${cores.length} (${effectiveModel} • Batched int8)...`);
      }
      const result = await runChunkJob(wavBytes, ci, core, sliceStart);

      const isLast = ci === cores.length - 1;
      const mapped = [];
      for (const item of result.subtitles || []) {
        const rawWords = Array.isArray(item.words) && item.words.length > 0 ? item.words : null;
        if (rawWords) {
          // Filter at the WORD level across 90s boundaries so straddling phrases are NEVER duplicated or dropped!
          const keptWords = [];
          for (const w of rawWords) {
            const tok = String(w.word || '').trim();
            if (!tok) continue;
            const ws = Math.max(0, sliceStart + (Number(w.start) || 0));
            const we = Math.max(ws + 0.05, sliceStart + (Number(w.end) || (Number(w.start) || 0) + 0.15));
            const wMid = (ws + we) / 2;
            const inCore = wMid >= core.start && (isLast ? wMid <= core.end + 0.35 : wMid < core.end);
            if (!inCore) continue;
            if (lastEmittedEnd >= 0 && wMid <= lastEmittedEnd + 0.02) continue;
            keptWords.push({
              word: tok,
              start: Number(ws.toFixed(3)),
              end: Number(we.toFixed(3))
            });
          }
          if (keptWords.length === 0) continue;
          const absStart = keptWords[0].start;
          const absEnd = Math.max(absStart + 0.12, keptWords[keptWords.length - 1].end);
          mapped.push({
            text: keptWords.map((w) => w.word).join(' '),
            start: Number(absStart.toFixed(3)),
            end: Number(absEnd.toFixed(3)),
            words: keptWords
          });
          if (absEnd > lastEmittedEnd) lastEmittedEnd = absEnd;
        } else {
          const relStart = Number(item.start) || 0;
          const relEnd = Math.max(Number(item.end) || 0, relStart + 0.2);
          const absStart = sliceStart + relStart;
          const absEnd = sliceStart + relEnd;
          const mid = (absStart + absEnd) / 2;
          const inCore = mid >= core.start && (isLast ? mid <= core.end + 0.35 : mid < core.end);
          if (!inCore) continue;
          if (lastEmittedEnd >= 0 && absEnd <= lastEmittedEnd + 0.06) continue;
          const safeStart = lastEmittedEnd >= 0 ? Math.max(absStart, lastEmittedEnd) : absStart;
          mapped.push({
            text: item.text,
            start: Number(Math.max(0, safeStart).toFixed(3)),
            end: Number(Math.max(safeStart + 0.12, absEnd).toFixed(3)),
            words: null
          });
          if (absEnd > lastEmittedEnd) lastEmittedEnd = absEnd;
        }
      }

      if (mapped.length > 0) pushBatch(mapped);
      await sleep(30);
    }

    if (!anyAudioFound) {
      throw new Error('Không tìm thấy âm thanh trong video (video có thể không có tiếng hoặc đang bị tắt tiếng).');
    }

    return {
      count: totalAdded,
      note: totalAdded > 0
        ? `Đã tạo ${totalAdded} dòng phụ đề karaoke bằng faster-whisper (${effectiveModel} • int8)!`
        : 'Không phát hiện giọng nói rõ trong audio.'
    };
  }

  // Fallback cloud AI mode (Gemini / OpenAI API — supports server GEMINI_API_KEY env too!)
  const cfg = store.apiConfig;
  if ((!cfg.apiKey || !cfg.apiKey.trim()) && !store.serverCapabilities?.serverHasApiKey) {
    throw new Error('Bạn chưa nhập API Key (Gemini hoặc OpenAI).');
  }

  if (onProgress) onProgress('Đang tách âm thanh 16kHz & phân tích nhịp nói...');
  const { samples, sampleRate, durationSec } = await renderTimelineMonoAudio();

  // Split into tight ~10s chunks at actual silence valleys to minimize Cloud AI timestamp drift!
  const chunks = computeSilenceAwareChunks(samples, sampleRate, durationSec, 10);
  const totalChunks = chunks.length;

  store.pushUndo();
  store.project.textClips = store.project.textClips.filter((t) => !t.isSubtitle);
  store.emit('subtitles');

  let totalAdded = 0;
  let lastNote = '';
  const color = style === 'capcut_yellow' ? '#ffe600' : '#ffffff';

  for (let c = 0; c < totalChunks; c++) {
    const { startSec, endSec } = chunks[c];
    const segDur = endSec - startSec;
    if (segDur < 0.25) continue;

    if (onProgress) {
      const pct = Math.round((c / totalChunks) * 100);
      onProgress(`Đang tạo Sub đoạn ${c + 1}/${totalChunks} (${pct}%)...`);
    }

    const startIdx = Math.floor(startSec * sampleRate);
    const endIdx = Math.min(samples.length, Math.ceil(endSec * sampleRate));
    const slice = samples.subarray(startIdx, endIdx);
    const wavBytes = encodeWavMono16(slice, sampleRate);
    const audioBase64 = uint8ToBase64(wavBytes);

    const res = await fetch('/api/ai/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: cfg.apiKey,
        provider: cfg.provider,
        baseUrl: cfg.baseUrl,
        language,
        audioBase64,
        mimeType: 'audio/wav',
        durationSec: segDur
      })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (totalAdded > 0) {
        return { count: totalAdded, note: `Đã tạo được ${totalAdded} dòng trước khi gặp lỗi: ${data.error || res.status}` };
      }
      throw new Error(data.error || `Lỗi nhận diện phụ đề (${res.status})`);
    }

    const rawItems = Array.isArray(data.subtitles) ? data.subtitles : [];
    if (data.note) lastNote = data.note;

    const calibrated = calibrateChunkSubtitles(rawItems, slice, sampleRate, segDur, Boolean(data.exactTimestamps));
    const fitted = splitLongSubtitleItems(calibrated, chunkSpec.maxWords, chunkSpec.maxChars);

    for (const item of fitted) {
      const absStart = Number((startSec + item.start).toFixed(3));
      const absDur = Number(Math.max(chunkSpec.minDur, item.end - item.start).toFixed(3));
      const absWords = Array.isArray(item.words)
        ? item.words.map((w) => ({
            word: w.word,
            start: Number((startSec + w.start).toFixed(2)),
            end: Number((startSec + w.end).toFixed(2))
          }))
        : null;

      store.project.textClips.push(
        createTextClip({
          text: item.text,
          start: absStart,
          duration: absDur,
          position,
          style,
          animation: 'pop',
          color,
          isSubtitle: true,
          words: absWords
        })
      );
      totalAdded += 1;
    }

    // Live-stream newly created subtitles onto Timeline & Caption List right away!
    store.project.textClips.sort((a, b) => a.start - b.start);
    store.emit('subtitles');
  }

  return { count: totalAdded, note: lastNote };
}

export function applySubtitleItems(items, { style = 'viral_red', position = 'bottom', animation = 'pop', replaceExisting = true } = {}) {
  store.pushUndo();
  if (replaceExisting) {
    store.project.textClips = store.project.textClips.filter((t) => !t.isSubtitle);
  }
  const fitted = splitLongSubtitleItems(
    items.map((item) => {
      const start = Math.max(0, Number(item.start) || 0);
      const end = Math.max(start + 0.3, Number(item.end ?? start + (Number(item.duration) || 2)));
      return { text: String(item.text || '').trim(), start, end, words: item.words || null };
    }),
    7,
    42
  );
  const color = style === 'capcut_yellow' ? '#ffe600' : '#ffffff';
  for (const item of fitted) {
    if (!item.text) continue;
    store.project.textClips.push(
      createTextClip({
        text: item.text,
        start: item.start,
        duration: Math.max(0.25, item.end - item.start),
        position,
        style,
        animation,
        color,
        isSubtitle: true,
        words: item.words || null
      })
    );
  }
  store.project.textClips.sort((a, b) => a.start - b.start);
  store.emit('subtitles');
}

export function shiftAllSubtitles(deltaSec) {
  const subs = store.project.textClips.filter((t) => t.isSubtitle);
  const targets = subs.length ? subs : store.project.textClips;
  if (targets.length === 0) return 0;

  store.pushUndo();
  for (const tc of targets) {
    const newStart = Math.max(0, Number((tc.start + deltaSec).toFixed(2)));
    const actualDelta = newStart - tc.start;
    tc.start = newStart;
    if (Array.isArray(tc.words)) {
      tc.words = tc.words.map((w) => ({
        ...w,
        start: Math.max(0, Number((w.start + actualDelta).toFixed(2))),
        end: Math.max(0, Number((w.end + actualDelta).toFixed(2)))
      }));
    }
  }
  if (Array.isArray(store.project.beepRanges) && store.project.beepRanges.length > 0) {
    for (const b of store.project.beepRanges) {
      const dur = Math.max(0.12, (Number(b.end) || 0) - (Number(b.start) || 0));
      b.start = Math.max(0, Number(((Number(b.start) || 0) + deltaSec).toFixed(3)));
      b.end = Number((b.start + dur).toFixed(3));
    }
    syncBeepMuteRangesToVideoClips();
  }
  store.project.textClips.sort((a, b) => a.start - b.start);
  store.emit('subtitles');
  return targets.length;
}

export function applyStyleToAllSubtitles({ style, position, color, animation, posX, posY }) {
  const subs = store.project.textClips.filter((t) => t.isSubtitle);
  const targets = subs.length ? subs : store.project.textClips;
  if (targets.length === 0) return 0;

  store.pushUndo();
  for (const tc of targets) {
    if (style) {
      tc.style = style;
      if (style === 'capcut_yellow') tc.color = '#ffe600';
      else if (style === 'neon') tc.color = '#ffffff';
      else if (style === 'minimal' || style === 'capcut_box') tc.color = '#ffffff';
      else if (tc.color === '#ffe600' || tc.color === '#00e5ff') tc.color = '#ffffff';
    }
    if (position) {
      tc.position = position;
      tc.posX = null;
      tc.posY = null;
    }
    if (Number.isFinite(Number(posX)) && Number.isFinite(Number(posY))) {
      tc.posX = Math.max(0, Math.min(1, Number(posX)));
      tc.posY = Math.max(0, Math.min(1, Number(posY)));
    }
    if (animation) tc.animation = animation;
    if (color) tc.color = color;
  }
  store.emit('subtitles');
  return targets.length;
}

// Parse standard .srt subtitle format into [{ start, end, text }]
function parseSrtTime(ts) {
  const m = String(ts || '').trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0').slice(0, 3)) / 1000;
}

export function parseSrt(srtText) {
  const blocks = String(srtText || '').replace(/\r/g, '').trim().split(/\n\s*\n/);
  const items = [];
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const timeIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeIdx === -1) continue;
    const [startStr, endStr] = lines[timeIdx].split('-->');
    const text = lines.slice(timeIdx + 1).join(' ').trim();
    if (!text) continue;
    const start = parseSrtTime(startStr);
    const end = Math.max(start + 0.3, parseSrtTime(endStr));
    items.push({ start, end, text });
  }
  return items;
}

function formatSrtTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const whole = Math.floor(s % 60);
  const ms = Math.round((s - Math.floor(s)) * 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(whole).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function exportSubtitlesToSrt() {
  const clips = [...store.project.textClips].sort((a, b) => a.start - b.start);
  if (clips.length === 0) return '';
  return clips
    .map((c, idx) => `${idx + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.start + c.duration)}\n${c.text}\n`)
    .join('\n');
}

export async function exportSubtitlesToAss(width = 720, height = 1280) {
  const clips = [...store.project.textClips].sort((a, b) => a.start - b.start);
  if (clips.length === 0) return '';
  const res = await fetch('/api/subtitles/ass', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      textClips: clips,
      width,
      height,
      template: store.project.template
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ass) {
    throw new Error(data.error || 'Không thể tạo file phụ đề ASS.');
  }
  return data.ass;
}

export function distributeLinesAsSubtitles(rawText, { style = 'viral_red', position = 'bottom' } = {}) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return 0;

  const totalDur = Math.max(lines.length * 1.5, store.getTotalDuration() || lines.length * 2.2);
  const seg = totalDur / lines.length;
  const items = lines.map((text, idx) => ({
    start: Number((idx * seg).toFixed(2)),
    end: Number(((idx + 1) * seg).toFixed(2)),
    text
  }));
  applySubtitleItems(items, { style, position, replaceExisting: true });
  return items.length;
}

// =========================================================================
// SENSITIVE WORD DETECTION & AUTO-BEEP CENSORING (WHISPER WORD TIMESTAMPS)
// =========================================================================
export const DEFAULT_SENSITIVE_WORDS = [
  // English profanity / slurs / explicit NSFW (including common contractions, compounds & Whisper variants)
  'fuck', 'fucking', 'fuckin', 'fucked', 'fucker', 'fuckers', 'fucks', 'fck', 'fking', 'fk',
  'motherfucker', 'motherfuckers', 'motherfucking', 'motherfuck', 'clusterfuck', 'mf', 'mfer',
  'shit', 'shits', 'shitty', 'shitting', 'shitted', 'bullshit', 'bullshitting', 'dipshit',
  'horseshit', 'apeshit', 'batshit', 'shithead', 'shithole', 'shitshow', 'shite',
  'bitch', 'bitches', 'bitching', 'bitchy', 'bitchass',
  'ass', 'asses', 'asshole', 'assholes', 'dumbass', 'jackass', 'badass', 'smartass', 'asswipe',
  'bastard', 'bastards', 'dick', 'dicks', 'dickhead', 'dickheads', 'cock', 'cocks', 'cocksucker',
  'pussy', 'pussies', 'cunt', 'cunts', 'whore', 'whores', 'slut', 'sluts', 'slutty', 'hoe', 'hoes',
  'nigger', 'niggers', 'nigga', 'niggas', 'faggot', 'faggots', 'fag', 'fags', 'retard', 'retarded',
  'piss', 'pissed', 'pissing', 'douche', 'douchebag', 'crap', 'crappy', 'goddamn', 'dammit', 'damn',
  'wtf', 'stfu', 'prick', 'pricks', 'twat', 'twats', 'wanker', 'wank', 'bollocks', 'jerkoff',
  'porn', 'porno', 'hentai', 'nude', 'nudes', 'tits', 'titties', 'boobs',
  // Common Whisper multi-word splits of profanity
  'mother fucker', 'mother fucking', 'bull shit', 'ass hole', 'dick head', 'god damn',
  'son of a bitch', 'piece of shit', 'holy shit', 'dumb ass', 'jack ass', 'fuck off', 'fuck you',
  // Vietnamese profanity / explicit slurs
  'địt', 'đụ', 'lồn', 'cặc', 'buồi', 'đéo', 'đếch', 'đm', 'đmm', 'đcm', 'đkm',
  'vcl', 'vkl', 'vl', 'cc', 'cl', 'clm', 'con đĩ', 'đĩ', 'khốn nạn', 'chết tiệt',
  'mẹ mày', 'bố mày'
];

// Stem / compound / starred profanity regex so Whisper inflections ("fuckin'", "f***", "bull-shit", "shithole") NEVER slip through!
const PROFANITY_ROOT_RE = /^(?:mother)?fuck|bullshit|dipshit|horseshit|apeshit|batshit|shithole|shithead|shitshow|shitt(?:y|ing|ed)|asshole|dumbass|jackass|dickhead|cocksuck|bitch(?:es|ing|y|ass)?$|cunt|whore|slut(?:s|ty)?$|nigg(?:a|er)|fagg?ot|retard(?:ed)?$|^f[\*@#]{2,}|^s[\*@#]{2,}|^sh[\*@#]+t|^b[\*@#]{2,}|^c[\*@#]{2,}|^d[\*@#]{2,}/i;

function normalizeSensitiveToken(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/['’\-]+/g, '')
    .replace(/^[^\p{L}\p{N}\*]+|[^\p{L}\p{N}\*]+$/gu, '')
    .trim();
}

function isTokenSensitive(rawToken, normToken, wordSet, useDefaultList = true) {
  if (!normToken) return false;
  if (wordSet.has(normToken)) return true;
  if (useDefaultList && (PROFANITY_ROOT_RE.test(normToken) || PROFANITY_ROOT_RE.test(String(rawToken || '').toLowerCase().trim()))) {
    return true;
  }
  return false;
}

export const VIOLENCE_SENSITIVE_WORDS = [
  'kill', 'killed', 'killing', 'killer', 'murder', 'murdered', 'murderer',
  'suicide', 'suicidal', 'rape', 'raped', 'rapist', 'cocaine', 'meth', 'heroin',
  'blood', 'gun', 'shoot', 'sex', 'sexual', 'naked', 'damn', 'goddamn', 'crap',
  'tự tử', 'giết', 'ma túy', 'hiếp dâm', 'máu me'
];

export function normalizeCustomWordsList(customWordsRaw) {
  const arr = Array.isArray(customWordsRaw)
    ? customWordsRaw
    : String(customWordsRaw || '').split(/[\n,;|]+/);
  const seen = new Set();
  const out = [];
  for (const w of arr) {
    const clean = String(w || '').trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function buildSensitiveWordSet(cfg = {}) {
  const set = new Set();
  if (cfg.useDefaultList !== false) {
    for (const w of DEFAULT_SENSITIVE_WORDS) set.add(w.toLowerCase().trim());
  }
  if (cfg.includeViolence) {
    for (const w of VIOLENCE_SENSITIVE_WORDS) set.add(w.toLowerCase().trim());
  }
  for (const w of normalizeCustomWordsList(cfg.customWords)) {
    set.add(w);
  }
  return set;
}

// Compute a surgical, single-word beep window that NEVER bleeds into neighboring words
// or gets inflated by Whisper DTW leading/trailing silence!
function computeTightWordBeepWindow(words, idx, clipStart) {
  const w = words[idx];
  const rawWord = String(w._rawWord ?? w.word ?? '');
  const coreLen = normalizeSensitiveToken(rawWord).length || 4;
  // Natural spoken duration of 1 word (~0.24s - 0.55s depending on word length)
  const maxWordDur = Math.max(0.24, Math.min(0.55, 0.20 + coreLen * 0.032));

  let ws = Number.isFinite(Number(w.start)) ? Number(w.start) : clipStart;
  let we = Number.isFinite(Number(w.end)) ? Number(w.end) : ws + 0.26;
  if (we < ws) we = ws + 0.22;

  const prevWord = idx > 0 ? words[idx - 1] : null;
  const nextWord = idx < words.length - 1 ? words[idx + 1] : null;
  const prevEnd = prevWord && Number.isFinite(Number(prevWord.end)) ? Number(prevWord.end) : null;
  const nextStart = nextWord && Number.isFinite(Number(nextWord.start)) ? Number(nextWord.start) : null;

  let bStart = ws;
  let bEnd = we;
  const rawDur = bEnd - bStart;

  if (rawDur > maxWordDur) {
    const hasLeadingGap = idx === 0 || (prevEnd !== null && ws - prevEnd > 0.18);
    const hasTrailingGap = idx === words.length - 1 || (nextStart !== null && nextStart - we > 0.18);
    if (hasLeadingGap && !hasTrailingGap) {
      // Whisper frequently attaches preceding silence to the start of a word -> word is at the END
      bStart = bEnd - maxWordDur;
    } else if (hasTrailingGap && !hasLeadingGap) {
      // Trailing silence attached -> word is at the START
      bEnd = bStart + maxWordDur;
    } else {
      // Center tightly inside the span
      const mid = (bStart + bEnd) / 2;
      bStart = mid - maxWordDur / 2;
      bEnd = mid + maxWordDur / 2;
    }
  }

  // Strict 45ms safety pad so Whisper word alignment jitter NEVER lets the start ("f-") or tail ("-ck") leak past the beep!
  const pad = 0.045;
  const minBound = prevEnd !== null ? Math.max(0, prevEnd - 0.015) : 0;
  const maxBound = nextStart !== null ? Math.max(minBound + 0.22, nextStart + 0.015) : Infinity;

  bStart = Math.max(minBound, bStart - pad);
  bEnd = Math.min(maxBound, Math.max(bStart + 0.24, bEnd + pad));
  if (bEnd - bStart > 0.68) {
    bEnd = bStart + 0.68;
  }
  return {
    start: Number(Math.max(0, bStart).toFixed(3)),
    end: Number(Math.max(bStart + 0.20, bEnd).toFixed(3))
  };
}

function maskSensitiveToken(token) {
  const s = String(token || '');
  const m = s.match(/^([^\p{L}\p{N}]*)([\p{L}\p{N}]+)([^\p{L}\p{N}]*)$/u);
  if (!m) return '***';
  const [, pre, core, post] = m;
  if (core.length <= 1) return `${pre}*${post}`;
  if (core.length === 2) return `${pre}${core[0]}*${post}`;
  return `${pre}${core[0]}${'*'.repeat(Math.min(5, core.length - 1))}${post}`;
}

function restoreRawSubtitleTexts() {
  for (const tc of store.project.textClips) {
    if (typeof tc._rawText === 'string') {
      tc.text = tc._rawText;
    }
    if (Array.isArray(tc.words)) {
      for (const w of tc.words) {
        if (typeof w._rawWord === 'string') {
          w.word = w._rawWord;
        }
      }
    }
  }
}

export function syncBeepMuteRangesToVideoClips() {
  const beeps = (store.project.beepRanges || []).filter((b) => b && b.enabled !== false && Number(b.end) > Number(b.start));
  const computed = store.getComputedVideoClips();
  for (const { clip, start, end } of computed) {
    // Keep any user/AI-defined mute ranges (non-beep), replace only censor-derived ones
    const manualRanges = Array.isArray(clip._manualMuteRanges)
      ? clip._manualMuteRanges
      : (Array.isArray(clip.muteRanges) && !clip._hasBeepMuteRanges ? clip.muteRanges : []);
    clip._manualMuteRanges = manualRanges;

    const beepSrcRanges = [];
    for (const b of beeps) {
      const ovS = Math.max(start, Number(b.start) || 0);
      const ovE = Math.min(end, Number(b.end) || 0);
      if (ovE - ovS < 0.02) continue;
      const spd = Math.max(0.25, Math.min(4, Number(clip.speed) || 1));
      const srcS = Number((clip.trimStart + (ovS - start) * spd).toFixed(3));
      const srcE = Number((clip.trimStart + (ovE - start) * spd).toFixed(3));
      if (srcE > srcS) beepSrcRanges.push([srcS, srcE]);
    }
    clip._hasBeepMuteRanges = beepSrcRanges.length > 0;
    clip.muteRanges = [...manualRanges, ...beepSrcRanges];
  }
}

export function detectAndApplySensitiveBeeps({ maskSubtitle, customWords, beepVolume, useDefaultList, includeViolence } = {}) {
  const cfg = store.project.censorConfig || (store.project.censorConfig = {
    autoBeep: true,
    maskSubtitle: true,
    useDefaultList: true,
    includeViolence: false,
    beepVolume: 0.4,
    customWords: []
  });
  if (maskSubtitle !== undefined) cfg.maskSubtitle = Boolean(maskSubtitle);
  if (useDefaultList !== undefined) cfg.useDefaultList = Boolean(useDefaultList);
  if (includeViolence !== undefined) cfg.includeViolence = Boolean(includeViolence);
  if (customWords !== undefined) cfg.customWords = normalizeCustomWordsList(customWords);
  if (beepVolume !== undefined) cfg.beepVolume = Math.max(0.05, Math.min(1.5, Number(beepVolume) || 0.4));

  const wordSet = buildSensitiveWordSet(cfg);
  const effectiveUseDefault = cfg.useDefaultList !== false;
  const multiWordPhrases = [...wordSet].filter((w) => w.includes(' ')).map((p) => p.split(/\s+/));

  // Preserve any explicit JSON-defined censor ranges (source === 'json') so Whisper auto-scan NEVER deletes them!
  const preservedJsonBeeps = (store.project.beepRanges || [])
    .filter((b) => b && b.source === 'json' && Number(b.end) > Number(b.start))
    .map((b) => ({ ...b }));

  store.pushUndo();
  restoreRawSubtitleTexts();

  const rawRanges = [...preservedJsonBeeps];
  let seq = 1;

  // Build a flat cross-clip word stream too so 1-word-per-clip (chunkMode === 'single') catches multi-word & split profanity ("mother"+"fucker", "bull"+"shit", "god"+"damn"...)!
  const sortedClips = [...store.project.textClips].sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
  const flatWords = []; // { tc, wordObj, wordIdxInClip, norm, start, end, rawWord }

  for (const tc of sortedClips) {
    if (!tc || !tc.text) continue;
    if (typeof tc._rawText !== 'string') tc._rawText = tc.text;
    const clipStart = Math.max(0, Number(tc.start) || 0);
    const clipDur = Math.max(0.15, Number(tc.duration) || 1);

    if (Array.isArray(tc.words) && tc.words.length > 0) {
      for (let wi = 0; wi < tc.words.length; wi++) {
        const w = tc.words[wi];
        if (typeof w._rawWord !== 'string') w._rawWord = w.word;
        flatWords.push({
          tc,
          wordObj: w,
          wordIdxInClip: wi,
          rawWord: w._rawWord,
          norm: normalizeSensitiveToken(w._rawWord),
          start: Number.isFinite(Number(w.start)) ? Number(w.start) : clipStart,
          end: Number.isFinite(Number(w.end)) ? Number(w.end) : clipStart + clipDur
        });
      }
    } else {
      const tokens = String(tc._rawText).split(/\s+/).filter(Boolean);
      const totalChars = Math.max(1, tokens.reduce((acc, t) => acc + t.length + 1, 0));
      let charCursor = 0;
      for (let ti = 0; ti < tokens.length; ti++) {
        const tok = tokens[ti];
        const fracS = charCursor / totalChars;
        const fracE = (charCursor + tok.length) / totalChars;
        flatWords.push({
          tc,
          wordObj: null,
          wordIdxInClip: ti,
          tokensArr: tokens,
          rawWord: tok,
          norm: normalizeSensitiveToken(tok),
          start: clipStart + fracS * clipDur,
          end: clipStart + fracE * clipDur
        });
        charCursor += tok.length + 1;
      }
    }
  }

  // Detect single-word matches (exact + profanity root regex), cross-clip compound splits, AND multi-word phrases!
  const matchedFlatIdx = new Set();
  for (let i = 0; i < flatWords.length; i++) {
    const fw = flatWords[i];
    if (isTokenSensitive(fw.rawWord, fw.norm, wordSet, effectiveUseDefault)) {
      matchedFlatIdx.add(i);
    }
    // Check adjacent 2-word Whisper split forming a single compound curse (e.g. "mother"+"fucker", "bull"+"shit", "ass"+"hole", "dick"+"head", "god"+"damn")
    if (i + 1 < flatWords.length && (flatWords[i + 1].start - fw.end) <= 0.25) {
      const joined = `${fw.norm}${flatWords[i + 1].norm}`;
      if (joined.length >= 5 && isTokenSensitive(joined, joined, wordSet, effectiveUseDefault)) {
        matchedFlatIdx.add(i);
        matchedFlatIdx.add(i + 1);
      }
    }
    // Check explicit multi-word phrases across word/clip boundaries (gap <= 0.35s)
    for (const phrase of multiWordPhrases) {
      if (i + phrase.length <= flatWords.length) {
        let ok = true;
        for (let k = 0; k < phrase.length; k++) {
          if (flatWords[i + k].norm !== phrase[k]) { ok = false; break; }
          if (k > 0 && (flatWords[i + k].start - flatWords[i + k - 1].end) > 0.35) { ok = false; break; }
        }
        if (ok) {
          for (let k = 0; k < phrase.length; k++) matchedFlatIdx.add(i + k);
        }
      }
    }
  }

  // Mask matched subtitles & build tight, leak-proof beep windows
  const dirtyTextClips = new Set();
  const maskedTokenMap = new Map(); // tc -> string[]

  for (const idx of [...matchedFlatIdx].sort((a, b) => a - b)) {
    const fw = flatWords[idx];
    const tc = fw.tc;
    const masked = maskSensitiveToken(fw.rawWord);
    if (cfg.maskSubtitle) {
      if (fw.wordObj) {
        fw.wordObj.word = masked;
        dirtyTextClips.add(tc);
      } else if (fw.tokensArr) {
        if (!maskedTokenMap.has(tc)) maskedTokenMap.set(tc, [...fw.tokensArr]);
        maskedTokenMap.get(tc)[fw.wordIdxInClip] = masked;
      }
    }

    let win;
    if (fw.wordObj && Array.isArray(tc.words) && tc.words.length > 0) {
      win = computeTightWordBeepWindow(tc.words, fw.wordIdxInClip, Math.max(0, Number(tc.start) || 0));
    } else {
      const ws = Math.max(0, fw.start);
      const rawSpan = Math.max(0.22, fw.end - fw.start);
      const tightSpan = Math.min(0.55, rawSpan + 0.09);
      const mid = ws + rawSpan / 2;
      const bStart = Math.max(0, mid - tightSpan / 2);
      win = {
        start: Number(bStart.toFixed(3)),
        end: Number((bStart + tightSpan).toFixed(3))
      };
    }

    rawRanges.push({
      id: `beep_${Date.now().toString(36)}_${seq++}`,
      start: win.start,
      end: win.end,
      word: fw.rawWord.trim(),
      masked: masked.trim(),
      clipId: tc.id,
      enabled: true,
      source: 'whisper'
    });
  }

  for (const tc of dirtyTextClips) {
    if (Array.isArray(tc.words)) {
      tc.text = tc.words.map((w) => w.word).join(' ').replace(/\s+/g, ' ').trim();
    }
  }
  for (const [tc, toks] of maskedTokenMap.entries()) {
    tc.text = toks.join(' ');
  }

  // Merge overlapping or tightly adjacent beeps (< 100ms apart) so consecutive swear words ("mother" + "fucker") produce 1 clean continuous beep without a gap leak!
  rawRanges.sort((a, b) => a.start - b.start);
  const mergedRanges = [];
  for (const r of rawRanges) {
    const prev = mergedRanges[mergedRanges.length - 1];
    if (prev && prev.enabled !== false && r.enabled !== false && r.start <= prev.end + 0.10) {
      prev.end = Number(Math.max(prev.end, r.end).toFixed(3));
      if (r.word && !prev.word.toLowerCase().includes(r.word.toLowerCase())) {
        prev.word = `${prev.word} ${r.word}`.trim();
      }
      if (r.source === 'json') prev.source = 'json';
    } else {
      mergedRanges.push(r);
    }
  }

  store.project.beepRanges = mergedRanges;
  syncBeepMuteRangesToVideoClips();
  store.emit('subtitles');
  return { count: mergedRanges.length, ranges: mergedRanges };
}

export function nudgeBeepRange(beepId, deltaSec) {
  const target = (store.project.beepRanges || []).find((b) => b.id === beepId);
  if (!target) return;
  const dur = Math.max(0.12, (Number(target.end) || 0) - (Number(target.start) || 0));
  target.start = Math.max(0, Number(((Number(target.start) || 0) + deltaSec).toFixed(3)));
  target.end = Number((target.start + dur).toFixed(3));
  syncBeepMuteRangesToVideoClips();
  store.emit('subtitles');
}

export function clearSensitiveBeeps() {
  store.pushUndo();
  restoreRawSubtitleTexts();
  store.project.beepRanges = [];
  syncBeepMuteRangesToVideoClips();
  store.emit('subtitles');
}

export function toggleOrRemoveBeepRange(beepId, remove = false) {
  const list = store.project.beepRanges || [];
  const target = list.find((b) => b.id === beepId);
  if (!target) return;
  store.pushUndo();
  if (remove) {
    store.project.beepRanges = list.filter((b) => b.id !== beepId);
  } else {
    target.enabled = target.enabled === false;
  }
  syncBeepMuteRangesToVideoClips();
  store.emit('subtitles');
}

export function remapBeepRangesForKeptRanges(keptRanges) {
  const beeps = store.project.beepRanges || [];
  if (!Array.isArray(beeps) || beeps.length === 0 || !Array.isArray(keptRanges) || keptRanges.length === 0) return;
  const sortedRanges = keptRanges
    .map(([s, e]) => [Math.max(0, Number(s) || 0), Math.max(0, Number(e) || 0)])
    .filter(([s, e]) => e - s > 0.05)
    .sort((a, b) => a[0] - b[0]);

  const mapped = [];
  let cursor = 0;
  for (const [rs, re] of sortedRanges) {
    const segDur = re - rs;
    for (const b of beeps) {
      const bs = Number(b.start) || 0;
      const be = Number(b.end) || 0;
      const ovS = Math.max(rs, bs);
      const ovE = Math.min(re, be);
      if (ovE - ovS < 0.03) continue;
      mapped.push({
        ...b,
        start: Number((cursor + (ovS - rs)).toFixed(3)),
        end: Number((cursor + (ovE - rs)).toFixed(3))
      });
    }
    cursor += segDur;
  }
  store.project.beepRanges = mapped.sort((a, b) => a.start - b.start);
  syncBeepMuteRangesToVideoClips();
}

export function playTestBeepSound(volume = 0.4, durationSec = 0.28) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 1000;
    const now = ctx.currentTime;
    const vol = Math.max(0.05, Math.min(1, Number(volume) || 0.4));
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(vol, now + 0.01);
    gain.gain.setValueAtTime(vol, now + Math.max(0.05, durationSec - 0.015));
    gain.gain.linearRampToValueAtTime(0.0001, now + durationSec);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + durationSec + 0.02);
    setTimeout(() => ctx.close().catch(() => {}), Math.round((durationSec + 0.15) * 1000));
  } catch { /* ignore */ }
}
