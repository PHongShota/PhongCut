import {
  store,
  ASPECT_RATIOS,
  MOTION_EFFECTS,
  COLOR_FILTERS,
  TRANSITIONS,
  TEXT_STYLES,
  API_MODELS,
  formatTime,
  nextId,
  createTextClip,
  createDefaultTemplate,
  BUILTIN_TEMPLATES,
  TITLE_STYLE_PRESETS,
  SUBTITLE_STYLE_PRESETS,
  saveApiConfig
} from './state.js';
import { importFiles, addMediaToTimeline, generateDemoVideo, importBgmFiles } from './media.js';
import { VideoEngine } from './engine.js';
import { TimelineUI, splitVideoAtTime, trimVideoLeftAtTime, trimVideoRightAtTime } from './timeline.js';
import {
  testAiConnection,
  requestAiEditPlan,
  executeAiOperations,
  tryLocalSmartCutPlan,
  parseTimeToken,
  formatExactSecTime,
  parseSinglePartSpec,
  parseMultiPartFormBlock,
  parseJsonPartsPlan,
  normalizeVisualCensorList
} from './ai.js';
import { VideoExporter, detectBestExportFormat, getSystemCapabilities } from './exporter.js';
import {
  autoGenerateSubtitles,
  applySubtitleItems,
  applyStyleToAllSubtitles,
  rechunkExistingSubtitles,
  shiftAllSubtitles,
  parseSrt,
  exportSubtitlesToSrt,
  exportSubtitlesToAss,
  distributeLinesAsSubtitles,
  detectAndApplySensitiveBeeps,
  clearSensitiveBeeps,
  toggleOrRemoveBeepRange,
  nudgeBeepRange,
  normalizeCustomWordsList,
  syncBeepMuteRangesToVideoClips,
  playTestBeepSound
} from './subtitles.js';

const $ = (id) => document.getElementById(id);

function showToast(msg, type = 'info') {
  const box = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---- Subtitle free-position helpers + local subtitle cache (restyle anytime without re-running Whisper) ----
const SAVED_SUBS_KEY = 'promptcut_saved_subtitles_v1';

function getSubtitleTargets() {
  const subs = store.project.textClips.filter((t) => t.isSubtitle);
  return subs.length ? subs : store.project.textClips;
}

function getClipFreeAnchor(tc) {
  if (!tc) return null;
  const hasFree = tc.posX !== null && tc.posX !== undefined && tc.posY !== null && tc.posY !== undefined &&
    Number.isFinite(Number(tc.posX)) && Number.isFinite(Number(tc.posY));
  if (hasFree) return { x: Math.max(0, Math.min(1, Number(tc.posX))), y: Math.max(0, Math.min(1, Number(tc.posY))) };
  if (tc.position === 'top') return { x: 0.5, y: 0.14 };
  if (tc.position === 'center') return { x: 0.5, y: 0.5 };
  return { x: 0.5, y: 0.9 };
}

function syncSubtitlePosSliders() {
  const xEl = $('subPosX');
  const yEl = $('subPosY');
  const lbl = $('subPosValue');
  const scEl = $('subFontScale');
  const scLbl = $('subScaleValue');
  if (!xEl || !yEl) return;
  const targets = getSubtitleTargets();
  const first = targets[0];
  const anchor = getClipFreeAnchor(first) || { x: 0.5, y: 0.9 };
  const xPct = Math.round(anchor.x * 100);
  const yPct = Math.round(anchor.y * 100);
  xEl.value = String(xPct);
  yEl.value = String(yPct);
  if (lbl) lbl.textContent = `X ${xPct}% • Y ${yPct}%`;
  const scalePct = Math.round((Number(first?.fontScale) || 1) * 100);
  if (scEl) scEl.value = String(Math.max(50, Math.min(200, scalePct)));
  if (scLbl) scLbl.textContent = `${Math.max(50, Math.min(200, scalePct))}%`;
}

function saveSubtitleCache() {
  try {
    const subs = store.project.textClips.filter((t) => t.isSubtitle).map((t) => ({
      text: t.text,
      start: t.start,
      duration: t.duration,
      style: t.style,
      position: t.position,
      posX: t.posX ?? null,
      posY: t.posY ?? null,
      fontScale: t.fontScale ?? 1,
      animation: t.animation,
      color: t.color,
      words: t.words || null
    }));
    if (subs.length > 0) localStorage.setItem(SAVED_SUBS_KEY, JSON.stringify({ savedAt: Date.now(), subs }));
  } catch { /* ignore */ }
}

function loadSavedSubtitleCache() {
  try {
    const raw = localStorage.getItem(SAVED_SUBS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.subs) && parsed.subs.length > 0 ? parsed.subs : null;
  } catch { return null; }
}

function restoreSubtitleCache(subs) {
  const savedStyle = $('subDefaultStyle')?.value || 'viral_red';
  for (const item of subs) {
    store.project.textClips.push(createTextClip({
      text: item.text,
      start: item.start,
      duration: item.duration,
      style: item.style || savedStyle,
      position: item.position || 'bottom',
      posX: item.posX ?? null,
      posY: item.posY ?? null,
      fontScale: item.fontScale ?? 1,
      animation: item.animation || 'pop',
      color: item.color || undefined,
      isSubtitle: true,
      words: item.words || null
    }));
  }
  store.project.textClips.sort((a, b) => a.start - b.start);
}

// Initialize Core Engines
const canvas = $('previewCanvas');
const engine = new VideoEngine(canvas);
const timeline = new TimelineUI(engine);
const exporter = new VideoExporter(engine);

engine.onTimeUpdate = (t) => {
  $('timecodeCurrent').textContent = formatTime(t);
  timeline.updatePlayhead();
  syncTemplatePreviewForPlayhead(t);
};

engine.onHudUpdate = (tags) => {
  const hud = $('liveHud');
  if (!tags || tags.length === 0) {
    hud.classList.add('hidden');
    return;
  }
  hud.classList.remove('hidden');
  hud.innerHTML = tags.map((t) => `<span class="hud-pill">${escapeHtml(t)}</span>`).join('');
};

// ---------------- RENDER SYNC ----------------
function renderAll(reason = 'change') {
  // Header & Ratios
  document.querySelectorAll('.ratio-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.ratio === store.project.aspectRatio);
  });
  $('globalFitSelect').value = store.project.globalFitMode;
  $('btnUndo').disabled = store.undoStack.length === 0;
  $('btnRedo').disabled = store.redoStack.length === 0;

  const spec = ASPECT_RATIOS[store.project.aspectRatio];
  $('resolutionBadge').textContent = `${store.project.aspectRatio} • ${spec.width}×${spec.height}`;
  updatePreviewViewportSize();

  // Playback icons
  $('iconPlay').classList.toggle('hidden', store.isPlaying);
  $('iconPause').classList.toggle('hidden', !store.isPlaying);

  // Empty preview state
  const hasVideo = store.project.videoClips.length > 0;
  $('emptyStage').classList.toggle('hidden', hasVideo);

  // Timecodes
  $('timecodeCurrent').textContent = formatTime(store.currentTime);
  $('timecodeTotal').textContent = formatTime(store.getTotalDuration());

  // Sync media elements & draw frame
  engine.syncMediaPool();
  if (reason !== 'playback') {
    engine.syncElementsAtTime(store.currentTime, store.isPlaying);
    engine.renderCurrentFrame();
  }

  // Timeline & Panels
  if (reason !== 'playback') {
    timeline.render();
    renderMediaGrid();
    renderBgmSlot();
    renderSubtitleList();
    renderCensorDetectedList();
    renderTemplateControls();
    renderInspector();
    syncSubtitlePosSliders();
    if (reason === 'subtitles') saveSubtitleCache();
    highlightActivePresets();
  }

  renderApiBadge();
}

store.subscribe(renderAll);

// ---------------- API BADGE & MODAL (KEY-ONLY AUTO MODE) ----------------
function detectProviderFromKey(key) {
  const k = String(key || '').trim();
  if (k.startsWith('sk-')) return 'openai';
  return 'gemini';
}

function renderApiBadge() {
  const cfg = store.apiConfig;
  const hasClientKey = Boolean(cfg.apiKey && cfg.apiKey.trim());
  const hasServerKey = Boolean(store.serverCapabilities?.serverHasApiKey);
  const connected = hasClientKey || hasServerKey;
  const provider = hasClientKey
    ? detectProviderFromKey(cfg.apiKey)
    : (store.serverCapabilities?.serverProvider || 'gemini');
  const pill = $('btnApiSettings');
  pill.classList.toggle('connected', connected);
  pill.classList.toggle('disconnected', !connected);
  $('apiStatusLabel').textContent = hasClientKey
    ? `AI Sẵn sàng (${provider === 'openai' ? 'OpenAI' : 'Gemini'})`
    : hasServerKey
      ? `AI Server (${provider === 'openai' ? 'OpenAI' : 'Gemini'})`
      : 'Nhập API Key';
  $('apiWarningCard').classList.toggle('hidden', connected);

  if ($('quickAiModelText')) {
    $('quickAiModelText').textContent = hasClientKey
      ? `AI Auto (${provider === 'openai' ? 'OpenAI' : 'Gemini'})`
      : hasServerKey
        ? `AI Server (${provider === 'openai' ? 'OpenAI' : 'Gemini'})`
        : 'Chưa nhập API Key';
  }
}

function openApiModal() {
  $('apiKeyInput').value = store.apiConfig.apiKey || '';
  $('apiKeyInput').placeholder = store.serverCapabilities?.serverHasApiKey
    ? 'Đã gắn sẵn API Key trên Server (.env) — để trống để dùng mặc định'
    : 'Nhập API key';
  $('apiTestStatus').classList.add('hidden');
  $('modalApi').classList.remove('hidden');
}

function getModalApiConfig() {
  const apiKey = $('apiKeyInput').value.trim();
  return {
    provider: detectProviderFromKey(apiKey),
    apiKey,
    model: 'auto',
    baseUrl: 'https://api.openai.com/v1'
  };
}

$('btnToggleKeyVis').addEventListener('click', () => {
  const inp = $('apiKeyInput');
  const isPwd = inp.type === 'password';
  inp.type = isPwd ? 'text' : 'password';
  $('btnToggleKeyVis').textContent = isPwd ? 'Ẩn' : 'Hiện';
});

$('btnTestApi').addEventListener('click', async () => {
  const cfg = getModalApiConfig();
  const statusEl = $('apiTestStatus');
  statusEl.className = 'api-test-status';
  statusEl.textContent = 'Đang kiểm tra kết nối & tự chọn model nhanh nhất...';
  statusEl.classList.remove('hidden');
  try {
    const res = await testAiConnection(cfg);
    statusEl.className = 'api-test-status ok';
    statusEl.textContent = `✓ Kết nối thành công (${String(res.provider || cfg.provider).toUpperCase()} • tự chọn ${res.model})!`;
  } catch (err) {
    statusEl.className = 'api-test-status err';
    statusEl.textContent = `✕ Lỗi: ${err.message}`;
  }
});

$('btnSaveApi').addEventListener('click', () => {
  const cfg = getModalApiConfig();
  store.apiConfig = cfg;
  saveApiConfig(cfg);
  renderApiBadge();
  $('modalApi').classList.add('hidden');
  showToast(cfg.apiKey ? 'Đã lưu API Key! Sẵn sàng chạy AI.' : 'Đã xóa API Key.', cfg.apiKey ? 'success' : 'info');
});

$('btnApiSettings').addEventListener('click', openApiModal);
$('btnQuickApiSetup').addEventListener('click', openApiModal);

// ---------------- AI PROMPT EXECUTION ----------------
function renderPromptHistory() {
  const container = $('promptHistory');
  const welcome = container.querySelector('.prompt-welcome');
  container.innerHTML = '';
  if (welcome) container.appendChild(welcome);

  for (const item of store.promptHistory) {
    const card = document.createElement('div');
    card.className = `history-card${item.error ? ' error' : ''}`;
    const opsHtml = (item.labels || []).map((l) => `<span class="op-tag">${escapeHtml(l)}</span>`).join('');
    card.innerHTML = `
      <div class="history-user">💬 ${escapeHtml(item.prompt)}</div>
      <div class="history-summary">${item.error ? '⚠️ ' : '✨ '}${escapeHtml(item.summary)}</div>
      ${opsHtml ? `<div class="history-ops">${opsHtml}</div>` : ''}
    `;
    container.appendChild(card);
  }
  container.scrollTop = container.scrollHeight;
}

async function runPromptText(rawPrompt, sourceInputEl = null) {
  const prompt = String(rawPrompt || '').trim();
  if (!prompt) {
    showToast('Hãy nhập mô tả cách edit trước nhé!', 'error');
    return;
  }
  if (store.project.videoClips.length === 0 && store.mediaPool.length === 0) {
    showToast('Chưa có video nào! Hãy Import video hoặc bấm "Tạo Video Demo 6s".', 'error');
    return;
  }

  // 0. If user pasted a structured JSON cut plan or multi-Part AI form, parse & cut EXACTLY to the millisecond — never let LLM hallucinate!
  const jsonPlan = parseJsonPartsPlan(prompt);
  if (jsonPlan && jsonPlan.items.length > 0) {
    const ok = applyJsonPartsPlanAndPreview(jsonPlan, { autoCut: true, autoPreviewFirst: true });
    if (ok) {
      store.promptHistory.push({
        prompt: `[JSON Cut Plan • ${jsonPlan.items.length} Part]`,
        summary: `🎯 Đã nhận JSON ${jsonPlan.items.length} Part chuẩn mili giây, tự điền Caption & Hashtag vào ô Note & mở Preview ở trên!`,
        labels: jsonPlan.items.map((p, idx) => `Part ${p.spec.partNum || idx + 1}${p.spec.segments.length > 1 ? ` (${p.spec.segments.length} đoạn)` : ''}: ${p.spec.startText}→${p.spec.endText}`),
        error: false
      });
      renderPromptHistory();
      if (sourceInputEl) sourceInputEl.value = '';
      return;
    }
  }
  const pastedParts = parseMultiPartFormBlock(prompt);
  if (pastedParts.length >= 2 || (pastedParts.length === 1 && pastedParts[0].spec.partNum !== null)) {
    const ok = applyParsedMultiPartsAndPreview(pastedParts, { autoCut: true, autoPreviewFirst: true });
    if (ok) {
      store.promptHistory.push({
        prompt,
        summary: `🎯 Đã nhận chính xác ${pastedParts.length} Part từ mốc bạn dán (không qua LLM bịa mốc) & mở Preview ở trên!`,
        labels: pastedParts.map((p, idx) => `Part ${p.spec.partNum || idx + 1}: ${p.spec.startText}→${p.spec.endText}`),
        error: false
      });
      renderPromptHistory();
      if (sourceInputEl) sourceInputEl.value = '';
      return;
    }
  }

  // Try instant offline smart-cut first (second/minute ranges, Part split by subtitle sentence ends, silence cut, keyword cut — NO API key needed!)
  const localPlan = tryLocalSmartCutPlan(prompt);
  if (localPlan) {
    const { appliedCount, labels } = executeAiOperations(localPlan.operations);
    if (appliedCount > 0) {
      store.promptHistory.push({
        prompt,
        summary: localPlan.summary,
        labels,
        error: false
      });
      renderPromptHistory();
      if (sourceInputEl) sourceInputEl.value = '';
      showToast(localPlan.summary, 'success');
      engine.seek(0);
      return;
    }
    if (!store.apiConfig.apiKey && !store.serverCapabilities?.serverHasApiKey) {
      showToast('Chưa tìm thấy phụ đề / đoạn phù hợp để cắt tự động (hãy tạo phụ đề faster-whisper trước nhé).', 'error');
      return;
    }
  }

  if (!store.apiConfig.apiKey && !store.serverCapabilities?.serverHasApiKey) {
    openApiModal();
    showToast('Lệnh AI nâng cao cần nhập Gemini hoặc OpenAI API Key (các lệnh cắt theo giây / dán form Part / cắt theo sub chạy offline chính xác 100%).', 'error');
    return;
  }

  if (store.project.textClips.length === 0 && !/\d{1,2}:\d{2}|\d+\s*(?:s|giây|giay|phút|phut)/i.test(prompt)) {
    showToast('Lưu ý: Chưa có phụ đề Whisper — AI không xem được hình/tiếng nên hãy tạo Sub Whisper trước hoặc nhập mốc giây để tránh cắt lệch!', 'info');
  }

  const btns = [$('btnRunPrompt'), $('btnQuickAiRun')].filter(Boolean);
  btns.forEach((btn) => {
    btn.disabled = true;
    const lbl = btn.querySelector('.btn-ai-label');
    const sp = btn.querySelector('.spinner');
    if (lbl) lbl.textContent = 'AI đang cắt...';
    if (sp) sp.classList.remove('hidden');
  });

  try {
    const plan = await requestAiEditPlan(prompt);
    const { appliedCount, labels } = executeAiOperations(plan.operations);
    store.promptHistory.push({
      prompt,
      summary: plan.summary || `Đã áp dụng ${appliedCount} thao tác chỉnh sửa.`,
      labels,
      error: false
    });
    renderPromptHistory();
    if (sourceInputEl) sourceInputEl.value = '';
    showToast(`AI đã tự cắt & áp dụng ${appliedCount} thao tác edit!`, 'success');
    engine.seek(0);
  } catch (err) {
    store.promptHistory.push({
      prompt,
      summary: err.message,
      labels: [],
      error: true
    });
    renderPromptHistory();
    showToast(err.message, 'error');
  } finally {
    if ($('btnRunPrompt')) {
      $('btnRunPrompt').disabled = false;
      $('btnRunPrompt').querySelector('.btn-ai-label').textContent = 'Chạy AI Edit';
      $('btnRunPrompt').querySelector('.spinner').classList.add('hidden');
    }
    if ($('btnQuickAiRun')) {
      $('btnQuickAiRun').disabled = false;
      $('btnQuickAiRun').querySelector('.btn-ai-label').textContent = '⚡ AI Tự Cắt';
      $('btnQuickAiRun').querySelector('.spinner').classList.add('hidden');
    }
  }
}

$('btnRunPrompt').addEventListener('click', () => runPromptText($('promptInput').value, $('promptInput')));
$('promptInput').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    runPromptText($('promptInput').value, $('promptInput'));
  }
});

$('btnQuickAiRun').addEventListener('click', () => runPromptText($('quickAiInput').value, $('quickAiInput')));
$('quickAiInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    runPromptText($('quickAiInput').value, $('quickAiInput'));
  }
});
$('quickAiModelBadge').addEventListener('click', openApiModal);
$('quickAiPresets').addEventListener('click', (e) => {
  if (e.target.closest('#btnOpenMultiPartTab')) {
    document.querySelector('.nav-tab[data-tab="ai"]')?.click();
    return;
  }
  const chip = e.target.closest('.qa-chip');
  if (!chip || !chip.dataset.prompt) return;
  $('quickAiInput').value = chip.dataset.prompt || '';
  $('quickAiInput').focus();
});

// ---------------- MULTI-PART AI CUTTER (NHIỀU Ô CẮT NHIỀU PART) ----------------
let multiPartRows = [
  { id: 'mp_1', start: '0:00', end: '0:45', speed: 1.0, prompt: '', censor: [], visualCensor: [] },
  { id: 'mp_2', start: '0:45', end: '1:30', speed: 1.0, prompt: '', censor: [], visualCensor: [] },
  { id: 'mp_3', start: '1:30', end: '2:15', speed: 1.0, prompt: '', censor: [], visualCensor: [] }
];
// Set by "Cắt tất cả Part lên Timeline" / single Part run: maps each Part row -> its range on the cut timeline
let multiPartCutRanges = null;
// Preserves the original uncut timeline + full subtitles + beeps so users can cut/export ANY number of Parts repeatedly!
let multiPartSourceSnapshot = null;
let activePreviewPartId = null;
let partPreviewBaseTemplate = null;
let lastAutoSyncedPartRowId = null;

function computeVideoClipLayout(videoClips) {
  let cursor = 0;
  return (videoClips || []).map((clip) => {
    const speed = Math.max(0.25, Math.min(4, Number(clip.speed) || 1));
    const span = Math.max(0.1, (Number(clip.trimEnd) || 1) - (Number(clip.trimStart) || 0));
    const duration = span / speed;
    const start = cursor;
    const end = cursor + duration;
    cursor = end;
    return { clip, start, end, duration, speed };
  });
}

function getPrimarySourceVideoMedia() {
  for (const clip of store.project.videoClips) {
    const m = store.getMediaById(clip.mediaId);
    if (m && m.kind === 'video') return m;
  }
  return store.mediaPool.find((m) => m.kind === 'video') || store.mediaPool[0] || null;
}

function isSnapshotValidForCurrentProject() {
  if (!multiPartSourceSnapshot || !Array.isArray(multiPartSourceSnapshot.videoClips) || multiPartSourceSnapshot.videoClips.length === 0) {
    return false;
  }
  const snapIds = new Set(multiPartSourceSnapshot.videoClips.map((c) => c.mediaId));
  for (const id of snapIds) {
    if (!store.getMediaById(id)) return false;
  }
  if (store.project.videoClips.length > 0) {
    const hasCommon = store.project.videoClips.some((c) => snapIds.has(c.mediaId));
    if (!hasCommon) return false;
  }
  return true;
}

function isCurrentTimelineFromPartCut() {
  const clips = store.project.videoClips;
  if (clips.length === 0) return false;
  if (clips.some((c) => c.partMeta || /^PART\s+\d+\s*•/i.test(String(c.name || '')))) return true;
  if (isSnapshotValidForCurrentProject() && store.getVideoDuration() < multiPartSourceSnapshot.duration - 1) return true;
  // Also detect single trimmed clip starting well into a longer source video
  if (clips.length === 1) {
    const m = store.getMediaById(clips[0].mediaId);
    if (m && m.kind === 'video' && (Number(clips[0].trimStart) || 0) > 1 && m.duration > store.getVideoDuration() + 2) {
      return true;
    }
  }
  return false;
}

function ensureSourceSnapshotBeforePartCut() {
  if (isSnapshotValidForCurrentProject()) return;
  if (store.project.videoClips.length === 0) return;
  if (!isCurrentTimelineFromPartCut()) {
    multiPartSourceSnapshot = {
      videoClips: structuredClone(store.project.videoClips),
      textClips: structuredClone(store.project.textClips),
      beepRanges: structuredClone(store.project.beepRanges || []),
      duration: store.getVideoDuration()
    };
  }
}

function buildFullSourceClipFromMedia(media, styleRefClip = null) {
  const base = styleRefClip ? structuredClone(styleRefClip) : {
    fitMode: store.project.globalFitMode || 'cover',
    scale: 1,
    x: 0,
    y: 0,
    rotation: 0,
    flipH: false,
    flipV: false,
    filter: 'none',
    brightness: 1,
    contrast: 1,
    saturation: 1,
    effect: 'none',
    effectIntensity: 0.7,
    transitionIn: { type: 'none', duration: 0.6 },
    volume: 1,
    muted: false,
    muteRanges: []
  };
  delete base.partMeta;
  return {
    ...base,
    id: nextId('vclip'),
    mediaId: media.id,
    name: media.name,
    trimStart: 0,
    trimEnd: Math.max(0.5, Number(media.duration) || 10),
    speed: 1
  };
}

function getBaseSourceForParts() {
  if (isSnapshotValidForCurrentProject()) {
    const computed = computeVideoClipLayout(multiPartSourceSnapshot.videoClips);
    return {
      computed,
      origSubs: structuredClone(multiPartSourceSnapshot.textClips),
      origBeeps: structuredClone(multiPartSourceSnapshot.beepRanges || []),
      total: multiPartSourceSnapshot.duration,
      fromSnapshot: true,
      fromSourceMedia: false
    };
  }
  const primaryMedia = getPrimarySourceVideoMedia();
  const curDur = store.getVideoDuration();
  if (isCurrentTimelineFromPartCut() && primaryMedia && primaryMedia.duration > curDur + 1) {
    const fullClip = buildFullSourceClipFromMedia(primaryMedia, store.project.videoClips[0] || null);
    return {
      computed: computeVideoClipLayout([fullClip]),
      origSubs: [],
      origBeeps: [],
      total: primaryMedia.duration,
      fromSnapshot: false,
      fromSourceMedia: true
    };
  }
  return {
    computed: store.getComputedVideoClips(),
    origSubs: structuredClone(store.project.textClips),
    origBeeps: structuredClone(store.project.beepRanges || []),
    total: curDur,
    fromSnapshot: false,
    fromSourceMedia: false
  };
}

function getMaxAvailableVideoDuration() {
  const cur = store.getVideoDuration();
  const snap = isSnapshotValidForCurrentProject() ? multiPartSourceSnapshot.duration : 0;
  const media = getPrimarySourceVideoMedia();
  const mediaDur = media ? (Number(media.duration) || 0) : 0;
  return Math.max(cur, snap, mediaDur);
}

function slicePartFromBase(base, startSec, endSec, partSpd = 1, partMeta = null, partLabelPrefix = '') {
  const newVideoClips = [];
  const newSubs = [];
  const spd = Math.max(0.25, Math.min(4, Number(partSpd) || 1));
  for (const item of base.computed) {
    const ovS = Math.max(startSec, item.start);
    const ovE = Math.min(endSec, item.end);
    if (ovE - ovS < 0.08) continue;
    const copy = structuredClone(item.clip);
    copy.id = nextId('vclip');
    if (partLabelPrefix) {
      const cleanName = String(item.clip.name || 'Clip').replace(/^PART\s+\d+\s*•\s*/i, '');
      copy.name = `${partLabelPrefix} • ${cleanName}`;
    }
    copy.trimStart = Number((item.clip.trimStart + (ovS - item.start) * item.speed).toFixed(3));
    copy.trimEnd = Number((item.clip.trimStart + (ovE - item.start) * item.speed).toFixed(3));
    copy.speed = Number(Math.max(0.25, Math.min(4, (item.speed || 1) * spd)).toFixed(2));
    if (partMeta) copy.partMeta = structuredClone(partMeta);
    // visual_censor timestamps are in original source-video time (matching segments & copy.trimStart..trimEnd).
    // If partMeta explicitly supplies visualCensor (including empty [] for 100% clean Parts), use it exclusively so stale censors never leak!
    const hasExplicitPartVcs = Boolean(partMeta && Array.isArray(partMeta.visualCensor));
    const sourceVcs = hasExplicitPartVcs
      ? partMeta.visualCensor
      : (Array.isArray(item.clip.visualCensors) ? item.clip.visualCensors : []);
    const mergedVcs = [];
    const seenVc = new Set();
    for (const vc of sourceVcs) {
      if (!vc || typeof vc !== 'object') continue;
      if (vc.end <= copy.trimStart + 0.02 || vc.start >= copy.trimEnd - 0.02) continue;
      const key = `${vc.action}_${vc.start}_${vc.end}_${vc.x ?? ''}_${vc.y ?? ''}_${vc.asset ?? ''}`;
      if (seenVc.has(key)) continue;
      seenVc.add(key);
      mergedVcs.push(structuredClone(vc));
    }
    copy.visualCensors = mergedVcs;
    newVideoClips.push(copy);
  }
  for (const tc of (base.origSubs || [])) {
    const ts = Number(tc.start) || 0;
    const te = ts + Math.max(0.1, Number(tc.duration) || 1);
    const ovS = Math.max(startSec, ts);
    const ovE = Math.min(endSec, te);
    if (ovE - ovS < 0.08) continue;
    const subCopy = structuredClone(tc);
    subCopy.id = nextId('tclip');
    subCopy.start = Number(((ovS - startSec) / spd).toFixed(3));
    subCopy.duration = Number(((ovE - ovS) / spd).toFixed(3));
    if (Array.isArray(tc.words)) {
      subCopy.words = tc.words
        .filter((w) => (Number(w.end) || 0) > ovS && (Number(w.start) || 0) < ovE)
        .map((w) => ({
          word: w.word,
          start: Number(Math.max(subCopy.start, ((Number(w.start) || ovS) - startSec) / spd).toFixed(3)),
          end: Number(Math.min(subCopy.start + subCopy.duration, ((Number(w.end) || ovE) - startSec) / spd).toFixed(3))
        }));
    }
    newSubs.push(subCopy);
  }
  const newBeeps = [];
  for (const b of (base.origBeeps || [])) {
    const bs = Number(b.start) || 0;
    const be = Number(b.end) || 0;
    const ovS = Math.max(startSec, bs);
    const ovE = Math.min(endSec, be);
    if (ovE - ovS < 0.03) continue;
    newBeeps.push({
      ...structuredClone(b),
      start: Number(((ovS - startSec) / spd).toFixed(3)),
      end: Number(((ovE - startSec) / spd).toFixed(3))
    });
  }
  return { videoClips: newVideoClips, textClips: newSubs, beepRanges: newBeeps, outDuration: (endSec - startSec) / spd };
}

// Slice 1 or MULTIPLE discontiguous segments [{ start, end }, ...] into ONE stitched Part (with synced subtitles & beeps!)
function slicePartSegmentsFromBase(base, segments, partSpd = 1, partMeta = null, partLabelPrefix = '') {
  const validSegs = (Array.isArray(segments) ? segments : [])
    .map((seg) => ({
      start: Math.max(0, Number(seg.start) || 0),
      end: Math.min(base.total, Number(seg.end) || 0)
    }))
    .filter((seg) => seg.end > seg.start + 0.05);
  if (validSegs.length === 0) {
    return { videoClips: [], textClips: [], beepRanges: [], outDuration: 0 };
  }
  if (validSegs.length === 1) {
    return slicePartFromBase(base, validSegs[0].start, validSegs[0].end, partSpd, partMeta, partLabelPrefix);
  }

  const allVideoClips = [];
  const allSubs = [];
  const allBeeps = [];
  let cursor = 0;

  for (let si = 0; si < validSegs.length; si++) {
    const seg = validSegs[si];
    const segMeta = partMeta ? { ...structuredClone(partMeta), segIndex: si, segCount: validSegs.length } : null;
    const prefix = partLabelPrefix ? `${partLabelPrefix} (${si + 1}/${validSegs.length})` : '';
    const sliced = slicePartFromBase(base, seg.start, seg.end, partSpd, segMeta, prefix);
    if (sliced.videoClips.length === 0) continue;
    allVideoClips.push(...sliced.videoClips);
    for (const tc of sliced.textClips) {
      tc.start = Number((cursor + tc.start).toFixed(3));
      if (Array.isArray(tc.words)) {
        tc.words = tc.words.map((w) => ({
          ...w,
          start: Number((cursor + w.start).toFixed(3)),
          end: Number((cursor + w.end).toFixed(3))
        }));
      }
      allSubs.push(tc);
    }
    for (const b of (sliced.beepRanges || [])) {
      allBeeps.push({
        ...b,
        start: Number((cursor + b.start).toFixed(3)),
        end: Number((cursor + b.end).toFixed(3))
      });
    }
    cursor += sliced.outDuration;
  }

  // Also inject any explicit millisecond censor ranges provided in JSON part.censor: [{ start, end, word }]
  if (Array.isArray(partMeta?.censor) && partMeta.censor.length > 0) {
    let segCursor = 0;
    const spd = Math.max(0.25, Math.min(4, Number(partSpd) || 1));
    for (const seg of validSegs) {
      for (const cItem of partMeta.censor) {
        if (!cItem || typeof cItem !== 'object') continue;
        const cs = parseTimeToken(cItem.start, { allowPlainNumber: true });
        const ce = parseTimeToken(cItem.end, { allowPlainNumber: true });
        if (cs === null || ce === null || ce <= cs + 0.02) continue;
        const ovS = Math.max(seg.start, cs);
        const ovE = Math.min(seg.end, ce);
        if (ovE - ovS < 0.02) continue;
        allBeeps.push({
          id: nextId('beep'),
          start: Number((segCursor + (ovS - seg.start) / spd).toFixed(3)),
          end: Number((segCursor + (ovE - seg.start) / spd).toFixed(3)),
          word: String(cItem.word || 'censor'),
          masked: '***',
          clipId: '',
          enabled: true
        });
      }
      segCursor += (seg.end - seg.start) / spd;
    }
  }

  return { videoClips: allVideoClips, textClips: allSubs, beepRanges: allBeeps, outDuration: cursor };
}

function getValidMultiPartCutMap(dur = store.getTotalDuration()) {
  if (!Array.isArray(multiPartCutRanges) || multiPartCutRanges.length === 0) return null;
  const maxEnd = Math.max(...multiPartCutRanges.map((c) => Number(c.end) || 0));
  if (maxEnd > dur + 2) return null;
  const map = new Map();
  for (const c of multiPartCutRanges) {
    if (c.rowId) map.set(`row:${c.rowId}`, c);
    map.set(Number(c.idx), c);
  }
  return map;
}

function resolveMultiPartRowForExport(row, idx, dur = store.getTotalDuration(), defaultSpd = 1) {
  const meta = getRowEffectiveMeta(row, idx);
  const s = meta.start;
  const e = meta.end;
  if (s === null || e === null || meta.segments.length === 0) return null;

  const partNum = meta.partNum;
  const titleTop = meta.titleTop || '';
  const titleBottom = meta.titleBottom || '';
  const rawSpd = meta.speed;
  const effSpd = Math.abs(rawSpd - 1) > 0.005 ? rawSpd : defaultSpd;
  const computed = store.getComputedVideoClips();
  const segments = meta.segments;
  const isMultiSeg = segments.length > 1;

  // 1. Match directly by clip.partMeta.rowId on current timeline (millisecond-accurate tolerance!)
  const metaMatched = computed.filter((it) => {
    const pm = it.clip.partMeta;
    return pm && pm.rowId === row.id && Math.abs((Number(pm.rawStart) || 0) - s) <= 0.02 && Math.abs((Number(pm.rawEnd) || 0) - e) <= 0.02;
  });
  if (metaMatched.length > 0) {
    const start = metaMatched[0].start;
    const end = metaMatched[metaMatched.length - 1].end;
    if (end > start + 0.05) {
      return {
        idx: idx + 1,
        partNum,
        rowId: row.id,
        start,
        end,
        speed: 1,
        segments,
        priority: Boolean(meta.priority),
        titleTop: titleTop || metaMatched[0].clip.partMeta?.titleTop || '',
        titleBottom: titleBottom || metaMatched[0].clip.partMeta?.titleBottom || '',
        fromCut: true,
        exportSource: 'timeline',
        rawStart: s,
        rawEnd: e,
        totalRawDur: meta.totalRawDur
      };
    }
  }

  // 2. Match on current timeline by exact source [trimStart, trimEnd] (single-segment rows)
  if (!isMultiSeg) {
    const trimMatched = computed.find((it) =>
      Math.abs((Number(it.clip.trimStart) || 0) - s) <= 0.02 &&
      Math.abs((Number(it.clip.trimEnd) || 0) - e) <= 0.02
    );
    if (trimMatched && trimMatched.end > trimMatched.start + 0.05) {
      const clipHasSpeed = Math.abs((trimMatched.clip.speed || 1) - 1) > 0.01;
      return {
        idx: idx + 1,
        partNum,
        rowId: row.id,
        start: trimMatched.start,
        end: trimMatched.end,
        speed: clipHasSpeed ? 1 : effSpd,
        segments,
        priority: Boolean(meta.priority),
        titleTop,
        titleBottom,
        fromCut: true,
        exportSource: 'timeline',
        rawStart: s,
        rawEnd: e,
        totalRawDur: meta.totalRawDur
      };
    }
  }

  // 3. Match via multiPartCutRanges by rowId (verifying rawStart/rawEnd still matches)
  const cutMap = getValidMultiPartCutMap(dur);
  const mapped = cutMap?.get(`row:${row.id}`) || cutMap?.get(idx + 1);
  if (
    mapped &&
    Number(mapped.end) > Number(mapped.start) + 0.05 &&
    (mapped.rawStart === undefined || (Math.abs(mapped.rawStart - s) <= 0.02 && Math.abs(mapped.rawEnd - e) <= 0.02))
  ) {
    return {
      idx: idx + 1,
      partNum,
      rowId: row.id,
      start: Number(mapped.start),
      end: Math.min(dur, Number(mapped.end)),
      speed: 1,
      segments,
      priority: Boolean(meta.priority),
      titleTop: titleTop || mapped.titleTop || '',
      titleBottom: titleBottom || mapped.titleBottom || '',
      fromCut: true,
      exportSource: 'timeline',
      rawStart: s,
      rawEnd: e,
      totalRawDur: meta.totalRawDur
    };
  }

  // 4. Direct match on an uncut timeline (single-segment timestamps inside [0, dur])
  const timelineIsCut = isCurrentTimelineFromPartCut();
  if (!timelineIsCut && !isMultiSeg && s < dur - 0.1) {
    return {
      idx: idx + 1,
      partNum,
      rowId: row.id,
      start: Math.max(0, s),
      end: Math.min(dur, e),
      speed: effSpd,
      segments,
      priority: Boolean(meta.priority),
      titleTop,
      titleBottom,
      fromCut: false,
      exportSource: 'timeline',
      rawStart: s,
      rawEnd: Math.min(dur, e),
      totalRawDur: Math.min(dur, e) - Math.max(0, s)
    };
  }

  // 5. Match against original full source video (snapshot or source mediaPool) — handles multi-segment & cut timelines!
  const base = getBaseSourceForParts();
  if (base.total > 0.1 && segments.some((seg) => seg.start < base.total - 0.1)) {
    const clampedSegs = segments
      .map((seg) => ({ start: Math.max(0, seg.start), end: Math.min(base.total, seg.end) }))
      .filter((seg) => seg.end > seg.start + 0.05);
    if (clampedSegs.length > 0) {
      const sumDur = clampedSegs.reduce((sum, seg) => sum + (seg.end - seg.start), 0);
      return {
        idx: idx + 1,
        partNum,
        rowId: row.id,
        start: clampedSegs[0].start,
        end: clampedSegs[clampedSegs.length - 1].end,
        speed: effSpd,
        segments: clampedSegs,
        priority: Boolean(meta.priority),
        titleTop,
        titleBottom,
        fromCut: false,
        fromSourceMedia: true,
        exportSource: 'source_slice',
        rawStart: clampedSegs[0].start,
        rawEnd: clampedSegs[clampedSegs.length - 1].end,
        totalRawDur: sumDur
      };
    }
  }

  // 6. Final fallback: if timestamps fit within current timeline
  if (!isMultiSeg && s < dur - 0.1) {
    return {
      idx: idx + 1,
      partNum,
      rowId: row.id,
      start: Math.max(0, s),
      end: Math.min(dur, e),
      speed: effSpd,
      segments,
      priority: Boolean(meta.priority),
      titleTop,
      titleBottom,
      fromCut: false,
      exportSource: 'timeline',
      rawStart: s,
      rawEnd: Math.min(dur, e),
      totalRawDur: Math.min(dur, e) - Math.max(0, s)
    };
  }

  return null;
}

function parseFlexibleTimeSec(val) {
  return parseTimeToken(val, { allowPlainNumber: true });
}

function fmtShortMmSs(sec) {
  return formatExactSecTime(sec);
}

function parsePartPromptSpec(raw) {
  return parseSinglePartSpec(raw);
}

function getRowEffectiveMeta(row, idx) {
  const spec = parsePartPromptSpec(row?.prompt);
  const rowSegs = Array.isArray(row?.segments)
    ? row.segments
        .map((seg) => ({
          start: parseFlexibleTimeSec(seg.start),
          end: parseFlexibleTimeSec(seg.end)
        }))
        .filter((seg) => seg.start !== null && seg.end !== null && seg.end > seg.start + 0.05)
    : [];

  let segments = rowSegs;
  if (segments.length === 0) {
    const s = spec ? spec.start : parseFlexibleTimeSec(row?.start);
    const e = spec ? spec.end : parseFlexibleTimeSec(row?.end);
    if (s !== null && e !== null && e > s + 0.05) {
      segments = [{ start: s, end: e }];
    }
  }

  const s = segments.length > 0 ? segments[0].start : null;
  const e = segments.length > 0 ? segments[segments.length - 1].end : null;
  const totalRawDur = segments.reduce((sum, seg) => sum + (seg.end - seg.start), 0);
  const partNum = Number.isFinite(Number(row?.partNum)) ? Number(row.partNum) : (spec?.partNum || (idx + 1));
  const titleTop = row?.titleTop !== undefined && row.titleTop !== ''
    ? row.titleTop
    : (spec?.hasTopTitle ? spec.titleTop : '');
  const titleBottom = row?.titleBottom !== undefined && row.titleBottom !== ''
    ? row.titleBottom
    : (spec?.titleBottom || '');
  const speed = Math.max(0.25, Math.min(4, Number(row?.speed) || spec?.speed || 1));
  return {
    spec,
    segments,
    start: s,
    end: e,
    totalRawDur,
    partNum,
    priority: Boolean(row?.priority),
    titleTop,
    titleBottom,
    speed,
    censor: Array.isArray(row?.censor) ? row.censor : [],
    visualCensor: Array.isArray(row?.visualCensor) ? row.visualCensor : [],
    caption: String(row?.caption || ''),
    hashtags: String(row?.hashtags || '')
  };
}

function captureBaseTemplateIfNeeded() {
  if (!partPreviewBaseTemplate && store.project.template) {
    partPreviewBaseTemplate = {
      partText: store.project.template.partText || 'PART 1',
      titleTop: store.project.template.titleTop || '',
      titleBottom: store.project.template.titleBottom || ''
    };
  }
}

function applyPartTitleToCanvas(partNum, titleTop, titleBottom) {
  if (!store.project.template) return;
  captureBaseTemplateIfNeeded();
  store.project.template.partText = `PART ${partNum}`;
  store.project.template.titleTop = titleTop || partPreviewBaseTemplate?.titleTop || store.project.template.titleTop;
  store.project.template.titleBottom = titleBottom || partPreviewBaseTemplate?.titleBottom || store.project.template.titleBottom;
  renderTemplateControls();
  engine.renderCurrentFrame();
}

function syncTemplatePreviewForPlayhead(t) {
  const computed = store.getComputedVideoClips();
  if (computed.length === 0) return;
  const hit = computed.find((item) => t >= item.start && t < item.end) || computed[computed.length - 1];
  const pm = hit?.clip?.partMeta;
  if (!pm || !pm.rowId) return;
  if (pm.rowId === lastAutoSyncedPartRowId) return;
  lastAutoSyncedPartRowId = pm.rowId;
  const rowIdx = multiPartRows.findIndex((r) => r.id === pm.rowId);
  const row = rowIdx >= 0 ? multiPartRows[rowIdx] : null;
  const meta = row ? getRowEffectiveMeta(row, rowIdx) : {
    partNum: pm.partIdx || 1,
    titleTop: pm.titleTop || '',
    titleBottom: pm.titleBottom || ''
  };
  activePreviewPartId = pm.rowId;
  applyPartTitleToCanvas(meta.partNum, meta.titleTop, meta.titleBottom);
  renderPartPreviewBar();
}

function renderPartPreviewBar() {
  const bar = $('partPreviewBar');
  const pillsEl = $('partPreviewPills');
  if (!bar || !pillsEl) return;

  const hasVideo = store.project.videoClips.length > 0 || Boolean(getPrimarySourceVideoMedia());
  const validList = multiPartRows
    .map((row, idx) => ({ row, idx, meta: getRowEffectiveMeta(row, idx) }))
    .filter((x) => x.meta.start !== null && x.meta.end !== null && x.meta.end > x.meta.start + 0.1);

  const shouldShow = hasVideo && validList.length > 0 && (
    Boolean(activePreviewPartId) ||
    isCurrentTimelineFromPartCut() ||
    multiPartRows.some((r) => Boolean(String(r.prompt || '').trim()))
  );

  bar.classList.toggle('hidden', !shouldShow);
  if (!shouldShow) return;

  if (!activePreviewPartId || !validList.some((x) => x.row.id === activePreviewPartId)) {
    activePreviewPartId = validList[0].row.id;
  }

  pillsEl.innerHTML = '';
  for (const { row, meta } of validList) {
    const durSec = Math.max(0.1, (meta.totalRawDur || (meta.end - meta.start)) / meta.speed);
    const star = meta.priority ? '⭐' : '';
    const segTag = meta.segments.length > 1 ? ` • ${meta.segments.length}đ` : '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pp-pill${row.id === activePreviewPartId ? ' active' : ''}`;
    btn.title = `Xem trước PART ${meta.partNum}${star}: ${meta.segments.map((sg) => `${fmtShortMmSs(sg.start)}→${fmtShortMmSs(sg.end)}`).join(' + ')} (${durSec.toFixed(1)}s • ${meta.speed}x)${meta.titleBottom ? ` • ${meta.titleBottom}` : ''}`;
    btn.innerHTML = `PART ${meta.partNum}${star}<small>${fmtShortMmSs(meta.start)}→${fmtShortMmSs(meta.end)}${segTag} (${Math.round(durSec)}s)</small>`;
    btn.addEventListener('click', () => previewMultiPartRow(row.id, { autoPlay: false }));
    pillsEl.appendChild(btn);
  }

  // Sync quick-edit inputs for active Part
  const active = validList.find((x) => x.row.id === activePreviewPartId) || validList[0];
  if (active) {
    const { row, meta } = active;
    if ($('ppStartInput') && document.activeElement !== $('ppStartInput')) $('ppStartInput').value = fmtShortMmSs(meta.start);
    if ($('ppEndInput') && document.activeElement !== $('ppEndInput')) $('ppEndInput').value = fmtShortMmSs(meta.end);
    if ($('ppSpeedInput') && document.activeElement !== $('ppSpeedInput')) $('ppSpeedInput').value = String(meta.speed);
    if ($('ppTitleTopInput') && document.activeElement !== $('ppTitleTopInput')) $('ppTitleTopInput').value = meta.titleTop || '';
    if ($('ppTitleBottomInput') && document.activeElement !== $('ppTitleBottomInput')) $('ppTitleBottomInput').value = meta.titleBottom || '';
    const outDur = Math.max(0.1, (meta.totalRawDur || (meta.end - meta.start)) / meta.speed);
    if ($('ppDurBadge')) $('ppDurBadge').textContent = `⏱ ${outDur.toFixed(1)}s${meta.segments.length > 1 ? ` (${meta.segments.length} đoạn)` : ''}`;
    renderPartVisualCensorChips(row, meta);
  }

  // Highlight active card inside left AI list too
  document.querySelectorAll('#multiPartAiList .mp-card').forEach((card) => {
    card.classList.toggle('active-preview', card.dataset.rowId === activePreviewPartId);
  });
}

function getVisualCensorLabel(vc) {
  const map = {
    zoom_crop: `🔍 Zoom ${vc.zoom || 1.32}x`,
    patch: `⬜ Che ${vc.color === 'auto' ? 'Tự khớp' : (vc.color || '#FFF')}`,
    sticker: `🤬 Sticker`,
    box_blur: vc.mode === 'pixelate' ? '🟦 Pixelate' : '🌫️ Blur',
    freeze_zoom: `🧊 Freeze ${vc.zoom_to || 1.08}x`
  };
  return map[vc.action] || vc.action;
}

function syncVisualCensorsForRowToTimeline(row) {
  if (!row) return;
  const rowVcs = Array.isArray(row.visualCensor) ? row.visualCensor : [];
  for (const clip of store.project.videoClips) {
    if (clip.partMeta?.rowId !== row.id) continue;
    clip.partMeta.visualCensor = structuredClone(rowVcs);
    clip.visualCensors = rowVcs
      .filter((vc) => vc && vc.end > clip.trimStart + 0.02 && vc.start < clip.trimEnd - 0.02)
      .map((vc) => structuredClone(vc));
  }
  engine.renderCurrentFrame();
}

function jumpPlayheadToVisualCensor(rowId, vc) {
  if (!vc) return;
  const computed = store.getComputedVideoClips();
  const targetClip = computed.find((it) =>
    (!rowId || it.clip.partMeta?.rowId === rowId) &&
    vc.start >= it.clip.trimStart - 0.05 &&
    vc.start <= it.clip.trimEnd + 0.05
  ) || computed.find((it) => vc.start >= it.clip.trimStart - 0.05 && vc.start <= it.clip.trimEnd + 0.05);
  if (targetClip) {
    const localSrc = Math.max(0, Math.min(vc.end - 0.05, vc.start + 0.12) - targetClip.clip.trimStart);
    const tlTime = targetClip.start + localSrc / Math.max(0.25, targetClip.clip.speed || 1);
    engine.seek(tlTime);
  }
}

function renderPartVisualCensorChips(row, meta) {
  const wrap = $('ppVisualCensorRow');
  const listEl = $('ppVisualCensorList');
  if (!wrap || !listEl) return;
  const vcs = Array.isArray(row?.visualCensor) ? row.visualCensor : [];
  wrap.classList.toggle('hidden', vcs.length === 0);
  if (vcs.length === 0) {
    listEl.innerHTML = '';
    return;
  }
  listEl.innerHTML = '';
  vcs.forEach((vc, i) => {
    const chip = document.createElement('span');
    chip.className = `pp-vc-chip${vc.enabled === false ? ' disabled' : ''}`;
    chip.innerHTML = `
      <button type="button" class="pp-vc-jump" title="Nhảy tới mốc ${fmtShortMmSs(vc.start)} → ${fmtShortMmSs(vc.end)} để xem trước hiệu ứng che hình">${getVisualCensorLabel(vc)} <small>${fmtShortMmSs(vc.start)}→${fmtShortMmSs(vc.end)}</small></button>
      <button type="button" class="pp-vc-toggle" title="${vc.enabled === false ? 'Bật lại che hình này' : 'Tạm tắt che hình này'}">${vc.enabled === false ? '○' : '●'}</button>
      <button type="button" class="pp-vc-del" title="Xóa che hình này">✕</button>
    `;
    chip.querySelector('.pp-vc-jump').addEventListener('click', () => {
      jumpPlayheadToVisualCensor(row.id, vc);
    });
    chip.querySelector('.pp-vc-toggle').addEventListener('click', () => {
      vc.enabled = vc.enabled === false;
      syncVisualCensorsForRowToTimeline(row);
      renderPartVisualCensorChips(row, meta);
    });
    chip.querySelector('.pp-vc-del').addEventListener('click', () => {
      row.visualCensor.splice(i, 1);
      syncVisualCensorsForRowToTimeline(row);
      renderPartVisualCensorChips(row, meta);
      renderMultiPartAiList();
    });
    listEl.appendChild(chip);
  });
}

function previewMultiPartRow(rowId, { autoPlay = false, forceReslice = false } = {}) {
  const idx = multiPartRows.findIndex((r) => r.id === rowId);
  if (idx < 0) return false;
  const row = multiPartRows[idx];
  const meta = getRowEffectiveMeta(row, idx);
  if (meta.start === null || meta.end === null || meta.end <= meta.start + 0.1) {
    showToast(`Part ${meta.partNum}: mốc thời gian Từ → Đến chưa hợp lệ.`, 'error');
    return false;
  }

  activePreviewPartId = row.id;
  lastAutoSyncedPartRowId = row.id;

  // If this Part is already cut onto current timeline (and we aren't force-reslicing), jump straight to it on Timeline!
  if (!forceReslice) {
    const computed = store.getComputedVideoClips();
    const matched = computed.find((it) => {
      const pm = it.clip.partMeta;
      return pm && pm.rowId === row.id && Math.abs((Number(pm.rawStart) || 0) - meta.start) <= 0.01 && Math.abs((Number(pm.rawEnd) || 0) - meta.end) <= 0.01;
    });
    if (matched) {
      store.selected = { track: 'video', id: matched.clip.id };
      applyPartTitleToCanvas(meta.partNum, meta.titleTop, meta.titleBottom);
      engine.seek(matched.start);
      renderPartPreviewBar();
      if (autoPlay) engine.play();
      return true;
    }
  }

  // Otherwise slice this exact Part onto Timeline cleanly for instant preview & editing!
  ensureSourceSnapshotBeforePartCut();
  const base = getBaseSourceForParts();
  if (base.total <= 0.1) {
    showToast('Chưa có video nào để xem trước!', 'error');
    return false;
  }
  const clampedSegs = meta.segments
    .map((sg) => ({ start: Math.max(0, sg.start), end: Math.min(base.total, sg.end) }))
    .filter((sg) => sg.end > sg.start + 0.05);
  if (clampedSegs.length === 0) {
    showToast(`Part ${meta.partNum}: mốc ${fmtShortMmSs(meta.start)} → ${fmtShortMmSs(meta.end)} vượt quá độ dài video gốc (${fmtShortMmSs(base.total)}).`, 'error');
    return false;
  }

  const clampedS = clampedSegs[0].start;
  const clampedE = clampedSegs[clampedSegs.length - 1].end;
  const sliced = slicePartSegmentsFromBase(
    base,
    clampedSegs,
    meta.speed,
    { rowId: row.id, partIdx: meta.partNum, rawStart: clampedS, rawEnd: clampedE, partSpeed: meta.speed, titleTop: meta.titleTop, titleBottom: meta.titleBottom, censor: meta.censor, visualCensor: meta.visualCensor },
    `PART ${meta.partNum}`
  );
  if (sliced.videoClips.length === 0) {
    showToast(`Part ${meta.partNum}: không tìm thấy đoạn video khớp mốc giây.`, 'error');
    return false;
  }
  store.pushUndo();
  store.project.videoClips = sliced.videoClips;
  store.project.textClips = sliced.textClips.sort((a, b) => a.start - b.start);
  store.project.beepRanges = sliced.beepRanges || [];
  syncBeepMuteRangesToVideoClips();
  store.selected = { track: 'video', id: sliced.videoClips[0].id };
  applyPartTitleToCanvas(meta.partNum, meta.titleTop, meta.titleBottom);
  multiPartCutRanges = [{
    rowId: row.id,
    idx: idx + 1,
    start: 0,
    end: Number(sliced.outDuration.toFixed(3)),
    rawStart: clampedS,
    rawEnd: clampedE,
    titleTop: meta.titleTop,
    titleBottom: meta.titleBottom
  }];
  store.emit('timeline');
  store.emit('template');
  engine.seek(0);
  renderPartPreviewBar();
  if (autoPlay) engine.play();
  return true;
}

function restoreOriginalUncutSource() {
  if (!isSnapshotValidForCurrentProject()) {
    const primary = getPrimarySourceVideoMedia();
    if (!primary) return showToast('Không có video gốc để khôi phục.', 'error');
    store.pushUndo();
    store.project.videoClips = [buildFullSourceClipFromMedia(primary, store.project.videoClips[0] || null)];
    multiPartCutRanges = null;
    store.emit('timeline');
    engine.seek(0);
    showToast('Đã khôi phục toàn bộ video gốc lên Timeline!', 'success');
    return;
  }
  store.pushUndo();
  store.project.videoClips = structuredClone(multiPartSourceSnapshot.videoClips);
  store.project.textClips = structuredClone(multiPartSourceSnapshot.textClips);
  store.project.beepRanges = structuredClone(multiPartSourceSnapshot.beepRanges || []);
  syncBeepMuteRangesToVideoClips();
  if (partPreviewBaseTemplate && store.project.template) {
    store.project.template.partText = partPreviewBaseTemplate.partText;
    store.project.template.titleTop = partPreviewBaseTemplate.titleTop;
    store.project.template.titleBottom = partPreviewBaseTemplate.titleBottom;
  }
  multiPartCutRanges = null;
  lastAutoSyncedPartRowId = null;
  store.selected = store.project.videoClips[0] ? { track: 'video', id: store.project.videoClips[0].id } : null;
  store.emit('timeline');
  store.emit('template');
  engine.seek(0);
  renderPartPreviewBar();
  showToast('Đã khôi phục lại toàn bộ video gốc chưa cắt!', 'success');
}

function cutAllMultiPartsToTimeline({ openPreview = true } = {}) {
  ensureSourceSnapshotBeforePartCut();
  const base = getBaseSourceForParts();
  const total = base.total;
  if (total <= 0.1) {
    showToast('Chưa có video nào trên Timeline để cắt!', 'error');
    return false;
  }

  const validParts = [];
  for (let i = 0; i < multiPartRows.length; i++) {
    const r = multiPartRows[i];
    const meta = getRowEffectiveMeta(r, i);
    const clampedSegs = meta.segments
      .map((sg) => ({ start: Math.max(0, sg.start), end: Math.min(total, sg.end) }))
      .filter((sg) => sg.end > sg.start + 0.05);
    if (clampedSegs.length > 0) {
      validParts.push({
        rowId: r.id,
        idx: i + 1,
        partNum: meta.partNum,
        segments: clampedSegs,
        start: clampedSegs[0].start,
        end: clampedSegs[clampedSegs.length - 1].end,
        speed: meta.speed,
        titleTop: meta.titleTop || '',
        titleBottom: meta.titleBottom || '',
        censor: meta.censor || [],
        visualCensor: meta.visualCensor || []
      });
    }
  }
  if (validParts.length === 0) {
    showToast(`Hãy điền mốc Từ → Đến hợp lệ trong độ dài video gốc (${fmtShortMmSs(total)}).`, 'error');
    return false;
  }

  store.pushUndo();
  const newVideoClips = [];
  const newSubs = [];
  const newBeeps = [];
  const newCutRanges = [];
  let outCursor = 0;

  for (const part of validParts) {
    const partOutStart = outCursor;
    const sliced = slicePartSegmentsFromBase(
      base,
      part.segments,
      part.speed,
      {
        rowId: part.rowId,
        partIdx: part.partNum,
        rawStart: part.start,
        rawEnd: part.end,
        partSpeed: part.speed,
        titleTop: part.titleTop || '',
        titleBottom: part.titleBottom || '',
        censor: part.censor || [],
        visualCensor: part.visualCensor || []
      },
      `PART ${part.partNum}`
    );
    if (sliced.videoClips.length === 0) continue;
    newVideoClips.push(...sliced.videoClips);
    for (const tc of sliced.textClips) {
      tc.start = Number((outCursor + tc.start).toFixed(3));
      if (Array.isArray(tc.words)) {
        tc.words = tc.words.map((w) => ({
          ...w,
          start: Number((outCursor + w.start).toFixed(3)),
          end: Number((outCursor + w.end).toFixed(3))
        }));
      }
      newSubs.push(tc);
    }
    for (const b of (sliced.beepRanges || [])) {
      newBeeps.push({
        ...b,
        start: Number((outCursor + b.start).toFixed(3)),
        end: Number((outCursor + b.end).toFixed(3))
      });
    }

    outCursor += sliced.outDuration;
    newCutRanges.push({
      rowId: part.rowId,
      idx: part.idx,
      start: Number(partOutStart.toFixed(3)),
      end: Number(outCursor.toFixed(3)),
      rawStart: part.start,
      rawEnd: part.end,
      titleTop: part.titleTop || '',
      titleBottom: part.titleBottom || ''
    });
  }

  if (newVideoClips.length === 0) {
    showToast('Không có đoạn video nào khớp các mốc Part đã nhập.', 'error');
    return false;
  }

  store.project.videoClips = newVideoClips;
  store.project.textClips = newSubs.sort((a, b) => a.start - b.start);
  store.project.beepRanges = newBeeps.sort((a, b) => a.start - b.start);
  syncBeepMuteRangesToVideoClips();
  store.selected = { track: 'video', id: newVideoClips[0].id };
  multiPartCutRanges = newCutRanges;
  activePreviewPartId = validParts[0].rowId;
  lastAutoSyncedPartRowId = validParts[0].rowId;
  applyPartTitleToCanvas(validParts[0].partNum, validParts[0].titleTop, validParts[0].titleBottom);
  store.emit('timeline');
  engine.seek(0);
  if (openPreview) renderPartPreviewBar();
  showToast(`Đã cắt chính xác ${validParts.length} Part lên Timeline — bấm chọn từng Part trên thanh Preview ở trên để xem & sửa trước khi xuất!`, 'success');
  return true;
}

function applyParsedMultiPartsAndPreview(parsedItems, { autoCut = true, autoPreviewFirst = true } = {}) {
  if (!Array.isArray(parsedItems) || parsedItems.length === 0) return false;
  const newRows = parsedItems.map(({ line, spec }, idx) => ({
    id: nextId('mp'),
    partNum: spec.partNum || (idx + 1),
    priority: Boolean(spec.priority),
    segments: Array.isArray(spec.segments) && spec.segments.length > 0 ? spec.segments : [{ start: spec.start, end: spec.end }],
    start: spec.startText,
    end: spec.endText,
    speed: spec.speed || 1.0,
    prompt: line,
    titleTop: spec.titleTop || '',
    titleBottom: spec.titleBottom || '',
    censor: Array.isArray(spec.censor) ? spec.censor : [],
    visualCensor: Array.isArray(spec.visualCensor) ? spec.visualCensor : [],
    caption: spec.caption || '',
    hashtags: spec.hashtags || ''
  }));
  multiPartRows = newRows;
  activePreviewPartId = newRows[0].id;
  if ($('mpCutSourceBadge')) {
    $('mpCutSourceBadge').textContent = `🎯 Đã nhận ${newRows.length} Part chuẩn mili giây`;
  }
  renderMultiPartAiList();
  if (autoCut && (store.project.videoClips.length > 0 || getPrimarySourceVideoMedia())) {
    cutAllMultiPartsToTimeline({ openPreview: autoPreviewFirst });
  } else {
    renderPartPreviewBar();
    showToast(`Đã tách ${newRows.length} ô Part chuẩn mili giây!`, 'success');
  }
  return true;
}

function applyJsonPartsPlanAndPreview(jsonPlan, { autoCut = true, autoPreviewFirst = true } = {}) {
  if (!jsonPlan || !Array.isArray(jsonPlan.items) || jsonPlan.items.length === 0) return false;
  const { meta = {}, items, noteText, noteFilename } = jsonPlan;

  // 1. Auto-fill Caption & Hashtags directly into the Note (.txt) box!
  if (noteText && $('exportNoteContent')) {
    $('exportNoteContent').value = noteText;
  }
  if (noteFilename && $('exportNoteFilename')) {
    $('exportNoteFilename').value = noteFilename;
  }

  // 2. Apply optional JSON metadata & render_settings (target_channel, bgColor, aspect_ratio, caption position)
  if (meta.targetChannel && store.project.template) {
    store.project.template.watermark = meta.targetChannel;
  }
  if (meta.sourceTitle && (!store.project.title || /^(Untitled Project|Dự án Video 4:3 Viral)$/i.test(store.project.title.trim()))) {
    store.project.title = meta.sourceTitle;
    if ($('projectTitle')) $('projectTitle').value = meta.sourceTitle;
  }
  const rs = meta.renderSettings;
  if (rs && typeof rs === 'object') {
    if (rs.aspect_ratio && ASPECT_RATIOS[rs.aspect_ratio]) {
      store.project.aspectRatio = rs.aspect_ratio;
    }
    if (rs.background_color && /^#[0-9a-fA-F]{3,6}$/.test(String(rs.background_color).trim()) && store.project.template) {
      store.project.template.bgColor = String(rs.background_color).trim();
    }
    if (rs.auto_captions_position && store.project.textClips.length > 0) {
      const posKey = String(rs.auto_captions_position).toLowerCase();
      const targetY = posKey.includes('bottom') ? 0.85 : posKey.includes('top') ? 0.14 : 0.5;
      for (const tc of getSubtitleTargets()) {
        tc.posX = 0.5;
        tc.posY = targetY;
      }
      syncSubtitlePosSliders();
    }
  }
  renderTemplateControls();

  // 3. Collect any string censor keywords from JSON parts into permanent custom censor words
  const jsonCensorWords = [];
  for (const { spec } of items) {
    for (const c of (spec.censor || [])) {
      if (typeof c === 'string' && c.trim()) jsonCensorWords.push(c.trim());
    }
  }
  if (jsonCensorWords.length > 0) {
    store.project.censorConfig.customWords = normalizeCustomWordsList([
      ...(store.project.censorConfig.customWords || []),
      ...jsonCensorWords
    ]);
    persistCensorConfigPermanent(true);
    renderCensorWordTags();
  }

  // 4. Create all Part rows (including multi-segment Parts like Part 5!), cut onto Timeline & open Preview Bar!
  const ok = applyParsedMultiPartsAndPreview(items, { autoCut, autoPreviewFirst });
  if (ok) {
    const multiSegCount = items.filter((x) => x.spec.segments.length > 1).length;
    const totalVcCount = items.reduce((sum, x) => sum + (x.spec.visualCensor?.length || 0), 0);
    if ($('mpCutSourceBadge')) {
      $('mpCutSourceBadge').textContent = `🎯 JSON ${items.length} Part${multiSegCount ? ` (${multiSegCount} ghép đoạn)` : ''}${totalVcCount ? ` • 🛡️ ${totalVcCount} che hình` : ''} • Note ✓`;
    }
    showToast(
      `🎯 Đã nạp JSON ${items.length} Part${totalVcCount ? ` + ${totalVcCount} lớp che hình (zoom/patch/sticker/blur/freeze)` : ''}${noteText ? ' & đẩy Caption + Hashtag vào ô Note!' : '!'}`,
      'success'
    );
  }
  return ok;
}

function renderMultiPartAiList() {
  const listEl = $('multiPartAiList');
  if (!listEl) return;
  listEl.innerHTML = '';
  multiPartRows.forEach((row, idx) => {
    const meta = getRowEffectiveMeta(row, idx);
    const durLabel = meta.totalRawDur > 0
      ? `${(meta.totalRawDur / meta.speed).toFixed(1)}s`
      : '';
    const starTag = meta.priority ? ' ⭐' : '';
    const segTag = meta.segments.length > 1 ? `<span class="mp-seg-tag">${meta.segments.length} đoạn</span>` : '';
    const vcCount = (meta.visualCensor || []).filter((v) => v && v.enabled !== false).length;
    const vcTag = vcCount > 0 ? `<span class="mp-vc-tag" title="Có ${vcCount} lớp che hình (visual_censor)">🛡️ ${vcCount}</span>` : '';
    const card = document.createElement('div');
    card.className = `mp-card${row.id === activePreviewPartId ? ' active-preview' : ''}`;
    card.dataset.rowId = row.id;
    card.innerHTML = `
      <div class="mp-card-top">
        <div><span class="mp-badge">PART ${meta.partNum}${starTag}</span>${segTag}${vcTag}${durLabel ? `<span class="mp-dur-tag">⏱ ${durLabel}</span>` : ''}</div>
        <div>
          <button type="button" class="bgm-icon-btn mp-preview-one" title="Xem trước & sửa trực tiếp Part ${meta.partNum} ở khung Preview trên">👁</button>
          <button type="button" class="bgm-icon-btn mp-run-one" title="Cắt riêng Part ${meta.partNum}">▶</button>
          <button type="button" class="bgm-icon-btn danger mp-del-one" title="Xóa ô Part ${meta.partNum}">✕</button>
        </div>
      </div>
      <div class="mp-times">
        <input type="text" class="mp-start" value="${escapeHtml(row.start)}" placeholder="Từ (0:00.000)" title="Thời gian bắt đầu chuẩn mili giây (VD: 0:12.250, 12.250s, 12250ms)">
        <input type="text" class="mp-end" value="${escapeHtml(row.end)}" placeholder="Đến (0:45.000)" title="Thời gian kết thúc chuẩn mili giây (VD: 0:48.500, 48.500s)">
        <input type="number" class="mp-speed" min="0.25" max="4" step="0.05" value="${row.speed ?? 1}" title="Tốc độ riêng (x)">
      </div>
      <input type="text" class="mp-prompt-input" value="${escapeHtml(row.prompt || '')}" placeholder="VD: Part 1: 00:12.250 -> 00:48.500 / TIÊU ĐỀ (hỗ trợ mili giây)">
      <div class="mp-title-hint" style="display:none"></div>
    `;

    const startInput = card.querySelector('.mp-start');
    const endInput = card.querySelector('.mp-end');
    const promptInput = card.querySelector('.mp-prompt-input');
    const hintEl = card.querySelector('.mp-title-hint');
    const badgeEl = card.querySelector('.mp-badge');

    const applyParsedSpec = () => {
      const hasMultiSegs = Array.isArray(row.segments) && row.segments.length > 1;
      const spec = parsePartPromptSpec(row.prompt);
      if (hasMultiSegs) {
        const segText = row.segments.map((sg) => `${fmtShortMmSs(sg.start)}→${fmtShortMmSs(sg.end)}`).join(' + ');
        const titleInfo = row.titleTop && row.titleBottom
          ? `${row.titleTop} / ${row.titleBottom}`
          : (row.titleBottom || row.titleTop || '');
        hintEl.textContent = `↳ Ghép ${row.segments.length} đoạn: ${segText}${titleInfo ? ` • ${titleInfo}` : ''}`;
        hintEl.style.display = 'block';
        return;
      }
      if (spec) {
        row.titleTop = spec.titleTop || '';
        row.titleBottom = spec.titleBottom || '';
        row.start = spec.startText;
        row.end = spec.endText;
        row.segments = [{ start: spec.start, end: spec.end }];
        startInput.value = spec.startText;
        endInput.value = spec.endText;
        if (badgeEl) badgeEl.textContent = `PART ${spec.partNum || (idx + 1)}`;
        if (spec.hasTopTitle) {
          hintEl.textContent = `↳ Title trên: ${spec.titleTop} • Title dưới: ${spec.titleBottom}`;
          hintEl.style.display = 'block';
          promptInput.title = 'Đã nhận thời gian cắt & cả 2 dòng tiêu đề cho Part này';
        } else if (spec.titleBottom) {
          hintEl.textContent = `↳ Tiêu đề dưới: ${spec.titleBottom} (tiêu đề trên giữ nguyên)`;
          hintEl.style.display = 'block';
          promptInput.title = 'Đã nhận thời gian cắt & tiêu đề dưới cho Part này';
        } else {
          hintEl.textContent = `↳ Mốc cắt: ${spec.startText} → ${spec.endText}`;
          hintEl.style.display = 'block';
          promptInput.title = 'Đã nhận mốc thời gian cắt cho Part này';
        }
      } else {
        row.titleTop = '';
        row.titleBottom = '';
        if (badgeEl) badgeEl.textContent = `PART ${idx + 1}`;
        hintEl.textContent = '';
        hintEl.style.display = 'none';
        promptInput.title = '';
      }
    };

    startInput.addEventListener('input', (e) => {
      row.start = e.target.value;
      const sv = parseFlexibleTimeSec(row.start);
      const ev = parseFlexibleTimeSec(row.end);
      if (Array.isArray(row.segments) && row.segments.length > 0 && sv !== null) {
        row.segments[0].start = sv;
      } else if (sv !== null && ev !== null) {
        row.segments = [{ start: sv, end: ev }];
      }
      renderPartPreviewBar();
    });
    endInput.addEventListener('input', (e) => {
      row.end = e.target.value;
      const sv = parseFlexibleTimeSec(row.start);
      const ev = parseFlexibleTimeSec(row.end);
      if (Array.isArray(row.segments) && row.segments.length > 0 && ev !== null) {
        row.segments[row.segments.length - 1].end = ev;
      } else if (sv !== null && ev !== null) {
        row.segments = [{ start: sv, end: ev }];
      }
      renderPartPreviewBar();
    });
    card.querySelector('.mp-speed').addEventListener('input', (e) => { row.speed = Math.max(0.25, Math.min(4, Number(e.target.value) || 1)); renderPartPreviewBar(); });
    promptInput.addEventListener('input', (e) => { row.prompt = e.target.value; applyParsedSpec(); renderPartPreviewBar(); });
    promptInput.addEventListener('change', () => { applyParsedSpec(); renderPartPreviewBar(); });
    // Support pasting JSON cut plan OR multiple Part lines at once!
    promptInput.addEventListener('paste', (e) => {
      const pasted = e.clipboardData?.getData('text') || '';
      const jsonPlan = parseJsonPartsPlan(pasted);
      if (jsonPlan && jsonPlan.items.length > 0) {
        e.preventDefault();
        applyJsonPartsPlanAndPreview(jsonPlan, { autoCut: true, autoPreviewFirst: true });
        return;
      }
      if (!pasted.includes('\n')) return;
      const parsedLines = parseMultiPartFormBlock(pasted);
      if (parsedLines.length < 2) return;
      e.preventDefault();
      const baseSpeed = row.speed ?? 1.0;
      const newRows = parsedLines.map(({ line, spec }, i2) => ({
        id: nextId('mp'),
        partNum: spec.partNum || (idx + i2 + 1),
        priority: Boolean(spec.priority),
        segments: Array.isArray(spec.segments) && spec.segments.length > 0 ? spec.segments : [{ start: spec.start, end: spec.end }],
        start: spec.startText,
        end: spec.endText,
        speed: spec.speed || baseSpeed,
        prompt: line,
        titleTop: spec.titleTop || '',
        titleBottom: spec.titleBottom || '',
        censor: Array.isArray(spec.censor) ? spec.censor : [],
        visualCensor: Array.isArray(spec.visualCensor) ? spec.visualCensor : []
      }));
      multiPartRows.splice(idx, multiPartRows.length - idx, ...newRows);
      activePreviewPartId = newRows[0].id;
      if ($('mpCutSourceBadge')) $('mpCutSourceBadge').textContent = `🎯 Đã nhận ${multiPartRows.length} Part chuẩn mili giây`;
      renderMultiPartAiList();
      if (store.project.videoClips.length > 0 || getPrimarySourceVideoMedia()) {
        cutAllMultiPartsToTimeline({ openPreview: true });
      } else {
        renderPartPreviewBar();
        showToast(`Đã tự động tạo ${newRows.length} ô Part từ danh sách vừa dán!`, 'success');
      }
    });
    applyParsedSpec();

    card.querySelector('.mp-preview-one')?.addEventListener('click', () => {
      previewMultiPartRow(row.id, { autoPlay: false });
    });

    card.querySelector('.mp-del-one').addEventListener('click', () => {
      if (multiPartRows.length <= 1) return showToast('Cần giữ lại ít nhất 1 ô Part.', 'error');
      multiPartRows = multiPartRows.filter((r) => r.id !== row.id);
      if (activePreviewPartId === row.id) activePreviewPartId = multiPartRows[0]?.id || null;
      renderMultiPartAiList();
      renderPartPreviewBar();
    });

    card.querySelector('.mp-run-one').addEventListener('click', async () => {
      const spec = parsePartPromptSpec(row.prompt);
      if (row.prompt && row.prompt.trim() && !spec) {
        await runPromptText(row.prompt.trim());
        return;
      }
      if (previewMultiPartRow(row.id, { autoPlay: false, forceReslice: true })) {
        const m = getRowEffectiveMeta(row, idx);
        showToast(`Đã cắt & mở Preview PART ${m.partNum} (${fmtShortMmSs(m.start)} → ${fmtShortMmSs(m.end)} • ${m.speed}x)!`, 'success');
      }
    });

    listEl.appendChild(card);
  });
}

function bindMultiPartAiCutter() {
  renderMultiPartAiList();

  // Bulk Paste Box: paste JSON { "parts": [...] } OR ANY AI cut list -> parse exact ms -> auto-fill Note + auto-cut & open Preview!
  const handleBulkPaste = () => {
    const raw = $('mpBulkPasteInput')?.value || '';
    const jsonPlan = parseJsonPartsPlan(raw);
    if (jsonPlan && jsonPlan.items.length > 0) {
      applyJsonPartsPlanAndPreview(jsonPlan, { autoCut: true, autoPreviewFirst: true });
      return;
    }
    const parsed = parseMultiPartFormBlock(raw);
    if (parsed.length === 0) {
      showToast('Chưa nhận diện được JSON hoặc mốc thời gian hợp lệ. VD: JSON { "parts": [...] } hoặc "Part 1: 00:12.250 -> 00:48.500 / TIÊU ĐỀ".', 'error');
      return;
    }
    applyParsedMultiPartsAndPreview(parsed, { autoCut: true, autoPreviewFirst: true });
  };
  $('btnParseBulkParts')?.addEventListener('click', handleBulkPaste);
  $('mpBulkPasteInput')?.addEventListener('paste', () => {
    setTimeout(() => {
      const raw = $('mpBulkPasteInput')?.value || '';
      const jsonPlan = parseJsonPartsPlan(raw);
      if (jsonPlan && jsonPlan.items.length > 0) {
        applyJsonPartsPlanAndPreview(jsonPlan, { autoCut: true, autoPreviewFirst: true });
        return;
      }
      const parsed = parseMultiPartFormBlock(raw);
      if (parsed.length >= 1) {
        applyParsedMultiPartsAndPreview(parsed, { autoCut: true, autoPreviewFirst: true });
      }
    }, 30);
  });

  // Top Part Preview Bar live editing controls
  $('btnPpPlayPart')?.addEventListener('click', () => {
    if (!activePreviewPartId) return;
    if (store.isPlaying) {
      engine.pause();
    } else {
      previewMultiPartRow(activePreviewPartId, { autoPlay: true });
    }
  });
  $('btnPpToggleEdit')?.addEventListener('click', () => {
    $('partPreviewEditor')?.classList.toggle('hidden');
  });
  $('btnPpRestoreFull')?.addEventListener('click', restoreOriginalUncutSource);

  const syncActiveRowFromPreviewEditor = ({ reslice = false } = {}) => {
    const idx = multiPartRows.findIndex((r) => r.id === activePreviewPartId);
    if (idx < 0) return;
    const row = multiPartRows[idx];
    const startVal = parseFlexibleTimeSec($('ppStartInput')?.value);
    const endVal = parseFlexibleTimeSec($('ppEndInput')?.value);
    const spdVal = Math.max(0.25, Math.min(4, Number($('ppSpeedInput')?.value) || 1));
    const tTop = $('ppTitleTopInput')?.value ?? '';
    const tBot = $('ppTitleBottomInput')?.value ?? '';

    row.titleTop = tTop;
    row.titleBottom = tBot;
    row.speed = spdVal;
    if (startVal !== null) row.start = fmtShortMmSs(startVal);
    if (endVal !== null) row.end = fmtShortMmSs(endVal);
    if (Array.isArray(row.segments) && row.segments.length > 1) {
      if (startVal !== null) row.segments[0].start = startVal;
      if (endVal !== null) row.segments[row.segments.length - 1].end = endVal;
    } else if (startVal !== null && endVal !== null && endVal > startVal + 0.05) {
      row.segments = [{ start: startVal, end: endVal }];
    }
    // Keep row.prompt synced cleanly so export & re-parse never drift
    const meta = getRowEffectiveMeta(row, idx);
    if (meta.segments.length > 0) {
      const segText = meta.segments.map((sg) => `${fmtShortMmSs(sg.start)} -> ${fmtShortMmSs(sg.end)}`).join(' + ');
      const titleSuffix = tTop ? ` / ${tTop} / ${tBot}` : (tBot ? ` / ${tBot}` : '');
      row.prompt = `Part ${meta.partNum}: ${segText}${titleSuffix}`;
      if ($('ppDurBadge')) $('ppDurBadge').textContent = `⏱ ${(meta.totalRawDur / spdVal).toFixed(1)}s${meta.segments.length > 1 ? ` (${meta.segments.length} đoạn)` : ''}`;
    }

    // Update live clip.partMeta & Canvas Preview instantly!
    for (const c of store.project.videoClips) {
      if (c.partMeta && c.partMeta.rowId === row.id) {
        c.partMeta.titleTop = tTop;
        c.partMeta.titleBottom = tBot;
      }
    }
    if (Array.isArray(multiPartCutRanges)) {
      for (const cr of multiPartCutRanges) {
        if (cr.rowId === row.id) {
          cr.titleTop = tTop;
          cr.titleBottom = tBot;
        }
      }
    }
    applyPartTitleToCanvas(meta.partNum, tTop, tBot);
    renderMultiPartAiList();
    if (reslice) {
      if (previewMultiPartRow(row.id, { autoPlay: false, forceReslice: true })) {
        showToast(`Đã cập nhật PART ${meta.partNum} (${row.start} → ${row.end} • ${spdVal}x) trên Preview!`, 'success');
      }
    } else {
      renderPartPreviewBar();
    }
  };

  $('ppTitleTopInput')?.addEventListener('input', () => syncActiveRowFromPreviewEditor({ reslice: false }));
  $('ppTitleBottomInput')?.addEventListener('input', () => syncActiveRowFromPreviewEditor({ reslice: false }));
  $('btnPpApplyCut')?.addEventListener('click', () => syncActiveRowFromPreviewEditor({ reslice: true }));

  document.querySelectorAll('[data-pp-nudge]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const field = btn.dataset.ppNudge;
      const delta = Number(btn.dataset.delta) || 0;
      const inp = field === 'start' ? $('ppStartInput') : $('ppEndInput');
      if (!inp) return;
      const cur = parseFlexibleTimeSec(inp.value) ?? 0;
      const maxDur = getMaxAvailableVideoDuration() || 3600;
      const next = Math.max(0, Math.min(maxDur, Number((cur + delta).toFixed(3))));
      inp.value = fmtShortMmSs(next);
      syncActiveRowFromPreviewEditor({ reslice: true });
    });
  });

  const pinCurrentPlayheadToField = (field) => {
    const inp = field === 'start' ? $('ppStartInput') : $('ppEndInput');
    if (!inp) return;
    // Map current playhead to original source millisecond if we are previewing a sliced clip!
    let srcSec = store.currentTime;
    const computed = store.getComputedVideoClips();
    const hit = computed.find((it) => store.currentTime >= it.start && store.currentTime <= it.end + 0.05);
    if (hit) {
      srcSec = hit.clip.trimStart + (store.currentTime - hit.start) * (hit.clip.speed || 1);
    }
    inp.value = formatExactSecTime(Number(srcSec.toFixed(3)), { alwaysMs: true });
    syncActiveRowFromPreviewEditor({ reslice: true });
  };
  $('btnPpSetStartNow')?.addEventListener('click', () => pinCurrentPlayheadToField('start'));
  $('btnPpSetEndNow')?.addEventListener('click', () => pinCurrentPlayheadToField('end'));

  $('btnAddAiPartRow')?.addEventListener('click', () => {
    const last = multiPartRows[multiPartRows.length - 1];
    const lastSpec = parsePartPromptSpec(last?.prompt);
    const lastEnd = lastSpec ? lastSpec.end : (parseFlexibleTimeSec(last?.end) ?? (multiPartRows.length * 45));
    const total = getMaxAvailableVideoDuration() || (lastEnd + 45);
    const nextStart = lastEnd < total - 1 ? lastEnd : Math.max(0, total - 45);
    const nextEnd = Math.min(total > nextStart + 1 ? total : nextStart + 45, nextStart + 45);
    multiPartRows.push({
      id: nextId('mp'),
      start: fmtShortMmSs(nextStart),
      end: fmtShortMmSs(nextEnd),
      speed: last?.speed ?? 1.0,
      prompt: '',
      censor: [],
      visualCensor: []
    });
    renderMultiPartAiList();
    renderPartPreviewBar();
  });

  // Auto-fill Part boxes across the whole video snapped cleanly to exact seconds + subtitle sentence endings!
  $('btnAutoFillAiParts')?.addEventListener('click', () => {
    const base = getBaseSourceForParts();
    const total = base.total;
    if (total <= 1) return showToast('Hãy import video lên Timeline trước nhé!', 'error');
    const stepStr = window.prompt('Độ dài mong muốn cho mỗi Part tính bằng GIÂY (VD: 30, 45, 60):', '45');
    if (stepStr === null) return;
    const step = Math.max(2, Number(stepStr) || 45);
    const subs = [...(base.origSubs || [])].sort((a, b) => a.start - b.start);
    const snapWin = Math.min(5, Math.max(0.8, step * 0.16));

    const rows = [];
    let cursor = 0;
    while (cursor < total - 0.5) {
      const target = Math.min(total, cursor + step);
      let cutAt = target;
      if (target < total - 1.5 && subs.length > 0) {
        const winMin = Math.max(cursor + Math.min(2, step * 0.4), target - snapWin);
        const winMax = Math.min(total - 0.8, target + snapWin);
        let bestScore = -Infinity;
        for (let i = 0; i < subs.length; i++) {
          const se = subs[i].start + subs[i].duration;
          if (se < winMin || se > winMax) continue;
          const nextS = i < subs.length - 1 ? subs[i + 1].start : total;
          const gap = Math.max(0, nextS - se);
          const endsSent = /[.!?。！？]$/.test(String(subs[i].text || '').trim());
          const score = (endsSent ? 5 : 0) + Math.min(3, gap * 2) - Math.abs(se - target) * 0.35;
          if (score > bestScore) {
            bestScore = score;
            cutAt = Math.min(nextS, se + Math.min(0.12, gap / 2));
          }
        }
      }
      rows.push({
        id: nextId('mp'),
        start: fmtShortMmSs(cursor),
        end: fmtShortMmSs(cutAt),
        speed: 1.0,
        prompt: '',
        censor: [],
        visualCensor: []
      });
      if (cutAt >= total - 0.3) break;
      cursor = cutAt;
    }
    multiPartRows = rows;
    activePreviewPartId = rows[0]?.id || null;
    if ($('mpCutSourceBadge')) $('mpCutSourceBadge').textContent = `⏱ Đã chia ${rows.length} Part (~${step}s/Part)`;
    renderMultiPartAiList();
    renderPartPreviewBar();
    showToast(`Đã tự động chia sẵn ${rows.length} ô Part (${step}s/Part) khớp cuối câu phụ đề!`, 'success');
  });

  // Cut ALL defined Part boxes onto Timeline V1 & open Preview Bar at once!
  $('btnRunAllAiParts')?.addEventListener('click', () => {
    cutAllMultiPartsToTimeline({ openPreview: true });
  });

  // Direct shortcut: open Export modal pre-loaded with ALL valid Multi-Part AI time ranges (1, 2, 3, ... N videos)!
  $('btnExportMultiParts')?.addEventListener('click', async () => {
    const total = store.getVideoDuration();
    if (total <= 0.1 && !getPrimarySourceVideoMedia()) {
      return showToast('Chưa có video nào trên Timeline để xuất.', 'error');
    }
    const dur = store.getTotalDuration();
    const valid = multiPartRows
      .map((r, idx) => resolveMultiPartRowForExport(r, idx, dur, 1))
      .filter(Boolean);
    if (valid.length === 0) {
      const maxDur = getMaxAvailableVideoDuration();
      return showToast(`Các ô Part chưa có mốc Từ → Đến hợp lệ trong độ dài video (${fmtShortMmSs(maxDur)}).`, 'error');
    }
    await openExportModal('multiparts');
  });

  $('btnSaveNoteTxt')?.addEventListener('click', async () => {
    const res = await saveCaptionNoteFile('', { silentIfEmpty: false });
    if (res) {
      const destTag = res.savedDir ? ` → ${res.savedDir}` : '';
      showToast(`Đã tạo file note ${res.filename}${destTag}`, 'success');
    }
  });

  $('btnClearNoteTxt')?.addEventListener('click', () => {
    if ($('exportNoteFilename')) $('exportNoteFilename').value = '';
    if ($('exportNoteContent')) $('exportNoteContent').value = '';
  });
}

async function saveCaptionNoteFile(outputDir = '', { silentIfEmpty = false } = {}) {
  const content = String($('exportNoteContent')?.value || '');
  if (!content.trim()) {
    if (!silentIfEmpty) showToast('Hãy nhập nội dung caption & hashtag trước nhé!', 'error');
    return null;
  }
  const rawName = String($('exportNoteFilename')?.value || '').trim();
  const autoFallbackName = String(store.project.template?.titleTop || store.project.title || 'caption_hashtag')
    .replace(/[*<>:"/\\|?*\x00-\x1F]+/g, '')
    .trim()
    .split(/\s+/)
    .slice(0, 4)
    .join('_') || 'caption_hashtag';
  const baseName = rawName || autoFallbackName;
  const filename = baseName.toLowerCase().endsWith('.txt') ? baseName : `${baseName}.txt`;

  const caps = await getSystemCapabilities();
  if (!caps.isRender) {
    try {
      const res = await fetch('/api/export/save-note', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename,
          content,
          outputDir: outputDir || cachedExportOutputDir || ''
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        return { filename: data.filename || filename, savedPath: data.savedPath || '', savedDir: data.savedDir || '' };
      }
      if (!silentIfEmpty) throw new Error(data.error || 'Không thể lưu file note .txt.');
    } catch (err) {
      if (!silentIfEmpty) {
        showToast(err.message, 'error');
        return null;
      }
    }
  }

  // Cloud/browser fallback: download .txt directly
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return { filename, savedPath: '', savedDir: '' };
}

$('sampleChips').addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (!chip) return;
  $('promptInput').value = chip.dataset.prompt || '';
  $('promptInput').focus();
});

// ---------------- MEDIA LIBRARY & DEMO VIDEO ----------------
function renderMediaGrid() {
  const grid = $('mediaGrid');
  grid.innerHTML = '';
  for (const m of store.mediaPool) {
    const card = document.createElement('div');
    card.className = 'media-card';
    card.innerHTML = `
      <div class="media-thumb">
        ${m.thumbnail ? `<img src="${m.thumbnail}" alt="" />` : `<span style="font-size:28px">${m.kind === 'audio' ? '🎵' : '🎬'}</span>`}
        <span class="media-type-badge">${m.kind}</span>
        <span class="media-duration">${m.duration.toFixed(1)}s</span>
      </div>
      <div class="media-meta">
        <span class="media-name" title="${escapeHtml(m.name)}">${escapeHtml(m.name)}</span>
        <button class="media-add-btn" title="Thêm vào Timeline">+</button>
      </div>
    `;
    card.querySelector('.media-add-btn').addEventListener('click', () => {
      addMediaToTimeline(m);
      showToast(`Đã thêm "${m.name}" vào Timeline`, 'success');
    });
    grid.appendChild(card);
  }
}

async function handleFileImport(files) {
  if (!files || files.length === 0) return;
  try {
    const wasEmpty = store.project.videoClips.length === 0;
    const added = await importFiles(files, { autoAddToTimeline: true });
    if (added.length) {
      if (wasEmpty) {
        multiPartSourceSnapshot = null;
        multiPartCutRanges = null;
      }
      showToast(`Đã import ${added.length} file media!`, 'success');
    } else {
      showToast('Không tìm thấy file Video / Ảnh / Nhạc hợp lệ.', 'error');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleGenerateDemo() {
  const btns = [$('btnGenDemo'), $('btnEmptyDemo')];
  btns.forEach((b) => { if (b) b.disabled = true; });
  showToast('Đang tạo Video Demo 6 giây... vui lòng đợi chút!');
  try {
    await generateDemoVideo((pct) => {
      if ($('btnGenDemo')) $('btnGenDemo').textContent = `Đang tạo ${Math.round(pct * 100)}%`;
      if ($('btnEmptyDemo')) $('btnEmptyDemo').textContent = `Đang tạo ${Math.round(pct * 100)}%`;
    });
    showToast('Đã tạo xong Video Demo và đưa lên Timeline!', 'success');
    engine.seek(0);
  } catch (err) {
    showToast(`Lỗi tạo demo: ${err.message}`, 'error');
  } finally {
    btns.forEach((b) => { if (b) b.disabled = false; });
    if ($('btnGenDemo')) $('btnGenDemo').textContent = '+ Video Demo';
    if ($('btnEmptyDemo')) $('btnEmptyDemo').textContent = 'Tạo Video Demo 6s';
  }
}

$('btnPickFiles').addEventListener('click', () => $('fileInput').click());
$('btnEmptyUpload').addEventListener('click', () => $('fileInput').click());
$('btnGenDemo').addEventListener('click', handleGenerateDemo);
$('btnEmptyDemo').addEventListener('click', handleGenerateDemo);
$('btnClearProject')?.addEventListener('click', () => {
  if (store.project.videoClips.length === 0 && store.project.textClips.length === 0 && store.project.audioClips.length === 0) {
    return showToast('Timeline đang trống sẵn.');
  }
  store.pushUndo();
  engine.pause();
  store.project.videoClips = [];
  store.project.textClips = [];
  store.project.audioClips = [];
  store.selected = null;
  store.currentTime = 0;
  multiPartSourceSnapshot = null;
  multiPartCutRanges = null;
  store.emit('timeline');
  showToast('Đã xóa sạch Timeline cũ — sẵn sàng làm video mới!', 'success');
});
$('fileInput').addEventListener('change', (e) => {
  handleFileImport(e.target.files);
  e.target.value = '';
});

// Drag & Drop anywhere on dropzone or preview stage
for (const target of [$('dropZone'), $('previewStage')]) {
  target.addEventListener('dragover', (e) => {
    e.preventDefault();
    target.classList.add('dragover');
  });
  target.addEventListener('dragleave', () => target.classList.remove('dragover'));
  target.addEventListener('drop', (e) => {
    e.preventDefault();
    target.classList.remove('dragover');
    if (e.dataTransfer?.files?.length) handleFileImport(e.dataTransfer.files);
  });
}

// ---------------- BACKGROUND MUSIC (BGM) SLOT ----------------
function renderBgmSlot() {
  const bgm = store.getBgmClip();
  const badge = $('bgmStatusBadge');
  const empty = $('bgmEmptyState');
  const controls = $('bgmActiveControls');
  if (!badge || !empty || !controls) return;

  if (!bgm) {
    badge.textContent = 'Chưa có';
    badge.classList.remove('active');
    empty.classList.remove('hidden');
    controls.classList.add('hidden');
    return;
  }

  badge.textContent = bgm.muted ? 'Đang tắt tiếng' : `${Math.round((bgm.volume ?? 0.2) * 100)}%`;
  badge.classList.toggle('active', !bgm.muted);
  empty.classList.add('hidden');
  controls.classList.remove('hidden');

  const media = store.getMediaById(bgm.mediaId);
  const rawDur = media?.duration ? ` (${media.duration.toFixed(1)}s)` : '';
  $('bgmFileName').textContent = `${bgm.name}${rawDur}`;
  $('bgmFileName').title = bgm.name;
  $('bgmVolume').value = bgm.volume ?? 0.2;
  $('valBgmVol').textContent = `${Math.round((bgm.volume ?? 0.2) * 100)}%`;
  $('bgmLoop').checked = Boolean(bgm.loop);
  $('btnMuteBgm').textContent = bgm.muted ? '🔇' : '🔊';
}

async function handleBgmImport(files) {
  if (!files || files.length === 0) return;
  try {
    const clip = await importBgmFiles(files);
    showToast(`Đã thêm nhạc nền "${clip.name}" (âm lượng ${Math.round(clip.volume * 100)}%)!`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function bindBgmControls() {
  const openPicker = () => $('bgmFileInput')?.click();
  $('btnPickBgm')?.addEventListener('click', openPicker);
  $('btnChangeBgm')?.addEventListener('click', openPicker);

  $('bgmFileInput')?.addEventListener('change', (e) => {
    handleBgmImport(e.target.files);
    e.target.value = '';
  });

  const bgmBox = $('bgmDropZone');
  if (bgmBox) {
    bgmBox.addEventListener('dragover', (e) => {
      e.preventDefault();
      bgmBox.classList.add('dragover');
    });
    bgmBox.addEventListener('dragleave', () => bgmBox.classList.remove('dragover'));
    bgmBox.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      bgmBox.classList.remove('dragover');
      if (e.dataTransfer?.files?.length) handleBgmImport(e.dataTransfer.files);
    });
  }

  $('bgmVolume')?.addEventListener('input', (e) => {
    const bgm = store.getBgmClip();
    if (!bgm) return;
    bgm.volume = Number(e.target.value);
    $('valBgmVol').textContent = `${Math.round(bgm.volume * 100)}%`;
    $('bgmStatusBadge').textContent = bgm.muted ? 'Đang tắt tiếng' : `${Math.round(bgm.volume * 100)}%`;
    engine.syncElementsAtTime(store.currentTime, store.isPlaying);
  });

  $('bgmLoop')?.addEventListener('change', (e) => {
    const bgm = store.getBgmClip();
    if (!bgm) return;
    store.pushUndo();
    bgm.loop = e.target.checked;
    store.emit('timeline');
    showToast(bgm.loop ? 'Đã bật tự lặp nhạc nền theo video' : 'Đã tắt lặp nhạc nền');
  });

  $('btnMuteBgm')?.addEventListener('click', () => {
    const bgm = store.getBgmClip();
    if (!bgm) return;
    store.pushUndo();
    bgm.muted = !bgm.muted;
    store.emit('inspector');
    showToast(bgm.muted ? 'Đã tắt tiếng nhạc nền' : 'Đã bật tiếng nhạc nền');
  });

  $('btnRemoveBgm')?.addEventListener('click', () => {
    const bgm = store.getBgmClip();
    if (!bgm) return;
    store.pushUndo();
    store.project.audioClips = store.project.audioClips.filter((a) => !a.isBgm);
    store.ensureValidSelection();
    store.emit('timeline');
    showToast('Đã xóa nhạc nền.');
  });
}

// ---------------- PRESET TILES (FX, FILTERS, TRANSITIONS, TEXT) ----------------
function initPresetGrids() {
  $('motionFxGrid').innerHTML = MOTION_EFFECTS.map(
    (fx) => `<button class="preset-tile" data-fx="${fx.id}"><span class="pt-icon">${fx.icon}</span><span class="pt-name">${fx.name}</span><span class="pt-desc">${fx.desc}</span></button>`
  ).join('');

  $('filterPresetGrid').innerHTML = COLOR_FILTERS.map(
    (f) => `<button class="preset-tile" data-filter="${f.id}"><span class="pt-icon">${f.icon}</span><span class="pt-name">${f.name}</span><span class="pt-desc">${f.desc}</span></button>`
  ).join('');

  $('transitionGrid').innerHTML = TRANSITIONS.map(
    (tr) => `<button class="preset-tile" data-trans="${tr.id}"><span class="pt-icon">${tr.icon}</span><span class="pt-name">${tr.name}</span><span class="pt-desc">${tr.desc}</span></button>`
  ).join('');

  $('textStyleGrid').innerHTML = TEXT_STYLES.map(
    (st) => `<button class="preset-tile" data-tstyle="${st.id}"><span class="pt-icon">${st.icon}</span><span class="pt-name">${st.name}</span><span class="pt-desc">${st.desc}</span></button>`
  ).join('');

  $('motionFxGrid').addEventListener('click', (e) => {
    const tile = e.target.closest('[data-fx]');
    if (!tile) return;
    const clip = getTargetVideoClip();
    if (!clip) return showToast('Hãy chọn 1 clip video trên Timeline trước.', 'error');
    store.pushUndo();
    clip.effect = tile.dataset.fx;
    store.emit('inspector');
  });

  $('filterPresetGrid').addEventListener('click', (e) => {
    const tile = e.target.closest('[data-filter]');
    if (!tile) return;
    const clip = getTargetVideoClip();
    if (!clip) return showToast('Hãy chọn 1 clip video trên Timeline trước.', 'error');
    store.pushUndo();
    clip.filter = tile.dataset.filter;
    store.emit('inspector');
  });

  $('transitionGrid').addEventListener('click', (e) => {
    const tile = e.target.closest('[data-trans]');
    if (!tile) return;
    const clip = getTargetVideoClip();
    if (!clip) return showToast('Hãy chọn 1 clip video trên Timeline trước.', 'error');
    store.pushUndo();
    clip.transitionIn = {
      type: tile.dataset.trans,
      duration: Number($('quickTransDur').value) || 0.6
    };
    store.emit('inspector');
  });

  $('quickTransDur').addEventListener('input', (e) => {
    $('quickTransDurVal').textContent = `${Number(e.target.value).toFixed(1)}s`;
  });

  $('btnApplyTransAll').addEventListener('click', () => {
    if (store.project.videoClips.length < 2) {
      return showToast('Cần ít nhất 2 đoạn clip (bấm Tách S hoặc dùng AI) để nối chuyển cảnh.', 'error');
    }
    const sel = getTargetVideoClip();
    const type = sel?.transitionIn?.type && sel.transitionIn.type !== 'none' ? sel.transitionIn.type : 'dissolve';
    const dur = Number($('quickTransDur').value) || 0.6;
    store.pushUndo();
    store.project.videoClips.forEach((c, idx) => {
      if (idx > 0) c.transitionIn = { type, duration: dur };
    });
    store.emit('inspector');
    showToast(`Đã áp chuyển cảnh "${type}" cho tất cả điểm cắt!`, 'success');
  });

  $('textStyleGrid').addEventListener('click', (e) => {
    const tile = e.target.closest('[data-tstyle]');
    if (!tile) return;
    store.pushUndo();
    const isSubStyle = ['capcut_yellow', 'capcut_karaoke', 'capcut_box', 'subtitle'].includes(tile.dataset.tstyle);
    const tc = createTextClip({
      text: $('quickTextContent').value.trim() || 'PROMPTCUT PRO',
      start: store.currentTime,
      duration: 3,
      style: tile.dataset.tstyle,
      position: isSubStyle ? 'bottom' : 'center',
      isSubtitle: isSubStyle
    });
    store.project.textClips.push(tc);
    store.selected = { track: 'text', id: tc.id };
    store.emit('timeline');
    showToast('Đã thêm chữ lên track T1!', 'success');
  });
}

// ---------------- SUBTITLES PANEL (AUTO SUB / SRT / INLINE LIST) ----------------
function renderSubtitleList() {
  const listEl = $('subtitleList');
  const countEl = $('subCount');
  if (!listEl) return;

  const sorted = [...store.project.textClips].sort((a, b) => a.start - b.start);
  countEl.textContent = String(sorted.length);

  if (sorted.length === 0) {
    listEl.innerHTML = '<div class="sub-empty">Chưa có phụ đề. Bấm "Tự động tạo Sub từ Video (AI)", nhập file .SRT hoặc dán lời thoại.</div>';
    return;
  }

  listEl.innerHTML = '';
  for (const tc of sorted) {
    const isSelected = store.selected?.track === 'text' && store.selected?.id === tc.id;
    const item = document.createElement('div');
    item.className = `sub-item${isSelected ? ' selected' : ''}`;
    item.innerHTML = `
      <div class="sub-item-top">
        <span class="sub-time-badge" title="Bấm để nhảy tới vị trí này">${formatTime(tc.start)} → ${formatTime(tc.start + tc.duration)}</span>
        <button class="sub-del-btn" title="Xóa dòng sub này">&times;</button>
      </div>
      <input class="sub-inline-input" type="text" value="${escapeHtml(tc.text)}" />
    `;

    item.querySelector('.sub-time-badge').addEventListener('click', () => {
      store.selected = { track: 'text', id: tc.id };
      engine.seek(tc.start + 0.05);
      store.emit('select');
    });

    item.querySelector('.sub-del-btn').addEventListener('click', () => {
      store.pushUndo();
      store.project.textClips = store.project.textClips.filter((x) => x.id !== tc.id);
      store.ensureValidSelection();
      store.emit('subtitles');
    });

    const input = item.querySelector('.sub-inline-input');
    input.addEventListener('focus', () => {
      store.selected = { track: 'text', id: tc.id };
      engine.seek(tc.start + 0.05);
    });
    input.addEventListener('input', (e) => {
      tc.text = e.target.value;
      engine.renderCurrentFrame();
      timeline.render();
    });

    listEl.appendChild(item);
  }
}

function bindSubtitleControls() {
  const syncWhisperUi = () => {
    const isLocal = ($('subEngine')?.value || 'faster_whisper') === 'faster_whisper';
    $('whisperModelGroup')?.classList.toggle('hidden', !isLocal);
    const lbl = $('btnAutoSub')?.querySelector('.btn-ai-label');
    if (lbl && !$('btnAutoSub').disabled) {
      lbl.textContent = isLocal ? '⚡ Tạo Sub Karaoke (faster-whisper)' : '☁️ Tạo Sub bằng Cloud AI';
    }
  };

  const syncStylePills = (activeStyle) => {
    $('subStylePills')?.querySelectorAll('[data-substyle]').forEach((b) => {
      b.classList.toggle('active', b.dataset.substyle === activeStyle);
    });
  };
  const pillsEl = $('subStylePills');
  if (pillsEl && pillsEl.children.length === 0) {
    pillsEl.innerHTML = SUBTITLE_STYLE_PRESETS.map((s) =>
      `<button type="button" class="cc-style-tile" data-substyle="${s.id}" title="${escapeHtml(s.desc)}"><span class="cc-tile-sample ${s.cls || ''}">${s.sample || escapeHtml(s.name)}</span><span class="cc-tile-label">${escapeHtml(s.name)}</span></button>`
    ).join('');
  }
  syncStylePills($('subDefaultStyle')?.value || 'viral_red');

  // 1-word / 2-3 word / multi-word subtitle mode selector + instant one-click re-chunking!
  const syncSubChunkModeUI = (mode) => {
    const safeMode = ['1word', 'short', 'multi'].includes(mode) ? mode : 'multi';
    if ($('subChunkMode')) $('subChunkMode').value = safeMode;
    $('subChunkModePills')?.querySelectorAll('[data-submode]').forEach((b) => {
      b.classList.toggle('active', b.dataset.submode === safeMode);
    });
  };
  $('subChunkModePills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-submode]');
    if (!btn) return;
    const mode = btn.dataset.submode;
    syncSubChunkModeUI(mode);
    const hasSubs = store.project.textClips.some((t) => t.isSubtitle);
    if (hasSubs) {
      const res = rechunkExistingSubtitles(mode);
      if (res.count > 0) {
        const modeLabel = mode === '1word' ? 'Sub 1 chữ (Viral Punch)' : (mode === 'short' ? 'Sub 2–3 chữ' : 'Sub nhiều chữ (Kể chuyện)');
        showToast(`Đã chuyển tức thì sang ${modeLabel} (${res.count} nhịp phụ đề)!`, 'success');
        engine.renderCurrentFrame();
      }
    } else {
      const modeLabel = mode === '1word' ? 'Sub 1 chữ (Viral Punch)' : (mode === 'short' ? 'Sub 2–3 chữ' : 'Sub nhiều chữ (Kể chuyện)');
      showToast(`Đã chọn chế độ mặc định: ${modeLabel}.`);
    }
  });

  $('subEngine')?.addEventListener('change', syncWhisperUi);
  $('subLanguage')?.addEventListener('change', (e) => {
    // Auto-switch small.en <-> small when switching English <-> Vietnamese
    const mSel = $('subWhisperModel');
    if (!mSel) return;
    if (e.target.value === 'vi' && mSel.value.endsWith('.en')) {
      mSel.value = 'small';
    } else if (e.target.value === 'en' && mSel.value === 'small') {
      mSel.value = 'small.en';
    }
  });
  syncWhisperUi();

  $('btnAutoSub').addEventListener('click', async () => {
    const engineMode = $('subEngine')?.value || 'faster_whisper';
    if (engineMode === 'cloud' && !store.apiConfig.apiKey && !store.serverCapabilities?.serverHasApiKey) {
      openApiModal();
      showToast('Vui lòng nhập Gemini hoặc OpenAI API Key hoặc chuyển sang faster-whisper Offline.', 'error');
      return;
    }
    if (store.getTotalDuration() <= 0.1) {
      showToast('Hãy thêm video có giọng nói vào Timeline trước nhé!', 'error');
      return;
    }

    const btn = $('btnAutoSub');
    const label = btn.querySelector('.btn-ai-label');
    const spinner = btn.querySelector('.spinner');
    btn.disabled = true;
    label.textContent = engineMode === 'faster_whisper'
      ? 'Đang chạy faster-whisper (CTranslate2 int8)...'
      : 'Đang tách âm thanh & nhận diện Cloud AI...';
    spinner.classList.remove('hidden');

    try {
      const result = await autoGenerateSubtitles({
        engine: engineMode,
        model: $('subWhisperModel')?.value || 'small.en',
        language: $('subLanguage').value,
        style: $('subDefaultStyle').value,
        position: 'bottom',
        chunkMode: $('subChunkMode')?.value || 'multi',
        onProgress: (msg) => { label.textContent = msg; }
      });
      if (result.count > 0) {
        let extraMsg = '';
        if ($('censorAutoBeep')?.checked) {
          const beepRes = detectAndApplySensitiveBeeps(store.project.censorConfig);
          if (beepRes.count > 0) {
            extraMsg = ` • 🔇 Tự phát hiện & lắp Bíp ${beepRes.count} từ nhạy cảm!`;
          }
        }
        showToast((result.note || `Đã tạo tự động ${result.count} câu phụ đề!`) + extraMsg, 'success');
        engine.seek(0);
      } else {
        showToast(result.note || 'Không phát hiện lời nói rõ trong video.', 'error');
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      syncWhisperUi();
      spinner.classList.add('hidden');
    }
  });

  $('subStylePills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-substyle]');
    if (!btn) return;
    const style = btn.dataset.substyle;
    $('subDefaultStyle').value = style;
    syncStylePills(style);
    const n = applyStyleToAllSubtitles({ style });
    schedulePersistActiveForm();
    if (n > 0) showToast(`Đã đổi kiểu phụ đề cho ${n} dòng (không cần tạo sub lại)!`, 'success');
    else showToast('Đã chọn kiểu mặc định cho phụ đề sắp tạo.');
  });

  $('subDefaultStyle')?.addEventListener('change', (e) => {
    const style = e.target.value;
    syncStylePills(style);
    const n = applyStyleToAllSubtitles({ style });
    schedulePersistActiveForm();
    if (n > 0) showToast(`Đã đổi kiểu phụ đề cho ${n} dòng (không cần tạo sub lại)!`, 'success');
  });

  // Free subtitle position: drag on preview canvas, use X/Y sliders, or quick presets
  let subPosUndo = false;
  const applySubPosition = (xPct, yPct, withUndo = true) => {
    const targets = getSubtitleTargets();
    if (targets.length === 0) return 0;
    if (withUndo && !subPosUndo) { store.pushUndo(); subPosUndo = true; }
    const x = Math.max(0, Math.min(1, xPct / 100));
    const y = Math.max(0, Math.min(1, yPct / 100));
    for (const tc of targets) {
      tc.posX = Number(x.toFixed(4));
      tc.posY = Number(y.toFixed(4));
    }
    if ($('subPosX')) $('subPosX').value = String(Math.round(xPct));
    if ($('subPosY')) $('subPosY').value = String(Math.round(yPct));
    if ($('subPosValue')) $('subPosValue').textContent = `X ${Math.round(xPct)}% • Y ${Math.round(yPct)}%`;
    engine.renderCurrentFrame();
    return targets.length;
  };
  $('subPosX')?.addEventListener('input', (e) => {
    applySubPosition(Number(e.target.value), Number($('subPosY')?.value ?? 90));
  });
  $('subPosY')?.addEventListener('input', (e) => {
    applySubPosition(Number($('subPosX')?.value ?? 50), Number(e.target.value));
  });
  for (const id of ['subPosX', 'subPosY']) {
    $(id)?.addEventListener('change', () => { subPosUndo = false; store.emit('subtitles'); });
  }
  let subScaleUndo = false;
  $('subFontScale')?.addEventListener('input', (e) => {
    const pct = Math.max(50, Math.min(200, Number(e.target.value) || 100));
    const scale = Number((pct / 100).toFixed(2));
    if ($('subScaleValue')) $('subScaleValue').textContent = `${pct}%`;
    const targets = getSubtitleTargets();
    if (targets.length === 0) return;
    if (!subScaleUndo) { store.pushUndo(); subScaleUndo = true; }
    for (const tc of targets) tc.fontScale = scale;
    engine.renderCurrentFrame();
  });
  $('subFontScale')?.addEventListener('change', () => {
    subScaleUndo = false;
    store.emit('subtitles');
  });
  const setSubAnchorPreset = (position) => {
    const n = applyStyleToAllSubtitles({ position });
    if (n > 0) {
      syncSubtitlePosSliders();
      showToast(`Đã chuyển vị trí ${n} dòng sub!`, 'success');
    }
  };
  $('btnSubPosTop')?.addEventListener('click', () => setSubAnchorPreset('top'));
  $('btnSubPosCenter')?.addEventListener('click', () => setSubAnchorPreset('center'));
  $('btnSubPosBottom')?.addEventListener('click', () => setSubAnchorPreset('bottom'));
  $('btnSubPosReset')?.addEventListener('click', () => {
    const targets = getSubtitleTargets();
    if (targets.length === 0) return showToast('Chưa có phụ đề nào.', 'error');
    store.pushUndo();
    for (const tc of targets) { tc.position = 'bottom'; tc.posX = null; tc.posY = null; tc.fontScale = 1; }
    store.emit('subtitles');
    syncSubtitlePosSliders();
    showToast('Đã đưa phụ đề về vị trí & cỡ mặc định!', 'success');
  });

  $('btnRestoreSubCache')?.addEventListener('click', () => {
    const cached = loadSavedSubtitleCache();
    if (!cached) return showToast('Chưa có bản lưu phụ đề nào trong máy.', 'error');
    store.pushUndo();
    store.project.textClips = store.project.textClips.filter((t) => !t.isSubtitle);
    restoreSubtitleCache(cached);
    store.emit('subtitles');
    showToast(`Đã khôi phục ${cached.length} dòng phụ đề đã lưu (không cần chạy lại sub)!`, 'success');
  });

  document.querySelectorAll('[data-subpos]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const n = applyStyleToAllSubtitles({ position: btn.dataset.subpos });
      if (n > 0) showToast(`Đã chuyển vị trí ${n} dòng sub!`);
    });
  });

  document.querySelectorAll('[data-subshift]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const delta = Number(btn.dataset.subshift) || 0;
      const n = shiftAllSubtitles(delta);
      if (n > 0) {
        const dir = delta < 0 ? `sớm hơn ${Math.abs(delta)}s` : `trễ hơn ${delta}s`;
        showToast(`Đã dịch ${n} dòng phụ đề ${dir}!`, 'success');
      } else {
        showToast('Chưa có phụ đề nào để đồng bộ.', 'error');
      }
    });
  });

  $('btnImportSrt').addEventListener('click', () => $('srtFileInput').click());
  $('srtFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const text = await file.text();
    const items = parseSrt(text);
    if (items.length === 0) {
      showToast('File .SRT không hợp lệ hoặc trống.', 'error');
      return;
    }
    applySubtitleItems(items, { style: $('subDefaultStyle').value, position: 'bottom', replaceExisting: true });
    showToast(`Đã nhập ${items.length} dòng phụ đề từ ${file.name}!`, 'success');
  });

  $('btnExportSrt').addEventListener('click', () => {
    const srt = exportSubtitlesToSrt();
    if (!srt) return showToast('Chưa có phụ đề nào để xuất .SRT.', 'error');
    const blob = new Blob([srt], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(store.project.title || 'promptcut').replace(/\s+/g, '_')}.srt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast('Đã tải file phụ đề .SRT!', 'success');
  });

  $('btnExportAss')?.addEventListener('click', async () => {
    try {
      const spec = ASPECT_RATIOS[store.project.aspectRatio] || ASPECT_RATIOS['9:16'];
      const ass = await exportSubtitlesToAss(spec.width, spec.height);
      if (!ass) return showToast('Chưa có phụ đề nào để xuất .ASS.', 'error');
      const blob = new Blob([ass], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(store.project.title || 'promptcut').replace(/\s+/g, '_')}_karaoke.ass`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast('Đã tải file phụ đề Karaoke .ASS!', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnTogglePasteSub').addEventListener('click', () => {
    $('subPasteBox').classList.toggle('hidden');
  });

  $('btnApplyPasteSub').addEventListener('click', () => {
    const count = distributeLinesAsSubtitles($('subPasteInput').value, {
      style: $('subDefaultStyle').value,
      position: 'bottom'
    });
    if (count > 0) {
      $('subPasteBox').classList.add('hidden');
      showToast(`Đã chia đều ${count} dòng phụ đề lên Timeline!`, 'success');
    } else {
      showToast('Hãy dán ít nhất 1 dòng lời thoại.', 'error');
    }
  });

  $('btnAddSubLine').addEventListener('click', () => {
    store.pushUndo();
    const style = $('subDefaultStyle').value;
    const tc = createTextClip({
      text: 'Nhập phụ đề tại đây...',
      start: store.currentTime,
      duration: 2.2,
      position: 'bottom',
      style,
      isSubtitle: true
    });
    store.project.textClips.push(tc);
    store.selected = { track: 'text', id: tc.id };
    store.emit('subtitles');
  });
}

function getTargetVideoClip() {
  if (store.selected?.track === 'video') {
    return store.project.videoClips.find((c) => c.id === store.selected.id) || null;
  }
  return store.project.videoClips[0] || null;
}

function highlightActivePresets() {
  const clip = getTargetVideoClip();
  document.querySelectorAll('[data-fx]').forEach((el) => el.classList.toggle('active', Boolean(clip && clip.effect === el.dataset.fx)));
  document.querySelectorAll('[data-filter]').forEach((el) => el.classList.toggle('active', Boolean(clip && clip.filter === el.dataset.filter)));
  document.querySelectorAll('[data-trans]').forEach((el) => el.classList.toggle('active', Boolean(clip && clip.transitionIn?.type === el.dataset.trans)));
}

// ---------------- RIGHT INSPECTOR ----------------
function renderInspector() {
  const sel = store.selected;
  const clip = store.getSelectedClip();

  $('inspectorEmpty').classList.toggle('hidden', Boolean(clip));
  $('inspectorVideo').classList.toggle('hidden', !(clip && sel.track === 'video'));
  $('inspectorText').classList.toggle('hidden', !(clip && sel.track === 'text'));
  $('inspectorAudio').classList.toggle('hidden', !(clip && sel.track === 'audio'));

  if (!clip) {
    $('inspectorClipTag').textContent = 'Chưa chọn';
    return;
  }

  if (sel.track === 'video') {
    const idx = store.project.videoClips.indexOf(clip);
    $('inspectorClipTag').textContent = `Video #${idx + 1}`;
    $('insFitMode').value = clip.fitMode || 'cover';
    $('insScale').value = clip.scale;
    $('valScale').textContent = `${Math.round(clip.scale * 100)}%`;
    $('insPosX').value = clip.x;
    $('valPosX').textContent = `${clip.x}px`;
    $('insPosY').value = clip.y;
    $('valPosY').textContent = `${clip.y}px`;
    $('insRotation').value = clip.rotation;
    $('valRot').textContent = `${clip.rotation}°`;
    $('insTrimStart').value = clip.trimStart.toFixed(2);
    $('insTrimEnd').value = clip.trimEnd.toFixed(2);
    $('valTrimRange').textContent = `${clip.trimStart.toFixed(1)}s - ${clip.trimEnd.toFixed(1)}s`;

    $('insSpeed').value = clip.speed;
    $('valSpeed').textContent = `${clip.speed.toFixed(2)}x`;
    $('insEffect').value = clip.effect;
    $('insFxIntensity').value = clip.effectIntensity;
    $('valFxIntensity').textContent = `${Math.round(clip.effectIntensity * 100)}%`;
    $('insTransition').value = clip.transitionIn?.type || 'none';
    $('insTransDur').value = clip.transitionIn?.duration || 0.6;
    $('valTransDur').textContent = `${(clip.transitionIn?.duration || 0.6).toFixed(1)}s`;

    $('insFilter').value = clip.filter;
    $('insBrightness').value = clip.brightness;
    $('valBright').textContent = `${Math.round(clip.brightness * 100)}%`;
    $('insContrast').value = clip.contrast;
    $('valContrast').textContent = `${Math.round(clip.contrast * 100)}%`;
    $('insSaturation').value = clip.saturation;
    $('valSat').textContent = `${Math.round(clip.saturation * 100)}%`;
    $('insVolume').value = clip.volume;
    $('valVolume').textContent = `${Math.round(clip.volume * 100)}%`;
    $('insMuted').checked = Boolean(clip.muted);
  } else if (sel.track === 'text') {
    $('inspectorClipTag').textContent = 'Chữ (T1)';
    $('insTextContent').value = clip.text;
    $('insTextStyle').value = clip.style === 'subtitle' ? 'capcut_box' : clip.style;
    $('insTextPos').value = clip.position;
    const anchor = getClipFreeAnchor(clip) || { x: 0.5, y: 0.5 };
    const anchorXPct = Math.round(anchor.x * 100);
    const anchorYPct = Math.round(anchor.y * 100);
    if ($('insTextX')) $('insTextX').value = String(anchorXPct);
    if ($('insTextY')) $('insTextY').value = String(anchorYPct);
    if ($('valInsTextX')) $('valInsTextX').textContent = `${anchorXPct}%`;
    if ($('valInsTextY')) $('valInsTextY').textContent = `${anchorYPct}%`;
    const scalePct = Math.round((Number(clip.fontScale) || 1) * 100);
    if ($('insTextScale')) $('insTextScale').value = String(Math.max(50, Math.min(200, scalePct)));
    if ($('valInsTextScale')) $('valInsTextScale').textContent = `${Math.max(50, Math.min(200, scalePct))}%`;
    $('insTextAnim').value = clip.animation;
    $('insTextColor').value = clip.color || '#ffffff';
    $('insTextStart').value = clip.start.toFixed(2);
    $('insTextDur').value = clip.duration.toFixed(2);
  } else if (sel.track === 'audio') {
    $('inspectorClipTag').textContent = 'Nhạc (A1)';
    $('insAudioVolume').value = clip.volume;
    $('valAudioVol').textContent = `${Math.round(clip.volume * 100)}%`;
    $('insAudioStart').value = clip.start.toFixed(2);
    $('insAudioDur').value = clip.duration.toFixed(2);
  }
}

function bindVideoInspector() {
  const update = (mutator, withUndo = false) => {
    if (store.selected?.track !== 'video') return;
    const clip = store.getSelectedClip();
    if (!clip) return;
    if (withUndo) store.pushUndo();
    mutator(clip);
    store.emit('inspector');
  };

  $('insFitMode').addEventListener('change', (e) => update((c) => { c.fitMode = e.target.value; }, true));
  $('insScale').addEventListener('input', (e) => update((c) => { c.scale = Number(e.target.value); }));
  $('insPosX').addEventListener('input', (e) => update((c) => { c.x = Number(e.target.value); }));
  $('insPosY').addEventListener('input', (e) => update((c) => { c.y = Number(e.target.value); }));
  $('insRotation').addEventListener('input', (e) => update((c) => { c.rotation = Number(e.target.value); }));
  $('btnFlipH').addEventListener('click', () => update((c) => { c.flipH = !c.flipH; }, true));
  $('btnFlipV').addEventListener('click', () => update((c) => { c.flipV = !c.flipV; }, true));
  $('btnResetTransform').addEventListener('click', () => update((c) => { c.scale = 1; c.x = 0; c.y = 0; c.rotation = 0; c.flipH = false; c.flipV = false; }, true));

  $('insTrimStart').addEventListener('change', (e) => update((c) => {
    const v = Math.max(0, Number(e.target.value) || 0);
    c.trimStart = Math.min(v, c.trimEnd - 0.2);
  }, true));
  $('insTrimEnd').addEventListener('change', (e) => update((c) => {
    const media = store.getMediaById(c.mediaId);
    const maxD = media?.duration || c.trimEnd;
    const v = Math.min(maxD, Number(e.target.value) || maxD);
    c.trimEnd = Math.max(c.trimStart + 0.2, v);
  }, true));

  $('insSpeed').addEventListener('input', (e) => update((c) => { c.speed = Number(e.target.value); }));
  document.querySelectorAll('.mini-pill[data-speed]').forEach((btn) => {
    btn.addEventListener('click', () => update((c) => { c.speed = Number(btn.dataset.speed); }, true));
  });

  $('insEffect').addEventListener('change', (e) => update((c) => { c.effect = e.target.value; }, true));
  $('insFxIntensity').addEventListener('input', (e) => update((c) => { c.effectIntensity = Number(e.target.value); }));
  $('insTransition').addEventListener('change', (e) => update((c) => { c.transitionIn.type = e.target.value; }, true));
  $('insTransDur').addEventListener('input', (e) => update((c) => { c.transitionIn.duration = Number(e.target.value); }));

  $('insFilter').addEventListener('change', (e) => update((c) => { c.filter = e.target.value; }, true));
  $('insBrightness').addEventListener('input', (e) => update((c) => { c.brightness = Number(e.target.value); }));
  $('insContrast').addEventListener('input', (e) => update((c) => { c.contrast = Number(e.target.value); }));
  $('insSaturation').addEventListener('input', (e) => update((c) => { c.saturation = Number(e.target.value); }));
  $('insVolume').addEventListener('input', (e) => update((c) => { c.volume = Number(e.target.value); }));
  $('insMuted').addEventListener('change', (e) => update((c) => { c.muted = e.target.checked; }, true));

  // Text inspector
  const updateText = (mut) => {
    if (store.selected?.track !== 'text') return;
    const tc = store.getSelectedClip();
    if (!tc) return;
    mut(tc);
    store.emit('inspector');
  };
  $('insTextContent').addEventListener('input', (e) => updateText((t) => { t.text = e.target.value; }));
  $('insTextStyle')?.addEventListener('change', (e) => updateText((t) => { t.style = e.target.value; }));
  $('insTextPos').addEventListener('change', (e) => updateText((t) => { t.position = e.target.value; t.posX = null; t.posY = null; }));
  let insPosUndo = false;
  const applyInsTextFreePos = (xPct, yPct, withUndo) => {
    if (store.selected?.track !== 'text') return;
    const tc = store.getSelectedClip();
    if (!tc) return;
    if (withUndo && !insPosUndo) { store.pushUndo(); insPosUndo = true; }
    tc.posX = Math.max(0, Math.min(1, xPct / 100));
    tc.posY = Math.max(0, Math.min(1, yPct / 100));
    if ($('valInsTextX')) $('valInsTextX').textContent = `${Math.round(xPct)}%`;
    if ($('valInsTextY')) $('valInsTextY').textContent = `${Math.round(yPct)}%`;
    engine.renderCurrentFrame();
  };
  $('insTextX')?.addEventListener('input', (e) => {
    const yPct = Number($('insTextY')?.value ?? 50);
    applyInsTextFreePos(Number(e.target.value), yPct, true);
    syncSubtitlePosSliders();
  });
  $('insTextY')?.addEventListener('input', (e) => {
    const xPct = Number($('insTextX')?.value ?? 50);
    applyInsTextFreePos(xPct, Number(e.target.value), true);
    syncSubtitlePosSliders();
  });
  for (const id of ['insTextX', 'insTextY']) {
    $(id)?.addEventListener('change', () => { insPosUndo = false; store.emit('subtitles'); });
  }
  $('insTextScale')?.addEventListener('input', (e) => {
    const pct = Math.max(50, Math.min(200, Number(e.target.value) || 100));
    if ($('valInsTextScale')) $('valInsTextScale').textContent = `${pct}%`;
    updateText((t) => { t.fontScale = Number((pct / 100).toFixed(2)); });
    syncSubtitlePosSliders();
  });
  $('insTextAnim').addEventListener('change', (e) => updateText((t) => { t.animation = e.target.value; }));
  $('insTextColor').addEventListener('input', (e) => updateText((t) => { t.color = e.target.value; }));
  $('insTextStart').addEventListener('change', (e) => updateText((t) => { t.start = Math.max(0, Number(e.target.value) || 0); }));
  $('insTextDur').addEventListener('change', (e) => updateText((t) => { t.duration = Math.max(0.2, Number(e.target.value) || 1); }));

  // Audio inspector
  const updateAudio = (mut) => {
    if (store.selected?.track !== 'audio') return;
    const ac = store.getSelectedClip();
    if (!ac) return;
    mut(ac);
    store.emit('inspector');
  };
  $('insAudioVolume').addEventListener('input', (e) => updateAudio((a) => { a.volume = Number(e.target.value); }));
  $('insAudioStart').addEventListener('change', (e) => updateAudio((a) => { a.start = Math.max(0, Number(e.target.value) || 0); }));
  $('insAudioDur').addEventListener('change', (e) => updateAudio((a) => { a.duration = Math.max(0.5, Number(e.target.value) || 1); }));
}

// ---------------- NAVIGATION, HEADER & TIMELINE TOOLBAR ----------------
document.querySelectorAll('.nav-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.nav-tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.id === `pane-${tab.dataset.tab}`));
  });
});

document.querySelectorAll('.ins-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.ins-tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.ins-pane').forEach((p) => p.classList.toggle('active', p.id === `ins-${tab.dataset.ins}`));
  });
});

document.querySelectorAll('.ratio-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    store.pushUndo();
    store.project.aspectRatio = btn.dataset.ratio;
    store.emit('ratio');
  });
});

$('globalFitSelect').addEventListener('change', (e) => {
  store.pushUndo();
  store.project.globalFitMode = e.target.value;
  for (const c of store.project.videoClips) c.fitMode = e.target.value;
  store.emit('fit');
});

$('projectTitle').addEventListener('input', (e) => {
  store.project.title = e.target.value;
});

$('btnUndo').addEventListener('click', () => {
  if (store.undo()) showToast('Đã hoàn tác');
});
$('btnRedo').addEventListener('click', () => {
  if (store.redo()) showToast('Đã làm lại');
});

// Transport controls
$('btnPlayPause').addEventListener('click', () => engine.togglePlay());
$('btnJumpStart').addEventListener('click', () => engine.seek(0));
$('btnStepBack').addEventListener('click', () => engine.seek(store.currentTime - 1 / 30));
$('btnStepFwd').addEventListener('click', () => engine.seek(store.currentTime + 1 / 30));
$('btnMuteMaster').addEventListener('click', () => {
  store.masterMuted = !store.masterMuted;
  $('btnMuteMaster').style.color = store.masterMuted ? 'var(--danger)' : '';
  engine.syncElementsAtTime(store.currentTime, store.isPlaying);
  showToast(store.masterMuted ? 'Đã tắt tiếng Preview' : 'Đã bật tiếng Preview');
});

// Timeline actions
function doSplit() {
  if (splitVideoAtTime(store.currentTime)) {
    store.emit('timeline');
    showToast('Đã tách clip tại kim thời gian', 'success');
  } else {
    showToast('Đặt kim thời gian vào giữa 1 clip video để tách.', 'error');
  }
}

function doDuplicate() {
  if (!store.selected) return;
  if (store.selected.track === 'video') {
    const idx = store.project.videoClips.findIndex((c) => c.id === store.selected.id);
    if (idx === -1) return;
    store.pushUndo();
    const copy = structuredClone(store.project.videoClips[idx]);
    copy.id = nextId('vclip');
    store.project.videoClips.splice(idx + 1, 0, copy);
    store.selected = { track: 'video', id: copy.id };
    store.emit('timeline');
    showToast('Đã nhân đôi clip');
  }
}

function doDeleteSelected() {
  if (!store.selected) return;
  store.pushUndo();
  if (store.selected.track === 'video') {
    store.project.videoClips = store.project.videoClips.filter((c) => c.id !== store.selected.id);
  } else if (store.selected.track === 'text') {
    store.project.textClips = store.project.textClips.filter((c) => c.id !== store.selected.id);
  } else if (store.selected.track === 'audio') {
    store.project.audioClips = store.project.audioClips.filter((c) => c.id !== store.selected.id);
  }
  store.ensureValidSelection();
  store.emit('timeline');
  showToast('Đã xóa clip');
}

function moveSelectedVideo(dir) {
  if (store.selected?.track !== 'video') return;
  const idx = store.project.videoClips.findIndex((c) => c.id === store.selected.id);
  const target = idx + dir;
  if (idx === -1 || target < 0 || target >= store.project.videoClips.length) return;
  store.pushUndo();
  const [moved] = store.project.videoClips.splice(idx, 1);
  store.project.videoClips.splice(target, 0, moved);
  store.emit('timeline');
}

function doTrimLeft() {
  if (trimVideoLeftAtTime(store.currentTime)) {
    showToast('Đã cắt bỏ phần bên trái kim thời gian!', 'success');
  } else {
    showToast('Đặt kim thời gian vào giữa clip video để cắt trái (Q).', 'error');
  }
}

function doTrimRight() {
  if (trimVideoRightAtTime(store.currentTime)) {
    showToast('Đã cắt bỏ phần bên phải kim thời gian!', 'success');
  } else {
    showToast('Đặt kim thời gian vào giữa clip video để cắt phải (W).', 'error');
  }
}

$('btnSplit').addEventListener('click', doSplit);
$('btnTrimLeft')?.addEventListener('click', doTrimLeft);
$('btnTrimRight')?.addEventListener('click', doTrimRight);
$('btnDuplicate').addEventListener('click', doDuplicate);
$('btnDeleteClip').addEventListener('click', doDeleteSelected);
$('btnMoveLeft').addEventListener('click', () => moveSelectedVideo(-1));
$('btnMoveRight').addEventListener('click', () => moveSelectedVideo(1));
$('btnZoomFit')?.addEventListener('click', () => timeline.fitToView());
$('timelineZoom').addEventListener('input', (e) => {
  store.pxPerSec = Number(e.target.value);
  timeline.render();
});

// ---------------- EXPORT MODAL & PART SELECTOR ----------------
function formatMmSs(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

let customExportPartCount = null;

function buildAutoPartsList(totalDur, partSec, exactCount = null) {
  if (exactCount && exactCount >= 1 && totalDur > 0.2) {
    const n = Math.max(1, Math.min(200, Math.floor(exactCount)));
    const step = totalDur / n;
    const parts = [];
    for (let i = 0; i < n; i++) {
      const start = i * step;
      const end = i === n - 1 ? totalDur : (i + 1) * step;
      if (end - start < 0.15) continue;
      parts.push({ index: parts.length + 1, start, end, label: `Part ${parts.length + 1}` });
    }
    return parts;
  }
  const step = Math.max(1, Number(partSec) || 60);
  const parts = [];
  let idx = 1;
  for (let start = 0; start < totalDur - 0.1; start += step) {
    const end = Math.min(totalDur, start + step);
    if (end - start < 0.25 && parts.length > 0) {
      parts[parts.length - 1].end = end;
      break;
    }
    parts.push({ index: idx, start, end, label: `Part ${idx}` });
    idx += 1;
  }
  return parts;
}

function updateExportStartButtonLabel() {
  const btn = $('btnStartExport');
  if (!btn || btn.disabled) return;
  const scope = $('exportScope')?.value || 'parts';
  let count = 1;
  if (scope === 'multiparts') {
    count = $('exportMultiPartList')?.querySelectorAll('input[type="checkbox"]:checked').length || 0;
  } else if (scope === 'parts') {
    count = $('exportPartList')?.querySelectorAll('input[type="checkbox"]:checked').length || 0;
  } else if (scope === 'clips') {
    count = $('exportClipList')?.querySelectorAll('input[type="checkbox"]:checked').length || 0;
  }
  btn.textContent = count > 0 ? `Bắt đầu xuất (${count} video)` : 'Bắt đầu xuất';
}

function renderExportPartsUI(options = {}) {
  const { selectAllParts = false } = options;
  const dur = store.getTotalDuration();
  const scope = $('exportScope')?.value || 'parts';
  const defaultSpd = Math.max(0.25, Math.min(4, Number($('exportGlobalSpeed')?.value) || 1));
  $('exportMultiPartsPanel')?.classList.toggle('hidden', scope !== 'multiparts');
  $('exportPartsPanel')?.classList.toggle('hidden', scope !== 'parts');
  $('exportClipsPanel')?.classList.toggle('hidden', scope !== 'clips');
  $('exportRangePanel')?.classList.toggle('hidden', scope !== 'range');

  // Render user-entered Multi-Part AI boxes (works whether cut onto timeline, uncut, or sliced from original source!)
  const mpListEl = $('exportMultiPartList');
  if (mpListEl) {
    const validRows = multiPartRows
      .map((r, idx) => resolveMultiPartRowForExport(r, idx, dur, defaultSpd))
      .filter(Boolean);
    if (validRows.length === 0) {
      mpListEl.innerHTML = '<div class="sub-empty" style="grid-column:1/-1">Chưa có ô Part AI hợp lệ (hãy kiểm tra mốc Từ → Đến trong tab AI Edit).</div>';
    } else {
      mpListEl.innerHTML = validRows.map((p) => `
        <label class="part-check-card checked">
          <input type="checkbox" value="${p.idx}" data-part-num="${p.partNum}" data-row-id="${escapeHtml(p.rowId)}" data-export-source="${p.exportSource}" data-start="${p.start.toFixed(3)}" data-end="${p.end.toFixed(3)}" data-raw-start="${p.rawStart.toFixed(3)}" data-raw-end="${p.rawEnd.toFixed(3)}" checked>
          <span class="part-check-meta">
            <strong>Part ${p.partNum}${p.priority ? ' ⭐' : ''}${p.segments?.length > 1 ? ` (${p.segments.length} đoạn)` : ''}</strong>
            <span>${formatMmSs(p.rawStart)}→${formatMmSs(p.rawEnd)} (${Math.max(1, Math.round(p.fromCut ? (p.end - p.start) : (p.totalRawDur || (p.end - p.start)) / p.speed))}s)</span>
            ${p.titleTop ? `<span class="part-title-bottom">Tiêu đề trên: ${escapeHtml(p.titleTop)}</span>` : ''}
            ${p.titleBottom ? `<span class="part-title-bottom">Tiêu đề dưới: ${escapeHtml(p.titleBottom)}</span>` : ''}
            ${p.fromCut ? `<span class="part-title-bottom">✓ Khớp đúng đoạn Part đã cắt trên Timeline</span>` : ''}
            ${p.fromSourceMedia ? `<span class="part-title-bottom">✓ Sẽ tự cắt &amp; xuất trực tiếp từ video gốc</span>` : ''}
          </span>
          <span class="part-speed-wrap" title="Tốc độ riêng cho Part ${p.partNum}">
            <input type="number" class="part-speed-input" min="0.25" max="4" step="0.05" value="${p.speed}">x
          </span>
        </label>
      `).join('');
    }
    if ($('exportMultiPartLabel')) {
      $('exportMultiPartLabel').textContent = `Đã nhận ${validRows.length} ô Part AI — tích chọn bao nhiêu video tùy thích:`;
    }
  }

  // Auto-split parts list with per-part custom speed input & exact video count support!
  const partSec = Math.max(1, Number($('exportPartSec')?.value) || 60);
  document.querySelectorAll('.part-pill').forEach((p) => {
    p.classList.toggle('active', !customExportPartCount && Number(p.dataset.partsec) === partSec);
  });
  const parts = buildAutoPartsList(dur, partSec, customExportPartCount);
  const partListEl = $('exportPartList');
  if (partListEl) {
    const prevChecked = new Set(
      [...partListEl.querySelectorAll('input[type="checkbox"]:checked')].map((el) => Number(el.value))
    );
    const prevSpeeds = new Map(
      [...partListEl.querySelectorAll('.part-check-card')].map((card) => {
        const cb = card.querySelector('input[type="checkbox"]');
        const sp = card.querySelector('.part-speed-input');
        return [Number(cb?.value), Number(sp?.value) || defaultSpd];
      })
    );
    const defaultToAll = selectAllParts || prevChecked.size === 0;
    partListEl.innerHTML = parts.map((p) => {
      const checked = selectAllParts ? true : (defaultToAll ? true : prevChecked.has(p.index));
      const spdVal = prevSpeeds.has(p.index) ? prevSpeeds.get(p.index) : defaultSpd;
      return `
        <label class="part-check-card${checked ? ' checked' : ''}">
          <input type="checkbox" value="${p.index}" data-start="${p.start.toFixed(3)}" data-end="${p.end.toFixed(3)}" ${checked ? 'checked' : ''}>
          <span class="part-check-meta">
            <strong>Part ${p.index}</strong>
            <span>${formatMmSs(p.start)}→${formatMmSs(p.end)} (${Math.max(1, Math.round(p.end - p.start))}s)</span>
          </span>
          <span class="part-speed-wrap" title="Nhập tốc độ riêng cho Part ${p.index}">
            <input type="number" class="part-speed-input" min="0.25" max="4" step="0.05" value="${spdVal}">x
          </span>
        </label>
      `;
    }).join('');
    if ($('exportPartCountLabel')) {
      $('exportPartCountLabel').textContent = `Tổng ${parts.length} video — tích chọn bao nhiêu video tùy thích:`;
    }
  }

  // Timeline clips list with per-clip custom speed input & actual Part/Clip names!
  const clipListEl = $('exportClipList');
  if (clipListEl) {
    const computed = store.getComputedVideoClips();
    clipListEl.innerHTML = computed.map((item, idx) => {
      const partNum = item.clip.partMeta?.partIdx || (idx + 1);
      const shortName = String(item.clip.name || `Clip #${idx + 1}`).slice(0, 38);
      const hasOwnSpeed = Math.abs((item.clip.speed || 1) - 1) > 0.01;
      const spdVal = hasOwnSpeed ? 1 : defaultSpd;
      return `
        <label class="part-check-card checked">
          <input type="checkbox" value="${idx + 1}" data-part-num="${partNum}" data-start="${item.start.toFixed(3)}" data-end="${item.end.toFixed(3)}" checked>
          <span class="part-check-meta">
            <strong>${escapeHtml(shortName)}</strong>
            <span>${formatMmSs(item.start)}→${formatMmSs(item.end)} (${Math.max(1, Math.round(item.end - item.start))}s)</span>
          </span>
          <span class="part-speed-wrap" title="Nhập tốc độ xuất thêm cho Clip #${idx + 1}">
            <input type="number" class="part-speed-input" min="0.25" max="4" step="0.05" value="${spdVal}">x
          </span>
        </label>
      `;
    }).join('');
    if ($('exportClipCountLabel')) {
      $('exportClipCountLabel').textContent = `Tổng ${computed.length} Clip trên Timeline — tích chọn Clip muốn xuất:`;
    }
  }

  updateExportStartButtonLabel();
}

// Prevent clicking speed input from toggling checkbox + live selected count on Start button
['exportMultiPartList', 'exportPartList', 'exportClipList'].forEach((listId) => {
  $(listId)?.addEventListener('click', (e) => {
    if (e.target.classList.contains('part-speed-input')) {
      e.preventDefault();
      e.stopPropagation();
    }
  });
  $(listId)?.addEventListener('change', (e) => {
    if (e.target.type === 'checkbox') {
      e.target.closest('.part-check-card')?.classList.toggle('checked', e.target.checked);
      updateExportStartButtonLabel();
    }
  });
});

// Sync global speed input & quick speed pills to all Part/Clip speed inputs
const applyGlobalExportSpeed = (val) => {
  const spd = Math.max(0.25, Math.min(4, Number(val) || 1));
  if ($('exportGlobalSpeed') && document.activeElement !== $('exportGlobalSpeed')) {
    $('exportGlobalSpeed').value = String(spd);
  }
  document.querySelectorAll('.spd-pill').forEach((b) => {
    b.classList.toggle('active', Math.abs(Number(b.dataset.expspeed) - spd) < 0.005);
  });
  document.querySelectorAll('#exportMultiPartList .part-speed-input, #exportPartList .part-speed-input, #exportClipList .part-speed-input').forEach((inp) => {
    inp.value = String(spd);
  });
};

$('exportGlobalSpeed')?.addEventListener('input', (e) => applyGlobalExportSpeed(e.target.value));
document.querySelectorAll('.spd-pill').forEach((btn) => {
  btn.addEventListener('click', () => applyGlobalExportSpeed(btn.dataset.expspeed));
});

$('exportScope')?.addEventListener('change', () => renderExportPartsUI());
$('exportPartSec')?.addEventListener('change', () => {
  customExportPartCount = null;
  if ($('exportPartTargetCount')) $('exportPartTargetCount').value = '';
  renderExportPartsUI();
});
$('exportPartSec')?.addEventListener('input', () => {
  customExportPartCount = null;
  if ($('exportPartTargetCount')) $('exportPartTargetCount').value = '';
  renderExportPartsUI();
});

const applyTargetPartCount = () => {
  const dur = store.getTotalDuration();
  const n = Math.floor(Number($('exportPartTargetCount')?.value) || 0);
  if (n < 1 || dur <= 0.2) {
    return showToast('Hãy nhập số lượng video muốn xuất (từ 1 trở lên).', 'error');
  }
  const safeN = Math.min(200, n);
  customExportPartCount = safeN;
  if ($('exportPartSec')) {
    $('exportPartSec').value = String(Math.max(1, Math.round(dur / safeN)));
  }
  renderExportPartsUI({ selectAllParts: true });
};

$('btnApplyPartCount')?.addEventListener('click', applyTargetPartCount);
$('exportPartTargetCount')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    applyTargetPartCount();
  }
});

document.querySelectorAll('.part-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    customExportPartCount = null;
    if ($('exportPartTargetCount')) $('exportPartTargetCount').value = '';
    if ($('exportPartSec')) $('exportPartSec').value = btn.dataset.partsec;
    renderExportPartsUI();
  });
});

const setListSelection = (listId, predicate) => {
  $(listId)?.querySelectorAll('input[type="checkbox"]').forEach((cb, i) => {
    const checked = predicate(cb, i);
    cb.checked = checked;
    cb.closest('.part-check-card')?.classList.toggle('checked', checked);
  });
  updateExportStartButtonLabel();
};

$('btnSelectAllMultiParts')?.addEventListener('click', () => setListSelection('exportMultiPartList', () => true));
$('btnClearMultiParts')?.addEventListener('click', () => setListSelection('exportMultiPartList', () => false));
$('btnSelectAllParts')?.addEventListener('click', () => setListSelection('exportPartList', () => true));
$('btnSelectFirstPart')?.addEventListener('click', () => setListSelection('exportPartList', (_, i) => i === 0));
$('btnClearParts')?.addEventListener('click', () => setListSelection('exportPartList', () => false));
$('btnSelectAllClips')?.addEventListener('click', () => setListSelection('exportClipList', () => true));
$('btnSelectFirstClip')?.addEventListener('click', () => setListSelection('exportClipList', (_, i) => i === 0));

function updateExportSummary(caps) {
  const dur = store.getTotalDuration();
  const mode = $('exportMode')?.value || 'webcodecs';
  const fmt = detectBestExportFormat();
  let engineLabel = fmt.label;
  if (mode === 'webcodecs') {
    engineLabel = '⚡ WebCodecs GPU trình duyệt (Chạy trực tiếp trên máy bạn • Không cần upload)';
  } else if (caps?.nvenc) {
    engineLabel = `🚀 FFmpeg NVIDIA NVENC (${caps.gpuName || 'GPU'}) + ASS Karaoke`;
  } else if (caps?.isRender) {
    engineLabel = '⚠️ FFmpeg CPU trên Render Free (File > 50MB sẽ tự chuyển sang WebCodecs GPU)';
  } else if (caps?.ffmpeg) {
    engineLabel = 'FFmpeg CPU libx264 + ASS Karaoke';
  }

  if ($('exportSummary')) {
    $('exportSummary').innerHTML = `
      <strong>Tỷ lệ khung hình:</strong> ${store.project.aspectRatio} &nbsp;|&nbsp;
      <strong>Tổng thời lượng:</strong> ${formatMmSs(dur)} (${dur.toFixed(1)}s) &nbsp;|&nbsp;
      <strong>Clip:</strong> ${store.project.videoClips.length}<br/>
      <strong>Động cơ xuất:</strong> ${engineLabel}
    `;
  }
}

$('exportMode')?.addEventListener('change', async (e) => {
  const caps = await getSystemCapabilities();
  $('exportGpuWorkersGroup')?.classList.toggle('hidden', e.target.value !== 'gpu_ffmpeg' || !caps.nvenc);
  updateExportSummary(caps);
});

let cachedExportOutputDir = '';

async function loadExportOutputDir(caps = null) {
  const isRender = Boolean(caps?.isRender);
  $('exportOutputDirGroup')?.classList.toggle('hidden', isRender);
  if (isRender) return '';
  try {
    const res = await fetch('/api/export/config', { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok && data.outputDir) {
      cachedExportOutputDir = data.outputDir;
      if ($('exportOutputDirInput')) $('exportOutputDirInput').value = data.outputDir;
      return data.outputDir;
    }
  } catch { /* ignore */ }
  if (caps?.exportOutputDir) {
    cachedExportOutputDir = caps.exportOutputDir;
    if ($('exportOutputDirInput')) $('exportOutputDirInput').value = caps.exportOutputDir;
  }
  return cachedExportOutputDir;
}

async function saveManualExportOutputDir(showSuccess = true) {
  const inp = $('exportOutputDirInput');
  if (!inp) return cachedExportOutputDir;
  const val = inp.value.trim();
  if (!val) {
    inp.value = cachedExportOutputDir;
    return cachedExportOutputDir;
  }
  if (val === cachedExportOutputDir) return cachedExportOutputDir;
  try {
    const res = await fetch('/api/export/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outputDir: val })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Không thể lưu thư mục này.');
    }
    cachedExportOutputDir = data.outputDir;
    inp.value = data.outputDir;
    if (showSuccess) showToast(`Đã lưu thư mục mặc định: ${data.outputDir}`, 'success');
    return data.outputDir;
  } catch (err) {
    showToast(err.message, 'error');
    inp.value = cachedExportOutputDir;
    return cachedExportOutputDir;
  }
}

$('btnChangeExportDir')?.addEventListener('click', async () => {
  const btn = $('btnChangeExportDir');
  const prevText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Đang chọn...';
  try {
    const res = await fetch('/api/export/pick-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialDir: $('exportOutputDirInput')?.value?.trim() || cachedExportOutputDir })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Không thể mở hộp thoại chọn thư mục.');
    }
    if (!data.cancelled && data.outputDir) {
      cachedExportOutputDir = data.outputDir;
      if ($('exportOutputDirInput')) $('exportOutputDirInput').value = data.outputDir;
      showToast(`Đã đổi thư mục lưu mặc định: ${data.outputDir}`, 'success');
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = prevText;
  }
});

$('btnOpenExportDir')?.addEventListener('click', async () => {
  try {
    const dir = await saveManualExportOutputDir(false);
    const res = await fetch('/api/export/open-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outputDir: dir })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Không thể mở thư mục lưu.');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
});

$('exportOutputDirInput')?.addEventListener('blur', () => saveManualExportOutputDir(true));
$('exportOutputDirInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    saveManualExportOutputDir(true);
  }
});

async function openExportModal(forcedScope = null) {
  const dur = store.getTotalDuration();
  if (dur <= 0.05 && !getPrimarySourceVideoMedia()) {
    return showToast('Chưa có video nào trên Timeline để xuất.', 'error');
  }
  const caps = await getSystemCapabilities();
  await loadExportOutputDir(caps);

  if ($('exportMode')) {
    // On Render or any server without NVIDIA NVENC, default to browser GPU WebCodecs (zero upload, never hangs at 1%!)
    if (caps.isRender || !caps.nvenc) {
      $('exportMode').value = 'webcodecs';
      $('exportGpuWorkersGroup')?.classList.add('hidden');
    } else {
      $('exportGpuWorkersGroup')?.classList.toggle('hidden', $('exportMode').value !== 'gpu_ffmpeg');
    }
  }
  updateExportSummary(caps);

  customExportPartCount = null;
  if ($('exportPartTargetCount')) $('exportPartTargetCount').value = '';
  if ($('exportRangeStart')) $('exportRangeStart').value = '0';
  if ($('exportRangeEnd')) $('exportRangeEnd').value = String(Math.min(60, Number(dur.toFixed(1))));
  if ($('exportScope')) {
    let defaultScope = dur > 65 ? 'parts' : 'all';
    if (!forcedScope && isCurrentTimelineFromPartCut()) {
      const hasMatchedMultiParts = multiPartRows.some((r, idx) => Boolean(resolveMultiPartRowForExport(r, idx, dur, 1)));
      defaultScope = hasMatchedMultiParts ? 'multiparts' : 'clips';
    }
    $('exportScope').value = forcedScope || defaultScope;
  }
  $('exportProgressBox').classList.add('hidden');
  $('btnStartExport').disabled = false;
  renderExportPartsUI();
  $('modalExport').classList.remove('hidden');
}

$('btnExport').addEventListener('click', () => openExportModal(null));

$('btnStartExport').addEventListener('click', async () => {
  const dur = store.getTotalDuration();
  const quality = $('exportQuality').value;
  const fps = Number($('exportFps').value) || 30;
  const mode = $('exportMode')?.value || 'gpu_ffmpeg';
  const gpuWorkers = Number($('exportGpuWorkers')?.value) || 5;
  const scope = $('exportScope')?.value || 'all';
  const autoPartText = $('exportAutoPartText')?.checked !== false;

  const globalSpeed = Math.max(0.25, Math.min(4, Number($('exportGlobalSpeed')?.value) || 1));
  const selectedOutputDir = $('exportOutputDirGroup')?.classList.contains('hidden')
    ? ''
    : await saveManualExportOutputDir(false);

  // Build list of export tasks based on chosen Part/Clip/Range scope + each Part's custom speed!
  const tasks = [];
  if (scope === 'multiparts') {
    const checked = [...($('exportMultiPartList')?.querySelectorAll('input[type="checkbox"]:checked') || [])];
    if (checked.length === 0) {
      return showToast('Hãy tích chọn ít nhất 1 ô Part AI để xuất!', 'error');
    }
    for (const cb of checked) {
      const idx = Number(cb.value);
      const partNum = Number(cb.dataset.partNum) || idx;
      const exportSource = cb.dataset.exportSource || 'timeline';
      const cardSpd = Number(cb.closest('.part-check-card')?.querySelector('.part-speed-input')?.value) || globalSpeed;
      const srcRow = multiPartRows.find((r) => r.id === cb.dataset.rowId) || multiPartRows[idx - 1];
      const srcMeta = srcRow ? getRowEffectiveMeta(srcRow, idx - 1) : null;
      const bottomTitle = srcMeta?.titleBottom || '';
      const topTitle = srcMeta?.titleTop || '';
      tasks.push({
        start: Number(cb.dataset.start),
        end: Number(cb.dataset.end),
        rawStart: Number(cb.dataset.rawStart),
        rawEnd: Number(cb.dataset.rawEnd),
        segments: srcMeta?.segments || [{ start: Number(cb.dataset.rawStart), end: Number(cb.dataset.rawEnd) }],
        censor: srcMeta?.censor || [],
        visualCensor: srcMeta?.visualCensor || [],
        exportSource,
        speed: Math.max(0.25, Math.min(4, cardSpd)),
        partLabel: `Part${partNum}`,
        overridePartText: autoPartText ? `PART ${partNum}` : '',
        overrideTitleTop: topTitle,
        overrideTitleBottom: bottomTitle
      });
    }
  } else if (scope === 'parts') {
    const checked = [...($('exportPartList')?.querySelectorAll('input[type="checkbox"]:checked') || [])];
    if (checked.length === 0) {
      return showToast('Hãy tích chọn ít nhất 1 Part để xuất!', 'error');
    }
    for (const cb of checked) {
      const idx = Number(cb.value);
      const cardSpd = Number(cb.closest('.part-check-card')?.querySelector('.part-speed-input')?.value) || globalSpeed;
      tasks.push({
        start: Number(cb.dataset.start),
        end: Number(cb.dataset.end),
        exportSource: 'timeline',
        speed: Math.max(0.25, Math.min(4, cardSpd)),
        partLabel: `Part${idx}`,
        overridePartText: autoPartText ? `PART ${idx}` : ''
      });
    }
  } else if (scope === 'clips') {
    const checked = [...($('exportClipList')?.querySelectorAll('input[type="checkbox"]:checked') || [])];
    if (checked.length === 0) {
      return showToast('Hãy tích chọn ít nhất 1 Clip để xuất!', 'error');
    }
    const computed = store.getComputedVideoClips();
    for (const cb of checked) {
      const idx = Number(cb.value);
      const partNum = Number(cb.dataset.partNum) || idx;
      const clipObj = computed[idx - 1]?.clip;
      const cardSpd = Number(cb.closest('.part-check-card')?.querySelector('.part-speed-input')?.value) || globalSpeed;
      tasks.push({
        start: Number(cb.dataset.start),
        end: Number(cb.dataset.end),
        exportSource: 'timeline',
        speed: Math.max(0.25, Math.min(4, cardSpd)),
        partLabel: `Part${partNum}`,
        overridePartText: autoPartText ? `PART ${partNum}` : '',
        overrideTitleTop: clipObj?.partMeta?.titleTop || '',
        overrideTitleBottom: clipObj?.partMeta?.titleBottom || ''
      });
    }
  } else if (scope === 'range') {
    const s = Math.max(0, Number($('exportRangeStart')?.value) || 0);
    const e = Math.min(dur, Number($('exportRangeEnd')?.value) || dur);
    if (e - s < 0.2) {
      return showToast('Khoảng thời gian xuất không hợp lệ (Đến phải lớn hơn Từ).', 'error');
    }
    tasks.push({ start: s, end: e, exportSource: 'timeline', speed: globalSpeed, partLabel: `${Math.round(s)}s-${Math.round(e)}s`, overridePartText: '' });
  } else {
    tasks.push({ start: 0, end: dur, exportSource: 'timeline', speed: globalSpeed, partLabel: '', overridePartText: '' });
  }

  // Ensure unique partLabel filenames when exporting multiple videos
  const labelCounts = new Map();
  for (const tk of tasks) {
    if (!tk.partLabel) continue;
    const seen = labelCounts.get(tk.partLabel) || 0;
    labelCounts.set(tk.partLabel, seen + 1);
    if (seen > 0) tk.partLabel = `${tk.partLabel}_${seen + 1}`;
  }

  $('btnStartExport').disabled = true;
  $('exportProgressBox').classList.remove('hidden');
  $('exportProgressFill').style.width = '0%';
  $('exportProgressPct').textContent = '0%';

  try {
    let lastResult = null;
    for (let i = 0; i < tasks.length; i++) {
      const tk = tasks[i];
      const spdTag = Math.abs(tk.speed - 1) > 0.005 ? ` ${tk.speed}x` : '';
      const prefix = tasks.length > 1 ? `[${tk.partLabel || `Video ${i + 1}`}${spdTag} (${i + 1}/${tasks.length})] ` : (tk.partLabel ? `[${tk.partLabel}${spdTag}] ` : '');
      $('exportProgressLabel').textContent = mode === 'webcodecs'
        ? `${prefix}Đang khởi động GPU trình duyệt (WebCodecs • không cần upload)...`
        : `${prefix}Đang khởi động FFmpeg GPU (${gpuWorkers} luồng NVENC + ASS)...`;

      // If this Part is outside the currently cut timeline, temporarily slice it cleanly from the original source video!
      let savedVideoClips = null;
      let savedTextClips = null;
      let savedBeepRanges = null;
      let runStart = tk.start;
      let runEnd = tk.end;

      if (tk.exportSource === 'source_slice') {
        const base = getBaseSourceForParts();
        const segsToSlice = Array.isArray(tk.segments) && tk.segments.length > 0
          ? tk.segments
          : [{ start: tk.start, end: tk.end }];
        const sliced = slicePartSegmentsFromBase(base, segsToSlice, 1, { censor: tk.censor || [], visualCensor: tk.visualCensor || [] }, tk.partLabel || '');
        if (sliced.videoClips.length === 0) {
          throw new Error(`Không tìm thấy đoạn video nguồn cho ${tk.partLabel || `Video ${i + 1}`}.`);
        }
        savedVideoClips = store.project.videoClips;
        savedTextClips = store.project.textClips;
        savedBeepRanges = store.project.beepRanges;
        store.project.videoClips = sliced.videoClips;
        store.project.textClips = sliced.textClips.sort((a, b) => a.start - b.start);
        store.project.beepRanges = sliced.beepRanges || [];
        runStart = 0;
        runEnd = sliced.outDuration;
      }

      try {
        lastResult = await exporter.exportVideo({
          quality,
          fps,
          mode,
          gpuWorkers,
          exportStart: runStart,
          exportEnd: runEnd,
          exportSpeed: tk.speed,
          partLabel: tk.partLabel,
          outputDir: selectedOutputDir,
          overridePartText: tk.overridePartText,
          overrideTitleTop: tk.overrideTitleTop || '',
          overrideTitleBottom: tk.overrideTitleBottom || '',
          onProgress: (pct, elapsed, total, statusText) => {
            const overallPct = (i + pct) / tasks.length;
            const p = Math.round(overallPct * 100);
            $('exportProgressFill').style.width = `${p}%`;
            $('exportProgressPct').textContent = `${p}%`;
            $('exportProgressLabel').textContent = `${prefix}${statusText || `Đang render ${elapsed.toFixed(1)}s / ${total.toFixed(1)}s...`}`;
          }
        });
      } finally {
        if (savedVideoClips !== null) {
          store.project.videoClips = savedVideoClips;
          store.project.textClips = savedTextClips;
          store.project.beepRanges = savedBeepRanges;
        }
      }

      if (tasks.length > 1) {
        const destTag = lastResult.savedDir ? ` → ${lastResult.savedDir}` : '';
        showToast(`Đã lưu ${lastResult.filename} (${lastResult.sizeMB} MB)${destTag}`, 'success');
      }
    }
    // Auto-save caption & hashtag .txt note right into the same export folder if user entered content!
    const savedNote = await saveCaptionNoteFile(selectedOutputDir, { silentIfEmpty: true });
    const noteTag = savedNote ? ` + ${savedNote.filename}` : '';
    if (tasks.length === 1 && lastResult) {
      const destTag = lastResult.savedDir ? ` → ${lastResult.savedDir}` : '';
      showToast(`Xuất xong ${lastResult.filename}${noteTag} (${lastResult.sizeMB} MB • ${lastResult.format})${destTag}`, 'success');
    } else if (tasks.length > 1) {
      const destTag = lastResult?.savedDir ? ` vào ${lastResult.savedDir}` : '';
      showToast(`Đã xuất xong toàn bộ ${tasks.length} video${noteTag}${destTag}!`, 'success');
    }
    $('modalExport').classList.add('hidden');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    $('btnStartExport').disabled = false;
    updateExportStartButtonLabel();
  }
});

$('btnCancelExport').addEventListener('click', () => {
  exporter.cancel();
});

// Generic modal close
document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const id = btn.dataset.close;
    if (id === 'modalExport') exporter.cancel();
    $(id).classList.add('hidden');
  });
});

// ---------------- KEYBOARD SHORTCUTS ----------------
window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

  if (e.key === 'Escape') {
    const openModal = document.querySelector('.modal-backdrop:not(.hidden)');
    if (openModal) {
      if (openModal.id === 'modalExport') exporter.cancel();
      openModal.classList.add('hidden');
      return;
    }
  }

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typing) {
    e.preventDefault();
    store.undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && !typing) {
    e.preventDefault();
    store.redo();
    return;
  }
  if (typing) return;

  if (e.code === 'Space') {
    e.preventDefault();
    engine.togglePlay();
  } else if (e.key.toLowerCase() === 's') {
    e.preventDefault();
    doSplit();
  } else if (e.key.toLowerCase() === 'q') {
    e.preventDefault();
    doTrimLeft();
  } else if (e.key.toLowerCase() === 'w') {
    e.preventDefault();
    doTrimRight();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
    e.preventDefault();
    doDuplicate();
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    doDeleteSelected();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    engine.seek(store.currentTime - 0.1);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    engine.seek(store.currentTime + 0.1);
  } else if (e.key === 'Home') {
    e.preventDefault();
    engine.seek(0);
  }
});

// ---------------- FORM 4:3 VIRAL TEMPLATE CONTROLS ----------------
function renderTemplateControls() {
  const tpl = store.project.template;
  if (!tpl) return;

  const pill = $('btnToggleTemplate');
  if (pill) {
    pill.classList.toggle('active', Boolean(tpl.enabled));
    $('tplPillState').textContent = tpl.enabled ? 'BẬT' : 'TẮT';
  }
  if ($('tplEnabled')) $('tplEnabled').checked = Boolean(tpl.enabled);
  if ($('tplTitleFont')) $('tplTitleFont').value = tpl.titleFont || 'Anton';
  if ($('tplTitleStyle')) $('tplTitleStyle').value = tpl.titleStyle || 'viral_red_outline';
  if ($('tplPartStyle')) $('tplPartStyle').value = tpl.partStyle || 'underline';
  const activeTitleStyle = tpl.titleStyle || 'viral_red_outline';
  if ($('tplTitleStyle')) $('tplTitleStyle').value = activeTitleStyle;
  $('tplTitleStylePills')?.querySelectorAll('[data-titlestyle]').forEach((b) => {
    b.classList.toggle('active', b.dataset.titlestyle === activeTitleStyle);
  });
  if ($('tplTitleTop') && document.activeElement !== $('tplTitleTop')) $('tplTitleTop').value = tpl.titleTop || '';
  if ($('tplTitleBottom') && document.activeElement !== $('tplTitleBottom')) $('tplTitleBottom').value = tpl.titleBottom || '';
  if ($('tplTitleTopColor')) $('tplTitleTopColor').value = tpl.titleTopColor || '#ffffff';
  if ($('tplPartText') && document.activeElement !== $('tplPartText')) $('tplPartText').value = tpl.partText || '';
  if ($('tplWatermark') && document.activeElement !== $('tplWatermark')) $('tplWatermark').value = tpl.watermark || '';
  if ($('tplAccentColor')) $('tplAccentColor').value = tpl.accentColor || '#f02229';
  const hiColor = (tpl.highlightColor || tpl.accentColor || '#f02229').toLowerCase();
  if ($('tplHighlightColor')) $('tplHighlightColor').value = hiColor;
  document.querySelectorAll('#highlightColorSwatches .swatch-btn').forEach((btn) => {
    btn.classList.toggle('active', (btn.dataset.hicolor || '').toLowerCase() === hiColor);
  });
  if ($('tplBgColor')) $('tplBgColor').value = tpl.bgColor || '#09090b';
  if ($('tplTitleScale')) {
    $('tplTitleScale').value = tpl.titleScale ?? 1;
    $('valTplScale').textContent = `${Math.round((tpl.titleScale ?? 1) * 100)}%`;
  }
  if ($('tplBoxOffsetY')) {
    $('tplBoxOffsetY').value = tpl.boxOffsetY ?? 0;
    $('valTplOffsetY').textContent = `${tpl.boxOffsetY ?? 0}%`;
  }
  if ($('tplUnderline')) $('tplUnderline').checked = tpl.showPartUnderline !== false;
  const anchors = engine.titleDefaultAnchors || {};
  for (const key of ['Top', 'Bottom']) {
    const def = anchors[`title${key}`] || { x: 0.5, y: key === 'Top' ? 0.1 : 0.16 };
    const rawX = tpl[`title${key}X`];
    const rawY = tpl[`title${key}Y`];
    const ax = rawX !== null && rawX !== undefined && Number.isFinite(Number(rawX)) ? Number(rawX) : def.x;
    const ay = rawY !== null && rawY !== undefined && Number.isFinite(Number(rawY)) ? Number(rawY) : def.y;
    const xPct = Math.round(ax * 100);
    const yPct = Math.round(ay * 100);
    if ($(`tplTitle${key}X`)) $(`tplTitle${key}X`).value = String(xPct);
    if ($(`tplTitle${key}Y`)) $(`tplTitle${key}Y`).value = String(yPct);
    if ($(`valTplTitle${key}`)) $(`valTplTitle${key}`).textContent = `X ${xPct}% • Y ${yPct}%`;
  }
}

const CUSTOM_TPL_KEY = 'promptcut_custom_templates_v1';
const ACTIVE_FORM_KEY = 'promptcut_active_form_v1';
let activeTemplatePresetId = '';
let persistFormTimer = null;

function buildCurrentActiveFormPayload() {
  return {
    activePresetId: activeTemplatePresetId || '',
    fitMode: store.project.globalFitMode || 'cover',
    subtitleStyle: $('subDefaultStyle')?.value || 'viral_red',
    template: structuredClone(store.project.template)
  };
}

function loadCustomTemplatesLocal() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CUSTOM_TPL_KEY) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function saveCustomTemplatesLocal(list) {
  try { localStorage.setItem(CUSTOM_TPL_KEY, JSON.stringify(list)); } catch { /* ignore */ }
}

function saveActiveFormLocal(activeForm) {
  try { localStorage.setItem(ACTIVE_FORM_KEY, JSON.stringify(activeForm)); } catch { /* ignore */ }
}

function loadActiveFormLocal() {
  try {
    const raw = localStorage.getItem(ACTIVE_FORM_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

async function syncTemplatesToServer(customTemplates = null, activeForm = null) {
  try {
    const payload = {};
    if (customTemplates !== null) payload.customTemplates = customTemplates;
    if (activeForm !== null) payload.activeForm = activeForm;
    await fetch('/api/templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch { /* ignore offline/network errors */ }
}

function schedulePersistActiveForm() {
  const activeForm = buildCurrentActiveFormPayload();
  saveActiveFormLocal(activeForm);
  if (persistFormTimer) clearTimeout(persistFormTimer);
  persistFormTimer = setTimeout(() => {
    persistFormTimer = null;
    syncTemplatesToServer(null, buildCurrentActiveFormPayload());
  }, 350);
}

function applyRestoredActiveForm(activeForm) {
  if (!activeForm?.template) return false;
  store.project.template = { ...createDefaultTemplate(), ...structuredClone(activeForm.template) };
  if (activeForm.fitMode) {
    store.project.globalFitMode = activeForm.fitMode;
  }
  if (activeForm.subtitleStyle) {
    if ($('subDefaultStyle')) $('subDefaultStyle').value = activeForm.subtitleStyle;
    $('subStylePills')?.querySelectorAll('[data-substyle]').forEach((b) => {
      b.classList.toggle('active', b.dataset.substyle === activeForm.subtitleStyle);
    });
  }
  if (activeForm.activePresetId) activeTemplatePresetId = activeForm.activePresetId;
  return true;
}

function bindTemplateControls() {
  const updateTpl = (mut, withUndo = false) => {
    if (withUndo) store.pushUndo();
    mut(store.project.template);
    engine.renderCurrentFrame();
    renderTemplateControls();
    schedulePersistActiveForm();
  };

  // Render visual CapCut-style Title preset tiles (matching Image 2!)
  const titlePillsEl = $('tplTitleStylePills');
  if (titlePillsEl && titlePillsEl.children.length === 0) {
    titlePillsEl.innerHTML = TITLE_STYLE_PRESETS.map((s) =>
      `<button type="button" class="cc-style-tile" data-titlestyle="${s.id}" title="${escapeHtml(s.desc)}"><span class="cc-tile-sample ${s.cls || ''}">${s.sample}</span><span class="cc-tile-label">${escapeHtml(s.name)}</span></button>`
    ).join('');
  }

  const applyTitleStyleChoice = (val) => {
    updateTpl((t) => {
      t.titleStyle = val;
      if (val === 'yellow_red_3d') {
        t.titleTopColor = '#ffd400';
        t.accentColor = '#ffd400';
      } else if (val === 'tall_white_outline' || val === 'white_black_stroke' || val === 'cc_white_stroke') {
        t.titleTopColor = '#ffffff';
        t.accentColor = '#ffffff';
      } else if (val === 'viral_red_outline') {
        t.titleTopColor = '#ffffff';
        t.accentColor = '#f02229';
      } else if (val === 'cc_red_glow') {
        t.titleTopColor = '#ff1e1e';
        t.accentColor = '#ff1e1e';
        t.titleBottomStroke = '#ffffff';
      } else if (val === 'cc_cyan_hi') {
        t.titleTopColor = '#ffffff';
        t.accentColor = '#00c8ff';
        t.highlightColor = '#00c8ff';
      } else if (val === 'cc_yellow_hi') {
        t.titleTopColor = '#ffe600';
        t.accentColor = '#ffffff';
        t.highlightColor = '#ffe600';
      } else if (val === 'cc_green_hi') {
        t.titleTopColor = '#4ade80';
        t.accentColor = '#ffffff';
        t.highlightColor = '#4ade80';
      } else if (val === 'cc_gold_bold') {
        t.titleTopColor = '#ffe45e';
        t.accentColor = '#ffe45e';
      } else if (val === 'cc_lemon_stroke') {
        t.titleTopColor = '#f2ff00';
        t.accentColor = '#f2ff00';
      } else if (val === 'cc_mint_italic') {
        t.titleTopColor = '#2ee89a';
        t.accentColor = '#2ee89a';
      }
    }, true);
  };

  $('btnToggleTemplate').addEventListener('click', () => {
    updateTpl((t) => {
      t.enabled = !t.enabled;
      if (t.enabled) store.project.aspectRatio = '9:16';
    }, true);
    store.emit('template');
    showToast(store.project.template.enabled ? 'Đã BẬT Form 4:3 Viral mặc định' : 'Đã TẮT Form 4:3 (hiển thị toàn khung)');
  });

  $('tplEnabled').addEventListener('change', (e) => {
    updateTpl((t) => {
      t.enabled = e.target.checked;
      if (t.enabled) store.project.aspectRatio = '9:16';
    }, true);
    store.emit('template');
  });

  $('btnTplImportVideo').addEventListener('click', () => $('fileInput').click());
  $('tplTitleFont')?.addEventListener('change', async (e) => {
    const fontName = e.target.value;
    updateTpl((t) => { t.titleFont = fontName; }, true);
    try {
      await document.fonts?.load(`900 48px "${fontName}"`);
      engine.renderCurrentFrame();
    } catch { /* fallback ready */ }
  });
  $('tplTitleStyle')?.addEventListener('change', (e) => applyTitleStyleChoice(e.target.value));
  $('tplTitleStylePills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-titlestyle]');
    if (!btn) return;
    applyTitleStyleChoice(btn.dataset.titlestyle);
  });
  $('tplPartStyle')?.addEventListener('change', (e) => updateTpl((t) => {
    t.partStyle = e.target.value;
    t.showPartUnderline = e.target.value === 'underline';
  }, true));
  $('tplTitleTop').addEventListener('input', (e) => updateTpl((t) => { t.titleTop = e.target.value; }));
  $('tplTitleBottom').addEventListener('input', (e) => updateTpl((t) => { t.titleBottom = e.target.value; }));
  for (const key of ['Top', 'Bottom']) {
    for (const axis of ['X', 'Y']) {
      const el = $(`tplTitle${key}${axis}`);
      el?.addEventListener('input', (e) => updateTpl((t) => {
        t[`title${key}${axis}`] = Math.max(0, Math.min(1, Number(e.target.value) / 100));
      }));
    }
    $(`btnTitle${key}Reset`)?.addEventListener('click', () => updateTpl((t) => {
      t[`title${key}X`] = null;
      t[`title${key}Y`] = null;
    }, true));
  }
  $('tplTitleTopColor')?.addEventListener('input', (e) => updateTpl((t) => { t.titleTopColor = e.target.value; }));
  $('tplPartText').addEventListener('input', (e) => updateTpl((t) => { t.partText = e.target.value; }));
  $('tplWatermark').addEventListener('input', (e) => updateTpl((t) => { t.watermark = e.target.value; }));
  $('tplAccentColor').addEventListener('input', (e) => updateTpl((t) => { t.accentColor = e.target.value; }));
  $('tplHighlightColor')?.addEventListener('input', (e) => updateTpl((t) => { t.highlightColor = e.target.value; }));
  $('highlightColorSwatches')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-hicolor]');
    if (!btn) return;
    const color = btn.dataset.hicolor;
    updateTpl((t) => { t.highlightColor = color; }, true);
  });
  $('tplBgColor').addEventListener('input', (e) => updateTpl((t) => { t.bgColor = e.target.value; }));
  $('tplTitleScale').addEventListener('input', (e) => updateTpl((t) => { t.titleScale = Number(e.target.value); }));
  $('tplBoxOffsetY').addEventListener('input', (e) => updateTpl((t) => { t.boxOffsetY = Number(e.target.value); }));
  $('tplUnderline').addEventListener('change', (e) => updateTpl((t) => { t.showPartUnderline = e.target.checked; }, true));

  $('btnTplReset').addEventListener('click', () => {
    store.pushUndo();
    activeTemplatePresetId = '';
    store.project.template = createDefaultTemplate();
    store.project.aspectRatio = '9:16';
    store.emit('template');
    renderTemplatePresetList();
    schedulePersistActiveForm();
    showToast('Đã khôi phục Form 4:3 về mẫu gốc!');
  });

  // ---- TEMPLATE PRESET LIBRARY + F5-PROOF SERVER & LOCAL PERSISTENCE ----
  const loadCustomTemplates = () => loadCustomTemplatesLocal();
  const saveCustomTemplates = (list) => {
    saveCustomTemplatesLocal(list);
    syncTemplatesToServer(list, buildCurrentActiveFormPayload());
  };

  function applyTemplatePreset(preset) {
    if (!preset?.template) return;
    store.pushUndo();
    activeTemplatePresetId = preset.id || '';
    const mergedTpl = { ...createDefaultTemplate(), ...structuredClone(preset.template) };
    // Clamp numeric geometry safely
    for (const k of ['titleTopX', 'titleTopY', 'titleBottomX', 'titleBottomY']) {
      if (mergedTpl[k] !== null && mergedTpl[k] !== undefined && Number.isFinite(Number(mergedTpl[k]))) {
        mergedTpl[k] = Math.max(0.03, Math.min(0.97, Number(mergedTpl[k])));
      } else {
        mergedTpl[k] = null;
      }
    }
    mergedTpl.titleScale = Math.max(0.65, Math.min(1.4, Number(mergedTpl.titleScale) || 1));
    mergedTpl.boxOffsetY = Math.max(-100, Math.min(100, Number(mergedTpl.boxOffsetY) || 0));
    store.project.template = mergedTpl;

    if (preset.aspectRatio && ASPECT_RATIOS[preset.aspectRatio]) {
      store.project.aspectRatio = preset.aspectRatio;
      document.querySelectorAll('.aspect-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.aspect === preset.aspectRatio);
      });
    } else {
      store.project.aspectRatio = '9:16';
    }
    if (preset.fitMode) {
      store.project.globalFitMode = preset.fitMode;
      for (const c of store.project.videoClips) c.fitMode = preset.fitMode;
    }
    if (preset.subtitleStyle) {
      if ($('subDefaultStyle')) $('subDefaultStyle').value = preset.subtitleStyle;
      $('subStylePills')?.querySelectorAll('[data-substyle]').forEach((b) => {
        b.classList.toggle('active', b.dataset.substyle === preset.subtitleStyle);
      });
      applyStyleToAllSubtitles({ style: preset.subtitleStyle });
    }
    const subLay = preset.subtitleLayout;
    if (subLay && typeof subLay === 'object') {
      const hasX = Number.isFinite(Number(subLay.posX));
      const hasY = Number.isFinite(Number(subLay.posY));
      const hasScale = Number.isFinite(Number(subLay.fontScale));
      const targets = store.project.textClips.filter((t) => t.isSubtitle);
      for (const tc of targets) {
        if (hasX) tc.posX = Math.max(0.05, Math.min(0.95, Number(subLay.posX)));
        if (hasY) tc.posY = Math.max(0.05, Math.min(0.95, Number(subLay.posY)));
        if (hasScale) tc.fontScale = Math.max(0.5, Math.min(2.0, Number(subLay.fontScale)));
      }
      if (hasX && $('subPosX')) $('subPosX').value = String(Math.round(Math.max(0, Math.min(1, Number(subLay.posX))) * 100));
      if (hasY && $('subPosY')) $('subPosY').value = String(Math.round(Math.max(0, Math.min(1, Number(subLay.posY))) * 100));
      if (hasScale && $('subFontScale')) {
        const pct = Math.round(Math.max(0.5, Math.min(2.0, Number(subLay.fontScale))) * 100);
        $('subFontScale').value = String(pct);
        if ($('subScaleValue')) $('subScaleValue').textContent = `${pct}%`;
      }
      syncSubtitlePosSliders();
      if (subLay.chunkMode && ['1word', 'short', 'multi'].includes(subLay.chunkMode)) {
        if ($('subChunkMode')) $('subChunkMode').value = subLay.chunkMode;
        $('subChunkModePills')?.querySelectorAll('[data-submode]').forEach((b) => {
          b.classList.toggle('active', b.dataset.submode === subLay.chunkMode);
        });
        if (targets.length > 0) {
          rechunkExistingSubtitles(subLay.chunkMode);
        }
      }
    }
    store.emit('template');
    renderTemplatePresetList();
    schedulePersistActiveForm();
    const detail = preset._cloneSummary ? ` (${preset._cloneSummary})` : '';
    showToast(`Đã áp dụng Form "${preset.name}"${detail}!`, 'success');
  }

  function renderTemplatePresetList() {
    const el = $('templatePresetList');
    if (!el) return;
    const customs = loadCustomTemplates();
    const all = [...BUILTIN_TEMPLATES, ...customs];
    el.innerHTML = '';
    for (const preset of all) {
      const isCustom = customs.some((c) => c.id === preset.id);
      const row = document.createElement('div');
      row.className = `tpl-preset-btn${preset.id === activeTemplatePresetId ? ' active' : ''}`;
      row.innerHTML = `<span>${escapeHtml(preset.name)}</span>${
        isCustom
          ? '<span class="tpl-preset-actions"><button type="button" class="tpl-preset-upd" title="Cập nhật Form này bằng thiết lập hiện tại">🔄</button><button type="button" class="tpl-preset-del" title="Xóa mẫu">✕</button></span>'
          : ''
      }`;
      row.addEventListener('click', (e) => {
        if (e.target.closest('.tpl-preset-del')) {
          const next = loadCustomTemplates().filter((c) => c.id !== preset.id);
          if (activeTemplatePresetId === preset.id) activeTemplatePresetId = '';
          saveCustomTemplates(next);
          renderTemplatePresetList();
          showToast('Đã xóa mẫu Form.');
          return;
        }
        if (e.target.closest('.tpl-preset-upd')) {
          const list = loadCustomTemplates();
          const target = list.find((c) => c.id === preset.id);
          if (target) {
            target.fitMode = store.project.globalFitMode;
            target.subtitleStyle = $('subDefaultStyle')?.value || 'viral_red';
            target.template = structuredClone(store.project.template);
            activeTemplatePresetId = target.id;
            saveCustomTemplates(list);
            renderTemplatePresetList();
            showToast(`Đã cập nhật & lưu lại Form "${target.name}" (không mất khi F5)!`, 'success');
          }
          return;
        }
        applyTemplatePreset(preset);
      });
      el.appendChild(row);
    }
  }

  // Restore saved active Form immediately from localStorage (0ms flash), then merge server-persisted Forms!
  const localActive = loadActiveFormLocal();
  if (localActive) {
    applyRestoredActiveForm(localActive);
  }
  renderTemplatePresetList();

  fetch('/api/templates', { cache: 'no-store' })
    .then((r) => r.json())
    .then((data) => {
      if (!data?.ok) return;
      const localList = loadCustomTemplates();
      const serverList = Array.isArray(data.customTemplates) ? data.customTemplates : [];
      if (serverList.length > 0 || localList.length > 0) {
        const merged = [];
        const seen = new Set();
        for (const item of [...localList, ...serverList]) {
          if (!item?.id || seen.has(item.id)) continue;
          seen.add(item.id);
          merged.push(item);
        }
        saveCustomTemplatesLocal(merged);
        if (localList.length > serverList.length) {
          syncTemplatesToServer(merged, localActive || data.activeForm || null);
        }
      }
      if (!localActive && data.activeForm) {
        applyRestoredActiveForm(data.activeForm);
        saveActiveFormLocal(data.activeForm);
        renderTemplateControls();
        engine.renderCurrentFrame();
      }
      renderTemplatePresetList();
    })
    .catch(() => {});

  const handleSaveCurrentForm = () => {
    const list = loadCustomTemplates();
    const existingActive = list.find((c) => c.id === activeTemplatePresetId);
    const defaultName = existingActive
      ? existingActive.name
      : `⭐ ${(store.project.template.titleTop || `Form #${list.length + 1}`).slice(0, 24)}`;
    const name = window.prompt('Đặt tên cho Form này (nhập trùng tên cũ để cập nhật đè):', defaultName);
    if (!name || !name.trim()) return;
    const cleanName = name.trim();
    const sameIdx = list.findIndex((c) => c.name.toLowerCase() === cleanName.toLowerCase());
    const entry = {
      id: sameIdx !== -1 ? list[sameIdx].id : nextId('tpl'),
      name: cleanName,
      aspectRatio: store.project.aspectRatio || '9:16',
      fitMode: store.project.globalFitMode,
      subtitleStyle: $('subDefaultStyle')?.value || 'viral_red',
      subtitleLayout: {
        posX: (Number($('subPosX')?.value) || 50) / 100,
        posY: (Number($('subPosY')?.value) || 90) / 100,
        fontScale: (Number($('subFontScale')?.value) || 100) / 100,
        chunkMode: $('subChunkMode')?.value || 'multi'
      },
      template: structuredClone(store.project.template)
    };
    if (sameIdx !== -1) {
      list[sameIdx] = entry;
    } else {
      list.unshift(entry);
    }
    activeTemplatePresetId = entry.id;
    saveCustomTemplates(list);
    renderTemplatePresetList();
    showToast(`Đã lưu Form "${cleanName}" vĩnh viễn (F5 không bị mất)!`, 'success');
  };

  $('btnSaveCustomTpl')?.addEventListener('click', handleSaveCurrentForm);
  $('btnSaveFormMain')?.addEventListener('click', handleSaveCurrentForm);
  $('btnSaveFormBottom')?.addEventListener('click', handleSaveCurrentForm);

  // Also auto-persist whenever template/fitMode changes from preview dragging or quick buttons!
  store.subscribe((reason) => {
    if (reason === 'template' || reason === 'video' || reason === 'undo' || reason === 'redo') {
      schedulePersistActiveForm();
    }
  });

  let pendingSampleImage = null; // { base64, mime, dataUrl }
  const setSampleFile = async (file) => {
    if (!file || !file.type.startsWith('image/')) return showToast('Hãy chọn file ảnh mẫu (JPG, PNG, WEBP).', 'error');
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const base64 = dataUrl.split(',')[1] || '';
      pendingSampleImage = { base64, mime: file.type || 'image/jpeg', dataUrl };
      if ($('tplSamplePreviewImg')) $('tplSamplePreviewImg').src = dataUrl;
      $('tplSamplePreviewWrap')?.classList.remove('hidden');
      showToast('Đã nạp ảnh mẫu — bấm "✨ Đổi Template" để tự động phân tích!', 'success');
    };
    reader.readAsDataURL(file);
  };

  $('btnPickTplSample')?.addEventListener('click', () => $('tplSampleImgInput')?.click());
  $('tplSampleImgInput')?.addEventListener('change', (e) => {
    if (e.target.files?.[0]) setSampleFile(e.target.files[0]);
    e.target.value = '';
  });
  $('btnClearTplSample')?.addEventListener('click', () => {
    pendingSampleImage = null;
    $('tplSamplePreviewWrap')?.classList.add('hidden');
  });
  const tplDrop = $('tplSampleDropZone');
  if (tplDrop) {
    tplDrop.addEventListener('dragover', (e) => { e.preventDefault(); tplDrop.classList.add('dragover'); });
    tplDrop.addEventListener('dragleave', () => tplDrop.classList.remove('dragover'));
    tplDrop.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      tplDrop.classList.remove('dragover');
      if (e.dataTransfer?.files?.[0]) setSampleFile(e.dataTransfer.files[0]);
    });
  }

  // Real pixel & geometry analyzer for uploaded reference template screenshots!
  // Measures actual background bar color, 4:3 box bounds, outer blur, title/accent hex colors, white Part box, and aspect ratio.
  function analyzeReferenceTemplateImage(dataUrl) {
    return new Promise((resolve) => {
      if (!dataUrl) return resolve(null);
      const img = new Image();
      img.onload = () => {
        try {
          const natW = img.naturalWidth || 720;
          const natH = img.naturalHeight || 1280;
          const aspect = natW / Math.max(1, natH);
          const W = 180;
          const H = Math.max(80, Math.min(360, Math.round(W / Math.max(0.4, Math.min(2.2, aspect)))));
          const c = document.createElement('canvas');
          c.width = W;
          c.height = H;
          const ctx = c.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, W, H);
          const data = ctx.getImageData(0, 0, W, H).data;

          const rgbToHex = (r, g, b) =>
            `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
          const rgbToHsv = (r, g, b) => {
            const rn = r / 255; const gn = g / 255; const bn = b / 255;
            const mx = Math.max(rn, gn, bn); const mn = Math.min(rn, gn, bn);
            const d = mx - mn;
            let h = 0;
            if (d > 0.001) {
              if (mx === rn) h = ((gn - bn) / d) % 6;
              else if (mx === gn) h = (bn - rn) / d + 2;
              else h = (rn - gn) / d + 4;
              h = (h * 60 + 360) % 360;
            }
            const s = mx === 0 ? 0 : d / mx;
            return { h, s, v: mx };
          };
          const pxAt = (x, y) => {
            const idx = (y * W + x) * 4;
            return [data[idx], data[idx + 1], data[idx + 2]];
          };

          // 1. Sample left/right outer margins of top (0..10%) & bottom (90..100%) to measure real background bar color & uniformity
          let bgR = 0; let bgG = 0; let bgB = 0; let bgCnt = 0;
          const bgSamples = [];
          const sampleStrip = (y0, y1) => {
            for (let y = y0; y < y1; y++) {
              for (const x of [2, 5, 8, W - 9, W - 6, W - 3]) {
                const rgb = pxAt(x, y);
                bgR += rgb[0]; bgG += rgb[1]; bgB += rgb[2]; bgCnt += 1;
                bgSamples.push(rgb);
              }
            }
          };
          sampleStrip(0, Math.max(4, Math.floor(H * 0.08)));
          sampleStrip(Math.min(H - 4, Math.floor(H * 0.92)), H);
          const avgBg = [bgR / Math.max(1, bgCnt), bgG / Math.max(1, bgCnt), bgB / Math.max(1, bgCnt)];
          const bgStd = Math.sqrt(
            bgSamples.reduce((acc, p) => acc + ((p[0] - avgBg[0]) ** 2 + (p[1] - avgBg[1]) ** 2 + (p[2] - avgBg[2]) ** 2) / 3, 0) / Math.max(1, bgSamples.length)
          );
          const bgColor = rgbToHex(avgBg[0], avgBg[1], avgBg[2]);
          const bgLum = (avgBg[0] * 0.299 + avgBg[1] * 0.587 + avgBg[2] * 0.114);

          // 2. Compute per-row edge detail & distance from bgColor to locate the middle video box [boxTopRow .. boxBotRow]
          const rowEdge = new Float32Array(H);
          const rowNonBg = new Float32Array(H);
          for (let y = 0; y < H; y++) {
            let eSum = 0; let nbCnt = 0;
            for (let x = 2; x < W - 2; x++) {
              const p = pxAt(x, y);
              const p2 = pxAt(x + 1, y);
              eSum += (Math.abs(p[0] - p2[0]) + Math.abs(p[1] - p2[1]) + Math.abs(p[2] - p2[2])) / 3;
              const dist = Math.abs(p[0] - avgBg[0]) + Math.abs(p[1] - avgBg[1]) + Math.abs(p[2] - avgBg[2]);
              if (dist > 42) nbCnt += 1;
            }
            rowEdge[y] = eSum / (W - 4);
            rowNonBg[y] = nbCnt / (W - 4);
          }

          const avgBand = (arr, f0, f1) => {
            const a = Math.floor(H * f0); const b = Math.max(a + 1, Math.floor(H * f1));
            let s = 0;
            for (let i = a; i < b; i++) s += arr[i];
            return s / (b - a);
          };
          const topEdge = avgBand(rowEdge, 0.01, 0.12);
          const midEdge = avgBand(rowEdge, 0.35, 0.65);
          const botEdge = avgBand(rowEdge, 0.88, 0.99);
          const topNonBg = avgBand(rowNonBg, 0.01, 0.10);
          const midNonBg = avgBand(rowNonBg, 0.35, 0.65);

          // Solid letterbox bars vs blurred backdrop vs full-screen video
          const isSolidBars = bgStd < 18 && topNonBg < 0.28 && midNonBg > 0.45;
          const isBlurredBackdrop = !isSolidBars && midEdge > Math.max(5, topEdge * 1.85) && midEdge > Math.max(5, botEdge * 1.65);
          const has43Frame = isSolidBars || isBlurredBackdrop;

          // Estimate vertical box bounds if framed
          let boxTopPct = 0.27;
          let boxBotPct = 0.72;
          if (isSolidBars) {
            for (let y = Math.floor(H * 0.14); y < Math.floor(H * 0.48); y++) {
              if (rowNonBg[y] > 0.55) { boxTopPct = y / H; break; }
            }
            for (let y = Math.floor(H * 0.86); y > Math.floor(H * 0.52); y--) {
              if (rowNonBg[y] > 0.55) { boxBotPct = y / H; break; }
            }
          }
          const boxCenterPct = (boxTopPct + boxBotPct) / 2;
          const boxOffsetY = has43Frame ? Math.round(Math.max(-100, Math.min(100, (boxCenterPct - 0.49) / 0.25 * 100))) : 0;

          // 3. Extract real foreground text & accent colors from top header zone (4% .. boxTopPct)
          const hdrEndY = Math.max(Math.floor(H * 0.12), Math.floor(H * Math.min(0.30, boxTopPct)));
          let vividBest = null;
          let vividWeight = 0;
          const hueBuckets = {};
          let brightYRows = [];
          for (let y = Math.floor(H * 0.04); y < hdrEndY; y++) {
            let rowBright = 0;
            for (let x = Math.floor(W * 0.08); x < Math.floor(W * 0.92); x++) {
              const [r, g, b] = pxAt(x, y);
              const distBg = Math.abs(r - avgBg[0]) + Math.abs(g - avgBg[1]) + Math.abs(b - avgBg[2]);
              if (distBg < 65) continue;
              const hsv = rgbToHsv(r, g, b);
              if (hsv.v > 0.55) rowBright += 1;
              if (hsv.s > 0.42 && hsv.v > 0.45) {
                const hKey = Math.round(hsv.h / 20) * 20;
                const bkt = (hueBuckets[hKey] = hueBuckets[hKey] || { r: 0, g: 0, b: 0, n: 0, ySum: 0 });
                bkt.r += r; bkt.g += g; bkt.b += b; bkt.n += 1; bkt.ySum += y / H;
                if (bkt.n > vividWeight) {
                  vividWeight = bkt.n;
                  vividBest = bkt;
                }
              }
            }
            if (rowBright > W * 0.08) brightYRows.push(y / H);
          }

          const accentHex = vividBest && vividBest.n >= 12
            ? rgbToHex(vividBest.r / vividBest.n, vividBest.g / vividBest.n, vividBest.b / vividBest.n)
            : '#ffffff';
          const accentHsv = vividBest && vividBest.n >= 12
            ? rgbToHsv(vividBest.r / vividBest.n, vividBest.g / vividBest.n, vividBest.b / vividBest.n)
            : { h: 0, s: 0, v: 1 };

          // Locate top & bottom title line Y coordinates from bright text bands
          let titleTopY = null;
          let titleBottomY = null;
          if (brightYRows.length >= 2) {
            const firstY = brightYRows[0];
            const lastY = brightYRows[brightYRows.length - 1];
            if (lastY - firstY > 0.055) {
              titleTopY = Number((firstY + (lastY - firstY) * 0.25).toFixed(3));
              titleBottomY = Number((firstY + (lastY - firstY) * 0.78).toFixed(3));
            } else {
              titleTopY = Number(((firstY + lastY) / 2).toFixed(3));
            }
          }

          // 4. Detect bottom Part badge style (white_box vs underline vs pill) in 74%..92%
          let whiteBoxPixels = 0; let botCheckTotal = 0; let coloredBarPixels = 0;
          for (let y = Math.floor(H * 0.75); y < Math.floor(H * 0.90); y++) {
            for (let x = Math.floor(W * 0.30); x < Math.floor(W * 0.70); x++) {
              const [r, g, b] = pxAt(x, y);
              botCheckTotal += 1;
              if (r > 225 && g > 225 && b > 225) whiteBoxPixels += 1;
              const hsv = rgbToHsv(r, g, b);
              if (hsv.s > 0.5 && hsv.v > 0.45) coloredBarPixels += 1;
            }
          }
          const whiteRatio = whiteBoxPixels / Math.max(1, botCheckTotal);
          const colorBarRatio = coloredBarPixels / Math.max(1, botCheckTotal);
          const detectedPartStyle = whiteRatio > 0.16 && bgLum < 160
            ? 'white_box'
            : (colorBarRatio > 0.015 ? 'underline' : 'pill_outline');

          const aspectRatio = aspect < 0.7 ? '9:16' : aspect < 0.9 ? '4:5' : aspect < 1.15 ? '1:1' : aspect < 1.55 ? '4:3' : '16:9';

          resolve({
            aspectRatio,
            bgColor,
            bgIsDark: bgLum < 90,
            has43Frame,
            isSolidBars,
            isBlurredBackdrop,
            boxTopPct: Number(boxTopPct.toFixed(3)),
            boxBotPct: Number(boxBotPct.toFixed(3)),
            boxOffsetY,
            titleTopY,
            titleBottomY,
            detectedAccentHex: accentHex,
            detectedAccentHue: Math.round(accentHsv.h),
            detectedAccentSat: Number(accentHsv.s.toFixed(2)),
            detectedPartStyle
          });
        } catch {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  // Smart pixel-driven + prompt-driven template builder (works even WITHOUT API key!)
  function buildOfflineTemplateFromImageAndPrompt(rawText, metrics = null) {
    const p = String(rawText || '').toLowerCase();
    const tpl = structuredClone(createDefaultTemplate());
    let aspectRatio = metrics?.aspectRatio || '9:16';
    let fitMode = 'cover';
    let subtitleStyle = $('subDefaultStyle')?.value || 'viral_red';
    const subtitleLayout = { posX: 0.5, posY: 0.84, fontScale: 1.0, chunkMode: $('subChunkMode')?.value || 'multi' };
    const tags = [];

    if (metrics) {
      tpl.enabled = Boolean(metrics.has43Frame);
      tpl.bgColor = metrics.bgColor || '#09090b';
      tpl.outerBlur = Boolean(metrics.isBlurredBackdrop);
      tpl.boxOffsetY = metrics.boxOffsetY || 0;
      if (metrics.titleTopY) tpl.titleTopY = metrics.titleTopY;
      if (metrics.titleBottomY) tpl.titleBottomY = metrics.titleBottomY;
      fitMode = metrics.isBlurredBackdrop ? 'blur_bg' : 'cover';
      tpl.partStyle = metrics.detectedPartStyle || 'underline';
      tpl.showPartUnderline = tpl.partStyle === 'underline';

      // Map measured accent hue & saturation directly to the closest viral title + subtitle preset!
      const hue = metrics.detectedAccentHue;
      const sat = metrics.detectedAccentSat;
      if (sat >= 0.42) {
        tpl.accentColor = metrics.detectedAccentHex;
        tpl.highlightColor = metrics.detectedAccentHex;
        if (hue >= 340 || hue < 18) {
          tpl.titleStyle = metrics.isBlurredBackdrop ? 'cc_red_glow' : 'viral_red_outline';
          subtitleStyle = 'viral_red';
        } else if (hue >= 18 && hue < 68) {
          tpl.titleStyle = 'vt_gold_luxury';
          subtitleStyle = 'vt_gold_luxury';
        } else if (hue >= 68 && hue < 165) {
          tpl.titleStyle = 'vt_emerald_nature';
          subtitleStyle = 'vt_lime_aqua';
        } else if (hue >= 165 && hue < 245) {
          tpl.titleStyle = 'vt_electric_cyan';
          subtitleStyle = 'vt_electric_cyan';
        } else if (hue >= 245 && hue < 340) {
          tpl.titleStyle = 'vt_hot_pink_mint';
          subtitleStyle = 'vt_magenta_velvet';
        }
      } else {
        tpl.titleStyle = 'white_black_stroke';
        tpl.accentColor = '#ffffff';
        tpl.highlightColor = '#ffe600';
        subtitleStyle = 'cc_white_stroke';
      }
      if (metrics.has43Frame) {
        subtitleLayout.posY = metrics.isSolidBars ? Math.min(0.92, metrics.boxBotPct + 0.08) : Math.max(0.60, metrics.boxBotPct - 0.06);
      }
      tags.push(metrics.has43Frame ? (metrics.isBlurredBackdrop ? '4:3 Mờ nền' : `4:3 Nền ${tpl.bgColor}`) : 'Full 9:16');
      tags.push(`Màu ${tpl.accentColor}`);
    }

    // Apply explicit user text overrides on top
    if (p.includes('full') || p.includes('không khung') || p.includes('tràn viền')) {
      tpl.enabled = false;
      fitMode = 'cover';
    }
    if (p.includes('blur') || p.includes('mờ')) {
      fitMode = 'blur_bg';
      tpl.outerBlur = true;
    } else if (p.includes('contain') || p.includes('vừa khung')) {
      fitMode = 'contain';
      tpl.outerBlur = false;
    }
    if (p.includes('1 chữ') || p.includes('1 tu') || p.includes('một chữ')) {
      subtitleLayout.chunkMode = '1word';
      subtitleLayout.fontScale = 1.2;
    } else if (p.includes('2-3 chữ') || p.includes('ngắn')) {
      subtitleLayout.chunkMode = 'short';
    }
    if (p.includes('hộp trắng') || p.includes('white box') || p.includes('hình 1')) {
      tpl.partStyle = 'white_box';
      tpl.showPartUnderline = false;
      tpl.titleStyle = 'white_black_stroke';
      tpl.accentColor = '#ffffff';
    } else if (p.includes('viên thuốc') || p.includes('pill') || p.includes('hình 2')) {
      tpl.partStyle = 'pill_outline';
      tpl.showPartUnderline = false;
    } else if (p.includes('gạch chân') || p.includes('đỏ đen')) {
      tpl.partStyle = 'underline';
      tpl.showPartUnderline = true;
      tpl.titleStyle = 'viral_red_outline';
      tpl.accentColor = '#f02229';
    }
    if (p.includes('neon') && (p.includes('xanh') || p.includes('cyan'))) {
      tpl.titleStyle = 'vt_electric_cyan';
      subtitleStyle = 'vt_electric_cyan';
    } else if (p.includes('vàng') || p.includes('gold') || p.includes('yellow')) {
      tpl.highlightColor = '#ffd42e';
      tpl.titleStyle = p.includes('3d') ? 'yellow_red_3d' : 'vt_gold_luxury';
      subtitleStyle = 'vt_gold_luxury';
    } else if (p.includes('hồng') || p.includes('pink')) {
      tpl.titleStyle = 'vt_hot_pink_mint';
      subtitleStyle = 'vt_hot_pink_mint';
    } else if (p.includes('tím') || p.includes('purple')) {
      tpl.titleStyle = 'vt_magenta_velvet';
      subtitleStyle = 'vt_magenta_velvet';
    } else if (p.includes('xanh lá') || p.includes('green')) {
      tpl.titleStyle = 'vt_emerald_nature';
      subtitleStyle = 'vt_emerald_nature';
    } else if (p.includes('đỏ') || p.includes('red')) {
      tpl.highlightColor = '#f02229';
      if (p.includes('pill')) { tpl.titleStyle = 'vt_crimson_pill'; subtitleStyle = 'vt_crimson_pill'; }
    }

    return {
      name: metrics ? '📷 Template từ Ảnh Mẫu' : '✨ Template Tự Động',
      aspectRatio,
      fitMode,
      subtitleStyle,
      subtitleLayout,
      template: tpl,
      _cloneSummary: tags.join(' • ')
    };
  }

  $('btnAutoTemplate')?.addEventListener('click', async () => {
    const promptTxt = ($('tplAiPrompt')?.value || '').trim();
    if (!pendingSampleImage && !promptTxt) {
      return showToast('Hãy gửi ảnh mẫu hoặc nhập mô tả kiểu Template muốn tạo!', 'error');
    }

    const btn = $('btnAutoTemplate');
    const lbl = btn.querySelector('.btn-ai-label');
    const sp = btn.querySelector('.spinner');
    btn.disabled = true;
    if (lbl) lbl.textContent = 'Đang phân tích ảnh...';
    sp?.classList.remove('hidden');

    try {
      // Stage 1: Always run real Canvas pixel & geometry analyzer on the reference image!
      const imageMetrics = pendingSampleImage?.dataUrl
        ? await analyzeReferenceTemplateImage(pendingSampleImage.dataUrl)
        : null;

      let preset;
      if (store.apiConfig.apiKey || store.serverCapabilities?.serverHasApiKey) {
        if (lbl) lbl.textContent = 'AI Vision đang nhân bản mẫu...';
        const res = await fetch('/api/ai/template', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            apiKey: store.apiConfig.apiKey,
            provider: store.apiConfig.provider,
            model: store.apiConfig.model,
            baseUrl: store.apiConfig.baseUrl,
            imageBase64: pendingSampleImage?.base64 || '',
            imageMime: pendingSampleImage?.mime || 'image/jpeg',
            imageMetrics,
            prompt: promptTxt
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Lỗi tạo Template (${res.status})`);
        const subLay = data.subtitleLayout && typeof data.subtitleLayout === 'object' ? data.subtitleLayout : null;
        const sumParts = [
          data.template?.enabled === false ? 'Full 9:16' : `Khung 4:3 (${data.template?.bgColor || '#000'})`,
          data.template?.titleFont ? `Font ${data.template.titleFont}` : '',
          data.template?.titleStyle ? `Title ${data.template.titleStyle}` : '',
          data.subtitleStyle ? `Sub ${data.subtitleStyle}` : '',
          subLay?.chunkMode === '1word' ? 'Sub 1 chữ' : ''
        ].filter(Boolean);
        preset = {
          id: nextId('tpl'),
          name: `🤖 ${data.name || 'Template AI Sát Mẫu'}`,
          aspectRatio: data.aspectRatio || imageMetrics?.aspectRatio || '9:16',
          fitMode: data.fitMode || (imageMetrics?.isBlurredBackdrop ? 'blur_bg' : 'cover'),
          subtitleStyle: data.subtitleStyle || 'viral_red',
          subtitleLayout: subLay,
          template: data.template,
          _cloneSummary: sumParts.join(' • ')
        };
      } else {
        preset = {
          id: nextId('tpl'),
          ...buildOfflineTemplateFromImageAndPrompt(promptTxt, imageMetrics)
        };
      }

      applyTemplatePreset(preset);
      // Save automatically into custom template library so user can reuse it anytime!
      const customs = loadCustomTemplates();
      customs.unshift(preset);
      saveCustomTemplates(customs.slice(0, 15));
      renderTemplatePresetList();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      if (lbl) lbl.textContent = '✨ Đổi Template';
      sp?.classList.add('hidden');
    }
  });
}

// ---------------- CAPCUT-STYLE PREVIEW ZOOM, PAN, SAFE-ZONE & FULLSCREEN ----------------
let previewZoomMode = 'fit'; // 'fit' | numeric scale (0.5 .. 2.0)
let previewPanX = 0;
let previewPanY = 0;

function updatePreviewViewportSize() {
  const stage = $('previewStage');
  const wrap = $('canvasWrapper');
  if (!stage || !wrap) return;
  const spec = ASPECT_RATIOS[store.project.aspectRatio] || ASPECT_RATIOS['9:16'];
  const ratio = spec.width / spec.height;
  const availW = Math.max(120, stage.clientWidth - 28);
  const availH = Math.max(120, stage.clientHeight - 28);

  let fitW = availW;
  let fitH = fitW / ratio;
  if (fitH > availH) {
    fitH = availH;
    fitW = fitH * ratio;
  }

  let scale = 1;
  if (previewZoomMode === 'fit') {
    previewPanX = 0;
    previewPanY = 0;
    scale = 1;
  } else {
    scale = Number(previewZoomMode) || 1;
  }

  wrap.style.width = `${Math.round(fitW)}px`;
  wrap.style.height = `${Math.round(fitH)}px`;
  wrap.style.transform = `translate(${previewPanX}px, ${previewPanY}px) scale(${scale})`;
  stage.classList.toggle('can-pan', scale > 1.01);
}

function setPreviewZoom(nextMode) {
  previewZoomMode = nextMode;
  if (nextMode === 'fit') {
    previewPanX = 0;
    previewPanY = 0;
  }
  const sel = $('previewZoomSelect');
  if (sel) {
    const valStr = String(nextMode);
    if ([...sel.options].some((o) => o.value === valStr)) {
      sel.value = valStr;
    } else {
      // Snap display to nearest option or add custom label cleanly
      const opt = [...sel.options].find((o) => o.dataset.custom);
      const pct = `${Math.round(Number(nextMode) * 100)}%`;
      if (opt) {
        opt.value = valStr;
        opt.textContent = pct;
        sel.value = valStr;
      } else {
        const o = document.createElement('option');
        o.value = valStr;
        o.textContent = pct;
        o.dataset.custom = '1';
        sel.appendChild(o);
        sel.value = valStr;
      }
    }
  }
  updatePreviewViewportSize();
}

function bindPreviewTextDrag() {
  const cvs = $('previewCanvas');
  if (!cvs) return;

  const canvasPoint = (e) => {
    const rect = cvs.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) * (cvs.width / Math.max(1, rect.width)),
      y: (e.clientY - rect.top) * (cvs.height / Math.max(1, rect.height))
    };
  };
  const contentBox = () => {
    const vp = engine.getTemplateViewport(cvs.width, cvs.height);
    return { x: vp.x, y: vp.y, w: vp.w, h: vp.h };
  };

  let drag = null;

  cvs.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const pt = canvasPoint(e);
    const hit = engine.hitTestTextAt?.(pt.x, pt.y);
    if (!hit) return;
    if (hit.id === 'tpl:titleTop' || hit.id === 'tpl:titleBottom') {
      const tpl = store.project.template;
      if (!tpl || !tpl.enabled) return;
      e.preventDefault();
      e.stopPropagation();
      if (store.isPlaying) engine.pause();
      store.pushUndo();
      drag = {
        tpl,
        tplKey: hit.id === 'tpl:titleTop' ? 'Top' : 'Bottom',
        offX: hit.cx - pt.x,
        offY: hit.cy - pt.y
      };
      try { cvs.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      return;
    }
    const tc = store.project.textClips.find((t) => t.id === hit.id);
    if (!tc) return;
    e.preventDefault();
    e.stopPropagation();
    if (store.isPlaying) engine.pause();
    store.pushUndo();
    store.selected = { track: 'text', id: tc.id };
    drag = { tc, offX: hit.cx - pt.x, offY: hit.cy - pt.y };
    try { cvs.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    store.emit('select');
  });

  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const pt = canvasPoint(e);
    if (drag.tpl) {
      const nx = Math.max(0, Math.min(1, (pt.x + drag.offX) / Math.max(1, cvs.width)));
      const ny = Math.max(0, Math.min(1, (pt.y + drag.offY) / Math.max(1, cvs.height)));
      drag.tpl[`title${drag.tplKey}X`] = Number(nx.toFixed(4));
      drag.tpl[`title${drag.tplKey}Y`] = Number(ny.toFixed(4));
      engine.renderCurrentFrame();
      const xPct = Math.round(nx * 100);
      const yPct = Math.round(ny * 100);
      if ($(`tplTitle${drag.tplKey}X`)) $(`tplTitle${drag.tplKey}X`).value = String(xPct);
      if ($(`tplTitle${drag.tplKey}Y`)) $(`tplTitle${drag.tplKey}Y`).value = String(yPct);
      const valEl = $(`valTplTitle${drag.tplKey}`);
      if (valEl) valEl.textContent = `X ${xPct}% • Y ${yPct}%`;
      return;
    }
    // Free drag across FULL 9:16 canvas (can move freely above/below the 4:3 box; horizontal width stays safely inside video!)
    const nx = Math.max(0, Math.min(1, (pt.x + drag.offX) / Math.max(1, cvs.width)));
    const ny = Math.max(0, Math.min(1, (pt.y + drag.offY) / Math.max(1, cvs.height)));
    const rx = Number(nx.toFixed(4));
    const ry = Number(ny.toFixed(4));
    if (drag.tc.isSubtitle) {
      for (const tc of getSubtitleTargets()) {
        tc.posX = rx;
        tc.posY = ry;
      }
    } else {
      drag.tc.posX = rx;
      drag.tc.posY = ry;
    }
    engine.renderCurrentFrame();
    const xPct = Math.round(nx * 100);
    const yPct = Math.round(ny * 100);
    if ($('subPosX')) $('subPosX').value = String(xPct);
    if ($('subPosY')) $('subPosY').value = String(yPct);
    if ($('subPosValue')) $('subPosValue').textContent = `X ${xPct}% • Y ${yPct}%`;
    if ($('insTextX')) $('insTextX').value = String(xPct);
    if ($('insTextY')) $('insTextY').value = String(yPct);
    if ($('valInsTextX')) $('valInsTextX').textContent = `${xPct}%`;
    if ($('valInsTextY')) $('valInsTextY').textContent = `${yPct}%`;
  });

  const finish = () => {
    if (!drag) return;
    const wasTpl = Boolean(drag.tpl);
    drag = null;
    if (wasTpl) {
      renderTemplateControls();
      engine.renderCurrentFrame();
      return;
    }
    store.emit('subtitles');
  };
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
}

function bindPreviewControls() {
  const stage = $('previewStage');
  if (stage && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => updatePreviewViewportSize()).observe(stage);
  }
  window.addEventListener('resize', updatePreviewViewportSize);

  $('previewZoomSelect')?.addEventListener('change', (e) => {
    setPreviewZoom(e.target.value === 'fit' ? 'fit' : Number(e.target.value));
  });

  const zoomSteps = [0.5, 0.75, 1, 1.25, 1.5, 2];
  $('btnPreviewZoomIn')?.addEventListener('click', () => {
    const cur = previewZoomMode === 'fit' ? 1 : Number(previewZoomMode);
    const next = zoomSteps.find((z) => z > cur + 0.01) || 2;
    setPreviewZoom(next);
  });
  $('btnPreviewZoomOut')?.addEventListener('click', () => {
    const cur = previewZoomMode === 'fit' ? 1 : Number(previewZoomMode);
    const prev = [...zoomSteps].reverse().find((z) => z < cur - 0.01) || 0.5;
    setPreviewZoom(prev);
  });

  // Mouse wheel over preview stage zooms smoothly!
  stage?.addEventListener('wheel', (e) => {
    e.preventDefault();
    const cur = previewZoomMode === 'fit' ? 1 : Number(previewZoomMode);
    const next = Math.max(0.35, Math.min(2.5, Number((cur * (e.deltaY < 0 ? 1.12 : 0.89)).toFixed(2))));
    setPreviewZoom(next);
  }, { passive: false });

  // Double-click preview stage resets back to Fit
  stage?.addEventListener('dblclick', (e) => {
    if (e.target.closest('button')) return;
    setPreviewZoom('fit');
  });

  // Drag to pan when zoomed in
  let panDrag = null;
  stage?.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    const scale = previewZoomMode === 'fit' ? 1 : Number(previewZoomMode);
    if (scale <= 1.01) return;
    panDrag = { sx: e.clientX, sy: e.clientY, ox: previewPanX, oy: previewPanY };
    stage.classList.add('panning');
  });
  window.addEventListener('pointermove', (e) => {
    if (!panDrag) return;
    previewPanX = panDrag.ox + (e.clientX - panDrag.sx);
    previewPanY = panDrag.oy + (e.clientY - panDrag.sy);
    updatePreviewViewportSize();
  });
  window.addEventListener('pointerup', () => {
    if (!panDrag) return;
    panDrag = null;
    stage?.classList.remove('panning');
  });

  // TikTok Safe-Zone overlay toggle
  $('btnToggleSafeZone')?.addEventListener('click', () => {
    const ov = $('tiktokSafeOverlay');
    if (!ov) return;
    const nowOn = ov.classList.toggle('hidden') === false;
    $('btnToggleSafeZone').classList.toggle('active', nowOn);
    showToast(nowOn ? 'Đã bật khung an toàn TikTok (chỉ hiển thị xem trước)' : 'Đã tắt khung an toàn TikTok');
  });

  // Fullscreen toggle
  $('btnPreviewFullscreen')?.addEventListener('click', () => {
    const panel = $('previewPanel');
    if (!panel) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      panel.requestFullscreen?.().catch(() => {});
    }
  });
}

const CENSOR_CFG_STORAGE_KEY = 'promptcut_censor_cfg_v1';
let censorSaveTimer = null;

function persistCensorConfigPermanent(immediate = false) {
  const c = store.project.censorConfig;
  const payload = {
    autoBeep: c.autoBeep !== false,
    maskSubtitle: c.maskSubtitle !== false,
    useDefaultList: c.useDefaultList !== false,
    includeViolence: Boolean(c.includeViolence),
    beepVolume: Math.max(0.05, Math.min(1, Number(c.beepVolume) || 0.4)),
    customWords: normalizeCustomWordsList(c.customWords)
  };
  c.customWords = payload.customWords;
  try {
    localStorage.setItem(CENSOR_CFG_STORAGE_KEY, JSON.stringify(payload));
  } catch { /* ignore */ }

  const doPost = () => {
    fetch('/api/censor/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
      .then((r) => r.ok && $('censorSavedStatus') && ($('censorSavedStatus').textContent = `💾 Đã lưu vĩnh viễn (${payload.customWords.length} từ)`))
      .catch(() => {});
  };

  if (censorSaveTimer) clearTimeout(censorSaveTimer);
  if (immediate) doPost();
  else censorSaveTimer = setTimeout(doPost, 250);
}

function renderCensorWordTags() {
  const wrap = $('censorWordTags');
  const statusEl = $('censorSavedStatus');
  const words = normalizeCustomWordsList(store.project.censorConfig?.customWords);
  if (statusEl) {
    statusEl.textContent = words.length > 0 ? `💾 Đã lưu vĩnh viễn (${words.length} từ)` : 'Chưa thêm từ riêng';
  }
  if (!wrap) return;
  wrap.innerHTML = '';
  for (const w of words) {
    const tag = document.createElement('span');
    tag.className = 'censor-tag';
    tag.innerHTML = `<span>${escapeHtml(w)}</span><button type="button" title="Xóa từ khóa này">×</button>`;
    tag.querySelector('button').addEventListener('click', () => {
      store.project.censorConfig.customWords = words.filter((x) => x !== w);
      persistCensorConfigPermanent(true);
      renderCensorWordTags();
      if (store.project.textClips.length > 0 && (store.project.beepRanges || []).length > 0) {
        detectAndApplySensitiveBeeps(store.project.censorConfig);
      }
      showToast(`Đã xóa từ "${w}" khỏi danh sách vĩnh viễn.`);
    });
    wrap.appendChild(tag);
  }
}

function renderCensorDetectedList() {
  const listEl = $('censorDetectedList');
  const badge = $('censorCountBadge');
  const beeps = store.project.beepRanges || [];
  const activeCount = beeps.filter((b) => b && b.enabled !== false).length;
  if (badge) {
    badge.textContent = activeCount > 0 ? `🔇 ${activeCount} từ Bíp` : '0 từ';
    badge.classList.toggle('clean', activeCount === 0);
  }
  if (!listEl) return;
  if (beeps.length === 0) {
    listEl.innerHTML = '';
    return;
  }
  listEl.innerHTML = '';
  for (const b of beeps) {
    const durSec = Math.max(0.1, (Number(b.end) || 0) - (Number(b.start) || 0));
    const row = document.createElement('div');
    row.className = `censor-row${b.enabled === false ? ' disabled' : ''}`;
    row.innerHTML = `
      <span class="censor-time" title="${Number(b.start).toFixed(2)}s → ${Number(b.end).toFixed(2)}s">${fmtShortMmSs(b.start)}</span>
      <span class="censor-dur">${durSec.toFixed(2)}s</span>
      <span class="censor-word" title="Từ gốc: ${escapeHtml(b.word)}">${escapeHtml(b.word)} <small>→ ${escapeHtml(b.masked || '***')}</small></span>
      <button type="button" class="bgm-icon-btn censor-nudge-btn btn-beep-left" title="Dịch Bíp sớm hơn 0.05s">-0.05</button>
      <button type="button" class="bgm-icon-btn censor-nudge-btn btn-beep-right" title="Dịch Bíp trễ hơn 0.05s">+0.05</button>
      <button type="button" class="bgm-icon-btn btn-beep-jump" title="Nghe thử đoạn Bíp này">▶</button>
      <button type="button" class="bgm-icon-btn danger btn-beep-del" title="Bỏ Bíp từ này">✕</button>
    `;
    row.querySelector('.btn-beep-left').addEventListener('click', () => {
      nudgeBeepRange(b.id, -0.05);
      engine.seek(Math.max(0, (Number(b.start) || 0) - 0.35));
    });
    row.querySelector('.btn-beep-right').addEventListener('click', () => {
      nudgeBeepRange(b.id, 0.05);
      engine.seek(Math.max(0, (Number(b.start) || 0) - 0.35));
    });
    row.querySelector('.btn-beep-jump').addEventListener('click', () => {
      engine.seek(Math.max(0, (Number(b.start) || 0) - 0.35));
      engine.play();
    });
    row.querySelector('.btn-beep-del').addEventListener('click', () => {
      toggleOrRemoveBeepRange(b.id, true);
      showToast(`Đã bỏ Bíp cho từ "${b.word}".`);
    });
    listEl.appendChild(row);
  }
}

function bindCensorBeepControls() {
  const applyConfigToUi = (saved) => {
    if (!saved || typeof saved !== 'object') return;
    store.project.censorConfig = {
      autoBeep: saved.autoBeep !== false,
      maskSubtitle: saved.maskSubtitle !== false,
      useDefaultList: saved.useDefaultList !== false,
      includeViolence: Boolean(saved.includeViolence),
      beepVolume: Math.max(0.05, Math.min(1, Number(saved.beepVolume) || 0.4)),
      customWords: normalizeCustomWordsList(saved.customWords)
    };
    const cfg = store.project.censorConfig;
    if ($('censorAutoBeep')) $('censorAutoBeep').checked = cfg.autoBeep;
    if ($('censorMaskSub')) $('censorMaskSub').checked = cfg.maskSubtitle;
    if ($('censorUseDefault')) $('censorUseDefault').checked = cfg.useDefaultList;
    if ($('censorIncludeViolence')) $('censorIncludeViolence').checked = cfg.includeViolence;
    if ($('censorBeepVol')) $('censorBeepVol').value = String(cfg.beepVolume);
    if ($('valCensorBeepVol')) $('valCensorBeepVol').textContent = `${Math.round(cfg.beepVolume * 100)}%`;
    renderCensorWordTags();
  };

  // 1. Instant hydrate from localStorage
  try {
    const localSaved = JSON.parse(localStorage.getItem(CENSOR_CFG_STORAGE_KEY) || 'null');
    if (localSaved) applyConfigToUi(localSaved);
  } catch { /* ignore */ }

  // 2. Sync permanently saved keywords from server disk (.saved-censor-config.json)
  fetch('/api/censor/config')
    .then((r) => r.json())
    .then((data) => {
      if (data?.ok && data.config) {
        const mergedWords = normalizeCustomWordsList([
          ...(data.config.customWords || []),
          ...(store.project.censorConfig.customWords || [])
        ]);
        applyConfigToUi({ ...data.config, customWords: mergedWords });
        if (mergedWords.length !== (data.config.customWords || []).length) {
          persistCensorConfigPermanent(true);
        }
      } else if ((store.project.censorConfig.customWords || []).length > 0) {
        persistCensorConfigPermanent(true);
      }
    })
    .catch(() => {});

  const saveCfgFromUi = (immediate = false) => {
    const c = store.project.censorConfig;
    c.autoBeep = Boolean($('censorAutoBeep')?.checked);
    c.maskSubtitle = Boolean($('censorMaskSub')?.checked);
    c.useDefaultList = Boolean($('censorUseDefault')?.checked);
    c.includeViolence = Boolean($('censorIncludeViolence')?.checked);
    c.beepVolume = Math.max(0.05, Math.min(1, Number($('censorBeepVol')?.value) || 0.4));
    if ($('valCensorBeepVol')) $('valCensorBeepVol').textContent = `${Math.round(c.beepVolume * 100)}%`;
    persistCensorConfigPermanent(immediate);
  };

  const addCustomWordsFromInput = () => {
    const inp = $('censorCustomWords');
    if (!inp) return;
    const incoming = normalizeCustomWordsList(inp.value);
    if (incoming.length === 0) return;
    const before = normalizeCustomWordsList(store.project.censorConfig.customWords);
    const merged = normalizeCustomWordsList([...before, ...incoming]);
    const addedCount = merged.length - before.length;
    store.project.censorConfig.customWords = merged;
    inp.value = '';
    persistCensorConfigPermanent(true);
    renderCensorWordTags();
    if (store.project.textClips.length > 0) {
      const res = detectAndApplySensitiveBeeps(store.project.censorConfig);
      showToast(
        addedCount > 0
          ? `💾 Đã lưu vĩnh viễn ${addedCount} từ mới & quét lại (${res.count} từ Bíp)!`
          : `Từ khóa đã có sẵn • Đã quét lại (${res.count} từ Bíp).`,
        'success'
      );
    } else {
      showToast(
        addedCount > 0 ? `💾 Đã lưu vĩnh viễn ${addedCount} từ khóa nhạy cảm!` : 'Từ khóa này đã có sẵn trong danh sách đã lưu.',
        'success'
      );
    }
  };

  $('btnAddCensorWord')?.addEventListener('click', addCustomWordsFromInput);
  $('censorCustomWords')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addCustomWordsFromInput();
    }
  });

  $('censorAutoBeep')?.addEventListener('change', () => saveCfgFromUi(true));
  $('censorUseDefault')?.addEventListener('change', () => {
    saveCfgFromUi(true);
    if (store.project.textClips.length > 0) detectAndApplySensitiveBeeps(store.project.censorConfig);
  });
  $('censorIncludeViolence')?.addEventListener('change', () => {
    saveCfgFromUi(true);
    if (store.project.textClips.length > 0) detectAndApplySensitiveBeeps(store.project.censorConfig);
  });
  $('censorMaskSub')?.addEventListener('change', () => {
    saveCfgFromUi(true);
    if ((store.project.beepRanges || []).length > 0) {
      detectAndApplySensitiveBeeps(store.project.censorConfig);
    }
  });
  $('censorBeepVol')?.addEventListener('input', () => saveCfgFromUi(false));
  $('btnTestBeep')?.addEventListener('click', () => {
    playTestBeepSound(Number($('censorBeepVol')?.value) || 0.4, 0.25);
  });

  $('btnScanBeep')?.addEventListener('click', () => {
    // Auto-save any typed word left in the input box before scanning!
    if ($('censorCustomWords')?.value.trim()) {
      addCustomWordsFromInput();
      return;
    }
    saveCfgFromUi(true);
    if (store.project.textClips.length === 0) {
      return showToast('Chưa có phụ đề nào để quét! Hãy chạy Whisper tạo Sub trước nhé.', 'error');
    }
    const res = detectAndApplySensitiveBeeps(store.project.censorConfig);
    if (res.count > 0) {
      showToast(`🔇 Đã phát hiện ${res.count} từ nhạy cảm và lắp Bíp chính xác từng từ!`, 'success');
    } else {
      showToast('Không phát hiện từ nhạy cảm nào khớp danh sách hiện tại.', 'info');
    }
  });

  $('btnClearBeep')?.addEventListener('click', () => {
    if ((store.project.beepRanges || []).length === 0) {
      return showToast('Hiện chưa có đoạn Bíp nào.');
    }
    clearSensitiveBeeps();
    showToast('Đã bỏ toàn bộ tiếng Bíp & khôi phục chữ gốc trên phụ đề!', 'success');
  });

  renderCensorWordTags();
  renderCensorDetectedList();
}

// Boot
initPresetGrids();
bindPreviewControls();
bindPreviewTextDrag();
bindMultiPartAiCutter();
bindBgmControls();
bindVideoInspector();
bindSubtitleControls();
bindCensorBeepControls();
bindTemplateControls();
renderAll('init');
// Re-render canvas once Google Fonts (Anton, Bebas Neue...) finish loading
document.fonts?.ready?.then(() => engine.renderCurrentFrame());

// Detect server capabilities (faster-whisper Linux/Windows, Render env, server GEMINI_API_KEY, FFmpeg GPU)
getSystemCapabilities().then((caps) => {
  store.serverCapabilities = caps;
  if (caps.isRender && caps.defaultWhisperModel && $('subWhisperModel')) {
    $('subWhisperModel').value = caps.defaultWhisperModel;
  }
  if (!caps.fasterWhisper && $('subEngine')) {
    $('subEngine').value = 'cloud';
    $('subEngine').dispatchEvent(new Event('change'));
  }
  if ((caps.isRender || !caps.nvenc) && $('exportMode')) {
    $('exportMode').value = 'webcodecs';
    $('exportGpuWorkersGroup')?.classList.add('hidden');
  }
  renderApiBadge();
}).catch(() => {});
