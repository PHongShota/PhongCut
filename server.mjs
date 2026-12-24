import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isFasterWhisperAvailable,
  transcribeWithFasterWhisper,
  snapBoundariesWithFasterWhisper
} from './lib/whisper_bridge.mjs';
import { buildAssSubtitles } from './lib/ass_builder.mjs';
import {
  getBgmLibrary,
  updateBgmConfig,
  saveCustomBgmToSlot,
  resetBgmSlotToDefault,
  resolveBgmSlotFile
} from './lib/bgm_library.mjs';
import {
  FFMPEG_EXE,
  checkNvencSupport,
  checkDemucsAvailable,
  saveUploadedMedia,
  getUploadedMedia,
  checkUploadedMediaIds,
  startGpuExportJob,
  getExportJobStatus,
  getExportJobFile,
  cancelExportJob,
  extractAudioSliceWav,
  getExportOutputDir,
  getDefaultExportOutputDir,
  setExportOutputDir,
  pickExportFolderDialog,
  openExportFolderInOS,
  saveExportedFileToOutputDir,
  saveTextNoteToOutputDir,
  getTempDir
} from './lib/ffmpeg_gpu.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load local .env file automatically (without external dependencies; existing process.env takes precedence)
try {
  const envPath = path.join(__dirname, '.env');
  if (fsSync.existsSync(envPath)) {
    const rawEnv = fsSync.readFileSync(envPath, 'utf8');
    for (const rawLine of rawEnv.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && !(key in process.env)) {
        process.env[key] = val;
      }
    }
  }
} catch { /* ignore .env parse errors */ }

const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3456);
const IS_RENDER = Boolean(process.env.RENDER);
const HOST = process.env.HOST || (IS_RENDER ? '0.0.0.0' : '127.0.0.1');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

const SYSTEM_PROMPT = `You are PromptCut AI, an expert CapCut-style video editing director.
Your job is to convert the user's natural language editing prompt (in Vietnamese or English) into a precise JSON plan of timeline editing operations.

ALWAYS respond with ONLY valid JSON matching this exact schema (no markdown fences, no extra text):
{
  "summary": "Short, clear Vietnamese summary of every edit applied (1-3 sentences)",
  "operations": [
    // ordered array of operations to execute sequentially
  ]
}

CRITICAL RULES:
1. Operations execute SEQUENTIALLY in order. Keep track of how clip indices change after split_clip, split_equal, cut_range, delete_clip, or duplicate_clip!
   - Example: If there is 1 clip (index 0) and you run split_equal(parts: 3), there are now 3 clips at indices 0, 1, 2.
   - Example: If you cut_range(from: 4, to: 6) on clip 0 (duration 10s), it removes seconds 4..6 and produces 2 clips at indices 0 and 1.
2. Target selection:
   - "target": "all" applies to every video clip currently on the timeline.
   - "target": 0 (0-based integer) applies to clip at index 0. Negative index like -1 means the last clip.
   - "target": [0, 2] applies to specific clip indices.
3. For "crop 9:16 TikTok/Reels/Shorts" -> use set_aspect_ratio { "ratio": "9:16", "fitMode": "cover" }.
   For "crop 16:9 YouTube" -> use set_aspect_ratio { "ratio": "16:9", "fitMode": "cover" }.
   For "4:3" -> use set_aspect_ratio { "ratio": "4:3", "fitMode": "cover" }.
   For "1:1" or "4:5" -> use set_aspect_ratio accordingly.
4. For transitions between clips ("chuyển cảnh"):
   - Transitions are stored on the INCOMING clip (transitionIn). Setting transition on target "all" automatically applies transitions to clips index >= 1 (or clip 0 fade-in if type is "fade").
   - If the user asks for transitions on a single-clip video without splitting, split it smartly OR apply fade in, and explain clearly in summary.
5. Respect actual clip durations from the provided timeline state. Never produce invalid negative trims.
6. If the timeline is empty and media exists in mediaPool, first emit { "op": "add_media_to_timeline", "mediaIndex": 0 } (or all media if requested) before editing.
7. TIMESTAMPS & CUT-LISTS (EXACT MILLISECOND PRECISION): When the user provides timestamps like "00:05:55.250 -> 00:07:14.800", "0:15.125 -> 0:48.450", or "15.250s - 48.800s", convert them accurately to exact seconds with 3 decimal places (milliseconds!) and NEVER round them to whole seconds or minutes.
   - If the user provides "TITLE: ..." split it nicely into 2 balanced uppercase lines for set_template { "enabled": true, "titleTop": "...", "titleBottom": "..." }.
   - If the user provides "Part 1" / "Part 2" etc., set set_template { "partText": "PART 1" }.
   - If the user provides a speed like "1.1x", emit { "op": "set_speed", "target": "all", "speed": 1.1 }.
   - If the user pastes multiple Parts (Part 1, Part 2, ...) for a single source video: keep ALL requested parts in exact order using the exact timestamps provided!
8. STRICT ANTI-HALLUCINATION RULE: You CANNOT see video frames or hear audio directly — you ONLY see "textClips" (Whisper subtitles) and "totalDuration".
   - If the user asks to cut by story/content/topic/quotes, ONLY pick timestamps strictly from the provided "textClips" entries.
   - If "textClips" is empty AND the user gave NO explicit timestamps, DO NOT invent random cut times! Return "operations": [] and explain in "summary" that the user should run faster-whisper subtitles first or provide exact second timestamps.

SUPPORTED OPERATIONS:
- { "op": "add_media_to_timeline", "mediaIndex": 0 } // mediaIndex or "all"
- { "op": "set_aspect_ratio", "ratio": "9:16" | "16:9" | "4:3" | "1:1" | "4:5", "fitMode": "cover" | "contain" | "blur_bg" }
- { "op": "cut_start", "target": 0, "seconds": 3.0 } // cuts N seconds from start of clip (timeline seconds)
- { "op": "cut_end", "target": -1, "seconds": 2.0 } // cuts N seconds from end of clip (timeline seconds)
- { "op": "trim_clip", "target": 0, "start": 2.0, "end": 10.0 } // keeps only source range [start, end] in seconds
- { "op": "cut_range", "from": 4.0, "to": 6.5 } // removes global timeline time range [from, to] and automatically resyncs subtitles
- { "op": "keep_ranges", "ranges": [[30.0, 90.0], [120.0, 180.0]] } // keeps ONLY these timeline [start, end] ranges (great for keeping highlight moments from subtitles!) and resyncs subtitles
- { "op": "split_by_subtitles", "partSeconds": 60 } // splits video into ~partSeconds Parts snapped cleanly to subtitle sentence ends (never cuts mid-sentence!)
- { "op": "remove_silence_by_subs", "minGap": 0.65 } // jump-cuts silent gaps (>minGap sec) between subtitles and compacts timeline
- { "op": "cut_by_sub_keyword", "keyword": "subscribe", "mode": "remove" | "keep" } // removes or keeps segments whose subtitle contains keyword
- { "op": "split_clip", "atTime": 5.0 } // splits whatever video clip is at global timeline second 5.0
- { "op": "split_equal", "target": 0, "parts": 3 } // splits clip into N equal segments
- { "op": "delete_clip", "target": 1 } // removes clip at index
- { "op": "duplicate_clip", "target": 0 } // duplicates clip right after itself
- { "op": "reorder_clips", "order": [1, 0, 2] } // reorders video clips by current indices
- { "op": "set_speed", "target": "all" | 0 | -1 | [0,1], "speed": 1.5 } // range 0.25 to 4.0
- { "op": "set_transform", "target": "all" | 0, "scale": 1.2, "x": 0, "y": 0, "rotation": 0, "flipH": false, "flipV": false, "fitMode": "cover" | "contain" | "blur_bg" } // scale 0.5 to 3.0, x/y in -500..500 px
- { "op": "set_effect", "target": "all" | 0, "effect": "none" | "zoom_in" | "zoom_out" | "zoom_punch" | "ken_burns" | "shake_light" | "shake_heavy" | "handheld" | "pulse_beat", "intensity": 0.7 } // intensity 0.1 to 1.0
- { "op": "set_transition", "target": "all" | 1, "type": "none" | "fade" | "dissolve" | "zoom_in" | "zoom_out" | "slide_left" | "slide_right" | "wipe_left" | "flash_white" | "glitch", "duration": 0.6 } // duration 0.2 to 2.0 seconds
- { "op": "set_filter", "target": "all" | 0, "filter": "none" | "cinematic" | "vibrant" | "vintage" | "bw" | "warm" | "cool" | "cyberpunk", "brightness": 1.0, "contrast": 1.0, "saturation": 1.0 }
- { "op": "set_audio", "target": "all" | 0, "volume": 1.0, "muted": false } // volume 0.0 to 2.0
- { "op": "mute_ranges", "target": 0, "ranges": [[5.0, 6.8], [50.0, 51.8]] } // mutes specific source-video timestamp ranges [startSec, endSec] (great for censoring/muting words like Mute: "..." (~00:02:57) -> mute [176.2, 177.8])
- { "op": "set_template", "enabled": true, "titleTop": "HOW DRAGON BALL", "titleBottom": "RETCONNED SUPER SAIYAN", "partText": "PART 3", "watermark": "@FonggMONKEY", "accentColor": "#f02229", "titleScale": 1.0 } // controls the built-in 9:16 Viral 4:3 Center-Box Frame template (white top header, red-with-white-outline 2nd header, 4:3 centered video window, PART + red bar + watermark footer)
- { "op": "add_text", "text": "TITLE HERE", "start": 0.0, "duration": 3.0, "position": "top" | "center" | "bottom", "style": "viral_red" | "capcut_bold" | "capcut_yellow" | "capcut_box" | "capcut_karaoke" | "neon" | "subtitle" | "minimal", "animation": "pop" | "fade" | "slide_up" | "none", "color": "#ffffff", "isSubtitle": false }
- { "op": "set_subtitles", "items": [{ "start": 0.0, "end": 2.5, "text": "Dòng sub 1" }], "style": "viral_red" | "capcut_yellow" | "capcut_box" | "capcut_karaoke" | "capcut_bold" | "subtitle", "position": "bottom" | "center" | "top", "animation": "pop" | "fade" | "slide_up" | "none" } // replaces all subtitles (great for adding, rewriting, or translating subtitles!)
- { "op": "style_all_subtitles", "style": "viral_red" | "capcut_yellow" | "capcut_box" | "capcut_karaoke" | "capcut_bold" | "subtitle" | "neon", "position": "bottom" | "center" | "top", "color": "#ffe600", "animation": "pop" | "fade" | "slide_up" | "none" } // restyles all existing subtitles at once
- { "op": "clear_texts" }
- { "op": "reset_edits" } // resets speed/effects/transitions/filters/transforms on all clips`;

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const err = new Error(`Dữ liệu/ảnh gửi lên quá lớn (vượt giới hạn ${Math.round(maxBytes / (1024 * 1024))}MB).`);
        err.statusCode = 413;
        reject(err);
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function extractJsonObject(text) {
  const trimmed = String(text || '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip markdown code blocks if model wrapped JSON
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      return JSON.parse(fenced[1].trim());
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('Model did not return valid JSON.');
  }
}

const keyModelCache = new Map(); // apiKeyTail -> { workingModel, discoveredModels, expiresAt }

function detectProvider(apiKey, providerHint = 'auto') {
  const key = String(apiKey || '').trim();
  if (key.startsWith('sk-')) return 'openai';
  if (key.startsWith('AIza')) return 'gemini';
  return providerHint === 'openai' ? 'openai' : 'gemini';
}

function cacheKeyOf(apiKey) {
  const s = String(apiKey || '').trim();
  return `${s.slice(0, 8)}_${s.slice(-6)}_${s.length}`;
}

async function callGeminiSingle({ apiKey, model, body, timeoutMs = 25000, useVertexExpress = false }) {
  const cleanModel = (model || 'gemini-3.5-flash-lite').trim().replace(/^models\//, '');
  const url = useVertexExpress
    ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(cleanModel)}:generateContent`
    : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;

  const headers = {
    'Content-Type': 'application/json',
    'x-goog-api-key': apiKey
  };

  // Only disable thinking on non-lite 3.6+/3.7+/3.8+ thinking models; flash-lite is already instant
  const tryDisableThinking = !cleanModel.includes('lite') && !useVertexExpress;
  const firstBody = structuredClone(body);
  if (tryDisableThinking) {
    firstBody.generationConfig = {
      ...(firstBody.generationConfig || {}),
      thinkingConfig: { thinkingBudget: 0 }
    };
  }

  let response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(firstBody),
    signal: AbortSignal.timeout(timeoutMs)
  });
  let data = await response.json().catch(() => ({}));

  // If HTTP 400 when thinkingConfig was attached, immediately retry clean body without thinkingConfig
  if (!response.ok && response.status === 400 && tryDisableThinking) {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    data = await response.json().catch(() => ({}));
  }

  return { response, data, cleanModel, useVertexExpress };
}

async function discoverGeminiModels(apiKey) {
  const ck = cacheKeyOf(apiKey);
  const cached = keyModelCache.get(ck);
  if (cached && cached.expiresAt > Date.now() && cached.discoveredModels?.length) {
    return cached.discoveredModels;
  }

  try {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models';
    const res = await fetch(url, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    const models = Array.isArray(data.models) ? data.models : [];

    const valid = models
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(
        (name) =>
          name.startsWith('gemini-') &&
          !name.includes('image') &&
          !name.includes('tts') &&
          !name.includes('audio') &&
          !name.includes('embedding') &&
          !name.includes('live') &&
          !name.includes('robotics') &&
          !name.includes('computer-use') &&
          !name.includes('2.0') &&
          !name.includes('1.5') &&
          !name.includes('1.0')
      );

    const score = (name) => {
      let s = 0;
      if (name === 'gemini-3.5-flash-lite') s += 100;
      else if (name === 'gemini-3.5-flash') s += 90;
      else if (name.includes('flash-lite')) s += 70;
      else if (name.includes('flash')) s += 55;
      else if (name.includes('neon')) s += 10;
      if (!name.includes('preview') && !name.includes('exp')) s += 15;
      const ver = name.match(/gemini-(\d+(?:\.\d+)?)/);
      if (ver) s += parseFloat(ver[1]) * 2;
      return s;
    };

    const sorted = [...new Set(valid)].sort((a, b) => score(b) - score(a)).slice(0, 6);
    console.log('[AI] Discovered Gemini models:', sorted.join(', '));
    keyModelCache.set(ck, {
      ...(cached || {}),
      discoveredModels: sorted,
      expiresAt: Date.now() + 10 * 60 * 1000
    });
    return sorted;
  } catch {
    return [];
  }
}

async function callGeminiWithFallback({ apiKey, body, timeoutMs = 25000 }) {
  const ck = cacheKeyOf(apiKey);
  const cached = keyModelCache.get(ck);
  const isAQKey = String(apiKey || '').trim().startsWith('AQ.');
  const discovered = cached?.useVertexExpress === true ? [] : await discoverGeminiModels(apiKey);

  const candidates = [];
  const add = (m) => { if (m && !candidates.includes(m) && candidates.length < 6) candidates.push(m); };
  if (cached?.workingModel) add(cached.workingModel);
  add('gemini-3.5-flash-lite');
  add('gemini-3.1-flash-lite');
  add('gemini-3.5-flash');
  for (const m of discovered) add(m);
  add('gemini-3.8-flash');

  // Respect cached endpoint mode accurately (boolean false must NOT fall back to trying Vertex again!)
  let modes;
  if (cached?.useVertexExpress === false) modes = [false];
  else if (cached?.useVertexExpress === true) modes = [true, false];
  else modes = isAQKey ? [false, true] : [false];

  let lastResult = null;
  let lastErrorMsg = '';

  for (const useVertexExpress of modes) {
    for (let i = 0; i < candidates.length; i++) {
      const modelName = candidates[i];
      // Retry up to 2 times on transient 503 high-demand spikes
      for (let attempt = 0; attempt < 2; attempt++) {
        const t0 = Date.now();
        try {
          const result = await callGeminiSingle({ apiKey, model: modelName, body, timeoutMs, useVertexExpress });
          lastResult = result;
          const errDetail = result.data?.error?.message || '';
          console.log(
            `[AI] ${useVertexExpress ? 'Vertex' : 'Gemini'} ${modelName} -> HTTP ${result.response.status} (${Date.now() - t0}ms)${errDetail ? ' | ' + errDetail.slice(0, 140) : ''}`
          );
          if (result.response.ok) {
            keyModelCache.set(ck, {
              ...(keyModelCache.get(ck) || {}),
              workingModel: modelName,
              useVertexExpress,
              expiresAt: Date.now() + 30 * 60 * 1000
            });
            return result;
          }

          lastErrorMsg = errDetail;
          if (result.response.status === 503 && attempt === 0) {
            await new Promise((r) => setTimeout(r, 1400));
            continue;
          }

          const isAuthFail = result.response.status === 401 || result.response.status === 403 || errDetail.toLowerCase().includes('api key not valid');
          if (isAuthFail) {
            i = candidates.length; // break inner model loop to try alternate endpoint mode
            break;
          }

          const isRecoverable =
            result.response.status === 404 ||
            result.response.status === 410 ||
            result.response.status === 503 ||
            result.response.status === 429 ||
            errDetail.includes('no longer available');

          if (!isRecoverable) {
            i = candidates.length;
          }
          break;
        } catch (err) {
          lastErrorMsg = err?.message || 'Timeout';
          console.log(`[AI] ${useVertexExpress ? 'Vertex' : 'Gemini'} ${modelName} -> ERR (${Date.now() - t0}ms): ${err?.name || lastErrorMsg}`);
          break;
        }
      }
    }
  }

  if (lastResult?.response?.status === 429) {
    throw new Error('API Key Gemini hiện đang hết lượt tạm thời (429). Thử đợi chút hoặc kiểm tra quota.');
  }
  throw new Error(lastErrorMsg ? lastErrorMsg.slice(0, 260) : `Lỗi kết nối Gemini (${lastResult?.response?.status || 'timeout'}).`);
}

async function callGemini({ apiKey, userContent, isTest = false }) {
  const body = isTest
    ? {
        contents: [{ role: 'user', parts: [{ text: 'Reply with JSON: {"ok": true, "message": "Gemini connected"}' }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
          maxOutputTokens: 64
        }
      }
    : {
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: 'user', parts: [{ text: userContent }] }],
        generationConfig: {
          temperature: 0.15,
          responseMimeType: 'application/json'
        }
      };

  const { data, cleanModel } = await callGeminiWithFallback({ apiKey, body, timeoutMs: isTest ? 15000 : 28000 });

  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!text) {
    throw new Error('AI không trả về nội dung hợp lệ (có thể bị bộ lọc an toàn chặn từ ngữ nhạy cảm).');
  }
  const parsed = extractJsonObject(text);
  if (parsed && typeof parsed === 'object') {
    parsed._usedModel = cleanModel;
  }
  return parsed;
}

async function callOpenAI({ apiKey, model, baseUrl, userContent, isTest = false }) {
  const cleanBase = (baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  const cleanModel = (model || 'gpt-4o-mini').trim();
  const url = `${cleanBase}/chat/completions`;

  const messages = isTest
    ? [
        { role: 'system', content: 'Respond only in valid JSON.' },
        { role: 'user', content: 'Return {"ok": true, "message": "OpenAI connected"}' }
      ]
    : [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userContent }
      ];

  const payload = {
    model: cleanModel,
    messages,
    temperature: isTest ? 0 : 0.2,
    response_format: { type: 'json_object' }
  };
  if (isTest) payload.max_tokens = 64;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload)
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errMsg = data?.error?.message || `OpenAI API error (${response.status})`;
    throw new Error(errMsg);
  }

  const text = data?.choices?.[0]?.message?.content || '';
  if (!text) {
    throw new Error('OpenAI returned an empty response.');
  }
  return extractJsonObject(text);
}

async function transcribeWithGemini({ apiKey, audioBase64, mimeType = 'audio/wav', language = 'auto', durationSec = 0 }) {
  const langHint =
    language === 'vi'
      ? 'Transcribe accurately in Vietnamese.'
      : language === 'en'
        ? 'Transcribe accurately in English.'
        : 'Transcribe accurately in the spoken language (Vietnamese or English as spoken).';

  const promptText = `You are a professional CapCut/TikTok subtitle generator with frame-accurate audio timing.
Listen VERY carefully to this audio clip (exact total duration: ${Number(durationSec || 0).toFixed(2)} seconds) and generate tightly synchronized timed subtitles.
${langHint}

Strict Rules:
1. SHORT 1-LINE CAPTIONS: Break speech into crisp, punchy segments of 3 to 6 words (maximum ~36 characters per segment) so each caption fits cleanly on ONE single line in a 4:3 frame.
2. EXACT TIMING (NO LAG): Set "start" to the EXACT second the speaker begins the first syllable of that segment (do NOT add delay or lag behind the voice!). Set "end" right when the last syllable finishes (or when the next segment starts).
3. NO DRIFT: Every timestamp must be a float in seconds strictly inside [0, ${Math.max(1, Number(durationSec || 60)).toFixed(2)}], with end > start, matching the actual audio clock from start to end without drifting late.
4. If the audio has only music/beats and no clear speech, return {"subtitles": [], "note": "Không phát hiện giọng nói rõ trong audio."}.
5. Return ONLY valid JSON matching:
{
  "subtitles": [
    { "start": 0.05, "end": 1.35, "text": "..." }
  ],
  "note": "Optional short Vietnamese status note"
}`;

  const body = {
    contents: [
      {
        role: 'user',
        parts: [
          { text: promptText },
          { inlineData: { mimeType, data: audioBase64 } }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.05,
      responseMimeType: 'application/json'
    }
  };

  const { data } = await callGeminiWithFallback({ apiKey, body, timeoutMs: 45000 });

  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!text) throw new Error('Gemini không trả về dữ liệu phụ đề.');
  const parsed = extractJsonObject(text);
  return {
    subtitles: Array.isArray(parsed.subtitles) ? parsed.subtitles : [],
    note: parsed.note || '',
    exactTimestamps: false
  };
}

function groupWhisperWordsIntoCaptions(words, maxWords = 6, maxChars = 36) {
  const captions = [];
  let bucket = [];
  let charCount = 0;

  const flush = () => {
    if (bucket.length === 0) return;
    const text = bucket.map((w) => w.word).join(' ').trim();
    if (text) {
      const start = Math.max(0, Number(bucket[0].start) || 0);
      const end = Math.max(start + 0.25, Number(bucket[bucket.length - 1].end) || start + 0.4);
      captions.push({
        start: Number(start.toFixed(2)),
        end: Number(end.toFixed(2)),
        text,
        words: bucket.map((w) => ({
          word: w.word,
          start: Number((Number(w.start) || start).toFixed(2)),
          end: Number((Number(w.end) || end).toFixed(2))
        }))
      });
    }
    bucket = [];
    charCount = 0;
  };

  for (let i = 0; i < words.length; i++) {
    const raw = words[i];
    const word = String(raw.word || '').trim();
    if (!word) continue;
    const wStart = Number(raw.start) || 0;
    const prevEnd = bucket.length ? (Number(bucket[bucket.length - 1].end) || wStart) : wStart;
    const pauseGap = wStart - prevEnd;

    if (bucket.length > 0 && (pauseGap > 0.35 || bucket.length >= maxWords || charCount + word.length + 1 > maxChars)) {
      flush();
    }

    bucket.push({ word, start: wStart, end: Number(raw.end) || wStart + 0.2 });
    charCount += word.length + 1;

    if (/[.!?。！？]$/.test(word) && bucket.length >= 2) {
      flush();
    }
  }
  flush();
  return captions;
}

async function transcribeWithOpenAI({ apiKey, baseUrl, audioBase64, mimeType = 'audio/wav', language = 'auto' }) {
  const cleanBase = (baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  const url = `${cleanBase}/audio/transcriptions`;
  const audioBuffer = Buffer.from(audioBase64, 'base64');

  const form = new FormData();
  form.append('file', new Blob([audioBuffer], { type: mimeType }), 'audio.wav');
  form.append('model', 'whisper-1');
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'word');
  form.append('timestamp_granularities[]', 'segment');
  if (language === 'vi' || language === 'en') {
    form.append('language', language);
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error?.message || `OpenAI Whisper error (${response.status})`);
  }

  let subtitles = [];
  if (Array.isArray(data.words) && data.words.length > 0) {
    subtitles = groupWhisperWordsIntoCaptions(data.words, 6, 36);
  } else {
    const segments = Array.isArray(data.segments) ? data.segments : [];
    subtitles = segments
      .map((s) => ({
        start: Number(s.start) || 0,
        end: Math.max((Number(s.start) || 0) + 0.3, Number(s.end) || 0),
        text: String(s.text || '').trim()
      }))
      .filter((s) => s.text.length > 0);
  }

  if (subtitles.length === 0 && data.text && String(data.text).trim()) {
    subtitles.push({ start: 0, end: 3, text: String(data.text).trim() });
  }

  return {
    subtitles,
    note: subtitles.length ? '' : 'Không phát hiện lời nói trong audio.',
    exactTimestamps: true
  };
}

function readRawBody(req, maxBytes = 1500 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('File tải lên quá lớn.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const whisperJobs = new Map();

async function handleApi(req, res, pathname, url) {
  try {
    // 1. System capabilities (faster-whisper + FFmpeg NVENC GPU + Server API Key)
    if (pathname === '/api/system/capabilities' && req.method === 'GET') {
      const [gpu, demucsInfo] = await Promise.all([checkNvencSupport(), checkDemucsAvailable()]);
      const envKey = String(process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY || '').trim();
      const serverProvider = envKey ? detectProvider(envKey, process.env.OPENAI_API_KEY ? 'openai' : 'gemini') : '';
      return sendJson(res, 200, {
        ok: true,
        isRender: IS_RENDER,
        fasterWhisper: isFasterWhisperAvailable(),
        defaultWhisperModel: IS_RENDER ? 'tiny.en' : 'small.en',
        whisperComputeType: 'int8',
        ffmpeg: gpu.ffmpeg,
        nvenc: gpu.nvenc,
        gpuName: gpu.gpuName,
        demucs: Boolean(demucsInfo?.available),
        serverHasApiKey: Boolean(envKey),
        serverProvider,
        exportOutputDir: IS_RENDER ? '' : getExportOutputDir()
      });
    }

    // 2a. Poll faster-whisper job (avoids proxy/stream timeouts on cloud hosts like Render)
    if (pathname === '/api/whisper/job' && req.method === 'GET') {
      const job = whisperJobs.get(url.searchParams.get('id') || '');
      if (!job) return sendJson(res, 404, { error: 'Không tìm thấy tiến trình tạo phụ đề.' });
      const cursor = Math.max(0, Math.min(job.subtitles.length, Math.floor(Number(url.searchParams.get('cursor')) || 0)));
      const subtitles = job.subtitles.slice(cursor);
      return sendJson(res, 200, {
        ok: true,
        status: job.status,
        message: job.message || '',
        percent: job.percent,
        timeSec: job.timeSec,
        duration: job.duration,
        subtitles,
        cursor: cursor + subtitles.length,
        note: job.note || '',
        error: job.error || '',
        result: job.status === 'done' ? job.result : null
      });
    }

    // 2. Local faster-whisper (CTranslate2 CPU int8 + Batched + word_timestamps=True) — supports NDJSON stream & polling job mode!
    if (pathname === '/api/whisper/transcribe' && req.method === 'POST') {
      if (!isFasterWhisperAvailable()) {
        return sendJson(res, 503, { error: 'Môi trường faster-whisper (.venv) chưa sẵn sàng.' });
      }
      // Disable Node HTTP timeout for long 10-30 minute videos
      req.setTimeout(0);
      res.setTimeout(0);

      const isBinary = (req.headers['content-type'] || '').includes('application/octet-stream') || (req.headers['content-type'] || '').includes('audio/');
      const wantsStream = url.searchParams.get('stream') === '1';
      const wantsJob = url.searchParams.get('job') === '1';
      let wavBuffer;
      let model = 'small.en';
      let language = 'en';
      let maxWords = 6;
      let maxChars = 36;

      if (isBinary) {
        wavBuffer = await readRawBody(req, 250 * 1024 * 1024);
        model = url.searchParams.get('model') || 'small.en';
        language = url.searchParams.get('language') || 'en';
        maxWords = Number(url.searchParams.get('maxWords')) || 6;
        maxChars = Number(url.searchParams.get('maxChars')) || 36;
      } else {
        const body = await readJsonBody(req, 150 * 1024 * 1024);
        if (!body.audioBase64) return sendJson(res, 400, { error: 'Không có dữ liệu âm thanh.' });
        wavBuffer = Buffer.from(body.audioBase64, 'base64');
        model = body.model || 'small.en';
        language = body.language || 'en';
        maxWords = Number(body.maxWords) || 6;
        maxChars = Number(body.maxChars) || 36;
      }

      const wavPath = path.join(getTempDir(), `fw_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.wav`);
      await fs.writeFile(wavPath, wavBuffer);
      wavBuffer = null;

      if (wantsJob) {
        const jobId = `wj_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const job = {
          id: jobId,
          status: 'running',
          message: 'Đang khởi động faster-whisper...',
          percent: 0,
          timeSec: 0,
          duration: 0,
          subtitles: [],
          note: '',
          error: '',
          result: null,
          startedAt: Date.now()
        };
        for (const [k, v] of whisperJobs) {
          if (Date.now() - v.startedAt > 30 * 60 * 1000 || whisperJobs.size >= 20) whisperJobs.delete(k);
        }
        whisperJobs.set(jobId, job);
        sendJson(res, 200, { ok: true, jobId });

        (async () => {
          try {
            const result = await transcribeWithFasterWhisper({
              audioPath: wavPath,
              model,
              language,
              device: 'cpu',
              computeType: 'int8',
              maxWords,
              maxChars,
              stream: true,
              onProgress: (ev) => {
                if (!ev) return;
                if (ev.event === 'status') {
                  job.message = ev.message || job.message;
                } else if (ev.event === 'progress') {
                  job.percent = Number(ev.percent) || job.percent;
                  job.timeSec = Number(ev.timeSec) || job.timeSec;
                  job.duration = Number(ev.duration) || job.duration;
                  if (Array.isArray(ev.subtitles) && ev.subtitles.length > 0) {
                    job.subtitles.push(...ev.subtitles);
                  }
                }
              }
            });
            if (Array.isArray(result.subtitles) && result.subtitles.length >= job.subtitles.length) {
              job.subtitles = result.subtitles;
            }
            job.percent = 100;
            job.note = result.note || '';
            job.result = result;
            job.status = 'done';
          } catch (err) {
            job.status = 'error';
            job.error = err?.message || 'Lỗi faster-whisper.';
          } finally {
            fs.unlink(wavPath).catch(() => {});
          }
        })();
        return;
      }

      const abortController = new AbortController();
      req.on('close', () => {
        if (!res.writableEnded) abortController.abort();
      });

      if (wantsStream) {
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no'
        });
        res.flushHeaders?.();
        res.socket?.setNoDelay?.(true);
        const writeLine = (obj) => {
          if (!res.writableEnded) {
            res.write(JSON.stringify(obj) + '\n');
          }
        };
        try {
          const result = await transcribeWithFasterWhisper({
            audioPath: wavPath,
            model,
            language,
            device: 'cpu',
            computeType: 'int8',
            maxWords,
            maxChars,
            stream: true,
            signal: abortController.signal,
            onProgress: (ev) => writeLine(ev)
          });
          writeLine({ event: 'done', ...result });
        } catch (err) {
          writeLine({ event: 'error', ok: false, error: err?.message || 'Lỗi faster-whisper.' });
        } finally {
          if (!res.writableEnded) res.end();
          fs.unlink(wavPath).catch(() => {});
        }
        return;
      }

      try {
        const result = await transcribeWithFasterWhisper({
          audioPath: wavPath,
          model,
          language,
          device: 'cpu',
          computeType: 'int8',
          maxWords,
          maxChars,
          stream: false,
          signal: abortController.signal
        });
        return sendJson(res, 200, result);
      } finally {
        fs.unlink(wavPath).catch(() => {});
      }
    }

    // 3. Build ASS Karaoke subtitle file
    if (pathname === '/api/subtitles/ass' && req.method === 'POST') {
      const body = await readJsonBody(req, 5 * 1024 * 1024);
      const ass = buildAssSubtitles({
        textClips: body.textClips || [],
        width: Number(body.width) || 720,
        height: Number(body.height) || 1280,
        template: body.template || null
      });
      return sendJson(res, 200, { ok: true, ass });
    }

    // 4a. Check which mediaIds are currently cached on server (prevents stale cache after restart)
    if (pathname === '/api/media/check' && req.method === 'POST') {
      const body = await readJsonBody(req, 1024 * 1024);
      const present = checkUploadedMediaIds(Array.isArray(body.mediaIds) ? body.mediaIds : []);
      return sendJson(res, 200, { ok: true, present });
    }

    // 4a-bis. Snap JSON segment cut boundaries to clean word/sentence boundaries via local faster-whisper (chống cắt cụt chữ!)
    if (pathname === '/api/snap-segments' && req.method === 'POST') {
      if (!isFasterWhisperAvailable()) {
        return sendJson(res, 503, { error: 'faster-whisper chưa sẵn sàng để căn khít lời nói.' });
      }
      const body = await readJsonBody(req, 2 * 1024 * 1024);
      const mediaId = String(body.mediaId || '').trim();
      const media = getUploadedMedia(mediaId);
      if (!media || !media.filePath) {
        return sendJson(res, 404, { error: 'Chưa tìm thấy file video nguồn trên server để căn khít lời nói.' });
      }
      const rawParts = Array.isArray(body.parts) ? body.parts : [];
      const flatSegs = [];
      const indexMap = [];
      for (let pi = 0; pi < rawParts.length; pi++) {
        const segs = Array.isArray(rawParts[pi]?.segments) ? rawParts[pi].segments : [];
        for (let si = 0; si < segs.length; si++) {
          flatSegs.push(segs[si]);
          indexMap.push({ pi, si });
        }
      }
      if (flatSegs.length === 0) {
        return sendJson(res, 200, { ok: true, parts: rawParts, adjustedCount: 0, notes: [] });
      }
      const resSnap = await snapBoundariesWithFasterWhisper({
        mediaPath: media.filePath,
        ffmpegPath: FFMPEG_EXE,
        segments: flatSegs,
        totalDuration: Number(body.totalDuration) || Number(media.duration) || 0,
        model: String(body.model || (IS_RENDER ? 'tiny.en' : 'small.en')),
        language: String(body.language || 'en')
      });
      const outParts = rawParts.map((p) => ({
        ...p,
        segments: Array.isArray(p?.segments) ? p.segments.map((s) => ({ ...s })) : []
      }));
      const snappedList = Array.isArray(resSnap.segments) ? resSnap.segments : [];
      for (let k = 0; k < snappedList.length && k < indexMap.length; k++) {
        const { pi, si } = indexMap[k];
        outParts[pi].segments[si].start = snappedList[k].start;
        outParts[pi].segments[si].end = snappedList[k].end;
      }
      return sendJson(res, 200, {
        ok: true,
        parts: outParts,
        adjustedCount: Number(resSnap.adjustedCount) || 0,
        notes: resSnap.notes || [],
        elapsedSec: resSnap.elapsedSec || 0
      });
    }

    // 4b. Stream local media file directly to disk (zero RAM bloat even for 1GB+ videos!)
    if (pathname === '/api/media/upload' && req.method === 'POST') {
      req.setTimeout(0);
      res.setTimeout(0);
      const mediaId = String(req.headers['x-media-id'] || url.searchParams.get('mediaId') || '');
      const filename = decodeURIComponent(String(req.headers['x-media-name'] || url.searchParams.get('name') || 'media.mp4'));
      const kind = String(req.headers['x-media-kind'] || url.searchParams.get('kind') || 'video');
      if (!mediaId) return sendJson(res, 400, { error: 'Thiếu mediaId.' });

      const contentLen = Number(req.headers['content-length'] || 0);
      if (IS_RENDER && contentLen > 95 * 1024 * 1024) {
        return sendJson(res, 413, {
          error: 'File lớn hơn 95MB trên Render Free — hãy chọn chế độ "⚡ Trình duyệt (WebCodecs)" để render ngay bằng GPU máy bạn không cần upload!'
        });
      }

      const maxBytes = IS_RENDER ? 95 * 1024 * 1024 : 2500 * 1024 * 1024;
      await fs.mkdir(getTempDir(), { recursive: true });
      const tmpPath = path.join(getTempDir(), `up_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.part`);
      await new Promise((resolve, reject) => {
        const ws = fsSync.createWriteStream(tmpPath);
        let written = 0;
        let failed = false;
        const fail = (err) => {
          if (failed) return;
          failed = true;
          ws.destroy();
          fs.unlink(tmpPath).catch(() => {});
          reject(err);
        };
        req.on('data', (chunk) => {
          written += chunk.length;
          if (written > maxBytes) {
            req.destroy();
            fail(new Error(IS_RENDER
              ? 'File quá lớn cho Render Free — hãy chuyển sang chế độ "⚡ Trình duyệt (WebCodecs)" để render trực tiếp không cần upload!'
              : 'File tải lên vượt giới hạn dung lượng.'));
          }
        });
        req.on('error', fail);
        ws.on('error', fail);
        ws.on('finish', resolve);
        req.pipe(ws);
      });

      const saved = await saveUploadedMedia({ mediaId, filename, kind, tempFilePath: tmpPath });
      return sendJson(res, 200, { ok: true, mediaId: saved.mediaId, hasAudio: saved.hasAudio });
    }

    // 4c. Extract exact 16kHz mono WAV slice from uploaded media via FFmpeg (bulletproof fallback for huge/non-WebAudio videos!)
    if (pathname === '/api/audio/extract-wav' && req.method === 'POST') {
      const body = await readJsonBody(req, 1024 * 1024);
      const wavBuf = await extractAudioSliceWav({
        mediaId: String(body.mediaId || ''),
        startSec: Number(body.startSec) || 0,
        durationSec: Number(body.durationSec) || 60,
        sampleRate: Number(body.sampleRate) || 16000
      });
      res.writeHead(200, {
        'Content-Type': 'audio/wav',
        'Content-Length': wavBuf.length,
        'Cache-Control': 'no-store'
      });
      res.end(wavBuf);
      return;
    }

    // 4d. Saved Templates & Topic Presets (F5-proof on local disk!)
    if (pathname === '/api/templates' && req.method === 'GET') {
      const tplFile = path.join(__dirname, '.saved-templates.json');
      try {
        if (fsSync.existsSync(tplFile)) {
          const parsed = JSON.parse(await fs.readFile(tplFile, 'utf8'));
          return sendJson(res, 200, {
            ok: true,
            customTemplates: Array.isArray(parsed?.customTemplates) ? parsed.customTemplates : [],
            activeForm: parsed?.activeForm && typeof parsed.activeForm === 'object' ? parsed.activeForm : null,
            defaultPresetId: typeof parsed?.defaultPresetId === 'string' ? parsed.defaultPresetId : ''
          });
        }
      } catch { /* ignore */ }
      return sendJson(res, 200, { ok: true, customTemplates: [], activeForm: null, defaultPresetId: '' });
    }

    if (pathname === '/api/templates' && req.method === 'POST') {
      const body = await readJsonBody(req, 25 * 1024 * 1024);
      const tplFile = path.join(__dirname, '.saved-templates.json');
      let existing = { customTemplates: [], activeForm: null, defaultPresetId: '' };
      try {
        if (fsSync.existsSync(tplFile)) {
          existing = JSON.parse(await fs.readFile(tplFile, 'utf8')) || existing;
        }
      } catch { /* ignore */ }
      const next = {
        customTemplates: Array.isArray(body.customTemplates) ? body.customTemplates.slice(0, 100) : (existing.customTemplates || []),
        activeForm: body.activeForm !== undefined ? body.activeForm : (existing.activeForm || null),
        defaultPresetId: body.defaultPresetId !== undefined ? String(body.defaultPresetId || '') : (existing.defaultPresetId || ''),
        updatedAt: Date.now()
      };
      if (!IS_RENDER) {
        await fs.writeFile(tplFile, JSON.stringify(next, null, 2), 'utf8');
      }
      return sendJson(res, 200, { ok: true, ...next });
    }

    // 4d-bgm. Persistent 3-Pack Background Music Library (auto-random + 6% default volume!)
    if (pathname === '/api/bgm/library' && req.method === 'GET') {
      const lib = await getBgmLibrary();
      return sendJson(res, 200, { ok: true, ...lib });
    }

    if (pathname === '/api/bgm/config' && req.method === 'POST') {
      const body = await readJsonBody(req, 128 * 1024);
      const lib = await updateBgmConfig({
        autoRandom: body.autoRandom,
        defaultVolume: body.defaultVolume,
        labels: body.labels
      });
      return sendJson(res, 200, { ok: true, ...lib });
    }

    if (pathname.startsWith('/api/bgm/set/') && pathname.endsWith('/upload') && req.method === 'POST') {
      req.setTimeout(0);
      res.setTimeout(0);
      const slotId = decodeURIComponent(pathname.slice('/api/bgm/set/'.length, -'/upload'.length));
      const originalName = decodeURIComponent(String(req.headers['x-bgm-name'] || url.searchParams.get('name') || 'bgm.mp3'));
      const label = decodeURIComponent(String(req.headers['x-bgm-label'] || url.searchParams.get('label') || ''));
      const maxBytes = 80 * 1024 * 1024;
      await fs.mkdir(getTempDir(), { recursive: true });
      const tmpPath = path.join(getTempDir(), `bgm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.part`);
      await new Promise((resolve, reject) => {
        const ws = fsSync.createWriteStream(tmpPath);
        let written = 0;
        let failed = false;
        const fail = (err) => {
          if (failed) return;
          failed = true;
          ws.destroy();
          fs.unlink(tmpPath).catch(() => {});
          reject(err);
        };
        req.on('data', (chunk) => {
          written += chunk.length;
          if (written > maxBytes) {
            req.destroy();
            fail(new Error('File nhạc nền vượt quá giới hạn 80MB.'));
          }
        });
        req.on('error', fail);
        ws.on('error', fail);
        ws.on('finish', resolve);
        req.pipe(ws);
      });
      const lib = await saveCustomBgmToSlot(slotId, { tempFilePath: tmpPath, originalName, label });
      return sendJson(res, 200, { ok: true, ...lib });
    }

    if (pathname.startsWith('/api/bgm/set/') && pathname.endsWith('/reset') && req.method === 'POST') {
      const slotId = decodeURIComponent(pathname.slice('/api/bgm/set/'.length, -'/reset'.length));
      const lib = await resetBgmSlotToDefault(slotId);
      return sendJson(res, 200, { ok: true, ...lib });
    }

    if (pathname.startsWith('/api/bgm/file/') && req.method === 'GET') {
      const slotId = decodeURIComponent(pathname.slice('/api/bgm/file/'.length));
      const resolved = await resolveBgmSlotFile(slotId);
      if (!resolved) return sendJson(res, 404, { error: 'Không tìm thấy file nhạc nền.' });
      const stat = await fs.stat(resolved.filePath);
      const total = stat.size;
      const rangeHeader = req.headers.range;
      if (rangeHeader && rangeHeader.startsWith('bytes=')) {
        const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
        const start = Math.max(0, Number.parseInt(startStr, 10) || 0);
        const end = endStr ? Math.min(total - 1, Number.parseInt(endStr, 10)) : total - 1;
        if (start >= total || end < start) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          'Content-Type': resolved.mimeType,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Cache-Control': 'no-cache'
        });
        fsSync.createReadStream(resolved.filePath, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, {
        'Content-Type': resolved.mimeType,
        'Content-Length': total,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache'
      });
      fsSync.createReadStream(resolved.filePath).pipe(res);
      return;
    }

    // 4d-overlays. Persistent Default Keyframe Overlay Form (auto-loaded on startup & new projects!)
    if (pathname === '/api/overlays/default' && req.method === 'GET') {
      const ovConfigFile = path.join(__dirname, '.saved-overlays-config.json');
      const ovDir = path.join(__dirname, '.saved-overlays');
      try {
        if (fsSync.existsSync(ovConfigFile)) {
          const parsed = JSON.parse(await fs.readFile(ovConfigFile, 'utf8'));
          const rawLayers = Array.isArray(parsed?.layers) ? parsed.layers : [];
          const validLayers = [];
          for (const layer of rawLayers) {
            const fname = path.basename(String(layer?.fileName || ''));
            if (!fname) continue;
            const fullPath = path.join(ovDir, fname);
            if (!fsSync.existsSync(fullPath)) continue;
            validLayers.push({
              ...layer,
              fileName: fname,
              url: `/api/overlays/file/${encodeURIComponent(fname)}`
            });
          }
          return sendJson(res, 200, {
            ok: true,
            config: {
              autoOptions: parsed?.autoOptions && typeof parsed.autoOptions === 'object' ? parsed.autoOptions : null,
              layers: validLayers,
              updatedAt: parsed?.updatedAt || Date.now()
            }
          });
        }
      } catch { /* ignore */ }
      return sendJson(res, 200, { ok: true, config: null });
    }

    if (pathname === '/api/overlays/upload' && req.method === 'POST') {
      req.setTimeout(0);
      res.setTimeout(0);
      const originalName = decodeURIComponent(String(req.headers['x-ov-name'] || url.searchParams.get('name') || 'overlay.mp4'));
      const rawExt = path.extname(originalName).toLowerCase();
      const safeExt = ['.mp4', '.mov', '.webm', '.mkv', '.m4v', '.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(rawExt) ? rawExt : '.mp4';
      const ovDir = path.join(__dirname, '.saved-overlays');
      await fs.mkdir(ovDir, { recursive: true });
      const fileName = `ov_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${safeExt}`;
      const destPath = path.join(ovDir, fileName);
      const maxBytes = 150 * 1024 * 1024;
      let written = 0;
      await new Promise((resolve, reject) => {
        const ws = fsSync.createWriteStream(destPath);
        let failed = false;
        const fail = (err) => {
          if (failed) return;
          failed = true;
          ws.destroy();
          fs.unlink(destPath).catch(() => {});
          reject(err);
        };
        req.on('data', (chunk) => {
          written += chunk.length;
          if (written > maxBytes) {
            req.destroy();
            fail(new Error('File lớp phủ vượt quá giới hạn 150MB.'));
          }
        });
        req.on('error', fail);
        ws.on('error', fail);
        ws.on('finish', resolve);
        req.pipe(ws);
      });
      return sendJson(res, 200, {
        ok: true,
        fileName,
        url: `/api/overlays/file/${encodeURIComponent(fileName)}`,
        size: written
      });
    }

    if (pathname === '/api/overlays/default' && req.method === 'POST') {
      const body = await readJsonBody(req, 10 * 1024 * 1024);
      const ovConfigFile = path.join(__dirname, '.saved-overlays-config.json');
      const ovDir = path.join(__dirname, '.saved-overlays');

      if (body.clear) {
        try { if (fsSync.existsSync(ovConfigFile)) await fs.unlink(ovConfigFile); } catch { /* ignore */ }
        try {
          if (fsSync.existsSync(ovDir)) {
            const entries = await fs.readdir(ovDir);
            for (const f of entries) await fs.unlink(path.join(ovDir, f)).catch(() => {});
          }
        } catch { /* ignore */ }
        return sendJson(res, 200, { ok: true, cleared: true });
      }

      const safeLayers = (Array.isArray(body.layers) ? body.layers : [])
        .slice(0, 12)
        .map((l) => ({
          name: String(l?.name || 'overlay'),
          kind: l?.kind === 'image' ? 'image' : 'video',
          fileName: path.basename(String(l?.fileName || '')),
          duration: Number(l?.duration) || 10,
          width: Number(l?.width) || 1080,
          height: Number(l?.height) || 1920,
          clip: l?.clip && typeof l.clip === 'object' ? l.clip : {}
        }))
        .filter((l) => l.fileName);

      const savedPayload = {
        autoOptions: body.autoOptions && typeof body.autoOptions === 'object' ? body.autoOptions : null,
        layers: safeLayers,
        updatedAt: Date.now()
      };

      if (!IS_RENDER) {
        await fs.mkdir(ovDir, { recursive: true });
        await fs.writeFile(ovConfigFile, JSON.stringify(savedPayload, null, 2), 'utf8');
        // Clean up orphaned overlay files no longer referenced
        try {
          const keep = new Set(safeLayers.map((l) => l.fileName));
          const existingFiles = await fs.readdir(ovDir);
          for (const f of existingFiles) {
            if (!keep.has(f)) {
              await fs.unlink(path.join(ovDir, f)).catch(() => {});
            }
          }
        } catch { /* ignore */ }
      }

      return sendJson(res, 200, {
        ok: true,
        config: {
          ...savedPayload,
          layers: safeLayers.map((l) => ({ ...l, url: `/api/overlays/file/${encodeURIComponent(l.fileName)}` }))
        }
      });
    }

    if (pathname.startsWith('/api/overlays/file/') && req.method === 'GET') {
      const safeName = path.basename(decodeURIComponent(pathname.slice('/api/overlays/file/'.length)));
      const filePath = path.join(__dirname, '.saved-overlays', safeName);
      if (!safeName || !fsSync.existsSync(filePath)) {
        return sendJson(res, 404, { error: 'Không tìm thấy file lớp phủ đã lưu.' });
      }
      const ext = path.extname(safeName).toLowerCase();
      const mimeMap = {
        '.mp4': 'video/mp4',
        '.m4v': 'video/mp4',
        '.mov': 'video/quicktime',
        '.webm': 'video/webm',
        '.mkv': 'video/x-matroska',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif'
      };
      const mimeType = mimeMap[ext] || 'application/octet-stream';
      const stat = await fs.stat(filePath);
      const total = stat.size;
      const rangeHeader = req.headers.range;
      if (rangeHeader && rangeHeader.startsWith('bytes=')) {
        const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
        const start = Math.max(0, Number.parseInt(startStr, 10) || 0);
        const end = endStr ? Math.min(total - 1, Number.parseInt(endStr, 10)) : total - 1;
        if (start >= total || end < start) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          'Content-Type': mimeType,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Cache-Control': 'no-cache'
        });
        fsSync.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, {
        'Content-Type': mimeType,
        'Content-Length': total,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache'
      });
      fsSync.createReadStream(filePath).pipe(res);
      return;
    }

    // 4d-bgvideo. Persistent Default Background Video (spans all cut Parts, auto-loaded on startup!)
    if (pathname === '/api/bg-video/default' && req.method === 'GET') {
      const cfgFile = path.join(__dirname, '.saved-bg-video-config.json');
      const bgDir = path.join(__dirname, '.saved-bg-videos');
      try {
        if (fsSync.existsSync(cfgFile)) {
          const parsed = JSON.parse(await fs.readFile(cfgFile, 'utf8'));
          const fname = path.basename(String(parsed?.fileName || ''));
          if (fname && fsSync.existsSync(path.join(bgDir, fname))) {
            return sendJson(res, 200, {
              ok: true,
              config: {
                name: String(parsed?.name || fname),
                fileName: fname,
                url: `/api/bg-video/file/${encodeURIComponent(fname)}`,
                duration: Number(parsed?.duration) || 0,
                width: Number(parsed?.width) || 1080,
                height: Number(parsed?.height) || 1920,
                brightness: Number.isFinite(Number(parsed?.brightness)) ? Number(parsed.brightness) : 0.78,
                blur: Number.isFinite(Number(parsed?.blur)) ? Number(parsed.blur) : 0,
                speed: Number.isFinite(Number(parsed?.speed)) ? Number(parsed.speed) : 1,
                scale: Number.isFinite(Number(parsed?.scale)) ? Number(parsed.scale) : 1,
                scaleX: Number.isFinite(Number(parsed?.scaleX)) ? Number(parsed.scaleX) : 1,
                scaleY: Number.isFinite(Number(parsed?.scaleY)) ? Number(parsed.scaleY) : 1,
                x: Number.isFinite(Number(parsed?.x)) ? Number(parsed.x) : 0,
                y: Number.isFinite(Number(parsed?.y)) ? Number(parsed.y) : 0,
                updatedAt: parsed?.updatedAt || Date.now()
              }
            });
          }
        }
      } catch { /* ignore */ }
      return sendJson(res, 200, { ok: true, config: null });
    }

    if (pathname === '/api/bg-video/upload' && req.method === 'POST') {
      req.setTimeout(0);
      res.setTimeout(0);
      const originalName = decodeURIComponent(String(req.headers['x-bg-name'] || url.searchParams.get('name') || 'bg_video.mp4'));
      const rawExt = path.extname(originalName).toLowerCase();
      const safeExt = ['.mp4', '.mov', '.webm', '.mkv', '.m4v'].includes(rawExt) ? rawExt : '.mp4';
      const bgDir = path.join(__dirname, '.saved-bg-videos');
      await fs.mkdir(bgDir, { recursive: true });
      const fileName = `bg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${safeExt}`;
      const destPath = path.join(bgDir, fileName);
      const maxBytes = 500 * 1024 * 1024;
      let written = 0;
      await new Promise((resolve, reject) => {
        const ws = fsSync.createWriteStream(destPath);
        let failed = false;
        const fail = (err) => {
          if (failed) return;
          failed = true;
          ws.destroy();
          fs.unlink(destPath).catch(() => {});
          reject(err);
        };
        req.on('data', (chunk) => {
          written += chunk.length;
          if (written > maxBytes) {
            req.destroy();
            fail(new Error('File video nền vượt quá giới hạn 500MB.'));
          }
        });
        req.on('error', fail);
        ws.on('error', fail);
        ws.on('finish', resolve);
        req.pipe(ws);
      });
      return sendJson(res, 200, {
        ok: true,
        fileName,
        url: `/api/bg-video/file/${encodeURIComponent(fileName)}`,
        size: written
      });
    }

    if (pathname === '/api/bg-video/default' && req.method === 'POST') {
      const body = await readJsonBody(req, 5 * 1024 * 1024);
      const cfgFile = path.join(__dirname, '.saved-bg-video-config.json');
      const bgDir = path.join(__dirname, '.saved-bg-videos');

      if (body.clear) {
        try { if (fsSync.existsSync(cfgFile)) await fs.unlink(cfgFile); } catch { /* ignore */ }
        try {
          if (fsSync.existsSync(bgDir)) {
            const entries = await fs.readdir(bgDir);
            for (const f of entries) await fs.unlink(path.join(bgDir, f)).catch(() => {});
          }
        } catch { /* ignore */ }
        return sendJson(res, 200, { ok: true, cleared: true });
      }

      const fileName = path.basename(String(body.fileName || ''));
      if (!fileName) return sendJson(res, 400, { error: 'Thiếu fileName video nền.' });

      const savedPayload = {
        name: String(body.name || fileName),
        fileName,
        duration: Number(body.duration) || 0,
        width: Number(body.width) || 1080,
        height: Number(body.height) || 1920,
        brightness: Number.isFinite(Number(body.brightness)) ? Number(body.brightness) : 0.78,
        blur: Number.isFinite(Number(body.blur)) ? Number(body.blur) : 0,
        speed: Number.isFinite(Number(body.speed)) ? Number(body.speed) : 1,
        scale: Number.isFinite(Number(body.scale)) ? Number(body.scale) : 1,
        scaleX: Number.isFinite(Number(body.scaleX)) ? Number(body.scaleX) : 1,
        scaleY: Number.isFinite(Number(body.scaleY)) ? Number(body.scaleY) : 1,
        x: Number.isFinite(Number(body.x)) ? Number(body.x) : 0,
        y: Number.isFinite(Number(body.y)) ? Number(body.y) : 0,
        updatedAt: Date.now()
      };

      if (!IS_RENDER) {
        await fs.mkdir(bgDir, { recursive: true });
        await fs.writeFile(cfgFile, JSON.stringify(savedPayload, null, 2), 'utf8');
        try {
          const existingFiles = await fs.readdir(bgDir);
          for (const f of existingFiles) {
            if (f !== fileName) {
              await fs.unlink(path.join(bgDir, f)).catch(() => {});
            }
          }
        } catch { /* ignore */ }
      }

      return sendJson(res, 200, {
        ok: true,
        config: {
          ...savedPayload,
          url: `/api/bg-video/file/${encodeURIComponent(fileName)}`
        }
      });
    }

    if (pathname.startsWith('/api/bg-video/file/') && req.method === 'GET') {
      const safeName = path.basename(decodeURIComponent(pathname.slice('/api/bg-video/file/'.length)));
      const filePath = path.join(__dirname, '.saved-bg-videos', safeName);
      if (!safeName || !fsSync.existsSync(filePath)) {
        return sendJson(res, 404, { error: 'Không tìm thấy file video nền đã lưu.' });
      }
      const ext = path.extname(safeName).toLowerCase();
      const mimeMap = {
        '.mp4': 'video/mp4',
        '.m4v': 'video/mp4',
        '.mov': 'video/quicktime',
        '.webm': 'video/webm',
        '.mkv': 'video/x-matroska'
      };
      const mimeType = mimeMap[ext] || 'video/mp4';
      const stat = await fs.stat(filePath);
      const total = stat.size;
      const rangeHeader = req.headers.range;
      if (rangeHeader && rangeHeader.startsWith('bytes=')) {
        const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
        const start = Math.max(0, Number.parseInt(startStr, 10) || 0);
        const end = endStr ? Math.min(total - 1, Number.parseInt(endStr, 10)) : total - 1;
        if (start >= total || end < start) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          'Content-Type': mimeType,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Cache-Control': 'no-cache'
        });
        fsSync.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, {
        'Content-Type': mimeType,
        'Content-Length': total,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache'
      });
      fsSync.createReadStream(filePath).pipe(res);
      return;
    }

    // 4d-transitions. Serve transition overlay videos & SFX WAV files from assets/transitions/
    if (pathname.startsWith('/assets/transitions/') && req.method === 'GET') {
      const rel = decodeURIComponent(pathname.slice('/assets/transitions/'.length)).replace(/\\/g, '/');
      if (!rel || rel.includes('..')) return sendJson(res, 400, { error: 'Invalid asset path' });
      const baseDir = path.resolve(__dirname, 'assets', 'transitions');
      const fullPath = path.resolve(baseDir, rel);
      if (!fullPath.startsWith(baseDir + path.sep) || !fsSync.existsSync(fullPath)) {
        return sendJson(res, 404, { error: 'Transition asset not found' });
      }
      const ext = path.extname(fullPath).toLowerCase();
      const mimeMap = {
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
        '.mov': 'video/quicktime',
        '.wav': 'audio/wav',
        '.mp3': 'audio/mpeg',
        '.ogg': 'audio/ogg'
      };
      const mimeType = mimeMap[ext] || 'application/octet-stream';
      const stat = await fs.stat(fullPath);
      const total = stat.size;
      const rangeHeader = req.headers.range;
      if (rangeHeader && rangeHeader.startsWith('bytes=')) {
        const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
        const start = Math.max(0, Number.parseInt(startStr, 10) || 0);
        const end = endStr ? Math.min(total - 1, Number.parseInt(endStr, 10)) : total - 1;
        if (start >= total || end < start) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          'Content-Type': mimeType,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Cache-Control': 'public, max-age=300'
        });
        fsSync.createReadStream(fullPath, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, {
        'Content-Type': mimeType,
        'Content-Length': total,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=300'
      });
      fsSync.createReadStream(fullPath).pipe(res);
      return;
    }

    // 4e. Permanent sensitive-word censor config (saved to .saved-censor-config.json on local disk!)
    if (pathname === '/api/censor/config' && req.method === 'GET') {
      const cfgFile = path.join(__dirname, '.saved-censor-config.json');
      try {
        if (fsSync.existsSync(cfgFile)) {
          const parsed = JSON.parse(await fs.readFile(cfgFile, 'utf8'));
          if (parsed && typeof parsed === 'object') {
            return sendJson(res, 200, {
              ok: true,
              config: {
                autoBeep: parsed.autoBeep !== false,
                maskSubtitle: parsed.maskSubtitle !== false,
                useDefaultList: parsed.useDefaultList !== false,
                includeViolence: Boolean(parsed.includeViolence),
                beepVolume: Number.isFinite(Number(parsed.beepVolume)) ? Math.max(0.05, Math.min(1, Number(parsed.beepVolume))) : 0.4,
                customWords: Array.isArray(parsed.customWords)
                  ? parsed.customWords.map((w) => String(w || '').trim().toLowerCase()).filter(Boolean)
                  : String(parsed.customWords || '')
                      .split(/[\n,;|]+/)
                      .map((w) => w.trim().toLowerCase())
                      .filter(Boolean)
              }
            });
          }
        }
      } catch { /* ignore */ }
      return sendJson(res, 200, { ok: true, config: null });
    }

    if (pathname === '/api/censor/config' && req.method === 'POST') {
      const body = await readJsonBody(req, 512 * 1024);
      const rawWords = Array.isArray(body.customWords)
        ? body.customWords
        : String(body.customWords || '').split(/[\n,;|]+/);
      const seen = new Set();
      const customWords = [];
      for (const w of rawWords) {
        const clean = String(w || '').trim().toLowerCase();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        customWords.push(clean);
        if (customWords.length >= 500) break;
      }
      const next = {
        autoBeep: body.autoBeep !== false,
        maskSubtitle: body.maskSubtitle !== false,
        useDefaultList: body.useDefaultList !== false,
        includeViolence: Boolean(body.includeViolence),
        beepVolume: Number.isFinite(Number(body.beepVolume)) ? Math.max(0.05, Math.min(1, Number(body.beepVolume))) : 0.4,
        customWords,
        updatedAt: Date.now()
      };
      if (!IS_RENDER) {
        const cfgFile = path.join(__dirname, '.saved-censor-config.json');
        await fs.writeFile(cfgFile, JSON.stringify(next, null, 2), 'utf8');
      }
      return sendJson(res, 200, { ok: true, config: next });
    }

    if (pathname === '/api/export/config' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        isRender: IS_RENDER,
        outputDir: IS_RENDER ? '' : getExportOutputDir(),
        defaultOutputDir: IS_RENDER ? '' : getDefaultExportOutputDir()
      });
    }

    if (pathname === '/api/export/config' && req.method === 'POST') {
      if (IS_RENDER) {
        return sendJson(res, 400, { error: 'Chọn thư mục lưu trực tiếp chỉ hỗ trợ khi chạy trên máy tính local.' });
      }
      const body = await readJsonBody(req, 64 * 1024);
      const outputDir = await setExportOutputDir(body.outputDir);
      return sendJson(res, 200, { ok: true, outputDir });
    }

    if (pathname === '/api/export/pick-folder' && req.method === 'POST') {
      if (IS_RENDER) {
        return sendJson(res, 400, { error: 'Chọn thư mục lưu trực tiếp chỉ hỗ trợ khi chạy trên máy tính local.' });
      }
      req.setTimeout(0);
      res.setTimeout(0);
      const body = await readJsonBody(req, 64 * 1024).catch(() => ({}));
      const picked = await pickExportFolderDialog(body.initialDir || getExportOutputDir());
      if (!picked) {
        return sendJson(res, 200, { ok: true, cancelled: true, outputDir: getExportOutputDir() });
      }
      const outputDir = await setExportOutputDir(picked);
      return sendJson(res, 200, { ok: true, cancelled: false, outputDir });
    }

    if (pathname === '/api/export/open-folder' && req.method === 'POST') {
      if (IS_RENDER) {
        return sendJson(res, 400, { error: 'Mở thư mục chỉ hỗ trợ khi chạy local.' });
      }
      const body = await readJsonBody(req, 64 * 1024).catch(() => ({}));
      const opened = await openExportFolderInOS(body.outputDir || getExportOutputDir());
      return sendJson(res, 200, { ok: true, outputDir: opened });
    }

    if (pathname === '/api/export/save-note' && req.method === 'POST') {
      if (IS_RENDER) {
        return sendJson(res, 400, { error: 'Lưu file note trực tiếp chỉ hỗ trợ khi chạy local.' });
      }
      const body = await readJsonBody(req, 2 * 1024 * 1024);
      const content = String(body.content ?? '');
      if (!content.trim()) {
        return sendJson(res, 400, { error: 'Nội dung caption & hashtag đang trống.' });
      }
      const saved = await saveTextNoteToOutputDir({
        filename: String(body.filename || ''),
        content,
        outputDir: String(body.outputDir || '')
      });
      return sendJson(res, 200, { ok: true, ...saved });
    }

    if (pathname === '/api/export/save-file' && req.method === 'POST') {
      if (IS_RENDER) {
        return sendJson(res, 400, { error: 'Lưu file trực tiếp chỉ hỗ trợ khi chạy local.' });
      }
      req.setTimeout(0);
      res.setTimeout(0);
      const filename = decodeURIComponent(String(req.headers['x-filename'] || url.searchParams.get('filename') || 'promptcut_video.mp4'));
      const customDir = decodeURIComponent(String(req.headers['x-output-dir'] || ''));
      const tmpPath = path.join(getTempDir(), `save_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp4`);
      await fs.mkdir(getTempDir(), { recursive: true });
      await new Promise((resolve, reject) => {
        const ws = fsSync.createWriteStream(tmpPath);
        let failed = false;
        const fail = (err) => {
          if (failed) return;
          failed = true;
          ws.destroy();
          fs.unlink(tmpPath).catch(() => {});
          reject(err);
        };
        req.on('error', fail);
        ws.on('error', fail);
        ws.on('finish', resolve);
        req.pipe(ws);
      });
      try {
        const saved = await saveExportedFileToOutputDir({
          sourcePath: tmpPath,
          filename,
          outputDir: customDir || getExportOutputDir()
        });
        return sendJson(res, 200, { ok: true, ...saved });
      } finally {
        fs.unlink(tmpPath).catch(() => {});
      }
    }

    // 5. Start FFmpeg NVIDIA GPU Export job (with ASS karaoke burn-in + parallel NVENC)
    if (pathname === '/api/export/start' && req.method === 'POST') {
      const body = await readJsonBody(req, 25 * 1024 * 1024);
      const started = await startGpuExportJob(body);
      return sendJson(res, 200, { ok: true, ...started });
    }

    // 6. Export status poll
    if (pathname.startsWith('/api/export/status/') && req.method === 'GET') {
      const jobId = pathname.slice('/api/export/status/'.length);
      const status = getExportJobStatus(jobId);
      if (!status) return sendJson(res, 404, { error: 'Không tìm thấy tiến trình xuất video.' });
      return sendJson(res, 200, { ok: true, ...status });
    }

    // 7. Cancel GPU export
    if (pathname.startsWith('/api/export/cancel/') && req.method === 'POST') {
      const jobId = pathname.slice('/api/export/cancel/'.length);
      cancelExportJob(jobId);
      return sendJson(res, 200, { ok: true });
    }

    // 8. Download finished MP4
    if (pathname.startsWith('/api/export/download/') && req.method === 'GET') {
      const jobId = pathname.slice('/api/export/download/'.length);
      const fileInfo = getExportJobFile(jobId);
      if (!fileInfo) return sendJson(res, 404, { error: 'File xuất chưa sẵn sàng hoặc đã bị xóa.' });
      const stat = await fs.stat(fileInfo.filePath);
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="${encodeURIComponent(fileInfo.filename)}"`
      });
      fsSync.createReadStream(fileInfo.filePath).pipe(res);
      return;
    }

    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    const maxBytes =
      pathname === '/api/ai/transcribe'
        ? 30 * 1024 * 1024
        : pathname === '/api/ai/template'
          ? 25 * 1024 * 1024
          : 4 * 1024 * 1024;
    const body = await readJsonBody(req, maxBytes);
    const { apiKey = '', baseUrl = '', prompt = '', projectState = null, history = [] } = body;

    // Fallback cleanly to server environment GEMINI_API_KEY / OPENAI_API_KEY (e.g. .env or Render env) when browser key is empty!
    const serverEnvKey = String(process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY || '').trim();
    const clientKey = String(apiKey || '').trim();
    const cleanKey = clientKey || serverEnvKey;
    if (!cleanKey) {
      return sendJson(res, 400, { error: 'Vui lòng nhập API Key (Gemini hoặc OpenAI) trong phần Cài đặt API.' });
    }

    const provider = detectProvider(cleanKey, clientKey ? body.provider : (process.env.GEMINI_API_KEY ? 'gemini' : 'openai'));
    const serverProvider = serverEnvKey ? detectProvider(serverEnvKey, process.env.GEMINI_API_KEY ? 'gemini' : 'openai') : '';
    const withServerKeyFallback = async (fn) => {
      try {
        return await fn(cleanKey, provider);
      } catch (err) {
        if (clientKey && serverEnvKey && clientKey !== serverEnvKey) {
          console.log('[AI] Client API key failed, automatically falling back to server .env API key...');
          return await fn(serverEnvKey, serverProvider);
        }
        throw err;
      }
    };

    if (pathname === '/api/ai/transcribe') {
      const { audioBase64 = '', mimeType = 'audio/wav', language = 'auto', durationSec = 0 } = body;
      if (!audioBase64) {
        return sendJson(res, 400, { error: 'Không có dữ liệu âm thanh để nhận diện phụ đề.' });
      }
      const result = await withServerKeyFallback((k, p) =>
        p === 'openai'
          ? transcribeWithOpenAI({ apiKey: k, baseUrl, audioBase64, mimeType, language })
          : transcribeWithGemini({ apiKey: k, audioBase64, mimeType, language, durationSec })
      );
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname === '/api/ai/test') {
      const result =
        provider === 'openai'
          ? await callOpenAI({ apiKey: cleanKey, model: 'gpt-4o-mini', baseUrl, isTest: true })
          : await callGemini({ apiKey: cleanKey, isTest: true });
      return sendJson(res, 200, { ok: true, provider, model: result?._usedModel || 'gpt-4o-mini', result });
    }

    if (pathname === '/api/ai/template') {
      const { imageBase64 = '', imageMime = 'image/jpeg', prompt: tplPrompt = '', imageMetrics = null } = body;
      console.log(
        `[AI Template] image=${imageBase64 ? `${Math.round((imageBase64.length * 3) / 4 / 1024)}KB (${imageMime})` : 'none'} prompt=${tplPrompt ? tplPrompt.slice(0, 60) : '(empty)'}`
      );
      const metricsNote = imageMetrics && typeof imageMetrics === 'object'
        ? `\nPRE-MEASURED REAL PIXEL METRICS FROM THE REFERENCE IMAGE (trust these hex colors & vertical geometry closely!):\n${JSON.stringify(imageMetrics, null, 2)}`
        : '';
      const instruction = `You are a precision TikTok/Reels/Shorts video template cloner.
Analyze the provided reference image (and pre-measured pixel telemetry if provided) + user note, and output ONLY valid JSON to replicate the reference image's EXACT visual layout, graphic frame, cutout box, colors, typography, framing, and subtitle style inside PromptCut Studio:
{
  "name": "Short descriptive Vietnamese template name",
  "isGraphicFrame": true | false,
  "backdropType": "solid" | "textured_bar" | "blur_video" | "graphic_frame" | "none",
  "videoBox": null | { "yTop": 0.28, "yBot": 0.725 },
  "aspectRatio": "9:16" | "16:9" | "4:3" | "1:1" | "4:5",
  "fitMode": "cover" | "contain" | "blur_bg",
  "subtitleStyle": "viral_red" | "vt_electric_cyan" | "vt_crimson_pill" | "vt_hot_pink_mint" | "vt_gold_luxury" | "vt_magenta_velvet" | "vt_ice_crimson" | "vt_emerald_nature" | "vt_lime_aqua" | "capcut_karaoke" | "capcut_yellow" | "capcut_box" | "capcut_bold" | "minimal" | "neon" | "cc_red_glow" | "cc_white_stroke" | "cc_cyan_hi" | "cc_yellow_hi" | "cc_green_hi" | "cc_gold_bold" | "cc_lemon_stroke" | "cc_yellow_italic" | "cc_mint_italic",
  "subtitleLayout": {
    "posX": 0.5,
    "posY": 0.70,
    "fontScale": 1.0,
    "chunkMode": "1word" | "short" | "multi"
  },
  "template": {
    "enabled": true | false,
    "customBox": null | { "x": 0.097, "y": 0.33, "w": 0.805, "h": 0.341, "radius": 0.026 },
    "boxBorderColor": "" | "#586578",
    "titleTop": "EXACT LINE 1 TEXT FROM IMAGE (or empty string if blank frame has NO title text)",
    "titleBottom": "EXACT LINE 2 TEXT FROM IMAGE (or empty string if 1 line or no header)",
    "titleTopX": 0.5,
    "titleTopY": 0.165,
    "titleBottomX": 0.5,
    "titleBottomY": 0.215,
    "titleTopColor": "#ffffff",
    "titleBottomStroke": "#ffffff",
    "titleBoxColor": "" | "#000000" | "#ffffff",
    "titleFont": "Anton" | "Bebas Neue" | "Impact" | "Oswald" | "Bangers" | "Montserrat" | "Russo One" | "Archivo Black",
    "titleStyle": "viral_red_outline" | "black_box_white" | "white_box_black" | "yellow_red_3d" | "tall_white_outline" | "white_black_stroke" | "cc_red_glow" | "cc_white_stroke" | "cc_cyan_hi" | "cc_yellow_hi" | "cc_green_hi" | "cc_gold_bold" | "cc_lemon_stroke" | "cc_mint_italic" | "vt_electric_cyan" | "vt_crimson_pill" | "vt_hot_pink_mint" | "vt_gold_luxury" | "vt_magenta_velvet" | "vt_ice_crimson" | "vt_emerald_nature" | "vt_lime_aqua",
    "partText": "Part 2 (exact capitalization if Part badge exists in image, else empty string)",
    "partStyle": "underline" | "black_box" | "white_box" | "pill_outline",
    "partY": null | 0.88,
    "partDrawnInFrame": false | true,
    "partBorderColor": "" | "#52b6e7",
    "watermark": "@handle if visible in image else empty string",
    "accentColor": "#f02229",
    "highlightColor": "#f02229",
    "bgColor": "#000000",
    "outerBlur": true | false,
    "titleScale": 1.0,
    "boxOffsetY": 0,
    "showPartUnderline": true | false
  }
}

CRITICAL CLONING RULES (match the reference image as faithfully as possible!):
0. BLANK GRAPHIC FRAME / MOCKUP TEMPLATE (HIGHEST PRIORITY!):
   - If the reference image is a BLANK TEMPLATE FRAME / BACKGROUND GRAPHIC (e.g., grid/gradient/textured/dark/colored 9:16 background with an EMPTY bordered or rounded-rectangle video cutout slot in the middle, with or without an empty pill/box badge below it — and NO real video scene playing inside the box):
     * MUST set "isGraphicFrame": true, "backdropType": "graphic_frame", and "template.enabled": true (NEVER set enabled: false!).
     * Set "fitMode": "cover" and "template.outerBlur": false.
     * Set "template.customBox" to the EXACT normalized { x, y, w, h, radius } of the empty video cutout slot (trust the pre-measured customBox metrics if provided!).
     * If there is an empty pill/box badge drawn below the video box (like a glowing cyan/colored rounded pill), set "template.partDrawnInFrame": true, "template.partStyle": "pill_outline", "template.partY" to its normalized vertical center (e.g. 0.74), "template.partBorderColor" & "template.accentColor" to its exact hex color, and "template.partText": "PART 1" (so the user sees PART 1 centered right inside their badge).
     * If the blank frame has NO title text written above the box, set "template.titleTop": "", "template.titleBottom": "", "template.watermark": "", and set "template.titleTopY" / "template.titleBottomY" cleanly centered in the open header area above the box.
1. REGULAR VIDEO SCREENSHOT FRAMING & BACKDROP TYPE (when isGraphicFrame is false — i.e., a real video is visible inside):
   - ONLY set "template.enabled": false and "backdropType": "none" if it is a FULL-SCREEN vertical 9:16 real video with NO top/bottom bars, NO bordered video cutout box, and NO header title block.
   - TEXTURED / PAPER / SAND / MARBLE / WOOD / PATTERN TOP & BOTTOM BARS (CRITICAL!):
     * Look carefully at the top & bottom areas above and below the middle video!
     * If they are a TEXTURED/PATTERNED/PAPER/SAND/FABRIC/GRADIENT backdrop (different from the video content inside — NOT a blurred copy of the video!):
       -> MUST set "backdropType": "textured_bar", "template.enabled": true, "template.outerBlur": false, "fitMode": "cover" (NEVER "blur_bg"!), "bgColor" to the exact measured average hex, and set "videoBox": { "yTop": ..., "yBot": ... } to the exact top & bottom edge of the middle video!
   - SOLID FLAT COLOR BARS (pure black, white, cream, etc.):
     * Set "backdropType": "solid", "template.enabled": true, "template.outerBlur": false, "fitMode": "cover", "bgColor" to the exact bar hex, and "videoBox": { "yTop": ..., "yBot": ... }.
   - BLURRED VIDEO BACKDROP:
     * ONLY set "backdropType": "blur_video", "fitMode": "blur_bg", "template.outerBlur": true when the top/bottom background is visibly a blurred zoomed-in copy of the middle video itself!
2. EXACT TITLE STYLE, BOX CARD & FONT MATCHING:
   - TITLE INSIDE A SOLID ROUNDED BOX / CARD (SUPER IMPORTANT!):
     * If the title text sits INSIDE a solid BLACK rounded rectangle card/banner with WHITE text (1 or 2 lines inside one black pill/box):
       -> MUST set "titleStyle": "black_box_white", "titleBoxColor": "#000000", "titleTopColor": "#ffffff", "accentColor": "#ffffff"!
     * If the title text sits INSIDE a solid WHITE rounded rectangle card/banner with BLACK text:
       -> MUST set "titleStyle": "white_box_black", "titleBoxColor": "#ffffff", "titleTopColor": "#09090b"!
   - FONT MATCHING:
     * Wide, blocky, squarish bold geometric uppercase letters (common inside black TikTok title boxes) -> "Russo One" or "Archivo Black".
     * Tall condensed uppercase fonts -> "Anton" or "Bebas Neue"; chunky rounded bold -> "Montserrat"; comic/anime punch -> "Bangers"; classic thick viral -> "Impact".
   - OTHER TITLE STYLES (only when text is NOT inside a solid box card):
     * Red text with white outline -> "viral_red_outline" or "cc_red_glow" (if italic/glowing).
     * Yellow text with hard red 3D shadow -> "yellow_red_3d".
     * Thick white text with black stroke -> "white_black_stroke" or "cc_white_stroke" or "tall_white_outline".
     * Neon blue/cyan glow -> "vt_electric_cyan"; crimson pill banner -> "vt_crimson_pill"; pink+mint neon -> "vt_hot_pink_mint"; gold metallic glow -> "vt_gold_luxury"; silver-magenta neon -> "vt_magenta_velvet"; ice-cyan + crimson -> "vt_ice_crimson"; emerald chrome -> "vt_emerald_nature"; italic lime-aqua neon -> "vt_lime_aqua".
   - Measure ACTUAL normalized coordinates (0.0 to 1.0) of the top title line (titleTopX, titleTopY) and second title line (titleBottomX, titleBottomY) directly from the image! If there is only 1 title line, put it in titleTop and set titleBottom to "".
   - If a specific word inside the title is highlighted in a different color, wrap that word in *asterisks* (e.g. "HE STOLE *EVERYTHING*") and set "highlightColor" to that word's hex!
3. EXACT SUBTITLE MATCHING:
   - Look at any visible captions/subtitles on the screenshot:
     * Count how many words appear at once: 1 big punchy word -> chunkMode "1word" & fontScale ~1.25; 2-3 words -> "short"; full sentence -> "multi".
     * Bold italic bright yellow caption with black outline (e.g. "BEING") -> "subtitleStyle": "cc_yellow_italic".
     * Measure exact vertical position posY (0.0 = top edge, 0.5 = center, 0.70 = lower inside video, 0.85 = bottom bar) and posX (usually 0.5).
     * Pick the closest matching subtitleStyle from the full list above!
4. EXACT PART BADGE & WATERMARK:
   - Solid BLACK rounded box with WHITE text (e.g. "Part 2") -> "partStyle": "black_box", "showPartUnderline": false, set "partY" to its exact vertical center (e.g. 0.88).
   - Solid WHITE rounded box with BLACK text -> "partStyle": "white_box", "showPartUnderline": false, set "partY".
   - Dark pill with white/colored border -> "partStyle": "pill_outline", "showPartUnderline": false, set "partY".
   - Plain text with colored underline bar -> "partStyle": "underline", "showPartUnderline": true.
   - If NO Part badge exists in the reference screenshot, set "partText": "" and "showPartUnderline": false.
   - Note: Ignore TikTok's built-in floating watermark logo overlay if it is not part of the template footer, OR copy visible @handle cleanly if placed in the footer.
Return ONLY the JSON object.`;

      const parsed = await withServerKeyFallback(async (k, p) => {
        if (p === 'openai') {
          const content = [{ type: 'text', text: `${instruction}${metricsNote}\n\nUser note: ${tplPrompt || 'Clone this reference screenshot as closely as possible.'}` }];
          if (imageBase64) {
            content.push({ type: 'image_url', image_url: { url: `data:${imageMime};base64,${imageBase64}`, detail: 'high' } });
          }
          const cleanBase = (baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
          const chosenModel = model && /gpt-4o|gpt-4\.1/i.test(model) ? model : 'gpt-4o-mini';
          const r = await fetch(`${cleanBase}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${k}` },
            body: JSON.stringify({
              model: chosenModel,
              messages: [{ role: 'user', content }],
              temperature: 0.1,
              response_format: { type: 'json_object' }
            })
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d?.error?.message || `OpenAI error (${r.status})`);
          return extractJsonObject(d?.choices?.[0]?.message?.content || '');
        }
        const parts = [{ text: `${instruction}${metricsNote}\n\nUser note: ${tplPrompt || 'Clone this reference screenshot as closely as possible.'}` }];
        if (imageBase64) {
          parts.push({ inlineData: { mimeType: imageMime, data: imageBase64 } });
        }
        const { data } = await callGeminiWithFallback({
          apiKey: k,
          body: {
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0.1, responseMimeType: 'application/json' }
          },
          timeoutMs: 45000
        });
        const text = data?.candidates?.[0]?.content?.parts?.map((pt) => pt.text || '').join('') || '';
        return extractJsonObject(text);
      });

      if (!parsed || typeof parsed !== 'object') {
        return sendJson(res, 502, { error: 'AI không trả về dữ liệu Template hợp lệ.' });
      }
      if (!parsed.template && (parsed.titleTop !== undefined || parsed.titleStyle || parsed.bgColor || parsed.enabled !== undefined)) {
        parsed.template = { ...parsed };
      }
      if (!parsed.template) {
        return sendJson(res, 502, { error: 'AI không trả về dữ liệu Template hợp lệ.' });
      }
      return sendJson(res, 200, { ok: true, ...parsed });
    }

    if (pathname === '/api/ai/edit') {
      if (!prompt || !String(prompt).trim()) {
        return sendJson(res, 400, { error: 'Prompt không được để trống.' });
      }

      const recentHistory = Array.isArray(history) ? history.slice(-4) : [];
      const userContent = [
        'CURRENT TIMELINE STATE (JSON):',
        JSON.stringify(projectState || {}, null, 2),
        recentHistory.length
          ? `\nRECENT CONVERSATION CONTEXT:\n${recentHistory.map((h) => `- User: ${h.prompt}\n  Applied: ${h.summary}`).join('\n')}`
          : '',
        `\nUSER EDITING PROMPT:\n${prompt.trim()}`,
        '\nReturn ONLY the JSON object with "summary" and "operations".'
      ].join('\n');

      const plan = await withServerKeyFallback((k, p) =>
        p === 'openai'
          ? callOpenAI({ apiKey: k, model: 'gpt-4o-mini', baseUrl, userContent, isTest: false })
          : callGemini({ apiKey: k, userContent, isTest: false })
      );

      if (!plan || !Array.isArray(plan.operations)) {
        return sendJson(res, 502, { error: 'AI không trả về danh sách operations hợp lệ.', raw: plan });
      }

      return sendJson(res, 200, {
        ok: true,
        summary: String(plan.summary || 'Đã áp dụng chỉnh sửa từ prompt.'),
        operations: plan.operations,
        provider,
        usedModel: plan._usedModel || 'gpt-4o-mini'
      });
    }

    return sendJson(res, 404, { error: 'Unknown API endpoint' });
  } catch (err) {
    const statusCode = Number(err?.statusCode) || 500;
    return sendJson(res, statusCode, { error: err?.message || 'Lỗi máy chủ khi gọi AI API.' });
  }
}

async function serveStatic(res, pathname) {
  const safePath = path.normalize(pathname === '/' ? '/index.html' : pathname).replace(/^(\.\.(\/|\\|$))+/, '');
  let filePath = path.join(PUBLIC_DIR, safePath);

  try {
    const stat = await fs.stat(filePath);
    if (stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
    }
    const content = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/assets/transitions/')) {
    return handleApi(req, res, url.pathname, url);
  }
  return serveStatic(res, url.pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`\n  PromptCut Studio đang chạy tại: http://${HOST}:${PORT}\n`);
});
