import {
  store,
  ASPECT_RATIOS,
  MOTION_EFFECTS,
  COLOR_FILTERS,
  TRANSITIONS,
  TRANSITION_META_MAP,
  getTransitionSpec,
  TEXT_STYLES,
  API_MODELS,
  formatTime,
  nextId,
  createTextClip,
  createDefaultTemplate,
  createDefaultBgVideo,
  createDefaultVoiceFilter,
  VOICE_FILTER_PRESETS,
  TEMPLATE_TOPICS,
  BUILTIN_TEMPLATES,
  TITLE_STYLE_PRESETS,
  SUBTITLE_STYLE_PRESETS,
  saveApiConfig,
  evaluateOverlayState,
  generateOverlayKeyframes,
  upsertOverlayKeyframe,
  removeOverlayKeyframe,
  findOverlayKeyframeNear
} from './state.js';
import { importFiles, addMediaToTimeline, addMediaAsOverlay, importOverlayFiles, restoreOverlayLayersFromDefault, generateDemoVideo, importBgmFiles, applyBgmFromUrl, DEFAULT_BGM_VOL } from './media.js';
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
  syncOverlayPlayheadUi();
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
    renderOverlayPanel();
    renderBgmSlot();
    renderSubtitleList();
    renderCensorDetectedList();
    renderTemplateControls();
    renderInspector();
    syncSubtitlePosSliders();
    if (reason === 'subtitles') saveSubtitleCache();
    highlightActivePresets();
    if (!partEditSyncMode && !isApplyingPartEdits && activePreviewPartId && reason !== 'init') {
      saveActivePartEditsIfNeeded(activePreviewPartId);
    }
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

// Toggle: true = Đồng bộ chỉnh sửa (Khung, Title, Sub, Video) sang tất cả các Part; false = Chỉnh riêng từng Part
const PART_EDIT_SYNC_KEY = 'promptcut_part_edit_sync_v1';
let partEditSyncMode = localStorage.getItem(PART_EDIT_SYNC_KEY) !== '0';
let sharedPartBaseEdits = null;
let isApplyingPartEdits = false;

const PER_PART_TEXT_TEMPLATE_KEYS = new Set([
  'partText',
  'titleTop',
  'titleBottom',
  'titleHighlights',
  'subtitleHighlights'
]);

function extractPartTemplateSettings(tpl) {
  if (!tpl || typeof tpl !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(tpl)) {
    if (PER_PART_TEXT_TEMPLATE_KEYS.has(k)) continue;
    out[k] = structuredClone(v);
  }
  return out;
}

function captureCurrentPartVisualEdits() {
  const tpl = extractPartTemplateSettings(store.project.template);
  const liveSub = (store.project.textClips || []).find((t) => t && t.isSubtitle);
  const subAppearance = liveSub
    ? {
        posX: liveSub.posX ?? null,
        posY: liveSub.posY ?? null,
        position: liveSub.position || 'bottom',
        fontScale: liveSub.fontScale ?? 1,
        style: liveSub.style || 'viral_red',
        color: liveSub.color || '#ffffff',
        animation: liveSub.animation || 'pop'
      }
    : null;
  const refClip = store.project.videoClips?.[0] || null;
  const videoAppearance = refClip
    ? {
        globalFitMode: store.project.globalFitMode || 'cover',
        fitMode: refClip.fitMode || store.project.globalFitMode || 'cover',
        scale: refClip.scale ?? 1,
        scaleX: refClip.scaleX ?? 1,
        scaleY: refClip.scaleY ?? 1,
        x: refClip.x ?? 0,
        y: refClip.y ?? 0,
        rotation: refClip.rotation ?? 0,
        flipH: Boolean(refClip.flipH),
        flipV: Boolean(refClip.flipV),
        filter: refClip.filter || 'none',
        brightness: refClip.brightness ?? 1,
        contrast: refClip.contrast ?? 1,
        saturation: refClip.saturation ?? 1
      }
    : { globalFitMode: store.project.globalFitMode || 'cover' };
  return { template: tpl, subAppearance, videoAppearance };
}

function applyPartVisualEditsToWorkspace(edits, { render = true } = {}) {
  if (!edits || typeof edits !== 'object') return;
  isApplyingPartEdits = true;
  try {
    if (edits.template && store.project.template) {
      for (const [k, v] of Object.entries(edits.template)) {
        if (PER_PART_TEXT_TEMPLATE_KEYS.has(k)) continue;
        store.project.template[k] = structuredClone(v);
      }
    }
    if (edits.subAppearance) {
      for (const s of (store.project.textClips || [])) {
        if (!s || !s.isSubtitle) continue;
        s.posX = edits.subAppearance.posX ?? null;
        s.posY = edits.subAppearance.posY ?? null;
        s.position = edits.subAppearance.position || 'bottom';
        s.fontScale = edits.subAppearance.fontScale ?? 1;
        s.style = edits.subAppearance.style || 'viral_red';
        s.color = edits.subAppearance.color || '#ffffff';
        s.animation = edits.subAppearance.animation || 'pop';
      }
    }
    if (edits.videoAppearance) {
      const va = edits.videoAppearance;
      if (va.globalFitMode) store.project.globalFitMode = va.globalFitMode;
      for (const c of (store.project.videoClips || [])) {
        if (!c) continue;
        if (va.fitMode !== undefined) c.fitMode = va.fitMode;
        if (va.scale !== undefined) c.scale = va.scale;
        if (va.scaleX !== undefined) c.scaleX = va.scaleX;
        if (va.scaleY !== undefined) c.scaleY = va.scaleY;
        if (va.x !== undefined) c.x = va.x;
        if (va.y !== undefined) c.y = va.y;
        if (va.rotation !== undefined) c.rotation = va.rotation;
        if (va.flipH !== undefined) c.flipH = va.flipH;
        if (va.flipV !== undefined) c.flipV = va.flipV;
        if (va.filter !== undefined) c.filter = va.filter;
        if (va.brightness !== undefined) c.brightness = va.brightness;
        if (va.contrast !== undefined) c.contrast = va.contrast;
        if (va.saturation !== undefined) c.saturation = va.saturation;
      }
    }
    if (render) {
      if ($('globalFitSelect') && store.project.globalFitMode) {
        $('globalFitSelect').value = store.project.globalFitMode;
      }
      renderTemplateControls();
      renderInspector();
      syncSubtitlePosSliders();
      engine.renderCurrentFrame();
    }
  } finally {
    isApplyingPartEdits = false;
  }
}

function arePartEditsEqual(a, b) {
  try {
    return JSON.stringify(a || null) === JSON.stringify(b || null);
  } catch {
    return false;
  }
}

function saveActivePartEditsIfNeeded(rowId = activePreviewPartId) {
  if (isApplyingPartEdits) return;
  const cur = captureCurrentPartVisualEdits();
  if (partEditSyncMode) {
    sharedPartBaseEdits = cur;
    return;
  }
  if (!sharedPartBaseEdits) sharedPartBaseEdits = structuredClone(cur);
  if (!rowId) return;
  const row = multiPartRows.find((r) => r.id === rowId);
  if (!row) return;
  const prevHas = Boolean(row.partEdits);
  if (!arePartEditsEqual(cur, sharedPartBaseEdits)) {
    row.partEdits = cur;
  } else if (prevHas) {
    row.partEdits = null;
  }
  if (Boolean(row.partEdits) !== prevHas) {
    updatePartEditSyncUi();
    document.querySelectorAll('#partPreviewPills .pp-pill').forEach((btn) => {
      if (btn.dataset.rowId === row.id) {
        btn.classList.toggle('has-custom-edits', Boolean(row.partEdits));
      }
    });
  }
}

function getEffectiveEditsForPartRow(row) {
  if (partEditSyncMode) return null;
  return row?.partEdits ? structuredClone(row.partEdits) : (sharedPartBaseEdits ? structuredClone(sharedPartBaseEdits) : null);
}

function updatePartEditSyncUi() {
  const activeIdx = multiPartRows.findIndex((r) => r.id === activePreviewPartId);
  const activeRow = activeIdx >= 0 ? multiPartRows[activeIdx] : null;
  const activeMeta = activeRow ? getRowEffectiveMeta(activeRow, activeIdx) : null;
  const customCount = multiPartRows.filter((r) => Boolean(r?.partEdits)).length;

  const topBtn = $('btnTogglePartEditSync');
  if (topBtn) {
    topBtn.classList.toggle('sync-on', partEditSyncMode);
    topBtn.classList.toggle('sync-off', !partEditSyncMode);
    topBtn.textContent = partEditSyncMode
      ? '🔗 Đồng bộ tất cả'
      : `✂ Chỉnh riêng P${activeMeta?.partNum || 1}`;
    topBtn.title = partEditSyncMode
      ? 'Đang bật ĐỒNG BỘ TẤT CẢ PART: mọi chỉnh sửa khung, Title, Sub, Video áp chung cho mọi Part. Bấm để chuyển sang Chỉnh riêng từng Part.'
      : `Đang bật CHỈNH RIÊNG TỪNG PART${customCount > 0 ? ` (${customCount} Part đã tùy chỉnh riêng)` : ''}: mọi chỉnh sửa chỉ áp cho Part đang chọn. Bấm để bật lại Đồng bộ tất cả Part.`;
  }

  const showApplyAll = !partEditSyncMode || customCount > 0;
  $('btnSyncThisPartToAll')?.classList.toggle('hidden', !showApplyAll);
  $('btnMpSyncCurrentToAll')?.classList.toggle('hidden', !showApplyAll);

  const chk = $('mpPartEditSyncToggle');
  if (chk) chk.checked = partEditSyncMode;
  const lbl = $('mpPartEditSyncLabel');
  if (lbl) {
    lbl.textContent = partEditSyncMode
      ? '🔗 Đồng bộ tất cả Part'
      : `✂ Chỉnh riêng từng Part${customCount > 0 ? ` (${customCount} riêng)` : ''}`;
  }
  $('mpSyncModeBar')?.classList.toggle('per-part-mode', !partEditSyncMode);
}

function setPartEditSyncMode(enabled, { silent = false } = {}) {
  const next = Boolean(enabled);
  if (next === partEditSyncMode) {
    updatePartEditSyncUi();
    return;
  }
  const cur = captureCurrentPartVisualEdits();
  if (!next) {
    // Switching ON -> OFF (entering Per-Part Edit mode): freeze current look as shared baseline for untouched Parts
    sharedPartBaseEdits = cur;
    partEditSyncMode = false;
    try { localStorage.setItem(PART_EDIT_SYNC_KEY, '0'); } catch { /* ignore */ }
    updatePartEditSyncUi();
    renderPartPreviewBar();
    renderMultiPartAiList();
    if (!silent) {
      showToast('✂ Đã bật CHỈNH RIÊNG từng Part — chỉnh khung/Title/Sub/Video chỉ áp cho Part đang chọn!', 'success');
    }
  } else {
    // Switching OFF -> ON (returning to Sync All Parts mode): current edits become global shared look
    sharedPartBaseEdits = cur;
    partEditSyncMode = true;
    try { localStorage.setItem(PART_EDIT_SYNC_KEY, '1'); } catch { /* ignore */ }
    syncSubtitleAppearanceToBase(null, { force: true });
    updatePartEditSyncUi();
    renderPartPreviewBar();
    renderMultiPartAiList();
    if (!silent) {
      showToast('🔗 Đã bật ĐỒNG BỘ tất cả Part — mọi chỉnh sửa áp chung cho toàn bộ các Part!', 'success');
    }
  }
}

function applyCurrentPartEditsToAllParts() {
  const cur = captureCurrentPartVisualEdits();
  sharedPartBaseEdits = cur;
  for (const r of multiPartRows) {
    if (r) r.partEdits = null;
  }
  syncSubtitleAppearanceToBase(null, { force: true });
  if (isSnapshotValidForCurrentProject() && cur.videoAppearance) {
    const va = cur.videoAppearance;
    multiPartSourceSnapshot.videoClips = multiPartSourceSnapshot.videoClips.map((sc) => ({
      ...sc,
      fitMode: va.fitMode ?? sc.fitMode,
      scale: va.scale ?? sc.scale,
      scaleX: va.scaleX ?? sc.scaleX,
      scaleY: va.scaleY ?? sc.scaleY,
      x: va.x ?? sc.x,
      y: va.y ?? sc.y,
      rotation: va.rotation ?? sc.rotation,
      flipH: va.flipH ?? sc.flipH,
      flipV: va.flipV ?? sc.flipV,
      filter: va.filter ?? sc.filter,
      brightness: va.brightness ?? sc.brightness,
      contrast: va.contrast ?? sc.contrast,
      saturation: va.saturation ?? sc.saturation
    }));
  }
  updatePartEditSyncUi();
  renderPartPreviewBar();
  renderMultiPartAiList();
  showToast(`📋 Đã đồng bộ chỉnh sửa (Khung, Title, Sub, Video) của Part hiện tại sang tất cả ${multiPartRows.length} Part!`, 'success');
}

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

function getBaseSourceForParts({ forceGlobalSync = false } = {}) {
  if (isSnapshotValidForCurrentProject()) {
    // In Sync All mode: sync latest visual framing from current timeline clip so Parts 2..N stay in sync.
    // In Per-Part mode: use sharedPartBaseEdits.videoAppearance so one Part's custom crop/zoom never leaks into untouched Parts!
    const refClip = (partEditSyncMode || forceGlobalSync)
      ? (store.project.videoClips[0] || null)
      : (sharedPartBaseEdits?.videoAppearance || null);
    const syncedClips = multiPartSourceSnapshot.videoClips.map((sc) => {
      if (!refClip) return sc;
      if (refClip.mediaId && sc.mediaId !== refClip.mediaId) return sc;
      return {
        ...sc,
        fitMode: refClip.fitMode || store.project.globalFitMode || sc.fitMode || 'cover',
        scale: refClip.scale ?? sc.scale ?? 1,
        scaleX: refClip.scaleX ?? sc.scaleX ?? 1,
        scaleY: refClip.scaleY ?? sc.scaleY ?? 1,
        x: refClip.x ?? sc.x ?? 0,
        y: refClip.y ?? sc.y ?? 0,
        rotation: refClip.rotation ?? sc.rotation ?? 0,
        flipH: refClip.flipH ?? sc.flipH ?? false,
        flipV: refClip.flipV ?? sc.flipV ?? false,
        filter: refClip.filter ?? sc.filter ?? 'none',
        brightness: refClip.brightness ?? sc.brightness ?? 1,
        contrast: refClip.contrast ?? sc.contrast ?? 1,
        saturation: refClip.saturation ?? sc.saturation ?? 1
      };
    });
    const computed = computeVideoClipLayout(syncedClips);
    if (partEditSyncMode || forceGlobalSync) {
      syncSubtitleAppearanceToBase();
    }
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

// Sync the user's latest subtitle layout/style (posX, posY, position, fontScale, style, color, animation)
// from the active Part back into multiPartSourceSnapshot.textClips when Sync All Parts mode is ON.
// When Per-Part Edit mode is active, keep edits isolated to the active Part (unless force=true).
function syncSubtitleAppearanceToBase(explicitBase = null, { force = false } = {}) {
  const liveSub = (store.project.textClips || []).find((t) => t && t.isSubtitle);
  if (!liveSub) return null;
  const tpl = {
    posX: liveSub.posX ?? null,
    posY: liveSub.posY ?? null,
    position: liveSub.position || 'bottom',
    fontScale: liveSub.fontScale ?? 1,
    style: liveSub.style || 'viral_red',
    color: liveSub.color || '#ffffff',
    animation: liveSub.animation || 'pop'
  };
  if (!partEditSyncMode && !force) {
    saveActivePartEditsIfNeeded(activePreviewPartId);
    return sharedPartBaseEdits?.subAppearance || null;
  }
  const targets = [];
  if (explicitBase && Array.isArray(explicitBase.origSubs)) targets.push(explicitBase.origSubs);
  if (multiPartSourceSnapshot && Array.isArray(multiPartSourceSnapshot.textClips)) {
    targets.push(multiPartSourceSnapshot.textClips);
  }
  for (const list of targets) {
    for (const s of list) {
      if (!s || !s.isSubtitle) continue;
      s.posX = tpl.posX;
      s.posY = tpl.posY;
      s.position = tpl.position;
      s.fontScale = tpl.fontScale;
      s.style = tpl.style;
      s.color = tpl.color;
      s.animation = tpl.animation;
    }
  }
  return tpl;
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

    // visual_remix timestamps are in original source-video time (applied AFTER visual_censor & BEFORE 9:16 canvas/titles/subs!)
    const hasExplicitPartVrs = Boolean(partMeta && Array.isArray(partMeta.visualRemix));
    const sourceVrs = hasExplicitPartVrs
      ? partMeta.visualRemix
      : (Array.isArray(item.clip.visualRemixes) ? item.clip.visualRemixes : []);
    const mergedVrs = [];
    const seenVr = new Set();
    for (const vr of sourceVrs) {
      if (!vr || typeof vr !== 'object') continue;
      if (vr.end <= copy.trimStart + 0.02 || vr.start >= copy.trimEnd - 0.02) continue;
      const key = `${vr.action}_${vr.start}_${vr.end}_${vr.zoom ?? ''}_${vr.pan ?? ''}_${vr.from ?? ''}_${vr.to ?? ''}`;
      if (seenVr.has(key)) continue;
      seenVr.add(key);
      mergedVrs.push(structuredClone(vr));
    }
    copy.visualRemixes = mergedVrs;
    newVideoClips.push(copy);
  }
  // First sync any manual subtitle position/scale/style tweaks from the active Part into base.origSubs & snapshot!
  const liveSubTpl = syncSubtitleAppearanceToBase(base);
  for (const tc of (base.origSubs || [])) {
    const ts = Number(tc.start) || 0;
    const te = ts + Math.max(0.1, Number(tc.duration) || 1);
    const ovS = Math.max(startSec, ts);
    const ovE = Math.min(endSec, te);
    if (ovE - ovS < 0.08) continue;
    const subCopy = structuredClone(tc);
    if (liveSubTpl && subCopy.isSubtitle) {
      subCopy.posX = liveSubTpl.posX;
      subCopy.posY = liveSubTpl.posY;
      subCopy.position = liveSubTpl.position;
      subCopy.fontScale = liveSubTpl.fontScale;
      subCopy.style = liveSubTpl.style;
      subCopy.color = liveSubTpl.color;
      subCopy.animation = liveSubTpl.animation;
    }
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
  const actualOutDur = newVideoClips.length > 0
    ? newVideoClips.reduce((acc, c) => acc + Math.max(0.05, (c.trimEnd - c.trimStart) / (c.speed || 1)), 0)
    : (endSec - startSec) / spd;
  return { videoClips: newVideoClips, textClips: newSubs, beepRanges: newBeeps, outDuration: actualOutDur };
}

// Slice 1 or MULTIPLE discontiguous segments [{ start, end }, ...] into ONE stitched Part (with synced subtitles & beeps!)
function slicePartSegmentsFromBase(base, segments, partSpd = 1, partMeta = null, partLabelPrefix = '') {
  const validSegs = (Array.isArray(segments) ? segments : [])
    .map((seg) => ({
      start: Math.max(0, Number(seg.start) || 0),
      end: Math.min(base.total, Number(seg.end) || 0),
      transitionIn: seg.transitionIn || null,
      transitionOut: seg.transitionOut || null
    }))
    .filter((seg) => seg.end > seg.start + 0.05);
  if (validSegs.length === 0) {
    return { videoClips: [], textClips: [], beepRanges: [], outDuration: 0 };
  }

  const allVideoClips = [];
  const allSubs = [];
  const allBeeps = [];
  const segTimelineStarts = [];
  let cursor = 0;

  for (let si = 0; si < validSegs.length; si++) {
    const seg = validSegs[si];
    const segMeta = partMeta
      ? (validSegs.length > 1 ? { ...structuredClone(partMeta), segIndex: si, segCount: validSegs.length } : structuredClone(partMeta))
      : null;
    const prefix = partLabelPrefix
      ? (validSegs.length > 1 ? `${partLabelPrefix} (${si + 1}/${validSegs.length})` : partLabelPrefix)
      : '';
    const sliced = slicePartFromBase(base, seg.start, seg.end, partSpd, segMeta, prefix);
    if (sliced.videoClips.length === 0) {
      segTimelineStarts.push(cursor);
      continue;
    }

    // Attach JSON/Part transition between stitched segments (accepts both object and string transition_out/in!)
    let overlapIn = 0;
    if (si === 0) {
      sliced.videoClips[0].transitionIn = { type: 'none', duration: 0 };
    } else {
      const rawTrans = seg.transitionIn || validSegs[si - 1]?.transitionOut || partMeta?.defaultTransition || null;
      const transObj = typeof rawTrans === 'string' ? { type: rawTrans } : rawTrans;
      if (transObj && transObj.type && transObj.type !== 'none') {
        const spec = getTransitionSpec(transObj, si);
        if (spec.type && spec.type !== 'none') {
          sliced.videoClips[0].transitionIn = {
            type: spec.type,
            duration: spec.duration,
            direction: spec.direction,
            sfx: spec.sfx,
            sfxVolume: spec.sfxVolume
          };
          if (spec.group === 'A' && spec.duration > 0.02 && allVideoClips.length > 0) {
            const prevClip = allVideoClips[allVideoClips.length - 1];
            const prevDur = Math.max(0.05, (prevClip.trimEnd - prevClip.trimStart) / (prevClip.speed || 1));
            const curDur = Math.max(0.05, (sliced.videoClips[0].trimEnd - sliced.videoClips[0].trimStart) / (sliced.videoClips[0].speed || 1));
            overlapIn = Math.min(spec.duration, prevDur / 3, curDur / 3);
          }
        } else {
          sliced.videoClips[0].transitionIn = { type: 'none', duration: 0 };
        }
      } else {
        sliced.videoClips[0].transitionIn = { type: 'none', duration: 0 };
      }
    }

    const segTimelineStart = Math.max(0, cursor - overlapIn);
    segTimelineStarts.push(segTimelineStart);
    allVideoClips.push(...sliced.videoClips);
    for (const tc of sliced.textClips) {
      tc.start = Number((segTimelineStart + tc.start).toFixed(3));
      if (Array.isArray(tc.words)) {
        tc.words = tc.words.map((w) => ({
          ...w,
          start: Number((segTimelineStart + w.start).toFixed(3)),
          end: Number((segTimelineStart + w.end).toFixed(3))
        }));
      }
      allSubs.push(tc);
    }
    for (const b of (sliced.beepRanges || [])) {
      allBeeps.push({
        ...b,
        start: Number((segTimelineStart + b.start).toFixed(3)),
        end: Number((segTimelineStart + b.end).toFixed(3))
      });
    }
    cursor = segTimelineStart + sliced.outDuration;
  }

  // Inject explicit millisecond censor ranges from JSON part.censor for BOTH single-segment & multi-segment Parts
  // using exact segTimelineStarts (aligned with Group A overlapIn!).
  if (Array.isArray(partMeta?.censor) && partMeta.censor.length > 0) {
    const spd = Math.max(0.25, Math.min(4, Number(partSpd) || 1));
    for (let si = 0; si < validSegs.length; si++) {
      const seg = validSegs[si];
      const segStartOut = segTimelineStarts[si] ?? 0;
      for (const cItem of partMeta.censor) {
        if (!cItem || typeof cItem !== 'object') continue;
        const cs = parseTimeToken(cItem.start, { allowPlainNumber: true });
        const ce = parseTimeToken(cItem.end, { allowPlainNumber: true });
        if (cs === null || ce === null || ce <= cs + 0.02) continue;
        const ovS = Math.max(seg.start, cs);
        const ovE = Math.min(seg.end, ce);
        if (ovE - ovS < 0.02) continue;
        const bStart = Math.max(0, segStartOut + (ovS - seg.start) / spd - 0.04);
        const bEnd = Math.max(bStart + 0.20, segStartOut + (ovE - seg.start) / spd + 0.04);
        allBeeps.push({
          id: nextId('beep'),
          start: Number(bStart.toFixed(3)),
          end: Number(bEnd.toFixed(3)),
          word: String(cItem.word || 'censor'),
          masked: '***',
          clipId: '',
          enabled: true,
          source: 'json'
        });
      }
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
      .map((seg) => ({
        start: Math.max(0, seg.start),
        end: Math.min(base.total, seg.end),
        transitionIn: seg.transitionIn || null,
        transitionOut: seg.transitionOut || null
      }))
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
          end: parseFlexibleTimeSec(seg.end),
          transitionIn: seg.transitionIn || null,
          transitionOut: seg.transitionOut || null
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
    visualRemix: Array.isArray(row?.visualRemix) ? row.visualRemix : [],
    titleHighlights: Array.isArray(row?.titleHighlights) ? row.titleHighlights : [],
    subtitleHighlights: Array.isArray(row?.subtitleHighlights) ? row.subtitleHighlights : [],
    defaultTransition: row?.defaultTransition || null,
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

function applyPartTitleToCanvas(partNum, titleTop, titleBottom, titleHighlights = null, subtitleHighlights = null) {
  if (!store.project.template) return;
  captureBaseTemplateIfNeeded();
  store.project.template.partText = `PART ${partNum}`;
  store.project.template.titleTop = titleTop || partPreviewBaseTemplate?.titleTop || store.project.template.titleTop;
  store.project.template.titleBottom = titleBottom || partPreviewBaseTemplate?.titleBottom || store.project.template.titleBottom;
  if (Array.isArray(titleHighlights)) {
    store.project.template.titleHighlights = structuredClone(titleHighlights);
  }
  if (Array.isArray(subtitleHighlights)) {
    store.project.template.subtitleHighlights = structuredClone(subtitleHighlights);
  }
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
  if (activePreviewPartId && activePreviewPartId !== pm.rowId) {
    saveActivePartEditsIfNeeded(activePreviewPartId);
  }
  lastAutoSyncedPartRowId = pm.rowId;
  const rowIdx = multiPartRows.findIndex((r) => r.id === pm.rowId);
  const row = rowIdx >= 0 ? multiPartRows[rowIdx] : null;
  const meta = row ? getRowEffectiveMeta(row, rowIdx) : {
    partNum: pm.partIdx || 1,
    titleTop: pm.titleTop || '',
    titleBottom: pm.titleBottom || ''
  };
  activePreviewPartId = pm.rowId;
  if (!partEditSyncMode) {
    const targetEdits = row?.partEdits || sharedPartBaseEdits;
    if (targetEdits) applyPartVisualEditsToWorkspace(targetEdits, { render: false });
  }
  applyPartTitleToCanvas(meta.partNum, meta.titleTop, meta.titleBottom, meta.titleHighlights, meta.subtitleHighlights);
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
    const hasCustom = Boolean(row.partEdits);
    btn.dataset.rowId = row.id;
    btn.className = `pp-pill${row.id === activePreviewPartId ? ' active' : ''}${hasCustom ? ' has-custom-edits' : ''}`;
    btn.title = `Xem trước PART ${meta.partNum}${star}${hasCustom ? ' [🎨 Có chỉnh riêng]' : ''}: ${meta.segments.map((sg) => `${fmtShortMmSs(sg.start)}→${fmtShortMmSs(sg.end)}`).join(' + ')} (${durSec.toFixed(1)}s • ${meta.speed}x)${meta.titleBottom ? ` • ${meta.titleBottom}` : ''}`;
    btn.innerHTML = `PART ${meta.partNum}${star}${hasCustom ? ' 🎨' : ''}<small>${fmtShortMmSs(meta.start)}→${fmtShortMmSs(meta.end)}${segTag} (${Math.round(durSec)}s)</small>`;
    btn.addEventListener('click', () => previewMultiPartRow(row.id, { autoPlay: false }));
    pillsEl.appendChild(btn);
  }
  updatePartEditSyncUi();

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

  // Save previous Part's edits before switching to another Part (crucial for Per-Part Edit mode!)
  if (activePreviewPartId && activePreviewPartId !== row.id) {
    saveActivePartEditsIfNeeded(activePreviewPartId);
  } else if (!partEditSyncMode && !sharedPartBaseEdits) {
    sharedPartBaseEdits = captureCurrentPartVisualEdits();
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
      if (!partEditSyncMode) {
        const targetEdits = row.partEdits || sharedPartBaseEdits;
        if (targetEdits) applyPartVisualEditsToWorkspace(targetEdits, { render: false });
      }
      applyPartTitleToCanvas(meta.partNum, meta.titleTop, meta.titleBottom, meta.titleHighlights, meta.subtitleHighlights);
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
    .map((sg) => ({
      start: Math.max(0, sg.start),
      end: Math.min(base.total, sg.end),
      transitionIn: sg.transitionIn || null,
      transitionOut: sg.transitionOut || null
    }))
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
    { rowId: row.id, partIdx: meta.partNum, rawStart: clampedS, rawEnd: clampedE, partSpeed: meta.speed, titleTop: meta.titleTop, titleBottom: meta.titleBottom, titleHighlights: meta.titleHighlights, subtitleHighlights: meta.subtitleHighlights, censor: meta.censor, visualCensor: meta.visualCensor, visualRemix: meta.visualRemix, defaultTransition: meta.defaultTransition || null },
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
  isApplyingPartEdits = true;
  try {
    if (!partEditSyncMode) {
      const targetEdits = row.partEdits || sharedPartBaseEdits;
      if (targetEdits) applyPartVisualEditsToWorkspace(targetEdits, { render: false });
    }
    applyPartTitleToCanvas(meta.partNum, meta.titleTop, meta.titleBottom, meta.titleHighlights, meta.subtitleHighlights);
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
  } finally {
    isApplyingPartEdits = false;
  }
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
      .map((sg) => ({
        start: Math.max(0, sg.start),
        end: Math.min(total, sg.end),
        transitionIn: sg.transitionIn || null,
        transitionOut: sg.transitionOut || null
      }))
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
        visualCensor: meta.visualCensor || [],
        visualRemix: meta.visualRemix || [],
        titleHighlights: meta.titleHighlights || [],
        subtitleHighlights: meta.subtitleHighlights || [],
        defaultTransition: meta.defaultTransition || null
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
        visualCensor: part.visualCensor || [],
        visualRemix: part.visualRemix || [],
        titleHighlights: part.titleHighlights || [],
        subtitleHighlights: part.subtitleHighlights || [],
        defaultTransition: part.defaultTransition || null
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
  applyPartTitleToCanvas(validParts[0].partNum, validParts[0].titleTop, validParts[0].titleBottom, validParts[0].titleHighlights, validParts[0].subtitleHighlights);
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
    visualRemix: Array.isArray(spec.visualRemix) ? spec.visualRemix : [],
    titleHighlights: Array.isArray(spec.titleHighlights) ? spec.titleHighlights : [],
    subtitleHighlights: Array.isArray(spec.subtitleHighlights) ? spec.subtitleHighlights : [],
    defaultTransition: spec.defaultTransition || null,
    caption: spec.caption || '',
    hashtags: spec.hashtags || ''
  }));
  multiPartRows = newRows;
  activePreviewPartId = newRows[0].id;
  sharedPartBaseEdits = captureCurrentPartVisualEdits();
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
    if (rs.auto_captions_position) {
      const posKey = String(rs.auto_captions_position).toLowerCase();
      // Lowered ~70px cleanly into the bottom dark bar below the 16:9/4:3 frame!
      const vpRef = engine.getTemplateViewport(1080, 1920);
      const bottomBarY = vpRef.enabled
        ? Math.min(0.88, Math.max(0.73, (vpRef.y + vpRef.h + 70) / 1920))
        : 0.88;
      const targetY = posKey.includes('bottom') ? bottomBarY : posKey.includes('top') ? 0.14 : 0.5;
      if ($('subPosX')) $('subPosX').value = '50';
      if ($('subPosY')) $('subPosY').value = String(Math.round(targetY * 100));
      if ($('subPosValue')) $('subPosValue').textContent = `X 50% • Y ${Math.round(targetY * 100)}%`;
      if (store.project.textClips.length > 0) {
        for (const tc of getSubtitleTargets()) {
          tc.posX = 0.5;
          tc.posY = Number(targetY.toFixed(4));
        }
        syncSubtitlePosSliders();
      }
    }
  }
  if (meta.titleHighlightSettings && typeof meta.titleHighlightSettings === 'object' && store.project.template) {
    store.project.template.titleHighlightSettings = {
      ...(store.project.template.titleHighlightSettings || {}),
      ...meta.titleHighlightSettings
    };
  }
  if (meta.antiUnoriginal && typeof meta.antiUnoriginal === 'object') {
    store.project.antiUnoriginal = {
      ...(store.project.antiUnoriginal || {}),
      ...meta.antiUnoriginal
    };
    if ($('exportAntiHash')) $('exportAntiHash').checked = meta.antiUnoriginal.enabled !== false;
    if ($('exportAutoSilenceTrim')) $('exportAutoSilenceTrim').checked = Boolean(meta.antiUnoriginal.autoSilenceTrim);
    if (meta.antiUnoriginal.autoSmartFlip !== undefined && $('exportAutoSmartFlip')) {
      $('exportAutoSmartFlip').checked = Boolean(meta.antiUnoriginal.autoSmartFlip);
    }
  }
  renderTemplateControls();

  // 3. Honor render_settings.strict_beep & collect any string censor keywords from JSON parts into permanent custom censor words
  if (rs && (rs.strict_beep === true || rs.strictBeep === true || rs.auto_beep === true)) {
    store.project.censorConfig.autoBeep = true;
    store.project.censorConfig.maskSubtitle = true;
    store.project.censorConfig.useDefaultList = true;
    if ($('censorAutoBeep')) $('censorAutoBeep').checked = true;
    if ($('censorMaskSub')) $('censorMaskSub').checked = true;
    if ($('censorUseDefault')) $('censorUseDefault').checked = true;
    persistCensorConfigPermanent(true);
  }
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
    const totalVrCount = items.reduce((sum, x) => sum + (x.spec.visualRemix?.length || 0), 0);
    const totalTransCount = items.reduce((sum, x) => {
      const segs = x.spec.segments || [];
      let cnt = 0;
      for (let si = 1; si < segs.length; si++) {
        const tr = segs[si].transitionIn || segs[si - 1]?.transitionOut || x.spec.defaultTransition;
        if (tr && tr.type && tr.type !== 'none') cnt++;
      }
      return sum + cnt;
    }, 0);
    if ($('mpCutSourceBadge')) {
      $('mpCutSourceBadge').textContent = `🎯 JSON ${items.length} Part${multiSegCount ? ` (${multiSegCount} ghép đoạn)` : ''}${totalTransCount ? ` • ✨ ${totalTransCount} chuyển cảnh` : ''}${totalVrCount ? ` • 🪞 ${totalVrCount} remix` : ''}${totalVcCount ? ` • 🛡️ ${totalVcCount} che hình` : ''} • Note ✓`;
    }
    showToast(
      `🎯 Đã nạp JSON ${items.length} Part${totalTransCount ? ` + ${totalTransCount} chuyển cảnh` : ''}${totalVrCount ? ` + ${totalVrCount} visual_remix` : ''}${totalVcCount ? ` + ${totalVcCount} lớp che hình` : ''}${noteText ? ' & đẩy Caption + Hashtag vào ô Note!' : '!'}`,
      'success'
    );
    // Auto-snap segment cut points to word/sentence boundaries via local Whisper (non-blocking) so words are NEVER chopped at start/splice/end!
    if (autoCut && (store.project.videoClips.length > 0 || getPrimarySourceVideoMedia())) {
      snapMultiPartSegmentsToSpeech({ silent: true, reslice: true }).catch(() => {});
    }
  }
  return ok;
}

let activeSnapInFlight = false;
async function snapMultiPartSegmentsToSpeech({ silent = false, reslice = true } = {}) {
  if (activeSnapInFlight) {
    if (!silent) showToast('Đang căn khít lời nói ở nền, đợi giây lát...', 'info');
    return false;
  }
  const primaryMedia = getPrimarySourceVideoMedia();
  if (!primaryMedia) {
    if (!silent) showToast('Hãy nạp video gốc trước khi căn khít lời nói!', 'error');
    return false;
  }
  const rowsToSnap = multiPartRows
    .map((row, idx) => ({ row, idx, meta: getRowEffectiveMeta(row, idx) }))
    .filter((x) => x.meta.segments.length > 0);
  if (rowsToSnap.length === 0) {
    if (!silent) showToast('Chưa có Part nào để căn khít lời nói.', 'error');
    return false;
  }

  activeSnapInFlight = true;
  const snapBtn = $('btnPpSnapWords');
  const prevBtnText = snapBtn?.textContent || '✂️ Khít chữ';
  if (snapBtn) {
    snapBtn.disabled = true;
    snapBtn.textContent = '⏳ Khít...';
  }
  const badge = $('mpCutSourceBadge');
  const prevBadge = badge?.textContent || '';
  if (badge) badge.textContent = '⏳ Đang căn khít mốc cắt theo lời nói (Whisper)...';

  try {
    // 1. Ensure source video is present on server (zero upload if already cached!)
    let isPresent = false;
    try {
      const chkRes = await fetch('/api/media/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mediaIds: [primaryMedia.id] })
      });
      const chkData = await chkRes.json().catch(() => ({}));
      isPresent = Boolean(chkRes.ok && Array.isArray(chkData.present) && chkData.present.includes(primaryMedia.id));
    } catch { /* ignore */ }

    if (!isPresent) {
      const blob = primaryMedia.blob || await (await fetch(primaryMedia.url)).blob();
      await exporter.uploadMediaWithProgress(primaryMedia, blob, null);
    }

    // 2. Build payload with Group A overlap margins so xfade/acrossfade never eats syllables!
    const partsPayload = rowsToSnap.map(({ row, meta }) => ({
      rowId: row.id,
      segments: meta.segments.map((sg, si) => {
        const transIn = si > 0 ? (sg.transitionIn || meta.segments[si - 1]?.transitionOut || meta.defaultTransition) : null;
        const transOut = si + 1 < meta.segments.length ? (meta.segments[si + 1]?.transitionIn || sg.transitionOut || meta.defaultTransition) : null;
        const specIn = transIn && transIn.type && transIn.type !== 'none' ? getTransitionSpec(transIn) : null;
        const specOut = transOut && transOut.type && transOut.type !== 'none' ? getTransitionSpec(transOut) : null;
        return {
          start: sg.start,
          end: sg.end,
          overlapIn: specIn?.group === 'A' ? specIn.duration : 0,
          overlapOut: specOut?.group === 'A' ? specOut.duration : 0
        };
      })
    }));

    const res = await fetch('/api/snap-segments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaId: primaryMedia.id,
        totalDuration: Number(primaryMedia.duration) || getMaxAvailableVideoDuration() || 0,
        parts: partsPayload
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Không thể căn khít ranh giới lời nói.');
    }

    const snappedParts = Array.isArray(data.parts) ? data.parts : [];
    const adjustedCount = Number(data.adjustedCount) || 0;
    if (adjustedCount > 0) {
      for (const sp of snappedParts) {
        const row = multiPartRows.find((r) => r.id === sp.rowId);
        if (!row || !Array.isArray(sp.segments) || sp.segments.length === 0) continue;
        if (!Array.isArray(row.segments) || row.segments.length !== sp.segments.length) {
          row.segments = sp.segments.map((s) => ({ start: s.start, end: s.end, transitionIn: null, transitionOut: null }));
        } else {
          for (let si = 0; si < sp.segments.length; si++) {
            row.segments[si].start = sp.segments[si].start;
            row.segments[si].end = sp.segments[si].end;
          }
        }
        row.start = fmtShortMmSs(row.segments[0].start);
        row.end = fmtShortMmSs(row.segments[row.segments.length - 1].end);
        const segSummary = row.segments.map((sg) => `${fmtShortMmSs(sg.start)} -> ${fmtShortMmSs(sg.end)}`).join(' + ');
        const titleSuffix = row.titleTop && row.titleBottom
          ? ` / ${row.titleTop} / ${row.titleBottom}`
          : (row.titleBottom ? ` / ${row.titleBottom}` : (row.titleTop ? ` / ${row.titleTop}` : ''));
        row.prompt = `Part ${row.partNum || 1}: ${segSummary}${titleSuffix}`;
      }

      renderMultiPartAiList();
      if (reslice) {
        const isSinglePreview = Array.isArray(multiPartCutRanges) && multiPartCutRanges.length === 1 && multiPartRows.length > 1 && activePreviewPartId;
        if (isSinglePreview) {
          previewMultiPartRow(activePreviewPartId, { autoPlay: false, forceReslice: true });
        } else {
          cutAllMultiPartsToTimeline({ openPreview: true });
        }
      } else {
        renderPartPreviewBar();
      }
      if (badge) badge.textContent = `✂️ Đã căn khít ${adjustedCount} mốc lời nói (${data.elapsedSec || 0}s) ✓`;
      showToast(`✂️ Đã tự động căn khít ${adjustedCount} điểm cắt theo lời nói — không còn cắt cụt chữ!`, 'success');
    } else {
      if (badge && prevBadge) badge.textContent = prevBadge;
      if (!silent) showToast('Các điểm cắt hiện tại đã khớp gọn ranh giới lời nói rồi!', 'success');
    }
    return true;
  } catch (err) {
    if (badge && prevBadge) badge.textContent = prevBadge;
    if (!silent) showToast(err.message || 'Lỗi khi căn khít lời nói.', 'error');
    return false;
  } finally {
    activeSnapInFlight = false;
    if (snapBtn) {
      snapBtn.disabled = false;
      snapBtn.textContent = prevBtnText;
    }
  }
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
    let trCount = 0;
    const trNames = [];
    for (let si = 1; si < meta.segments.length; si++) {
      const tr = meta.segments[si].transitionIn || meta.segments[si - 1]?.transitionOut || meta.defaultTransition;
      if (tr && tr.type && tr.type !== 'none') {
        trCount++;
        trNames.push(tr.type);
      }
    }
    const trTag = trCount > 0 ? `<span class="mp-vc-tag" title="Chuyển cảnh đã nạp: ${escapeHtml(trNames.join(', '))}">✨ ${trCount}</span>` : '';
    const vcCount = (meta.visualCensor || []).filter((v) => v && v.enabled !== false).length;
    const vcTag = vcCount > 0 ? `<span class="mp-vc-tag" title="Có ${vcCount} lớp che hình (visual_censor)">🛡️ ${vcCount}</span>` : '';
    const vrCount = (meta.visualRemix || []).filter((v) => v && v.enabled !== false).length;
    const vrTag = vrCount > 0 ? `<span class="mp-vc-tag" title="Có ${vrCount} lớp visual_remix (hflip/pan/micro_zoom)">🪞 ${vrCount}</span>` : '';
    const thCount = (meta.titleHighlights || []).length;
    const thTag = thCount > 0 ? `<span class="mp-vc-tag" style="color:#fde68a" title="Có ${thCount} từ khóa Highlight trên Tiêu đề">✨ ${thCount}</span>` : '';
    const customTag = row.partEdits ? `<span class="mp-vc-tag" style="color:#fcd34d;border-color:rgba(245,158,11,0.5)" title="Part này đang có bố cục/chỉnh sửa riêng">🎨 Riêng</span>` : '';
    const card = document.createElement('div');
    card.className = `mp-card${row.id === activePreviewPartId ? ' active-preview' : ''}`;
    card.dataset.rowId = row.id;
    card.innerHTML = `
      <div class="mp-card-top">
        <div><span class="mp-badge">PART ${meta.partNum}${starTag}</span>${segTag}${trTag}${vrTag}${vcTag}${thTag}${customTag}${durLabel ? `<span class="mp-dur-tag">⏱ ${durLabel}</span>` : ''}</div>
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
        visualCensor: Array.isArray(spec.visualCensor) ? spec.visualCensor : [],
        visualRemix: Array.isArray(spec.visualRemix) ? spec.visualRemix : [],
        titleHighlights: Array.isArray(spec.titleHighlights) ? spec.titleHighlights : [],
        subtitleHighlights: Array.isArray(spec.subtitleHighlights) ? spec.subtitleHighlights : [],
        defaultTransition: spec.defaultTransition || null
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
  $('btnTogglePartEditSync')?.addEventListener('click', () => {
    setPartEditSyncMode(!partEditSyncMode);
  });
  $('mpPartEditSyncToggle')?.addEventListener('change', (e) => {
    setPartEditSyncMode(Boolean(e.target.checked));
  });
  $('btnSyncThisPartToAll')?.addEventListener('click', applyCurrentPartEditsToAllParts);
  $('btnMpSyncCurrentToAll')?.addEventListener('click', applyCurrentPartEditsToAllParts);
  updatePartEditSyncUi();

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
  $('btnPpSnapWords')?.addEventListener('click', () => {
    snapMultiPartSegmentsToSpeech({ silent: false, reslice: true });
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
        <div style="display:flex;gap:3px;flex-shrink:0">
          ${m.kind === 'video' ? '<button class="media-add-btn media-bg-btn" title="Đặt làm Video Nền (đi toàn bộ các Part)" style="background:rgba(56,189,248,0.18);color:#7dd3fc;border-color:rgba(56,189,248,0.45)">🎞</button>' : ''}
          ${m.kind !== 'audio' ? '<button class="media-add-btn media-ov-btn" title="Thêm làm Lớp phủ Keyframe (◆ Phủ KF)" style="background:rgba(34,211,238,0.18);color:#67e8f9;border-color:rgba(34,211,238,0.45)">◆</button>' : ''}
          <button class="media-add-btn media-tl-btn" title="Thêm vào Timeline">+</button>
        </div>
      </div>
    `;
    card.querySelector('.media-tl-btn').addEventListener('click', () => {
      addMediaToTimeline(m);
      showToast(`Đã thêm "${m.name}" vào Timeline`, 'success');
    });
    const bgBtn = card.querySelector('.media-bg-btn');
    if (bgBtn) {
      bgBtn.addEventListener('click', () => {
        setBackgroundVideoFromMedia(m);
      });
    }
    const ovBtn = card.querySelector('.media-ov-btn');
    if (ovBtn) {
      ovBtn.addEventListener('click', () => {
        const opts = getOverlayAutoOptions();
        addMediaAsOverlay(m, opts);
        showToast(`◆ Đã thêm "${m.name}" làm Lớp phủ Keyframe!`, 'success');
      });
    }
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
        // Auto-attach a random BGM from the 3 saved packs at 6% if no BGM is on timeline yet
        if (!store.getBgmClip() && bgmLibraryState.autoRandom && !userRemovedBgmManually && bgmLibraryState.sets.length > 0) {
          await applyRandomBgmSet({ excludeCurrent: true, volume: bgmLibraryState.defaultVolume ?? DEFAULT_BGM_VOL, silent: false });
        }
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
    if (!store.getBgmClip() && bgmLibraryState.autoRandom && !userRemovedBgmManually && bgmLibraryState.sets.length > 0) {
      await applyRandomBgmSet({ excludeCurrent: true, volume: bgmLibraryState.defaultVolume ?? DEFAULT_BGM_VOL, silent: true });
    }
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
  if (
    store.project.videoClips.length === 0 &&
    (store.project.overlayClips || []).length === 0 &&
    store.project.textClips.length === 0 &&
    store.project.audioClips.length === 0
  ) {
    return showToast('Timeline đang trống sẵn.');
  }
  store.pushUndo();
  engine.pause();
  store.project.videoClips = [];
  store.project.overlayClips = [];
  store.project.textClips = [];
  store.project.audioClips = [];
  store.selected = null;
  store.currentTime = 0;
  multiPartSourceSnapshot = null;
  multiPartCutRanges = null;
  userRemovedBgmManually = false;
  store.emit('timeline');
  if (cachedDefaultKfConfig?.layers?.length) {
    void restoreOverlayLayersFromDefault(cachedDefaultKfConfig.layers, { replaceExisting: true });
    showToast(`Đã xóa Timeline cũ & giữ sẵn ${cachedDefaultKfConfig.layers.length} lớp Phủ KF mặc định!`, 'success');
  } else {
    showToast('Đã xóa sạch Timeline cũ — sẵn sàng làm video mới!', 'success');
  }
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

// ---------------- BACKGROUND MUSIC (BGM) 3-PACK LIBRARY & AUTO-RANDOM (6%) ----------------
let bgmLibraryState = {
  autoRandom: true,
  defaultVolume: DEFAULT_BGM_VOL,
  sets: []
};
let pendingBgmUploadSlotId = '';
let lastPickedBgmSetId = '';
let userRemovedBgmManually = false;

function renderBgmSetList() {
  const listEl = $('bgmSetList');
  if (!listEl) return;
  const sets = Array.isArray(bgmLibraryState.sets) ? bgmLibraryState.sets : [];
  if ($('bgmAutoRandom')) $('bgmAutoRandom').checked = bgmLibraryState.autoRandom !== false;

  if (sets.length === 0) {
    listEl.innerHTML = '<div class="bgm-set-loading">Đang nạp 3 bộ nhạc nền lưu sẵn...</div>';
    return;
  }

  const activeBgm = store.getBgmClip();
  const activeSetId = activeBgm?.bgmSetId || '';

  listEl.innerHTML = sets.map((s) => {
    const isActive = activeSetId && activeSetId === s.id;
    const customTag = s.isCustom ? '<span class="bgm-custom-dot" title="Nhạc riêng đã lưu vĩnh viễn">Đã lưu</span>' : '';
    return `
      <div class="bgm-set-card${isActive ? ' active' : ''}" data-bgm-slot="${escapeHtml(s.id)}" title="Bấm để dùng ${escapeHtml(s.label)} • Kéo thả file MP3/WAV vào đây để thay nhạc lưu vĩnh viễn">
        <div class="bgm-set-main">
          <div class="bgm-set-title-row">
            <strong class="bgm-set-label">${isActive ? '▶ ' : ''}${escapeHtml(s.label)}</strong>
            ${customTag}
          </div>
          <span class="bgm-set-track">${escapeHtml(s.trackName)}</span>
        </div>
        <div class="bgm-set-actions">
          <button type="button" class="bgm-icon-btn bgm-slot-upload" data-slot="${escapeHtml(s.id)}" title="Tải file MP3/WAV lưu vĩnh viễn vào ${escapeHtml(s.label)}">📁</button>
          ${s.isCustom ? `<button type="button" class="bgm-icon-btn danger bgm-slot-reset" data-slot="${escapeHtml(s.id)}" title="Khôi phục nhạc mặc định cho bộ này">↺</button>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

async function applyBgmSetById(slotId, { volume = null, silent = false, pushUndo = true } = {}) {
  const set = (bgmLibraryState.sets || []).find((s) => s.id === slotId);
  if (!set) return null;
  const prevBgm = store.getBgmClip();
  const targetVol = volume !== null && Number.isFinite(Number(volume))
    ? Math.max(0, Math.min(1, Number(volume)))
    : (prevBgm ? prevBgm.volume : (bgmLibraryState.defaultVolume ?? DEFAULT_BGM_VOL));
  userRemovedBgmManually = false;
  lastPickedBgmSetId = set.id;
  const clip = await applyBgmFromUrl({
    url: set.fileUrl,
    name: `${set.label} • ${set.trackName}`,
    duration: set.durationSec || 0,
    volume: targetVol,
    loop: true,
    bgmSetId: set.id,
    pushUndo
  });
  renderBgmSlot();
  if (!silent) {
    showToast(`🎵 Đã chọn ${set.label} (âm lượng ${Math.round(clip.volume * 100)}%)!`, 'success');
  }
  return clip;
}

async function applyRandomBgmSet({ excludeCurrent = false, volume = null, silent = false, pushUndo = false } = {}) {
  const sets = Array.isArray(bgmLibraryState.sets) ? bgmLibraryState.sets : [];
  if (sets.length === 0) return null;
  const currentId = store.getBgmClip()?.bgmSetId || lastPickedBgmSetId;
  const pool = excludeCurrent && sets.length > 1
    ? sets.filter((s) => s.id !== currentId)
    : sets;
  const chosen = pool[Math.floor(Math.random() * pool.length)] || sets[0];
  return applyBgmSetById(chosen.id, { volume, silent, pushUndo });
}

async function uploadCustomBgmForSlot(slotId, file) {
  if (!slotId || !file) return;
  const mime = file.type || '';
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  if (!mime.startsWith('audio/') && !['mp3', 'wav', 'm4a', 'ogg', 'aac', 'flac', 'webm'].includes(ext)) {
    showToast('Vui lòng chọn file âm thanh hợp lệ (MP3, WAV, M4A, OGG, AAC, FLAC).', 'error');
    return;
  }
  showToast(`Đang lưu "${file.name}" vào bộ nhạc nền...`);
  try {
    const res = await fetch(`/api/bgm/set/${encodeURIComponent(slotId)}/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-bgm-name': encodeURIComponent(file.name)
      },
      body: file
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'Không thể lưu file nhạc nền.');
    bgmLibraryState = {
      autoRandom: data.autoRandom !== false,
      defaultVolume: Number.isFinite(Number(data.defaultVolume)) ? Number(data.defaultVolume) : DEFAULT_BGM_VOL,
      sets: Array.isArray(data.sets) ? data.sets : []
    };
    renderBgmSetList();
    await applyBgmSetById(slotId, { volume: store.getBgmClip()?.volume ?? DEFAULT_BGM_VOL, silent: true, pushUndo: true });
    showToast(`💾 Đã lưu vĩnh viễn "${file.name}" vào bộ nhạc nền (F5 không mất)!`, 'success');
  } catch (err) {
    showToast(err.message || 'Lỗi tải lên nhạc nền.', 'error');
  }
}

async function loadBgmLibraryFromServer({ autoAttachIfEmpty = true } = {}) {
  try {
    const res = await fetch('/api/bgm/library', { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) return;
    bgmLibraryState = {
      autoRandom: data.autoRandom !== false,
      defaultVolume: Number.isFinite(Number(data.defaultVolume)) ? Number(data.defaultVolume) : DEFAULT_BGM_VOL,
      sets: Array.isArray(data.sets) ? data.sets : []
    };
    renderBgmSetList();
    if (autoAttachIfEmpty && bgmLibraryState.autoRandom && !userRemovedBgmManually && !store.getBgmClip() && bgmLibraryState.sets.length > 0) {
      await applyRandomBgmSet({
        excludeCurrent: false,
        volume: bgmLibraryState.defaultVolume ?? DEFAULT_BGM_VOL,
        silent: true,
        pushUndo: false
      });
    }
  } catch { /* ignore */ }
}

function renderBgmSlot() {
  const bgm = store.getBgmClip();
  const badge = $('bgmStatusBadge');
  const empty = $('bgmEmptyState');
  const controls = $('bgmActiveControls');
  renderBgmSetList();
  if (!badge || !empty || !controls) return;

  if (!bgm) {
    badge.textContent = 'Chưa chọn';
    badge.classList.remove('active');
    empty.classList.remove('hidden');
    controls.classList.add('hidden');
    return;
  }

  const vol = Number.isFinite(Number(bgm.volume)) ? Number(bgm.volume) : DEFAULT_BGM_VOL;
  const volPct = Math.round(vol * 100);
  badge.textContent = bgm.muted ? 'Đang tắt tiếng' : `${volPct}%`;
  badge.classList.toggle('active', !bgm.muted);
  empty.classList.add('hidden');
  controls.classList.remove('hidden');

  const media = store.getMediaById(bgm.mediaId);
  const rawDur = media?.duration ? ` (${media.duration.toFixed(1)}s)` : '';
  $('bgmFileName').textContent = `${bgm.name}${rawDur}`;
  $('bgmFileName').title = bgm.name;
  $('bgmVolume').value = String(vol);
  $('valBgmVol').textContent = `${volPct}%`;
  $('bgmLoop').checked = Boolean(bgm.loop);
  $('btnMuteBgm').textContent = bgm.muted ? '🔇' : '🔊';
  document.querySelectorAll('.bgm-vol-pill[data-bgmvol]').forEach((btn) => {
    btn.classList.toggle('active', Math.abs(Number(btn.dataset.bgmvol) - vol) < 0.006);
  });
}

async function handleBgmImport(files) {
  if (!files || files.length === 0) return;
  try {
    userRemovedBgmManually = false;
    const clip = await importBgmFiles(files, { volumeOverride: store.getBgmClip()?.volume ?? DEFAULT_BGM_VOL });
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

  $('bgmSlotFileInput')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file && pendingBgmUploadSlotId) {
      uploadCustomBgmForSlot(pendingBgmUploadSlotId, file);
    }
    pendingBgmUploadSlotId = '';
  });

  $('btnRandomBgm')?.addEventListener('click', () => {
    if (!bgmLibraryState.sets.length) return showToast('Đang tải 3 bộ nhạc nền...', 'warn');
    applyRandomBgmSet({
      excludeCurrent: true,
      volume: store.getBgmClip()?.volume ?? (bgmLibraryState.defaultVolume ?? DEFAULT_BGM_VOL),
      silent: false,
      pushUndo: true
    });
  });

  $('bgmAutoRandom')?.addEventListener('change', async (e) => {
    const checked = Boolean(e.target.checked);
    bgmLibraryState.autoRandom = checked;
    try {
      await fetch('/api/bgm/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoRandom: checked })
      });
    } catch { /* ignore */ }
    if (checked && !store.getBgmClip() && bgmLibraryState.sets.length > 0) {
      await applyRandomBgmSet({ volume: bgmLibraryState.defaultVolume ?? DEFAULT_BGM_VOL, silent: false, pushUndo: false });
    } else {
      showToast(checked ? 'Đã bật tự động random 1 trong 3 bộ nhạc nền (6%)!' : 'Đã tắt tự động random nhạc nền.');
    }
  });

  const setListEl = $('bgmSetList');
  if (setListEl) {
    setListEl.addEventListener('click', async (e) => {
      const upBtn = e.target.closest('.bgm-slot-upload');
      if (upBtn) {
        e.stopPropagation();
        pendingBgmUploadSlotId = upBtn.dataset.slot || '';
        $('bgmSlotFileInput')?.click();
        return;
      }
      const resetBtn = e.target.closest('.bgm-slot-reset');
      if (resetBtn) {
        e.stopPropagation();
        const slotId = resetBtn.dataset.slot || '';
        if (!slotId) return;
        try {
          const res = await fetch(`/api/bgm/set/${encodeURIComponent(slotId)}/reset`, { method: 'POST' });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) throw new Error(data.error || 'Lỗi khôi phục bộ nhạc.');
          bgmLibraryState = {
            autoRandom: data.autoRandom !== false,
            defaultVolume: Number.isFinite(Number(data.defaultVolume)) ? Number(data.defaultVolume) : DEFAULT_BGM_VOL,
            sets: Array.isArray(data.sets) ? data.sets : []
          };
          renderBgmSetList();
          if (store.getBgmClip()?.bgmSetId === slotId) {
            await applyBgmSetById(slotId, { volume: store.getBgmClip()?.volume ?? DEFAULT_BGM_VOL, silent: true, pushUndo: false });
          }
          showToast('Đã khôi phục nhạc mặc định cho bộ này!', 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
        return;
      }
      const card = e.target.closest('.bgm-set-card[data-bgm-slot]');
      if (card) {
        const slotId = card.dataset.bgmSlot;
        applyBgmSetById(slotId, { pushUndo: true });
      }
    });

    setListEl.addEventListener('dragover', (e) => {
      const card = e.target.closest('.bgm-set-card[data-bgm-slot]');
      if (!card) return;
      e.preventDefault();
      e.stopPropagation();
      card.classList.add('dragover');
    });
    setListEl.addEventListener('dragleave', (e) => {
      const card = e.target.closest('.bgm-set-card[data-bgm-slot]');
      if (card) card.classList.remove('dragover');
    });
    setListEl.addEventListener('drop', (e) => {
      const card = e.target.closest('.bgm-set-card[data-bgm-slot]');
      if (!card) return;
      e.preventDefault();
      e.stopPropagation();
      card.classList.remove('dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) uploadCustomBgmForSlot(card.dataset.bgmSlot, file);
    });
  }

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

  const setBgmVolumeVal = (val) => {
    const bgm = store.getBgmClip();
    if (!bgm) return;
    const clamped = Math.max(0, Math.min(1, Number(val) || 0));
    bgm.volume = clamped;
    const pct = Math.round(clamped * 100);
    if ($('bgmVolume')) $('bgmVolume').value = String(clamped);
    if ($('valBgmVol')) $('valBgmVol').textContent = `${pct}%`;
    if ($('bgmStatusBadge')) $('bgmStatusBadge').textContent = bgm.muted ? 'Đang tắt tiếng' : `${pct}%`;
    document.querySelectorAll('.bgm-vol-pill[data-bgmvol]').forEach((btn) => {
      btn.classList.toggle('active', Math.abs(Number(btn.dataset.bgmvol) - clamped) < 0.006);
    });
    engine.syncElementsAtTime(store.currentTime, store.isPlaying);
  };

  $('bgmVolume')?.addEventListener('input', (e) => {
    setBgmVolumeVal(e.target.value);
  });

  document.querySelectorAll('.bgm-vol-pill[data-bgmvol]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setBgmVolumeVal(btn.dataset.bgmvol);
    });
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
    userRemovedBgmManually = true;
    store.pushUndo();
    store.project.audioClips = store.project.audioClips.filter((a) => !a.isBgm);
    store.ensureValidSelection();
    store.emit('timeline');
    showToast('Đã bỏ nhạc nền khỏi video này.');
  });

  loadBgmLibraryFromServer({ autoAttachIfEmpty: true });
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
      lbl.textContent = isLocal
        ? '⚡ Tạo Sub Karaoke chuẩn từng từ (faster-whisper)'
        : '☁️ Tạo Sub bằng Cloud AI (kém chuẩn hơn Whisper)';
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
    syncSubtitleAppearanceToBase();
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
    syncSubtitleAppearanceToBase();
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
    syncSubtitleAppearanceToBase();
    engine.renderCurrentFrame();
  });
  $('subFontScale')?.addEventListener('change', () => {
    subScaleUndo = false;
    store.emit('subtitles');
  });
  const setSubAnchorPreset = (position) => {
    const n = applyStyleToAllSubtitles({ position });
    syncSubtitleAppearanceToBase();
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
    syncSubtitleAppearanceToBase();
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
  $('inspectorOverlay')?.classList.toggle('hidden', !(clip && sel.track === 'overlay'));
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
    const sx = Number(clip.scaleX) || 1;
    const sy = Number(clip.scaleY) || 1;
    if ($('insScaleX')) $('insScaleX').value = String(sx);
    if ($('valScaleX')) $('valScaleX').textContent = `${Math.round(sx * 100)}%`;
    if ($('insScaleY')) $('insScaleY').value = String(sy);
    if ($('valScaleY')) $('valScaleY').textContent = `${Math.round(sy * 100)}%`;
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
    const trSpec = getTransitionSpec(clip.transitionIn);
    const trDur = trSpec.type === 'none' ? 0.20 : trSpec.duration;
    $('insTransDur').value = String(trDur);
    $('valTransDur').textContent = trSpec.type === 'none' ? 'Cắt thẳng' : `${trDur.toFixed(2)}s (Nhóm ${trSpec.group})`;
    syncInspectorBoxRatioUi();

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
  } else if (sel.track === 'overlay') {
    const ovIdx = (store.project.overlayClips || []).indexOf(clip);
    $('inspectorClipTag').textContent = `Phủ KF O${ovIdx + 1}`;
    syncOverlayPlayheadUi();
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

  const syncVisualPropToSiblingParts = (clip, prop, val) => {
    for (const other of store.project.videoClips) {
      if (other.id !== clip.id && other.mediaId === clip.mediaId) {
        other[prop] = val;
      }
    }
    if (multiPartSourceSnapshot?.videoClips) {
      for (const sc of multiPartSourceSnapshot.videoClips) {
        if (sc.mediaId === clip.mediaId) sc[prop] = val;
      }
    }
  };

  $('insFitMode').addEventListener('change', (e) => update((c) => {
    const mode = e.target.value;
    c.fitMode = mode;
    store.project.globalFitMode = mode;
    syncVisualPropToSiblingParts(c, 'fitMode', mode);
    schedulePersistActiveForm();
  }, true));
  $('insScale').addEventListener('input', (e) => update((c) => {
    const v = Number(e.target.value);
    c.scale = v;
    syncVisualPropToSiblingParts(c, 'scale', v);
  }));
  $('insScaleX')?.addEventListener('input', (e) => update((c) => {
    const v = Number(e.target.value);
    c.scaleX = v;
    syncVisualPropToSiblingParts(c, 'scaleX', v);
  }));
  $('insScaleY')?.addEventListener('input', (e) => update((c) => {
    const v = Number(e.target.value);
    c.scaleY = v;
    syncVisualPropToSiblingParts(c, 'scaleY', v);
  }));
  $('insPosX').addEventListener('input', (e) => update((c) => {
    const v = Number(e.target.value);
    c.x = v;
    syncVisualPropToSiblingParts(c, 'x', v);
  }));
  $('insPosY').addEventListener('input', (e) => update((c) => {
    const v = Number(e.target.value);
    c.y = v;
    syncVisualPropToSiblingParts(c, 'y', v);
  }));
  $('insRotation').addEventListener('input', (e) => update((c) => {
    const v = Number(e.target.value);
    c.rotation = v;
    syncVisualPropToSiblingParts(c, 'rotation', v);
  }));
  $('btnFlipH').addEventListener('click', () => update((c) => {
    c.flipH = !c.flipH;
    syncVisualPropToSiblingParts(c, 'flipH', c.flipH);
  }, true));
  $('btnFlipV').addEventListener('click', () => update((c) => {
    c.flipV = !c.flipV;
    syncVisualPropToSiblingParts(c, 'flipV', c.flipV);
  }, true));
  $('btnResetTransform').addEventListener('click', () => update((c) => {
    const defaults = { scale: 1, scaleX: 1, scaleY: 1, x: 0, y: 0, rotation: 0, flipH: false, flipV: false };
    Object.assign(c, defaults);
    for (const [k, v] of Object.entries(defaults)) syncVisualPropToSiblingParts(c, k, v);
  }, true));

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
  $('insTransition').addEventListener('change', (e) => update((c) => {
    const nextType = e.target.value;
    const meta = TRANSITION_META_MAP.get(nextType);
    const defDur = meta?.defaultDur || 0.20;
    c.transitionIn = {
      ...(c.transitionIn || {}),
      type: nextType,
      duration: nextType === 'none' ? 0 : defDur,
      sfx: meta?.sfx || '',
      direction: c.transitionIn?.direction || 'left',
      sfxVolume: c.transitionIn?.sfxVolume ?? 0.25
    };
  }, true));
  $('insTransDur').addEventListener('input', (e) => update((c) => {
    if (!c.transitionIn) c.transitionIn = { type: 'whip_pan', duration: 0.20 };
    c.transitionIn.duration = Math.max(0.12, Math.min(0.35, Number(e.target.value) || 0.20));
  }));
  $('btnInsApplyTransAll')?.addEventListener('click', () => {
    const type = $('insTransition')?.value || 'whip_pan';
    const meta = TRANSITION_META_MAP.get(type);
    const dur = Math.max(0.12, Math.min(0.35, Number($('insTransDur')?.value) || meta?.defaultDur || 0.20));
    if (store.project.videoClips.length < 2) {
      showToast('Cần ít nhất 2 đoạn cắt trên timeline để áp hiệu ứng chuyển cảnh!', 'error');
      return;
    }
    store.pushUndo();
    const cleanPool = ['whip_pan', 'zoom_punch', 'flash_white'];
    store.project.videoClips.forEach((c, idx) => {
      if (idx > 0) {
        const effType = type === 'random' ? cleanPool[Math.floor(Math.random() * cleanPool.length)] : type;
        const effMeta = TRANSITION_META_MAP.get(effType);
        c.transitionIn = {
          type: effType,
          duration: effType === 'none' ? 0 : (type === 'random' ? (effMeta?.defaultDur || 0.20) : dur),
          sfx: effMeta?.sfx || '',
          direction: idx % 2 === 1 ? 'left' : 'right',
          sfxVolume: 0.25
        };
      }
    });
    store.emit('transition');
    engine.renderCurrentFrame();
    showToast(`⚡ Đã áp chuyển cảnh "${meta?.name || type}" (${dur.toFixed(2)}s • SFX -12dB) cho toàn bộ điểm cắt!`, 'success');
  });

  // Inspector Video Box Ratio presets (4:3, 16:9, 1:1, Khung dài, 4:5, 3:4, 9:16, 21:9 + 2 Tall Modes + W/H sliders)
  document.querySelectorAll('.ins-box-ratio').forEach((btn) => {
    btn.addEventListener('click', () => applyVideoBoxShape(btn.dataset.boxshape));
  });
  document.querySelectorAll('.tall-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyTallFrameFitMode(btn.dataset.tallmode, { ensureTallShape: true });
    });
  });
  $('insBoxW')?.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    if ($('tplBoxW')) {
      $('tplBoxW').value = String(val);
      $('tplBoxW').dispatchEvent(new Event('input'));
    }
    syncInspectorBoxRatioUi();
  });
  $('insBoxH')?.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    if ($('tplBoxH')) {
      $('tplBoxH').value = String(val);
      $('tplBoxH').dispatchEvent(new Event('input'));
    }
    syncInspectorBoxRatioUi();
  });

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
  if (multiPartSourceSnapshot?.videoClips) {
    for (const sc of multiPartSourceSnapshot.videoClips) sc.fitMode = e.target.value;
  }
  store.emit('fit');
  schedulePersistActiveForm();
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
  } else if (store.selected.track === 'overlay') {
    const ovs = store.project.overlayClips || [];
    const idx = ovs.findIndex((c) => c.id === store.selected.id);
    if (idx === -1) return;
    store.pushUndo();
    const copy = structuredClone(ovs[idx]);
    copy.id = nextId('ovclip');
    copy.layerIndex = ovs.length;
    copy.keyframes = generateOverlayKeyframes(copy, copy.preset || 'reup_chaos', {
      duration: copy.duration,
      intervalSec: copy.intervalSec || 2.0,
      maxRotation: copy.maxRotation ?? 55,
      opacity: copy.opacity ?? 0.55,
      scale: copy.scale ?? 0.48,
      layerIndex: copy.layerIndex
    });
    ovs.splice(idx + 1, 0, copy);
    store.selected = { track: 'overlay', id: copy.id };
    store.emit('timeline');
    showToast('◆ Đã nhân đôi lớp phủ (kèm Keyframe lệch pha mới)!', 'success');
  }
}

function doDeleteSelected() {
  if (!store.selected) return;
  store.pushUndo();
  if (store.selected.track === 'video') {
    store.project.videoClips = store.project.videoClips.filter((c) => c.id !== store.selected.id);
  } else if (store.selected.track === 'overlay') {
    store.project.overlayClips = (store.project.overlayClips || []).filter((c) => c.id !== store.selected.id);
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
  const antiHash = $('exportAntiHash')?.checked !== false;
  const autoSmartFlip = Boolean($('exportAutoSmartFlip')?.checked);
  const autoSilenceTrim = Boolean($('exportAutoSilenceTrim')?.checked);
  const antiUnoriginal = {
    ...(store.project.antiUnoriginal || {}),
    enabled: antiHash,
    autoSmartFlip,
    autoSilenceTrim
  };

  const globalSpeed = Math.max(0.25, Math.min(4, Number($('exportGlobalSpeed')?.value) || 1.08));
  const selectedOutputDir = $('exportOutputDirGroup')?.classList.contains('hidden')
    ? ''
    : await saveManualExportOutputDir(false);

  // Always capture latest edits of active Part before batch export so Per-Part edits are never lost!
  saveActivePartEditsIfNeeded(activePreviewPartId);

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
        visualRemix: srcMeta?.visualRemix || [],
        titleHighlights: srcMeta?.titleHighlights || [],
        subtitleHighlights: srcMeta?.subtitleHighlights || [],
        partEdits: getEffectiveEditsForPartRow(srcRow),
        defaultTransition: srcMeta?.defaultTransition || null,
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

  // Run strict_beep detection ONCE cleanly on current timeline before batch export if autoBeep is enabled!
  if (store.project.censorConfig?.autoBeep !== false && store.project.textClips.length > 0) {
    detectAndApplySensitiveBeeps(store.project.censorConfig);
  } else {
    syncBeepMuteRangesToVideoClips();
  }

  try {
    let lastResult = null;
    let bgVideoAccumulatedSec = 0;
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
      let savedOverlayClips = null;
      let savedGlobalFitMode = null;
      let runStart = tk.start;
      let runEnd = tk.end;
      const bgVideoOffsetSec = tk.exportSource === 'source_slice' ? bgVideoAccumulatedSec : 0;

      if (tk.exportSource === 'source_slice') {
        const base = getBaseSourceForParts();
        const segsToSlice = Array.isArray(tk.segments) && tk.segments.length > 0
          ? tk.segments
          : [{ start: tk.start, end: tk.end }];
        const sliced = slicePartSegmentsFromBase(base, segsToSlice, 1, { censor: tk.censor || [], visualCensor: tk.visualCensor || [], visualRemix: tk.visualRemix || [], defaultTransition: tk.defaultTransition || null }, tk.partLabel || '');
        if (sliced.videoClips.length === 0) {
          throw new Error(`Không tìm thấy đoạn video nguồn cho ${tk.partLabel || `Video ${i + 1}`}.`);
        }
        savedVideoClips = store.project.videoClips;
        savedTextClips = store.project.textClips;
        savedBeepRanges = store.project.beepRanges;
        savedOverlayClips = structuredClone(store.project.overlayClips || []);
        savedGlobalFitMode = store.project.globalFitMode;
        store.project.videoClips = sliced.videoClips;
        store.project.textClips = sliced.textClips.sort((a, b) => a.start - b.start);
        store.project.beepRanges = sliced.beepRanges || [];
        if (store.project.censorConfig?.autoBeep !== false && store.project.textClips.length > 0) {
          detectAndApplySensitiveBeeps(store.project.censorConfig);
        } else {
          syncBeepMuteRangesToVideoClips();
        }
        store.syncOverlayDurations();
        runStart = 0;
        runEnd = sliced.outDuration;
      } else if (tk.partEdits) {
        savedVideoClips = structuredClone(store.project.videoClips);
        savedTextClips = structuredClone(store.project.textClips);
        savedGlobalFitMode = store.project.globalFitMode;
      }

      // Apply per-Part video framing & subtitle appearance overrides cleanly for this Part
      if (tk.partEdits) {
        const va = tk.partEdits.videoAppearance;
        if (va) {
          if (va.globalFitMode) store.project.globalFitMode = va.globalFitMode;
          for (const c of (store.project.videoClips || [])) {
            if (!c) continue;
            if (va.fitMode !== undefined) c.fitMode = va.fitMode;
            if (va.scale !== undefined) c.scale = va.scale;
            if (va.scaleX !== undefined) c.scaleX = va.scaleX;
            if (va.scaleY !== undefined) c.scaleY = va.scaleY;
            if (va.x !== undefined) c.x = va.x;
            if (va.y !== undefined) c.y = va.y;
            if (va.rotation !== undefined) c.rotation = va.rotation;
            if (va.flipH !== undefined) c.flipH = va.flipH;
            if (va.flipV !== undefined) c.flipV = va.flipV;
            if (va.filter !== undefined) c.filter = va.filter;
            if (va.brightness !== undefined) c.brightness = va.brightness;
            if (va.contrast !== undefined) c.contrast = va.contrast;
            if (va.saturation !== undefined) c.saturation = va.saturation;
          }
        }
        const sa = tk.partEdits.subAppearance;
        if (sa) {
          for (const s of (store.project.textClips || [])) {
            if (!s || !s.isSubtitle) continue;
            s.posX = sa.posX ?? null;
            s.posY = sa.posY ?? null;
            s.position = sa.position || 'bottom';
            s.fontScale = sa.fontScale ?? 1;
            s.style = sa.style || 'viral_red';
            s.color = sa.color || '#ffffff';
            s.animation = sa.animation || 'pop';
          }
        }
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
          antiHash,
          antiUnoriginal,
          bgVideoOffsetSec,
          partLabel: tk.partLabel,
          outputDir: selectedOutputDir,
          overridePartText: tk.overridePartText,
          overrideTitleTop: tk.overrideTitleTop || '',
          overrideTitleBottom: tk.overrideTitleBottom || '',
          overrideTitleHighlights: Array.isArray(tk.titleHighlights) ? tk.titleHighlights : null,
          overrideSubtitleHighlights: Array.isArray(tk.subtitleHighlights) ? tk.subtitleHighlights : null,
          overrideTemplate: tk.partEdits?.template || null,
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
          if (savedBeepRanges !== null) store.project.beepRanges = savedBeepRanges;
          if (savedOverlayClips !== null) store.project.overlayClips = savedOverlayClips;
          if (savedGlobalFitMode !== null) store.project.globalFitMode = savedGlobalFitMode;
        }
      }

      bgVideoAccumulatedSec += Math.max(0.1, (runEnd - runStart) / Math.max(0.25, tk.speed || 1));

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

  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    toggleKfUiStealth();
    return;
  }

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

// ---------------- PER-WORD TITLE HIGHLIGHT STUDIO (COLOR + SCALE) ----------------
const wordHiSelected = new Set(); // keys: "top:0", "bottom:2", ...
let wordHiBound = false;

function tokenizeTitleHighlightWords(rawText) {
  const tpl = store.project.template || {};
  // Always inspect saved word highlights (even while master toggle is temporarily OFF) so toggling OFF never hides/loses saved chips
  const inspectSettings = { ...(tpl.titleHighlightSettings || {}), enabled: true };
  const segs = engine.parseHighlightedSegments(rawText || '', tpl.titleHighlights || [], inspectSettings);
  const tokens = [];
  for (const seg of segs) {
    const words = String(seg.text || '').split(/\s+/).filter(Boolean);
    for (const w of words) {
      tokens.push({
        word: w,
        color: seg.color || (seg.hi ? (tpl.titleHighlightSettings?.default_color || tpl.highlightColor || '#FFE600') : null),
        scale: Number.isFinite(Number(seg.scale)) ? Number(seg.scale) : 1
      });
    }
  }
  return tokens;
}

function serializeTitleHighlightWords(tokens) {
  return tokens.map((tk) => {
    const hasColor = Boolean(tk.color);
    const sc = Math.max(0.7, Math.min(2.0, Number(tk.scale) || 1));
    const hasScale = Math.abs(sc - 1) > 0.01;
    if (!hasColor && !hasScale) return tk.word;
    const cPart = hasColor ? tk.color : '';
    const sPart = hasScale ? `@${sc.toFixed(2).replace(/\.?0+$/, '')}` : '';
    return `[${cPart}${sPart}:${tk.word}]`;
  }).join(' ');
}

function syncActiveMultiPartRowTitle(field, value) {
  // Keep currently previewed Part row in sync so batch export uses the newly highlighted title!
  const activeClipMeta = store.project.videoClips?.[0]?.partMeta;
  if (activeClipMeta && typeof activeClipMeta === 'object') {
    activeClipMeta[field] = value;
  }
  const activePartNum = Number(activeClipMeta?.partNumber || String(store.project.template?.partText || '').match(/\d+/)?.[0] || 0);
  if (activePartNum > 0 && Array.isArray(multiPartRows)) {
    const row = multiPartRows.find((r) => Number(r.partNumber) === activePartNum) || multiPartRows[activePartNum - 1];
    if (row) {
      if (field === 'titleTop') row.titleTop = value;
      if (field === 'titleBottom') row.titleBottom = value;
    }
  }
}

function renderWordHighlightStudio() {
  const topBox = $('wordHiTopChips');
  const botBox = $('wordHiBottomChips');
  if (!topBox || !botBox) return;
  const tpl = store.project.template || {};
  const isHiEnabled = tpl.titleHighlightSettings?.enabled !== false;
  if ($('tplWordHiEnabled')) $('tplWordHiEnabled').checked = isHiEnabled;
  const pill = $('wordHiStatePill');
  if (pill) {
    pill.textContent = isHiEnabled ? 'BẬT' : 'TẮT';
    pill.classList.toggle('on', isHiEnabled);
    pill.classList.toggle('off', !isHiEnabled);
  }
  $('wordHiBody')?.classList.toggle('is-disabled', !isHiEnabled);
  const topTokens = tokenizeTitleHighlightWords(tpl.titleTop || '');
  const botTokens = tokenizeTitleHighlightWords(tpl.titleBottom || '');

  // Prune out-of-range selections
  for (const key of [...wordHiSelected]) {
    const [row, idxStr] = key.split(':');
    const idx = Number(idxStr);
    const arr = row === 'top' ? topTokens : botTokens;
    if (!Number.isInteger(idx) || idx < 0 || idx >= arr.length) wordHiSelected.delete(key);
  }

  const renderRow = (boxEl, rowKey, tokens) => {
    if (tokens.length === 0) {
      boxEl.innerHTML = '<span style="font-size:10.5px;color:#64748b">(Trống — nhập chữ vào ô Title ở trên)</span>';
      return;
    }
    boxEl.innerHTML = tokens.map((tk, idx) => {
      const key = `${rowKey}:${idx}`;
      const isSel = wordHiSelected.has(key);
      const hasColor = Boolean(tk.color);
      const hasScale = Math.abs((tk.scale || 1) - 1) > 0.01;
      const cls = `word-hi-chip${isSel ? ' selected' : ''}${(hasColor || hasScale) ? ' styled' : ''}`;
      const dot = hasColor ? `<span class="word-hi-chip-dot" style="background:${escapeHtml(tk.color)}"></span>` : '';
      const scTag = hasScale ? `<span class="word-hi-chip-sc">${Math.round(tk.scale * 100)}%</span>` : '';
      const txtStyle = hasColor ? ` style="color:${escapeHtml(tk.color)}"` : '';
      return `<button type="button" class="${cls}" data-whkey="${key}">${dot}<span${txtStyle}>${escapeHtml(tk.word)}</span>${scTag}</button>`;
    }).join('');
  };

  renderRow(topBox, 'top', topTokens);
  renderRow(botBox, 'bottom', botTokens);

  const lbl = $('wordHiSelectedLabel');
  const picker = $('wordHiColorPicker');
  const range = $('wordHiScaleRange');
  const valSc = $('valWordHiScale');
  if (!isHiEnabled) {
    if (lbl) lbl.textContent = 'Đang TẮT highlight từng chữ (bật lại ở trên để hiện màu & phóng to)';
    if (range) range.value = '1';
    if (valSc) valSc.textContent = '100%';
  } else if (wordHiSelected.size === 0) {
    if (lbl) lbl.textContent = 'Bấm chọn 1 hoặc nhiều từ ở trên để tô màu / phóng to';
    if (range) range.value = '1';
    if (valSc) valSc.textContent = '100%';
  } else {
    const firstKey = [...wordHiSelected][0];
    const [r, i] = firstKey.split(':');
    const firstTok = (r === 'top' ? topTokens : botTokens)[Number(i)];
    if (lbl) lbl.textContent = `Đang chọn ${wordHiSelected.size} từ${firstTok ? ` ("${firstTok.word}"${wordHiSelected.size > 1 ? '…' : ''})` : ''}`;
    if (picker && firstTok?.color) picker.value = firstTok.color;
    const sc = firstTok?.scale || 1;
    if (range) range.value = String(sc);
    if (valSc) valSc.textContent = `${Math.round(sc * 100)}%`;
  }
}

function applyMutationToSelectedTitleWords(mutator) {
  if (wordHiSelected.size === 0) {
    showToast('Hãy bấm chọn ít nhất 1 từ trong Dòng trên hoặc Dòng dưới trước!', 'error');
    return;
  }
  const tpl = store.project.template;
  if (!tpl) return;
  const topTokens = tokenizeTitleHighlightWords(tpl.titleTop || '');
  const botTokens = tokenizeTitleHighlightWords(tpl.titleBottom || '');
  let topDirty = false;
  let botDirty = false;

  for (const key of wordHiSelected) {
    const [row, idxStr] = key.split(':');
    const idx = Number(idxStr);
    if (row === 'top' && topTokens[idx]) {
      mutator(topTokens[idx]);
      topDirty = true;
    } else if (row === 'bottom' && botTokens[idx]) {
      mutator(botTokens[idx]);
      botDirty = true;
    }
  }

  store.pushUndo();
  if (topDirty) {
    const nextTop = serializeTitleHighlightWords(topTokens);
    tpl.titleTop = nextTop;
    if ($('tplTitleTop')) $('tplTitleTop').value = nextTop;
    syncActiveMultiPartRowTitle('titleTop', nextTop);
  }
  if (botDirty) {
    const nextBot = serializeTitleHighlightWords(botTokens);
    tpl.titleBottom = nextBot;
    if ($('tplTitleBottom')) $('tplTitleBottom').value = nextBot;
    syncActiveMultiPartRowTitle('titleBottom', nextBot);
  }
  store.emit('template');
  engine.renderCurrentFrame();
  renderWordHighlightStudio();
  schedulePersistActiveForm();
}

function bindWordHighlightStudio() {
  if (wordHiBound) return;
  wordHiBound = true;

  const onChipClick = (e) => {
    const btn = e.target.closest('[data-whkey]');
    if (!btn) return;
    const key = btn.dataset.whkey;
    if (wordHiSelected.has(key)) wordHiSelected.delete(key);
    else wordHiSelected.add(key);
    renderWordHighlightStudio();
  };
  $('wordHiTopChips')?.addEventListener('click', onChipClick);
  $('wordHiBottomChips')?.addEventListener('click', onChipClick);

  $('wordHiColorSwatches')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-wcolor]');
    if (!btn) return;
    const col = btn.dataset.wcolor;
    if ($('wordHiColorPicker')) $('wordHiColorPicker').value = col;
    applyMutationToSelectedTitleWords((tk) => { tk.color = col; });
  });

  $('wordHiColorPicker')?.addEventListener('input', (e) => {
    const col = e.target.value;
    applyMutationToSelectedTitleWords((tk) => { tk.color = col; });
  });

  $('wordHiScaleRange')?.addEventListener('input', (e) => {
    const sc = Math.max(0.7, Math.min(2.0, Number(e.target.value) || 1));
    if ($('valWordHiScale')) $('valWordHiScale').textContent = `${Math.round(sc * 100)}%`;
    applyMutationToSelectedTitleWords((tk) => { tk.scale = sc; });
  });

  document.querySelectorAll('.word-hi-scale-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sc = Math.max(0.7, Math.min(2.0, Number(btn.dataset.wscale) || 1));
      applyMutationToSelectedTitleWords((tk) => { tk.scale = sc; });
    });
  });

  $('btnResetSelectedWordHi')?.addEventListener('click', () => {
    applyMutationToSelectedTitleWords((tk) => {
      tk.color = null;
      tk.scale = 1;
    });
  });

  $('btnClearAllWordHi')?.addEventListener('click', () => {
    const tpl = store.project.template;
    if (!tpl) return;
    store.pushUndo();
    const cleanTop = engine.stripHighlightMarkup(tpl.titleTop || '');
    const cleanBot = engine.stripHighlightMarkup(tpl.titleBottom || '');
    tpl.titleTop = cleanTop;
    tpl.titleBottom = cleanBot;
    tpl.titleHighlights = [];
    if ($('tplTitleTop')) $('tplTitleTop').value = cleanTop;
    if ($('tplTitleBottom')) $('tplTitleBottom').value = cleanBot;
    syncActiveMultiPartRowTitle('titleTop', cleanTop);
    syncActiveMultiPartRowTitle('titleBottom', cleanBot);
    wordHiSelected.clear();
    store.emit('template');
    engine.renderCurrentFrame();
    renderWordHighlightStudio();
    schedulePersistActiveForm();
    showToast('Đã xóa toàn bộ highlight màu & phóng to từng chữ!', 'success');
  });

  $('tplWordHiEnabled')?.addEventListener('change', (e) => {
    const tpl = store.project.template;
    if (!tpl) return;
    store.pushUndo();
    const enabled = Boolean(e.target.checked);
    tpl.titleHighlightSettings = {
      enabled,
      default_scale: tpl.titleHighlightSettings?.default_scale ?? 1.22,
      default_color: tpl.titleHighlightSettings?.default_color ?? '#FFE600',
      stroke_width: tpl.titleHighlightSettings?.stroke_width ?? 3,
      stroke_color: tpl.titleHighlightSettings?.stroke_color ?? '#000000'
    };
    store.emit('template');
    engine.renderCurrentFrame();
    renderWordHighlightStudio();
    schedulePersistActiveForm();
    if (!partEditSyncMode && !isApplyingPartEdits && activePreviewPartId) {
      saveActivePartEditsIfNeeded(activePreviewPartId);
    }
    showToast(enabled ? '✨ Đã BẬT Highlight từng chữ!' : 'Đã TẮT Highlight từng chữ (vẫn giữ danh sách từ để bật lại sau)', 'success');
  });

  $('tplSubHighlightSync')?.addEventListener('change', (e) => {
    const tpl = store.project.template;
    if (!tpl) return;
    tpl.subtitleHighlightSync = Boolean(e.target.checked);
    store.emit('template');
    engine.renderCurrentFrame();
    schedulePersistActiveForm();
    if (!partEditSyncMode && !isApplyingPartEdits && activePreviewPartId) {
      saveActivePartEditsIfNeeded(activePreviewPartId);
    }
  });
}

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
  if ($('tplSubHighlightSync')) $('tplSubHighlightSync').checked = tpl.subtitleHighlightSync !== false;
  syncScreenElementsDeleteUi();
  renderWordHighlightStudio();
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
  syncBgVideoUi();
  if ($('tplTitleScale')) {
    $('tplTitleScale').value = tpl.titleScale ?? 1;
    $('valTplScale').textContent = `${Math.round((tpl.titleScale ?? 1) * 100)}%`;
  }
  if ($('tplBoxOffsetX')) $('tplBoxOffsetX').value = tpl.boxOffsetX ?? 0;
  if ($('tplBoxOffsetY')) $('tplBoxOffsetY').value = tpl.boxOffsetY ?? 0;
  if ($('valTplOffsetY')) $('valTplOffsetY').textContent = `X ${tpl.boxOffsetX ?? 0}% • Y ${tpl.boxOffsetY ?? 0}%`;

  const vpNow = engine.getTemplateViewport(720, 1280);
  const boxWPct = vpNow?.enabled ? Number(((vpNow.w / 720) * 100).toFixed(1)) : 100;
  const boxHPct = vpNow?.enabled ? Number(((vpNow.h / 1280) * 100).toFixed(1)) : 42.2;
  const boxRadPct = tpl.customBox ? Number(((Number(tpl.customBox.radius) || 0) * 100).toFixed(1)) : 0;
  if ($('tplBoxW')) $('tplBoxW').value = String(boxWPct);
  if ($('tplBoxH')) $('tplBoxH').value = String(boxHPct);
  if ($('tplBoxRadius')) $('tplBoxRadius').value = String(boxRadPct);
  if ($('valTplBoxSize')) $('valTplBoxSize').textContent = tpl.customBox ? `W ${boxWPct}% • H ${boxHPct}%` : `4:3 Mặc định (${boxWPct}%×${boxHPct}%)`;
  if ($('valTplBoxRadius')) $('valTplBoxRadius').textContent = `${boxRadPct}%`;
  syncInspectorBoxRatioUi();
  if ($('tplVideoStretchToggle')) {
    const anyStretch = store.project.globalFitMode === 'stretch' ||
      (store.project.videoClips.length > 0 && store.project.videoClips.every((c) => c.fitMode === 'stretch'));
    $('tplVideoStretchToggle').checked = anyStretch;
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
    const tScale = Number.isFinite(Number(tpl[`title${key}Scale`])) ? Number(tpl[`title${key}Scale`]) : 1;
    if ($(`tplTitle${key}Scale`)) $(`tplTitle${key}Scale`).value = String(tScale);
    if ($(`valTplTitle${key}Scale`)) $(`valTplTitle${key}Scale`).textContent = `${Math.round(tScale * 100)}%`;
  }

  // Sync Part position & scale sliders
  const defPart = anchors.part || { x: 0.5, y: 0.78 };
  const pX = tpl.partX !== null && tpl.partX !== undefined && Number.isFinite(Number(tpl.partX)) ? Number(tpl.partX) : defPart.x;
  const pY = tpl.partY !== null && tpl.partY !== undefined && Number.isFinite(Number(tpl.partY)) ? Number(tpl.partY) : defPart.y;
  const pScale = Number.isFinite(Number(tpl.partScale)) ? Number(tpl.partScale) : 1;
  const pXPct = Number((pX * 100).toFixed(1));
  const pYPct = Number((pY * 100).toFixed(1));
  if ($('tplPartX')) $('tplPartX').value = String(pXPct);
  if ($('tplPartY')) $('tplPartY').value = String(pYPct);
  if ($('tplPartScale')) $('tplPartScale').value = String(pScale);
  if ($('valTplPart')) $('valTplPart').textContent = `X ${pXPct}% • Y ${pYPct}%`;
  if ($('valTplPartScale')) $('valTplPartScale').textContent = `${Math.round(pScale * 100)}%`;

  // Sync Watermark position, scale, opacity & bouncing motion controls (moving enabled by default!)
  const defWm = anchors.watermark || { x: 0.5, y: 0.86 };
  const wX = tpl.watermarkX !== null && tpl.watermarkX !== undefined && Number.isFinite(Number(tpl.watermarkX)) ? Number(tpl.watermarkX) : defWm.x;
  const wY = tpl.watermarkY !== null && tpl.watermarkY !== undefined && Number.isFinite(Number(tpl.watermarkY)) ? Number(tpl.watermarkY) : defWm.y;
  const wScale = Number.isFinite(Number(tpl.watermarkScale)) ? Number(tpl.watermarkScale) : 1;
  const wOpacity = Number.isFinite(Number(tpl.watermarkOpacity)) ? Math.max(0.05, Math.min(1, Number(tpl.watermarkOpacity))) : 0.45;
  const wMove = tpl.watermarkMove !== false;
  const wMoveSpd = Number.isFinite(Number(tpl.watermarkMoveSpeed)) ? Math.max(0.1, Math.min(2.5, Number(tpl.watermarkMoveSpeed))) : 0.6;
  const wXPct = Number((wX * 100).toFixed(1));
  const wYPct = Number((wY * 100).toFixed(1));
  if ($('tplWatermarkMove')) $('tplWatermarkMove').checked = wMove;
  if ($('tplWatermarkMoveSpeed')) $('tplWatermarkMoveSpeed').value = String(wMoveSpd);
  if ($('valTplWatermarkMoveSpeed')) $('valTplWatermarkMoveSpeed').textContent = `${wMoveSpd.toFixed(2)}x`;
  if ($('tplWatermarkMoveControls')) $('tplWatermarkMoveControls').style.display = wMove ? '' : 'none';
  if ($('tplWatermarkStaticPos')) $('tplWatermarkStaticPos').style.display = wMove ? 'none' : '';
  if ($('tplWatermarkX')) $('tplWatermarkX').value = String(wXPct);
  if ($('tplWatermarkY')) $('tplWatermarkY').value = String(wYPct);
  if ($('tplWatermarkScale')) $('tplWatermarkScale').value = String(wScale);
  if ($('tplWatermarkOpacity')) $('tplWatermarkOpacity').value = String(wOpacity);
  if ($('valTplWatermark')) $('valTplWatermark').textContent = `X ${wXPct}% • Y ${wYPct}%`;
  if ($('valTplWatermarkScale')) $('valTplWatermarkScale').textContent = `${Math.round(wScale * 100)}%`;
  if ($('valTplWatermarkOpacity')) $('valTplWatermarkOpacity').textContent = `${Math.round(wOpacity * 100)}%`;
}

const CUSTOM_TPL_KEY = 'promptcut_custom_templates_v1';
const ACTIVE_FORM_KEY = 'promptcut_active_form_v1';
const DEFAULT_TPL_ID_KEY = 'promptcut_default_tpl_id_v1';
let activeTemplatePresetId = '';
let defaultTemplatePresetId = '';
let activeTplTopicFilter = 'all';
let persistFormTimer = null;

function buildCurrentSubtitleLayoutSnapshot() {
  return {
    posX: (Number($('subPosX')?.value) || 50) / 100,
    posY: (Number($('subPosY')?.value) || 90) / 100,
    fontScale: (Number($('subFontScale')?.value) || 100) / 100,
    chunkMode: $('subChunkMode')?.value || 'multi'
  };
}

function buildCurrentActiveFormPayload() {
  return {
    activePresetId: activeTemplatePresetId || '',
    aspectRatio: store.project.aspectRatio || '9:16',
    fitMode: store.project.globalFitMode || 'cover',
    subtitleStyle: $('subDefaultStyle')?.value || 'viral_red',
    subtitleLayout: buildCurrentSubtitleLayoutSnapshot(),
    template: structuredClone(store.project.template),
    voiceFilter: structuredClone(store.project.voiceFilter || createDefaultVoiceFilter())
  };
}

function loadDefaultPresetIdLocal() {
  try { return String(localStorage.getItem(DEFAULT_TPL_ID_KEY) || ''); } catch { return ''; }
}

function saveDefaultPresetIdLocal(id) {
  try { localStorage.setItem(DEFAULT_TPL_ID_KEY, String(id || '')); } catch { /* ignore */ }
}

function loadCustomTemplatesLocal() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CUSTOM_TPL_KEY) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function saveCustomTemplatesLocal(list) {
  try {
    localStorage.setItem(CUSTOM_TPL_KEY, JSON.stringify(list));
  } catch {
    // If localStorage hits ~5MB quota due to multiple embedded bgImageDataUrl frames, keep newest 3 full frames and strip older bgImageDataUrl in localStorage (server .saved-templates.json keeps all!)
    try {
      const compact = list.map((item, idx) => {
        if (idx >= 3 && item?.template?.bgImageDataUrl) {
          const copy = structuredClone(item);
          copy.template.bgImageDataUrl = '';
          return copy;
        }
        return item;
      });
      localStorage.setItem(CUSTOM_TPL_KEY, JSON.stringify(compact));
    } catch { /* ignore */ }
  }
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

async function syncTemplatesToServer(customTemplates = null, activeForm = null, defaultPresetId = undefined) {
  try {
    const payload = {};
    if (customTemplates !== null) payload.customTemplates = customTemplates;
    if (activeForm !== null) payload.activeForm = activeForm;
    if (defaultPresetId !== undefined) payload.defaultPresetId = defaultPresetId;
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
  if (activeForm.aspectRatio && ASPECT_RATIOS[activeForm.aspectRatio]) {
    store.project.aspectRatio = activeForm.aspectRatio;
    document.querySelectorAll('.aspect-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.aspect === activeForm.aspectRatio);
    });
  }
  if (activeForm.fitMode) {
    store.project.globalFitMode = activeForm.fitMode;
  }
  if (activeForm.subtitleStyle) {
    if ($('subDefaultStyle')) $('subDefaultStyle').value = activeForm.subtitleStyle;
    $('subStylePills')?.querySelectorAll('[data-substyle]').forEach((b) => {
      b.classList.toggle('active', b.dataset.substyle === activeForm.subtitleStyle);
    });
  }
  if (activeForm.subtitleLayout && typeof activeForm.subtitleLayout === 'object') {
    const sl = activeForm.subtitleLayout;
    if (Number.isFinite(Number(sl.posX)) && $('subPosX')) $('subPosX').value = String(Math.round(Math.max(0, Math.min(1, Number(sl.posX))) * 100));
    if (Number.isFinite(Number(sl.posY)) && $('subPosY')) $('subPosY').value = String(Math.round(Math.max(0, Math.min(1, Number(sl.posY))) * 100));
    if (Number.isFinite(Number(sl.fontScale)) && $('subFontScale')) {
      const pct = Math.round(Math.max(0.5, Math.min(2.0, Number(sl.fontScale))) * 100);
      $('subFontScale').value = String(pct);
      if ($('subScaleValue')) $('subScaleValue').textContent = `${pct}%`;
    }
    if (sl.chunkMode && ['1word', 'short', 'multi'].includes(sl.chunkMode)) {
      if ($('subChunkMode')) $('subChunkMode').value = sl.chunkMode;
      $('subChunkModePills')?.querySelectorAll('[data-submode]').forEach((b) => {
        b.classList.toggle('active', b.dataset.submode === sl.chunkMode);
      });
    }
  }
  if (activeForm.activePresetId) activeTemplatePresetId = activeForm.activePresetId;
  if (activeForm.voiceFilter && typeof activeForm.voiceFilter === 'object') {
    store.project.voiceFilter = { ...createDefaultVoiceFilter(), ...structuredClone(activeForm.voiceFilter) };
  }
  return true;
}

function bindTemplateControls() {
  const updateTpl = (mut, withUndo = false) => {
    if (withUndo) store.pushUndo();
    mut(store.project.template);
    engine.renderCurrentFrame();
    renderTemplateControls();
    schedulePersistActiveForm();
    if (!partEditSyncMode && !isApplyingPartEdits && activePreviewPartId) {
      saveActivePartEditsIfNeeded(activePreviewPartId);
    }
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
      if (val === 'tiktok_classic_white') {
        t.titleFont = 'Inter';
        t.titleTopColor = '#000000';
        t.accentColor = '#000000';
        t.titleBoxColor = '#ffffff';
        if ($('tplTitleFont')) $('tplTitleFont').value = 'Inter';
        document.fonts?.load('600 48px "Inter"').then(() => engine.renderCurrentFrame()).catch(() => {});
      } else if (val === 'black_box_white') {
        t.titleTopColor = '#ffffff';
        t.accentColor = '#ffffff';
        t.titleBoxColor = '#000000';
      } else if (val === 'white_box_black') {
        t.titleTopColor = '#09090b';
        t.accentColor = '#09090b';
        t.titleBoxColor = '#ffffff';
      } else if (val === 'yellow_red_3d') {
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
  $('tplTitleTop').addEventListener('input', (e) => {
    const val = e.target.value;
    updateTpl((t) => {
      t.titleTop = val;
      if (val.trim()) t.hideTitleTop = false;
    });
    const row = activePreviewPartId ? multiPartRows.find((r) => r.id === activePreviewPartId) : null;
    if (row) {
      row.titleTop = val;
      if ($('ppTitleTopInput') && document.activeElement !== $('ppTitleTopInput')) $('ppTitleTopInput').value = val;
    }
    renderWordHighlightStudio();
  });
  $('tplTitleBottom').addEventListener('input', (e) => {
    const val = e.target.value;
    updateTpl((t) => {
      t.titleBottom = val;
      if (val.trim()) t.hideTitleBottom = false;
    });
    const row = activePreviewPartId ? multiPartRows.find((r) => r.id === activePreviewPartId) : null;
    if (row) {
      row.titleBottom = val;
      if ($('ppTitleBottomInput') && document.activeElement !== $('ppTitleBottomInput')) $('ppTitleBottomInput').value = val;
    }
    renderWordHighlightStudio();
  });
  document.querySelectorAll('.screen-del-btn[data-screendel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      toggleOrDeleteScreenElement(btn.dataset.screendel);
    });
  });
  $('btnClearAllScreenElements')?.addEventListener('click', clearAllScreenElements);
  bindWordHighlightStudio();
  for (const key of ['Top', 'Bottom']) {
    for (const axis of ['X', 'Y']) {
      const el = $(`tplTitle${key}${axis}`);
      el?.addEventListener('input', (e) => updateTpl((t) => {
        t[`title${key}${axis}`] = Math.max(0, Math.min(1, Number(e.target.value) / 100));
      }));
    }
    $(`tplTitle${key}Scale`)?.addEventListener('input', (e) => updateTpl((t) => {
      t[`title${key}Scale`] = Math.max(0.4, Math.min(2.2, Number(e.target.value) || 1));
    }));
    $(`btnTitle${key}Reset`)?.addEventListener('click', () => updateTpl((t) => {
      t[`title${key}X`] = null;
      t[`title${key}Y`] = null;
      t[`title${key}Scale`] = 1.0;
    }, true));
  }
  $('tplTitleTopColor')?.addEventListener('input', (e) => updateTpl((t) => { t.titleTopColor = e.target.value; }));
  $('tplPartText').addEventListener('input', (e) => updateTpl((t) => {
    t.partText = e.target.value;
    if (e.target.value.trim()) t.hidePartText = false;
  }));
  $('tplPartX')?.addEventListener('input', (e) => updateTpl((t) => { t.partX = Math.max(0, Math.min(1, Number(e.target.value) / 100)); }));
  $('tplPartY')?.addEventListener('input', (e) => updateTpl((t) => { t.partY = Math.max(0, Math.min(1, Number(e.target.value) / 100)); }));
  $('tplPartScale')?.addEventListener('input', (e) => updateTpl((t) => { t.partScale = Math.max(0.5, Math.min(1.8, Number(e.target.value) || 1)); }));
  $('btnPartPosReset')?.addEventListener('click', () => updateTpl((t) => {
    t.partX = 0.5;
    t.partScale = 1.0;
    if (!t.partDrawnInFrame) t.partY = null;
  }, true));

  $('tplWatermark').addEventListener('input', (e) => updateTpl((t) => {
    t.watermark = e.target.value;
    if (e.target.value.trim()) t.hideWatermark = false;
  }));
  $('tplWatermarkMove')?.addEventListener('change', (e) => updateTpl((t) => { t.watermarkMove = Boolean(e.target.checked); }, true));
  $('tplWatermarkMoveSpeed')?.addEventListener('input', (e) => updateTpl((t) => { t.watermarkMoveSpeed = Math.max(0.1, Math.min(2.5, Number(e.target.value) || 0.6)); }));
  $('tplWatermarkX')?.addEventListener('input', (e) => updateTpl((t) => { t.watermarkX = Math.max(0, Math.min(1, Number(e.target.value) / 100)); }));
  $('tplWatermarkY')?.addEventListener('input', (e) => updateTpl((t) => { t.watermarkY = Math.max(0, Math.min(1, Number(e.target.value) / 100)); }));
  $('tplWatermarkScale')?.addEventListener('input', (e) => updateTpl((t) => { t.watermarkScale = Math.max(0.5, Math.min(1.8, Number(e.target.value) || 1)); }));
  $('tplWatermarkOpacity')?.addEventListener('input', (e) => updateTpl((t) => { t.watermarkOpacity = Math.max(0.05, Math.min(1, Number(e.target.value) || 0.45)); }));
  $('btnWatermarkPosReset')?.addEventListener('click', () => updateTpl((t) => {
    t.watermarkX = null;
    t.watermarkY = null;
    t.watermarkScale = 1.0;
    t.watermarkOpacity = 0.45;
    t.watermarkMove = true;
    t.watermarkMoveSpeed = 0.6;
  }, true));

  $('tplAccentColor').addEventListener('input', (e) => updateTpl((t) => { t.accentColor = e.target.value; }));
  $('tplHighlightColor')?.addEventListener('input', (e) => updateTpl((t) => { t.highlightColor = e.target.value; }));
  $('highlightColorSwatches')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-hicolor]');
    if (!btn) return;
    const color = btn.dataset.hicolor;
    updateTpl((t) => { t.highlightColor = color; }, true);
  });
  $('tplBgColor').addEventListener('input', (e) => updateTpl((t) => { t.bgColor = e.target.value; }));
  initBgVideoControls();
  $('tplTitleScale').addEventListener('input', (e) => updateTpl((t) => { t.titleScale = Math.max(0.4, Math.min(2.2, Number(e.target.value) || 1)); }));
  $('tplBoxOffsetX')?.addEventListener('input', (e) => updateTpl((t) => { t.boxOffsetX = Number(e.target.value); }));
  $('tplBoxOffsetY').addEventListener('input', (e) => updateTpl((t) => { t.boxOffsetY = Number(e.target.value); }));

  const ensureEditableCustomBox = (t) => {
    if (t.customBox && typeof t.customBox === 'object') return t.customBox;
    const vp = engine.getTemplateViewport(720, 1280);
    t.customBox = {
      x: Number((vp.x / 720).toFixed(4)),
      y: Number((vp.y / 1280).toFixed(4)),
      w: Number((vp.w / 720).toFixed(4)),
      h: Number((vp.h / 1280).toFixed(4)),
      radius: 0
    };
    t.boxOffsetX = 0;
    t.boxOffsetY = 0;
    return t.customBox;
  };
  $('tplBoxW')?.addEventListener('input', (e) => updateTpl((t) => {
    const cb = ensureEditableCustomBox(t);
    const nextW = Math.max(0.20, Math.min(1, Number(e.target.value) / 100));
    const cx = cb.x + cb.w / 2;
    cb.w = Number(nextW.toFixed(4));
    cb.x = Number(Math.max(0, Math.min(1 - cb.w, cx - cb.w / 2)).toFixed(4));
  }));
  $('tplBoxH')?.addEventListener('input', (e) => updateTpl((t) => {
    const cb = ensureEditableCustomBox(t);
    const nextH = Math.max(0.15, Math.min(1, Number(e.target.value) / 100));
    const cy = cb.y + cb.h / 2;
    cb.h = Number(nextH.toFixed(4));
    cb.y = Number(Math.max(0, Math.min(1 - cb.h, cy - cb.h / 2)).toFixed(4));
  }));
  document.querySelectorAll('.tpl-box-shape').forEach((btn) => {
    btn.addEventListener('click', () => applyVideoBoxShape(btn.dataset.boxshape));
  });
  $('tplVideoStretchToggle')?.addEventListener('change', (e) => {
    store.pushUndo();
    const nextMode = e.target.checked ? 'stretch' : 'cover';
    store.project.globalFitMode = nextMode;
    for (const c of store.project.videoClips) c.fitMode = nextMode;
    if (multiPartSourceSnapshot?.videoClips) {
      for (const sc of multiPartSourceSnapshot.videoClips) sc.fitMode = nextMode;
    }
    store.emit('template');
    schedulePersistActiveForm();
    showToast(e.target.checked ? 'Đã bật Kéo giãn video khớp khung (Stretch)!' : 'Đã về chế độ Cover (giữ tỷ lệ gốc).');
  });
  $('tplBoxRadius')?.addEventListener('input', (e) => updateTpl((t) => {
    const cb = ensureEditableCustomBox(t);
    cb.radius = Number(Math.max(0, Math.min(0.14, Number(e.target.value) / 100)).toFixed(4));
  }));
  $('btnBoxPosReset')?.addEventListener('click', () => updateTpl((t) => {
    t.boxOffsetX = 0;
    t.boxOffsetY = 0;
    if (t.customBox && !t.bgImageDataUrl) {
      t.customBox = null;
    } else if (t.customBox) {
      t.customBox.x = Number(((1 - t.customBox.w) / 2).toFixed(4));
    }
  }, true));
  $('tplUnderline').addEventListener('change', (e) => updateTpl((t) => { t.showPartUnderline = e.target.checked; }, true));

  $('btnTplReset').addEventListener('click', () => {
    store.pushUndo();
    activeTemplatePresetId = '';
    store.project.template = createDefaultTemplate();
    store.project.aspectRatio = '9:16';
    store.emit('template');
    if (mergedTpl.titleFont) {
      document.fonts?.load(`900 48px "${mergedTpl.titleFont}"`).then(() => engine.renderCurrentFrame()).catch(() => {});
    }
    renderTemplatePresetList();
    schedulePersistActiveForm();
    showToast('Đã khôi phục Form 4:3 về mẫu gốc!');
  });

  // ---- TEMPLATE & TOPIC PRESET LIBRARY + F5-PROOF SERVER & LOCAL PERSISTENCE ----
  const loadCustomTemplates = () => loadCustomTemplatesLocal();
  const saveCustomTemplates = (list, nextDefaultId = undefined) => {
    saveCustomTemplatesLocal(list);
    if (nextDefaultId !== undefined) {
      defaultTemplatePresetId = String(nextDefaultId || '');
      saveDefaultPresetIdLocal(defaultTemplatePresetId);
    }
    syncTemplatesToServer(list, buildCurrentActiveFormPayload(), nextDefaultId !== undefined ? defaultTemplatePresetId : undefined);
  };

  const setPinnedDefaultPreset = (presetId, presetName = '') => {
    const nextId = defaultTemplatePresetId === presetId ? '' : presetId;
    defaultTemplatePresetId = nextId;
    saveDefaultPresetIdLocal(nextId);
    syncTemplatesToServer(null, buildCurrentActiveFormPayload(), nextId);
    renderTemplatePresetList();
    if (nextId) {
      showToast(`⭐ Đã đặt "${presetName || 'Mẫu này'}" làm mặc định — mỗi lần mở app tự nạp sẵn!`, 'success');
    } else {
      showToast('Đã bỏ ghim mẫu mặc định (app sẽ nhớ theo lần chỉnh gần nhất).');
    }
  };

  function applyTemplatePreset(preset, { silent = false, skipUndo = false } = {}) {
    if (!preset?.template) return;
    if (!skipUndo) store.pushUndo();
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
    mergedTpl.titleScale = Math.max(0.4, Math.min(2.2, Number(mergedTpl.titleScale) || 1));
    mergedTpl.titleTopScale = Math.max(0.4, Math.min(2.2, Number(mergedTpl.titleTopScale) || 1));
    mergedTpl.titleBottomScale = Math.max(0.4, Math.min(2.2, Number(mergedTpl.titleBottomScale) || 1));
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
    if (preset.voiceFilter && typeof preset.voiceFilter === 'object') {
      store.project.voiceFilter = { ...createDefaultVoiceFilter(), ...structuredClone(preset.voiceFilter) };
      renderVoiceFxControls();
      engine.syncVoiceFilterChain(store.isPlaying);
    }
    if ($('tplSaveTopicInput') && preset.topic) $('tplSaveTopicInput').value = preset.topic;
    if ($('tplSaveNameInput') && preset.name) $('tplSaveNameInput').value = preset.name;

    store.emit('template');
    if (mergedTpl.titleFont) {
      document.fonts?.load(`900 48px "${mergedTpl.titleFont}"`).then(() => engine.renderCurrentFrame()).catch(() => {});
    }
    renderTemplatePresetList();
    schedulePersistActiveForm();
    if (!silent) {
      const topicTag = preset.topic ? ` [${preset.topic}]` : '';
      const detail = preset._cloneSummary ? ` (${preset._cloneSummary})` : '';
      showToast(`Đã áp dụng "${preset.name}"${topicTag}${detail}!`, 'success');
    }
  }

  function renderTemplatePresetList() {
    const el = $('templatePresetList');
    const topicBar = $('tplTopicFilterBar');
    const defaultStatusEl = $('tplDefaultStatus');
    if (!el) return;
    const customs = loadCustomTemplates().map((c) => ({ ...c, topic: String(c.topic || 'Chung').trim() || 'Chung' }));
    const builtins = BUILTIN_TEMPLATES.map((b) => ({ ...b, topic: String(b.topic || 'Chung').trim() || 'Chung' }));
    const all = [...customs, ...builtins];

    // Refresh datalist suggestions with any user-created custom topics
    const dl = $('tplTopicSuggestions');
    const topicCounts = new Map();
    for (const p of all) {
      topicCounts.set(p.topic, (topicCounts.get(p.topic) || 0) + 1);
    }
    const orderedTopics = [
      ...TEMPLATE_TOPICS.filter((t) => topicCounts.has(t)),
      ...[...topicCounts.keys()].filter((t) => !TEMPLATE_TOPICS.includes(t)).sort((a, b) => a.localeCompare(b, 'vi'))
    ];
    if (dl) {
      const allSuggestions = [...new Set([...TEMPLATE_TOPICS, ...orderedTopics])];
      dl.innerHTML = allSuggestions.map((t) => `<option value="${escapeHtml(t)}"></option>`).join('');
    }
    if (activeTplTopicFilter !== 'all' && !topicCounts.has(activeTplTopicFilter)) {
      activeTplTopicFilter = 'all';
    }

    if (topicBar) {
      const chips = [{ key: 'all', label: `Tất cả (${all.length})` }].concat(
        orderedTopics.map((t) => ({ key: t, label: `${t} (${topicCounts.get(t)})` }))
      );
      topicBar.innerHTML = chips.map((c) =>
        `<button type="button" class="tpl-topic-chip${activeTplTopicFilter === c.key ? ' active' : ''}" data-topic="${escapeHtml(c.key)}">${escapeHtml(c.label)}</button>`
      ).join('');
    }

    if (defaultStatusEl) {
      const defObj = defaultTemplatePresetId ? all.find((p) => p.id === defaultTemplatePresetId) : null;
      if (defObj) {
        defaultStatusEl.textContent = `⭐ Mặc định: ${defObj.name.slice(0, 18)}`;
        defaultStatusEl.title = `Đang tự động nạp "${defObj.name}" (${defObj.topic}) mỗi lần mở app`;
        defaultStatusEl.classList.remove('hidden');
      } else {
        defaultStatusEl.classList.add('hidden');
      }
    }

    const filtered = activeTplTopicFilter === 'all'
      ? all
      : all.filter((p) => p.topic === activeTplTopicFilter);

    // Float pinned default preset to top of visible list
    filtered.sort((a, b) => {
      if (a.id === defaultTemplatePresetId) return -1;
      if (b.id === defaultTemplatePresetId) return 1;
      return 0;
    });

    el.innerHTML = '';
    if (filtered.length === 0) {
      el.innerHTML = '<div class="sub-empty">Chưa có mẫu nào trong chủ đề này — bấm "💾 Lưu Template + Preset" ở trên để lưu!</div>';
      return;
    }

    const customIdSet = new Set(customs.map((c) => c.id));
    for (const preset of filtered) {
      const isCustom = customIdSet.has(preset.id);
      const isDefault = Boolean(defaultTemplatePresetId && preset.id === defaultTemplatePresetId);
      const vfxId = preset.voiceFilter?.preset;
      const vfxMeta = vfxId && vfxId !== 'none' ? VOICE_FILTER_PRESETS.find((v) => v.id === vfxId) : null;
      const metaTags = [
        preset.template?.titleFont || 'Anton',
        preset.subtitleStyle ? `Sub: ${preset.subtitleStyle.replace(/^(vt_|cc_|capcut_)/, '')}` : '',
        vfxMeta ? `🎙 ${vfxMeta.badge}` : ''
      ].filter(Boolean).join(' • ');

      const row = document.createElement('div');
      row.className = `tpl-preset-btn${preset.id === activeTemplatePresetId ? ' active' : ''}${isDefault ? ' is-default' : ''}`;
      row.innerHTML = `
        <div class="tpl-preset-info">
          <div class="tpl-preset-top">
            <span class="tpl-topic-tag">${escapeHtml(preset.topic)}</span>
            <span class="tpl-preset-name">${escapeHtml(preset.name)}</span>
          </div>
          <span class="tpl-preset-meta">${escapeHtml(metaTags)}</span>
        </div>
        <span class="tpl-preset-actions">
          <button type="button" class="tpl-preset-pin${isDefault ? ' pinned' : ''}" title="${isDefault ? 'Bỏ đặt mặc định khi mở app' : 'Đặt làm mẫu mặc định tự nạp mỗi lần mở app'}">${isDefault ? '⭐' : '☆'}</button>
          ${isCustom ? '<button type="button" class="tpl-preset-upd" title="Cập nhật mẫu này bằng Template + Preset hiện tại">🔄</button><button type="button" class="tpl-preset-del" title="Xóa mẫu">✕</button>' : ''}
        </span>
      `;
      row.addEventListener('click', (e) => {
        if (e.target.closest('.tpl-preset-pin')) {
          setPinnedDefaultPreset(preset.id, preset.name);
          return;
        }
        if (e.target.closest('.tpl-preset-del')) {
          const next = loadCustomTemplates().filter((c) => c.id !== preset.id);
          if (activeTemplatePresetId === preset.id) activeTemplatePresetId = '';
          const nextDef = defaultTemplatePresetId === preset.id ? '' : undefined;
          saveCustomTemplates(next, nextDef);
          renderTemplatePresetList();
          showToast('Đã xóa mẫu Template.');
          return;
        }
        if (e.target.closest('.tpl-preset-upd')) {
          const list = loadCustomTemplates();
          const target = list.find((c) => c.id === preset.id);
          if (target) {
            const topicInput = $('tplSaveTopicInput')?.value.trim();
            target.topic = topicInput || target.topic || 'Chung';
            target.aspectRatio = store.project.aspectRatio || '9:16';
            target.fitMode = store.project.globalFitMode;
            target.subtitleStyle = $('subDefaultStyle')?.value || 'viral_red';
            target.subtitleLayout = buildCurrentSubtitleLayoutSnapshot();
            target.voiceFilter = structuredClone(store.project.voiceFilter || createDefaultVoiceFilter());
            target.template = structuredClone(store.project.template);
            target.updatedAt = Date.now();
            activeTemplatePresetId = target.id;
            saveCustomTemplates(list);
            renderTemplatePresetList();
            showToast(`Đã cập nhật "${target.name}" [${target.topic}] (Template + Sub + Giọng)!`, 'success');
          }
          return;
        }
        applyTemplatePreset(preset);
      });
      el.appendChild(row);
    }
  }

  $('tplTopicFilterBar')?.addEventListener('click', (e) => {
    const chip = e.target.closest('.tpl-topic-chip[data-topic]');
    if (!chip) return;
    activeTplTopicFilter = chip.dataset.topic || 'all';
    if (activeTplTopicFilter !== 'all' && $('tplSaveTopicInput')) {
      $('tplSaveTopicInput').value = activeTplTopicFilter;
    }
    renderTemplatePresetList();
  });

  // Restore pinned default preset (or last active Form) immediately from localStorage (0ms flash), then merge server-persisted Forms!
  defaultTemplatePresetId = loadDefaultPresetIdLocal();
  const localActive = loadActiveFormLocal();
  const localAllBoot = [...loadCustomTemplates(), ...BUILTIN_TEMPLATES];
  const localPinned = defaultTemplatePresetId ? localAllBoot.find((p) => p.id === defaultTemplatePresetId) : null;
  if (localPinned) {
    applyTemplatePreset(localPinned, { silent: true, skipUndo: true });
  } else if (localActive) {
    applyRestoredActiveForm(localActive);
  }
  renderTemplatePresetList();

  fetch('/api/templates', { cache: 'no-store' })
    .then((r) => r.json())
    .then((data) => {
      if (!data?.ok) return;
      const localList = loadCustomTemplates();
      const serverList = Array.isArray(data.customTemplates) ? data.customTemplates : [];
      if (!defaultTemplatePresetId && data.defaultPresetId) {
        defaultTemplatePresetId = String(data.defaultPresetId);
        saveDefaultPresetIdLocal(defaultTemplatePresetId);
      }
      let merged = localList;
      if (serverList.length > 0 || localList.length > 0) {
        merged = [];
        const seen = new Set();
        for (const item of [...localList, ...serverList]) {
          if (!item?.id || seen.has(item.id)) continue;
          seen.add(item.id);
          merged.push(item);
        }
        saveCustomTemplatesLocal(merged);
        if (localList.length > serverList.length) {
          syncTemplatesToServer(merged, localActive || data.activeForm || null, defaultTemplatePresetId);
        }
      }
      if (!localPinned && defaultTemplatePresetId) {
        const srvPinned = [...merged, ...BUILTIN_TEMPLATES].find((p) => p.id === defaultTemplatePresetId);
        if (srvPinned) {
          applyTemplatePreset(srvPinned, { silent: true, skipUndo: true });
          renderTemplateControls();
          engine.renderCurrentFrame();
        }
      } else if (!localPinned && !localActive && data.activeForm) {
        applyRestoredActiveForm(data.activeForm);
        saveActiveFormLocal(data.activeForm);
        renderTemplateControls();
        renderVoiceFxControls();
        engine.renderCurrentFrame();
      }
      renderTemplatePresetList();
    })
    .catch(() => {});

  const handleSaveCurrentForm = ({ pinAsDefault = false, forcePrompt = false } = {}) => {
    const list = loadCustomTemplates();
    const existingActive = list.find((c) => c.id === activeTemplatePresetId);
    const topicVal = String($('tplSaveTopicInput')?.value || existingActive?.topic || (activeTplTopicFilter !== 'all' ? activeTplTopicFilter : 'Chung')).trim() || 'Chung';
    let cleanName = String($('tplSaveNameInput')?.value || '').trim();
    if (!cleanName || forcePrompt) {
      const defaultName = cleanName || (existingActive
        ? existingActive.name
        : `${topicVal} • ${(store.project.template.titleTop || `Mẫu #${list.length + 1}`).slice(0, 22)}`);
      const prompted = window.prompt(`Đặt tên Template + Preset cho chủ đề "${topicVal}" (trùng tên cũ sẽ cập nhật đè):`, defaultName);
      if (!prompted || !prompted.trim()) return;
      cleanName = prompted.trim();
      if ($('tplSaveNameInput')) $('tplSaveNameInput').value = cleanName;
    }

    const sameIdx = list.findIndex(
      (c) => c.name.toLowerCase() === cleanName.toLowerCase() && String(c.topic || 'Chung').toLowerCase() === topicVal.toLowerCase()
    );
    const entry = {
      id: sameIdx !== -1 ? list[sameIdx].id : nextId('tpl'),
      name: cleanName,
      topic: topicVal,
      aspectRatio: store.project.aspectRatio || '9:16',
      fitMode: store.project.globalFitMode,
      subtitleStyle: $('subDefaultStyle')?.value || 'viral_red',
      subtitleLayout: buildCurrentSubtitleLayoutSnapshot(),
      voiceFilter: structuredClone(store.project.voiceFilter || createDefaultVoiceFilter()),
      template: structuredClone(store.project.template),
      updatedAt: Date.now()
    };
    if (sameIdx !== -1) {
      list[sameIdx] = entry;
    } else {
      list.unshift(entry);
    }
    activeTemplatePresetId = entry.id;
    if (activeTplTopicFilter !== 'all' && activeTplTopicFilter !== topicVal) {
      activeTplTopicFilter = topicVal;
    }
    saveCustomTemplates(list, pinAsDefault ? entry.id : undefined);
    renderTemplatePresetList();
    showToast(
      pinAsDefault
        ? `⭐ Đã lưu "${cleanName}" [${topicVal}] & đặt làm mặc định mỗi lần mở app!`
        : `💾 Đã lưu Template + Preset "${cleanName}" vào chủ đề [${topicVal}] (F5 không mất)!`,
      'success'
    );
  };

  $('btnSaveCustomTpl')?.addEventListener('click', () => handleSaveCurrentForm({ forcePrompt: true }));
  $('btnSaveFormMain')?.addEventListener('click', () => handleSaveCurrentForm({ pinAsDefault: false }));
  $('btnSaveAndPinDefault')?.addEventListener('click', () => handleSaveCurrentForm({ pinAsDefault: true }));
  $('btnSaveFormBottom')?.addEventListener('click', () => handleSaveCurrentForm({ pinAsDefault: false }));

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

  // Real pixel & geometry analyzer for uploaded reference template screenshots & blank graphic frame mockups!
  // Measures actual background bar color, blank-frame cutout rectangle (x, y, w, h, radius), pre-drawn Part pill badge, 4:3 box bounds, outer blur, title/accent hex colors, and aspect ratio.
  function analyzeReferenceTemplateImage(dataUrl) {
    return new Promise((resolve) => {
      if (!dataUrl) return resolve(null);
      const img = new Image();
      img.onload = () => {
        try {
          const natW = img.naturalWidth || 720;
          const natH = img.naturalHeight || 1280;
          const aspect = natW / Math.max(1, natH);
          const W = 360;
          const H = Math.max(160, Math.min(720, Math.round(W / Math.max(0.4, Math.min(2.2, aspect)))));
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
            const cx = Math.max(0, Math.min(W - 1, Math.round(x)));
            const cy = Math.max(0, Math.min(H - 1, Math.round(y)));
            const idx = (cy * W + cx) * 4;
            return [data[idx], data[idx + 1], data[idx + 2]];
          };
          const colorDist = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
          const median = (arr) => {
            if (!arr.length) return 0;
            const s = [...arr].sort((a, b) => a - b);
            return s[Math.floor(s.length / 2)];
          };

          // 0. PRECISION BLANK GRAPHIC FRAME DETECTOR (detects mockup frames with an empty video cutout box on grid/gradient/solid backgrounds!)
          let inR = 0; let inG = 0; let inB = 0; let inCnt = 0; let inEdgeSum = 0;
          const inSamples = [];
          for (let y = Math.floor(H * 0.42); y < Math.floor(H * 0.58); y += 2) {
            for (let x = Math.floor(W * 0.25); x < Math.floor(W * 0.75); x += 2) {
              const p = pxAt(x, y);
              const p2 = pxAt(x + 1, y);
              inR += p[0]; inG += p[1]; inB += p[2]; inCnt += 1;
              inEdgeSum += colorDist(p, p2) / 3;
              inSamples.push(p);
            }
          }
          const centerMean = [inR / Math.max(1, inCnt), inG / Math.max(1, inCnt), inB / Math.max(1, inCnt)];
          const centerStd = Math.sqrt(
            inSamples.reduce((acc, p) => acc + ((p[0] - centerMean[0]) ** 2 + (p[1] - centerMean[1]) ** 2 + (p[2] - centerMean[2]) ** 2) / 3, 0) / Math.max(1, inSamples.length)
          );
          const centerEdge = inEdgeSum / Math.max(1, inCnt);

          let isBlankFrameTemplate = false;
          let customBox = null;
          let boxBorderHex = '';
          let partBadge = null;

          if (centerStd < 18 && centerEdge < 5.5) {
            const cyMid = Math.floor(H * 0.5);
            const cxMid = Math.floor(W * 0.5);
            const colXs = [0.34, 0.42, 0.50, 0.58, 0.66].map((f) => Math.floor(W * f));
            const topHits = [];
            const botHits = [];
            for (const x of colXs) {
              for (let y = cyMid; y >= Math.floor(H * 0.08); y--) {
                if (colorDist(pxAt(x, y), centerMean) > 22) { topHits.push(y); break; }
              }
              for (let y = cyMid; y <= Math.floor(H * 0.90); y++) {
                if (colorDist(pxAt(x, y), centerMean) > 22) { botHits.push(y); break; }
              }
            }
            if (topHits.length >= 4 && botHits.length >= 4) {
              const topSpread = Math.max(...topHits) - Math.min(...topHits);
              const botSpread = Math.max(...botHits) - Math.min(...botHits);
              const y1 = median(topHits);
              const y2 = median(botHits);
              const boxHPct = (y2 - y1) / H;
              if (topSpread <= H * 0.03 && botSpread <= H * 0.03 && boxHPct >= 0.18 && boxHPct <= 0.72) {
                const rowYs = [0.25, 0.37, 0.50, 0.63, 0.75].map((f) => Math.floor(y1 + (y2 - y1) * f));
                const leftHits = [];
                const rightHits = [];
                for (const y of rowYs) {
                  let lx = 0;
                  for (let x = cxMid; x >= 0; x--) {
                    if (colorDist(pxAt(x, y), centerMean) > 22) { lx = x; break; }
                  }
                  leftHits.push(lx);
                  let rx = W - 1;
                  for (let x = cxMid; x < W; x++) {
                    if (colorDist(pxAt(x, y), centerMean) > 22) { rx = x; break; }
                  }
                  rightHits.push(rx);
                }
                const leftSpread = Math.max(...leftHits) - Math.min(...leftHits);
                const rightSpread = Math.max(...rightHits) - Math.min(...rightHits);
                const x1 = median(leftHits);
                const x2 = median(rightHits);
                const boxWPct = (x2 - x1) / W;

                if (leftSpread <= W * 0.035 && rightSpread <= W * 0.035 && boxWPct >= 0.48) {
                  isBlankFrameTemplate = true;
                  // Estimate corner radius by scanning rightwards from x1 along y = y1 + 3..5
                  let radiusPx = 0;
                  const probeY = Math.min(y2 - 2, y1 + Math.max(2, Math.round(H * 0.005)));
                  for (let dx = 0; dx < Math.floor((x2 - x1) * 0.14); dx++) {
                    if (colorDist(pxAt(x1 + dx, probeY), centerMean) <= 22) {
                      radiusPx = dx;
                      break;
                    }
                  }
                  // If border is rounded, radius at probeY is slightly smaller than true radius — boost cleanly or default 0.025 if corner is clearly curved
                  const cornerDist = colorDist(pxAt(x1 + 2, y1 + 2), centerMean);
                  const estRadius = cornerDist > 20 ? Math.max(0.022, Math.min(0.08, (radiusPx * 1.45) / W)) : 0;

                  customBox = {
                    x: Number((x1 / W).toFixed(4)),
                    y: Number((y1 / H).toFixed(4)),
                    w: Number(((x2 - x1) / W).toFixed(4)),
                    h: Number(((y2 - y1) / H).toFixed(4)),
                    radius: Number(estRadius.toFixed(4))
                  };
                  const bPx = pxAt(cxMid, y1);
                  boxBorderHex = rgbToHex(bPx[0], bPx[1], bPx[2]);

                  // Detect pre-drawn Part pill / box badge below the video box (y2 + 1.5% .. 90%)
                  // Group contiguous hits into clusters (gap <= 7.5% H) and pick the FIRST pill cluster right below the video box so bottom icons/sparkles never shift centerY!
                  const badgeHits = [];
                  const yScanStart = Math.min(H - 4, y2 + Math.max(6, Math.floor(H * 0.015)));
                  const yScanEnd = Math.floor(H * 0.90);
                  for (let y = yScanStart; y < yScanEnd; y++) {
                    let maxD = 0;
                    let bestPx = null;
                    for (let dx = -12; dx <= 12; dx += 2) {
                      const p = pxAt(cxMid + dx, y);
                      const d = colorDist(p, centerMean);
                      if (d > maxD) { maxD = d; bestPx = p; }
                    }
                    if (maxD > 48 && bestPx) {
                      badgeHits.push({ y, px: bestPx, d: maxD });
                    }
                  }
                  if (badgeHits.length >= 2) {
                    const maxGap = Math.max(12, Math.floor(H * 0.075));
                    const firstCluster = [badgeHits[0]];
                    for (let i = 1; i < badgeHits.length; i++) {
                      if (badgeHits[i].y - firstCluster[firstCluster.length - 1].y <= maxGap) {
                        firstCluster.push(badgeHits[i]);
                      } else {
                        break;
                      }
                    }
                    const py1 = firstCluster[0].y;
                    const py2 = firstCluster[firstCluster.length - 1].y;
                    const phPct = (py2 - py1) / H;
                    if (phPct >= 0.018 && phPct <= 0.12) {
                      let bestHit = firstCluster[0];
                      for (const h of firstCluster) {
                        if (h.d > bestHit.d) bestHit = h;
                      }
                      partBadge = {
                        found: true,
                        topY: Number((py1 / H).toFixed(4)),
                        botY: Number((py2 / H).toFixed(4)),
                        centerY: Number(((py1 + py2) / (2 * H)).toFixed(4)),
                        height: Number(phPct.toFixed(4)),
                        borderHex: rgbToHex(bestHit.px[0], bestHit.px[1], bestHit.px[2])
                      };
                    }
                  }
                }
              }
            }
          }

          // 1. Sample interior 8%..90% of top (1..8%) & bottom (92..99%) using medians (avoids black screenshot edge borders!)
          const sampleStripList = (y0, y1) => {
            const arr = [];
            const rs = []; const gs = []; const bs = [];
            const xFracs = [0.08, 0.16, 0.28, 0.42, 0.50, 0.58, 0.72, 0.84, 0.90];
            for (let y = y0; y < y1; y += 2) {
              for (const xf of xFracs) {
                const rgb = pxAt(Math.floor(W * xf), y);
                rs.push(rgb[0]); gs.push(rgb[1]); bs.push(rgb[2]);
                arr.push(rgb);
              }
            }
            const med = (vals) => {
              if (!vals.length) return 0;
              const s = [...vals].sort((a, b) => a - b);
              return s[Math.floor(s.length / 2)];
            };
            const avg = [med(rs), med(gs), med(bs)];
            const std = Math.sqrt(
              arr.reduce((acc, p) => acc + ((p[0] - avg[0]) ** 2 + (p[1] - avg[1]) ** 2 + (p[2] - avg[2]) ** 2) / 3, 0) / Math.max(1, arr.length)
            );
            return { arr, avg, std };
          };
          const topStrip = sampleStripList(Math.max(1, Math.floor(H * 0.01)), Math.max(6, Math.floor(H * 0.08)));
          const botStrip = sampleStripList(Math.min(H - 6, Math.floor(H * 0.92)), Math.max(2, Math.floor(H * 0.99)));
          const avgBg = [
            (topStrip.avg[0] + botStrip.avg[0]) / 2,
            (topStrip.avg[1] + botStrip.avg[1]) / 2,
            (topStrip.avg[2] + botStrip.avg[2]) / 2
          ];
          const topBotDist = colorDist(topStrip.avg, botStrip.avg);
          const bgStd = (topStrip.std + botStrip.std) / 2;
          const bgColor = rgbToHex(avgBg[0], avgBg[1], avgBg[2]);
          const bgLum = (avgBg[0] * 0.299 + avgBg[1] * 0.587 + avgBg[2] * 0.114);

          // 2. Compute per-row edge detail & distance from top/bottom bar colors to locate the middle video box [boxTopRow .. boxBotRow]
          const rowEdge = new Float32Array(H);
          const rowNonBg = new Float32Array(H);
          const xScanL = Math.floor(W * 0.06);
          const xScanR = Math.floor(W * 0.92);
          for (let y = 0; y < H; y++) {
            let eSum = 0; let nbCnt = 0;
            for (let x = xScanL; x < xScanR; x += 2) {
              const p = pxAt(x, y);
              const p2 = pxAt(x + 2, y);
              eSum += (Math.abs(p[0] - p2[0]) + Math.abs(p[1] - p2[1]) + Math.abs(p[2] - p2[2])) / 3;
              const dTop = Math.abs(p[0] - topStrip.avg[0]) + Math.abs(p[1] - topStrip.avg[1]) + Math.abs(p[2] - topStrip.avg[2]);
              const dBot = Math.abs(p[0] - botStrip.avg[0]) + Math.abs(p[1] - botStrip.avg[1]) + Math.abs(p[2] - botStrip.avg[2]);
              if (Math.min(dTop, dBot) > 58) nbCnt += 1;
            }
            const samplesPerRow = Math.max(1, Math.floor((xScanR - xScanL) / 2));
            rowEdge[y] = eSum / samplesPerRow;
            rowNonBg[y] = nbCnt / samplesPerRow;
          }

          const avgBand = (arr, f0, f1) => {
            const a = Math.floor(H * f0); const b = Math.max(a + 1, Math.floor(H * f1));
            let s = 0;
            for (let i = a; i < b; i++) s += arr[i];
            return s / (b - a);
          };
          const topEdge = avgBand(rowEdge, 0.01, 0.10);
          const midEdge = avgBand(rowEdge, 0.36, 0.64);
          const botEdge = avgBand(rowEdge, 0.90, 0.99);
          const topNonBg = avgBand(rowNonBg, 0.01, 0.08);
          const midNonBg = avgBand(rowNonBg, 0.36, 0.64);

          // Distinguish: solid flat bars vs textured bars (sand/paper/fabric/gradient) vs blurred video backdrop!
          // Textured bars share consistent warm/cool tone top-to-bottom (topBotDist < 85 Manhattan = ~28/ch) and low std (< 32).
          const isConsistentBarBackdrop = !isBlankFrameTemplate && topBotDist < 85 && bgStd < 32 && topNonBg < 0.28 && midNonBg > 0.38;
          const isTexturedBars = isConsistentBarBackdrop && bgStd >= 3.2;
          const isSolidBars = isConsistentBarBackdrop && bgStd < 3.2;
          const isBlurredBackdrop = !isBlankFrameTemplate && !isSolidBars && !isTexturedBars && midEdge > Math.max(5, topEdge * 1.85) && midEdge > Math.max(5, botEdge * 1.65);
          const has43Frame = isBlankFrameTemplate || isSolidBars || isTexturedBars || isBlurredBackdrop;

          // Estimate EXACT vertical video box bounds by scanning OUTWARD from the middle (50%)
          // so a black/white title card above the video or Part box below NEVER pollutes the video edges!
          let boxTopPct = customBox ? customBox.y : 0.27;
          let boxBotPct = customBox ? (customBox.y + customBox.h) : 0.72;
          if (isSolidBars || isTexturedBars) {
            const midY = Math.floor(H * 0.50);
            let foundTop = Math.floor(H * 0.27);
            for (let y = midY; y >= Math.floor(H * 0.12); y--) {
              if (rowNonBg[y] < 0.20 && rowNonBg[Math.max(0, y - 2)] < 0.20) {
                foundTop = y + 1;
                break;
              }
            }
            let foundBot = Math.floor(H * 0.72);
            for (let y = midY; y <= Math.floor(H * 0.88); y++) {
              if (rowNonBg[y] < 0.20 && rowNonBg[Math.min(H - 1, y + 2)] < 0.20) {
                foundBot = y - 1;
                break;
              }
            }
            if ((foundBot - foundTop) / H >= 0.24 && (foundBot - foundTop) / H <= 0.72) {
              boxTopPct = foundTop / H;
              boxBotPct = foundBot / H;
            }
          }
          const boxCenterPct = (boxTopPct + boxBotPct) / 2;
          const boxOffsetY = has43Frame && !customBox ? Math.round(Math.max(-100, Math.min(100, (boxCenterPct - 0.49) / 0.25 * 100))) : 0;

          // 3. Extract real foreground text, title box card (black_box_white / white_box_black), and accent colors from top header zone
          const hdrEndY = Math.max(Math.floor(H * 0.12), Math.floor(H * Math.min(0.34, boxTopPct - 0.01)));
          let vividBest = null;
          let vividWeight = 0;
          const hueBuckets = {};
          let brightYRows = [];
          let darkCardPixels = 0;
          let whiteCardPixels = 0;
          let hdrTotal = 0;
          let darkCardYRows = [];
          for (let y = Math.floor(H * 0.04); y < hdrEndY; y += 2) {
            let rowBright = 0;
            let rowDarkCard = 0;
            for (let x = Math.floor(W * 0.06); x < Math.floor(W * 0.94); x += 2) {
              const [r, g, b] = pxAt(x, y);
              hdrTotal += 1;
              if (r < 32 && g < 32 && b < 32) { darkCardPixels += 1; rowDarkCard += 1; }
              if (r > 235 && g > 235 && b > 235) whiteCardPixels += 1;
              const distBg = Math.abs(r - avgBg[0]) + Math.abs(g - avgBg[1]) + Math.abs(b - avgBg[2]);
              if (distBg < 65) continue;
              const hsv = rgbToHsv(r, g, b);
              if (hsv.v > 0.65) rowBright += 1;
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
            if (rowBright > W * 0.04) brightYRows.push(y / H);
            if (rowDarkCard > W * 0.25) darkCardYRows.push(y / H);
          }

          const darkCardRatio = darkCardPixels / Math.max(1, hdrTotal);
          const whiteCardRatio = whiteCardPixels / Math.max(1, hdrTotal);
          let detectedTitleBox = null;
          if (bgLum > 85 && darkCardRatio > 0.14 && darkCardYRows.length >= 4) {
            detectedTitleBox = {
              style: 'black_box_white',
              bgColor: '#000000',
              topY: Number(darkCardYRows[0].toFixed(3)),
              botY: Number(darkCardYRows[darkCardYRows.length - 1].toFixed(3))
            };
          } else if (bgLum < 80 && whiteCardRatio > 0.22) {
            detectedTitleBox = {
              style: 'white_box_black',
              bgColor: '#ffffff'
            };
          }

          const hasHeaderText = brightYRows.length >= 2 || Boolean(detectedTitleBox);
          const accentHex = partBadge?.borderHex
            ? partBadge.borderHex
            : (vividBest && vividBest.n >= 12
                ? rgbToHex(vividBest.r / vividBest.n, vividBest.g / vividBest.n, vividBest.b / vividBest.n)
                : '#ffffff');
          const accentHsv = partBadge?.borderHex
            ? (() => {
                const hex = partBadge.borderHex.replace('#', '');
                return rgbToHsv(parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16));
              })()
            : (vividBest && vividBest.n >= 12
                ? rgbToHsv(vividBest.r / vividBest.n, vividBest.g / vividBest.n, vividBest.b / vividBest.n)
                : { h: 0, s: 0, v: 1 });

          // Locate top & bottom title line Y coordinates from bright text bands
          let titleTopY = null;
          let titleBottomY = null;
          if (brightYRows.length >= 2) {
            const firstY = brightYRows[0];
            const lastY = brightYRows[brightYRows.length - 1];
            if (lastY - firstY > 0.045) {
              titleTopY = Number((firstY + (lastY - firstY) * 0.24).toFixed(3));
              titleBottomY = Number((firstY + (lastY - firstY) * 0.76).toFixed(3));
            } else {
              titleTopY = Number(((firstY + lastY) / 2).toFixed(3));
            }
          } else if (customBox) {
            titleTopY = Number(Math.max(0.08, customBox.y * 0.44).toFixed(3));
            titleBottomY = Number(Math.max(0.14, customBox.y * 0.70).toFixed(3));
          }

          // 4. Detect bottom Part badge style (black_box vs white_box vs underline vs pill) in boxBotPct+3%..95%
          let whiteBoxPixels = 0; let blackBoxPixels = 0; let botCheckTotal = 0; let coloredBarPixels = 0;
          const blackBoxYRows = [];
          const botScanStart = Math.max(Math.floor(H * 0.72), Math.floor(H * Math.min(0.86, boxBotPct + 0.03)));
          const botScanEnd = Math.floor(H * 0.95);
          for (let y = botScanStart; y < botScanEnd; y += 2) {
            let rowBlack = 0;
            for (let x = Math.floor(W * 0.28); x < Math.floor(W * 0.72); x += 2) {
              const [r, g, b] = pxAt(x, y);
              botCheckTotal += 1;
              if (r > 225 && g > 225 && b > 225) whiteBoxPixels += 1;
              if (r < 32 && g < 32 && b < 32) { blackBoxPixels += 1; rowBlack += 1; }
              const hsv = rgbToHsv(r, g, b);
              if (hsv.s > 0.5 && hsv.v > 0.45) coloredBarPixels += 1;
            }
            if (rowBlack > W * 0.08) blackBoxYRows.push(y / H);
          }
          const whiteRatio = whiteBoxPixels / Math.max(1, botCheckTotal);
          const blackRatio = blackBoxPixels / Math.max(1, botCheckTotal);
          const colorBarRatio = coloredBarPixels / Math.max(1, botCheckTotal);
          const detectedPartY = blackBoxYRows.length >= 2
            ? Number(((blackBoxYRows[0] + blackBoxYRows[blackBoxYRows.length - 1]) / 2).toFixed(3))
            : null;
          const detectedPartStyle = partBadge?.found
            ? 'pill_outline'
            : (blackRatio > 0.08 && bgLum > 90
                ? 'black_box'
                : (whiteRatio > 0.16 && bgLum < 160
                    ? 'white_box'
                    : (colorBarRatio > 0.015 ? 'underline' : 'pill_outline')));

          const aspectRatio = aspect < 0.7 ? '9:16' : aspect < 0.9 ? '4:5' : aspect < 1.15 ? '1:1' : aspect < 1.55 ? '4:3' : '16:9';

          resolve({
            aspectRatio,
            bgColor,
            bgIsDark: bgLum < 90,
            isBlankFrameTemplate,
            customBox,
            boxBorderHex,
            partBadge,
            hasHeaderText,
            has43Frame,
            isSolidBars,
            isTexturedBars,
            isBlurredBackdrop,
            detectedTitleBox,
            boxTopPct: Number(boxTopPct.toFixed(3)),
            boxBotPct: Number(boxBotPct.toFixed(3)),
            boxOffsetY,
            titleTopY,
            titleBottomY,
            detectedAccentHex: accentHex,
            detectedAccentHue: Math.round(accentHsv.h),
            detectedAccentSat: Number(accentHsv.s.toFixed(2)),
            detectedPartStyle,
            detectedPartY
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
      tpl.enabled = Boolean(metrics.has43Frame || metrics.isBlankFrameTemplate);
      tpl.bgColor = metrics.bgColor || '#09090b';
      tpl.outerBlur = Boolean(metrics.isBlurredBackdrop);
      tpl.boxOffsetY = metrics.boxOffsetY || 0;
      if (metrics.customBox) {
        tpl.customBox = structuredClone(metrics.customBox);
        tpl.boxBorderColor = metrics.boxBorderHex || '';
      }
      if (metrics.titleTopY) tpl.titleTopY = metrics.titleTopY;
      if (metrics.titleBottomY) tpl.titleBottomY = metrics.titleBottomY;
      fitMode = metrics.isBlurredBackdrop ? 'blur_bg' : 'cover';
      tpl.partStyle = metrics.detectedPartStyle || 'underline';
      tpl.showPartUnderline = tpl.partStyle === 'underline';
      if (metrics.isBlankFrameTemplate) {
        if (!metrics.hasHeaderText) {
          tpl.titleTop = '';
          tpl.titleBottom = '';
        }
        tpl.watermark = '';
        if (metrics.partBadge?.found) {
          tpl.partY = metrics.partBadge.centerY;
          tpl.partDrawnInFrame = true;
          tpl.partBorderColor = metrics.partBadge.borderHex || '#52b6e7';
          tpl.partText = 'PART 1';
        } else {
          tpl.partText = '';
        }
      }

      if (metrics.detectedPartY) tpl.partY = metrics.detectedPartY;
      // Map measured title card box or accent hue directly to the closest viral title + subtitle preset!
      const hue = metrics.detectedAccentHue;
      const sat = metrics.detectedAccentSat;
      if (metrics.detectedTitleBox?.style) {
        tpl.titleStyle = metrics.detectedTitleBox.style;
        tpl.titleBoxColor = metrics.detectedTitleBox.bgColor || '';
        tpl.titleFont = 'Russo One';
        tpl.titleTopColor = metrics.detectedTitleBox.style === 'white_box_black' ? '#09090b' : '#ffffff';
        tpl.accentColor = tpl.titleTopColor;
        tpl.highlightColor = '#ffe600';
        subtitleStyle = 'cc_yellow_italic';
      } else if (sat >= 0.42) {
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

  // Automatically extract a 100% clean textured background (sand, kraft paper, marble, fabric, gradient)
  // directly from the user's reference screenshot — erasing old titles, Part badges, and middle video!
  function extractCleanBackdropFromReferenceImage(dataUrl, boxTopPct = 0.27, boxBotPct = 0.72, bgHex = '#c5b49b') {
    return new Promise((resolve) => {
      if (!dataUrl) return resolve('');
      const img = new Image();
      img.onload = () => {
        try {
          const natW = img.naturalWidth || 0;
          const natH = img.naturalHeight || 0;
          if (natW < 64 || natH < 64) return resolve('');

          const sW = Math.min(720, natW);
          const sH = Math.max(120, Math.round((natH / natW) * sW));
          const srcCanvas = document.createElement('canvas');
          srcCanvas.width = sW;
          srcCanvas.height = sH;
          const sCtx = srcCanvas.getContext('2d', { willReadFrequently: true });
          if (!sCtx) return resolve('');
          sCtx.drawImage(img, 0, 0, sW, sH);
          const pixels = sCtx.getImageData(0, 0, sW, sH).data;

          const hexClean = String(bgHex || '#c5b49b').replace('#', '').padEnd(6, '0');
          const bgR = parseInt(hexClean.slice(0, 2), 16) || 180;
          const bgG = parseInt(hexClean.slice(2, 4), 16) || 165;
          const bgB = parseInt(hexClean.slice(4, 6), 16) || 140;

          // Find tallest contiguous clean horizontal texture band inside [yStart .. yEnd] (free of boxes/text/badges)
          const findBestCleanBand = (yStart, yEnd) => {
            const cleanFlags = [];
            const x0 = Math.floor(sW * 0.04);
            const x1 = Math.floor(sW * 0.96);
            for (let y = yStart; y < yEnd; y++) {
              let match = 0;
              let total = 0;
              for (let x = x0; x < x1; x += 3) {
                const idx = (y * sW + x) * 4;
                const d = Math.abs(pixels[idx] - bgR) + Math.abs(pixels[idx + 1] - bgG) + Math.abs(pixels[idx + 2] - bgB);
                if (d <= 72) match += 1;
                total += 1;
              }
              cleanFlags.push(match / Math.max(1, total) >= 0.88);
            }
            let bestStart = -1;
            let bestLen = 0;
            let curStart = -1;
            let curLen = 0;
            for (let i = 0; i < cleanFlags.length; i++) {
              if (cleanFlags[i]) {
                if (curStart === -1) curStart = i;
                curLen += 1;
                if (curLen > bestLen) {
                  bestLen = curLen;
                  bestStart = curStart;
                }
              } else {
                curStart = -1;
                curLen = 0;
              }
            }
            if (bestLen < 12) return null;
            // Trim 2px safety margin from top/bottom of clean band so no box edge bleeds in
            const pad = Math.min(3, Math.floor(bestLen / 6));
            return {
              y: yStart + bestStart + pad,
              h: Math.max(8, bestLen - pad * 2)
            };
          };

          const topLimit = Math.max(20, Math.floor(sH * Math.max(0.10, boxTopPct - 0.015)));
          const botStart = Math.min(sH - 20, Math.floor(sH * Math.min(0.90, boxBotPct + 0.015)));
          const topBand = findBestCleanBand(2, topLimit);
          const botBand = findBestCleanBand(botStart, sH - 2);
          const fallbackBand = topBand || botBand || { y: 0, h: Math.max(16, Math.floor(sH * 0.08)) };

          const outW = 720;
          const outH = 1280;
          const outCanvas = document.createElement('canvas');
          outCanvas.width = outW;
          outCanvas.height = outH;
          const oCtx = outCanvas.getContext('2d');
          if (!oCtx) return resolve('');
          oCtx.fillStyle = bgHex || '#c5b49b';
          oCtx.fillRect(0, 0, outW, outH);

          // Trim 3% right edge if screenshot has a black phone-edge border when drawing clean texture strips
          const cropX = Math.floor(sW * 0.02);
          const cropW = Math.max(32, Math.floor(sW * 0.94));
          const fillRegionMirrored = (band, destY0, destY1) => {
            const tileH = Math.max(24, Math.round((band.h / sH) * outH));
            oCtx.save();
            oCtx.beginPath();
            oCtx.rect(0, destY0, outW, Math.max(1, destY1 - destY0));
            oCtx.clip();
            let curY = destY0;
            let flip = false;
            while (curY < destY1) {
              oCtx.save();
              if (flip) {
                oCtx.translate(0, curY + tileH);
                oCtx.scale(1, -1);
                oCtx.drawImage(srcCanvas, cropX, band.y, cropW, band.h, 0, 0, outW, tileH);
              } else {
                oCtx.drawImage(srcCanvas, cropX, band.y, cropW, band.h, 0, curY, outW, tileH);
              }
              oCtx.restore();
              curY += tileH;
              flip = !flip;
            }
            oCtx.restore();
          };

          const midSplit = Math.round(outH * 0.5);
          fillRegionMirrored(topBand || fallbackBand, 0, midSplit);
          fillRegionMirrored(botBand || fallbackBand, midSplit, outH);

          resolve(outCanvas.toDataURL('image/jpeg', 0.91));
        } catch {
          resolve('');
        }
      };
      img.onerror = () => resolve('');
      img.src = dataUrl;
    });
  }

  // Compress/resize a crisp copy of the original screenshot for AI Vision (keeps text/layout razor-sharp at <=1440px, ~150-300KB instead of 5-15MB PNG!)
  function prepareImageForAiVision(sample, maxDim = 1440, quality = 0.88) {
    return new Promise((resolve) => {
      if (!sample?.dataUrl) return resolve({ base64: '', mime: 'image/jpeg' });
      const fallback = { base64: sample.base64 || '', mime: sample.mime || 'image/jpeg' };
      const img = new Image();
      img.onload = () => {
        try {
          const natW = img.naturalWidth || 0;
          const natH = img.naturalHeight || 0;
          if (!natW || !natH) return resolve(fallback);
          const scale = Math.min(1, maxDim / Math.max(natW, natH));
          const w = Math.max(1, Math.round(natW * scale));
          const h = Math.max(1, Math.round(natH * scale));
          const c = document.createElement('canvas');
          c.width = w;
          c.height = h;
          const ctx = c.getContext('2d');
          if (!ctx) return resolve(fallback);
          ctx.fillStyle = '#000000';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          const jpegUrl = c.toDataURL('image/jpeg', quality);
          const jpegBase64 = jpegUrl.split(',')[1] || '';
          if (jpegBase64 && jpegBase64.length < fallback.base64.length) {
            return resolve({ base64: jpegBase64, mime: 'image/jpeg' });
          }
          // If original was already smaller (e.g. small JPEG/WEBP), keep whichever is smaller & safe
          if (jpegBase64 && scale < 1) {
            return resolve({ base64: jpegBase64, mime: 'image/jpeg' });
          }
          resolve(fallback);
        } catch {
          resolve(fallback);
        }
      };
      img.onerror = () => resolve(fallback);
      img.src = sample.dataUrl;
    });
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
      // Stage 1: Always run real Canvas pixel & geometry analyzer on the FULL original reference image!
      const imageMetrics = pendingSampleImage?.dataUrl
        ? await analyzeReferenceTemplateImage(pendingSampleImage.dataUrl)
        : null;

      let preset;
      let fallbackNotice = '';
      if (store.apiConfig.apiKey || store.serverCapabilities?.serverHasApiKey) {
        if (lbl) lbl.textContent = 'AI Vision đang nhân bản mẫu...';
        try {
          const prepared = pendingSampleImage
            ? await prepareImageForAiVision(pendingSampleImage, 1440, 0.88)
            : { base64: '', mime: 'image/jpeg' };
          const res = await fetch('/api/ai/template', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              apiKey: store.apiConfig.apiKey,
              provider: store.apiConfig.provider,
              model: store.apiConfig.model,
              baseUrl: store.apiConfig.baseUrl,
              imageBase64: prepared.base64,
              imageMime: prepared.mime,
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
            template: { ...(data.template || {}) },
            _isGraphicFrame: Boolean(data.isGraphicFrame || imageMetrics?.isBlankFrameTemplate),
            _backdropType: String(data.backdropType || ''),
            _videoBox: data.videoBox && typeof data.videoBox === 'object' ? data.videoBox : null,
            _cloneSummary: sumParts.join(' • ')
          };
        } catch (aiErr) {
          if (imageMetrics || promptTxt) {
            fallbackNotice = `AI Vision tạm lỗi (${aiErr?.message || 'mất kết nối'}), đã nhân bản bằng phân tích pixel ảnh gốc!`;
            preset = {
              id: nextId('tpl'),
              ...buildOfflineTemplateFromImageAndPrompt(promptTxt, imageMetrics),
              _isGraphicFrame: Boolean(imageMetrics?.isBlankFrameTemplate),
              _backdropType: imageMetrics?.isTexturedBars ? 'textured_bar' : (imageMetrics?.isSolidBars ? 'solid' : '')
            };
          } else {
            throw aiErr;
          }
        }
      } else {
        preset = {
          id: nextId('tpl'),
          ...buildOfflineTemplateFromImageAndPrompt(promptTxt, imageMetrics),
          _isGraphicFrame: Boolean(imageMetrics?.isBlankFrameTemplate),
          _backdropType: imageMetrics?.isTexturedBars ? 'textured_bar' : (imageMetrics?.isSolidBars ? 'solid' : '')
        };
      }

      // Case A: Blank graphic frame / mockup image -> bake the ACTUAL frame graphic 1:1 with exact rounded video cutout!
      if ((preset._isGraphicFrame || imageMetrics?.isBlankFrameTemplate) && pendingSampleImage?.dataUrl) {
        const framePrep = await prepareImageForAiVision(pendingSampleImage, 1920, 0.92);
        const frameDataUrl = framePrep?.base64
          ? `data:${framePrep.mime || 'image/jpeg'};base64,${framePrep.base64}`
          : pendingSampleImage.dataUrl;
        preset.template.enabled = true;
        preset.template.outerBlur = false;
        preset.template.bgImageDataUrl = frameDataUrl;
        preset.fitMode = 'cover';
        // Prefer exact pixel-measured cutout box over rough LLM coordinates whenever blank frame detector measured it cleanly!
        if (imageMetrics?.customBox) {
          preset.template.customBox = structuredClone(imageMetrics.customBox);
          preset.template.boxOffsetY = 0;
        }
        if (imageMetrics?.partBadge?.found) {
          preset.template.partY = imageMetrics.partBadge.centerY;
          preset.template.partDrawnInFrame = true;
          preset.template.partStyle = 'pill_outline';
          preset.template.partBorderColor = imageMetrics.partBadge.borderHex || preset.template.partBorderColor || '#52b6e7';
          preset.template.accentColor = imageMetrics.partBadge.borderHex || preset.template.accentColor;
          if (!preset.template.partText) preset.template.partText = 'PART 1';
        }
        if (imageMetrics && !imageMetrics.hasHeaderText) {
          preset.template.titleTop = '';
          preset.template.titleBottom = '';
          preset.template.watermark = '';
          if (imageMetrics.titleTopY) preset.template.titleTopY = imageMetrics.titleTopY;
          if (imageMetrics.titleBottomY) preset.template.titleBottomY = imageMetrics.titleBottomY;
        }
        preset._cloneSummary = [
          'Khung ảnh mẫu 1:1',
          preset.template.customBox ? `Ô video bo góc (${Math.round(preset.template.customBox.w * 100)}%×${Math.round(preset.template.customBox.h * 100)}%)` : 'Khung 4:3',
          preset.template.partDrawnInFrame ? 'Badge Part khớp vị trí' : ''
        ].filter(Boolean).join(' • ');
      } else if (
        pendingSampleImage?.dataUrl &&
        preset.template?.enabled !== false &&
        (preset._backdropType === 'textured_bar' || (imageMetrics?.isTexturedBars && preset._backdropType !== 'blur_video'))
      ) {
        // Case B: Real video screenshot with textured top & bottom bars (sand, kraft paper, marble, fabric, gradient)!
        // Automatically extract the REAL clean texture strips from the screenshot itself (zero manual background upload needed!)
        const vTop = Number.isFinite(Number(preset._videoBox?.yTop))
          ? Math.max(0.14, Math.min(0.45, Number(preset._videoBox.yTop)))
          : (imageMetrics?.boxTopPct || 0.27);
        const vBot = Number.isFinite(Number(preset._videoBox?.yBot))
          ? Math.max(vTop + 0.22, Math.min(0.86, Number(preset._videoBox.yBot)))
          : (imageMetrics?.boxBotPct || 0.72);
        const bgHex = preset.template.bgColor || imageMetrics?.bgColor || '#c5b49b';
        const cleanTextureUrl = await extractCleanBackdropFromReferenceImage(pendingSampleImage.dataUrl, vTop, vBot, bgHex);
        preset.template.enabled = true;
        preset.template.outerBlur = false;
        preset.fitMode = 'cover';
        preset.template.bgColor = bgHex;
        if (cleanTextureUrl) {
          preset.template.bgImageDataUrl = cleanTextureUrl;
        }
        if (!preset.template.customBox) {
          preset.template.customBox = {
            x: 0,
            y: Number(vTop.toFixed(4)),
            w: 1,
            h: Number((vBot - vTop).toFixed(4)),
            radius: 0
          };
          preset.template.boxOffsetY = 0;
        }
        // Apply pixel-measured black_box title / part fallback if AI Vision missed them
        if (imageMetrics?.detectedTitleBox?.style && !['black_box_white', 'white_box_black'].includes(preset.template.titleStyle)) {
          preset.template.titleStyle = imageMetrics.detectedTitleBox.style;
          preset.template.titleBoxColor = imageMetrics.detectedTitleBox.bgColor || '#000000';
          if (preset.template.titleStyle === 'black_box_white') {
            preset.template.titleTopColor = '#ffffff';
            preset.template.accentColor = '#ffffff';
          }
        }
        if (imageMetrics?.detectedPartStyle === 'black_box' && preset.template.partText && preset.template.partStyle === 'white_box') {
          preset.template.partStyle = 'black_box';
          preset.template.showPartUnderline = false;
        }
        if (imageMetrics?.detectedPartY && (preset.template.partY === null || preset.template.partY === undefined)) {
          preset.template.partY = imageMetrics.detectedPartY;
        }
        preset._cloneSummary = [
          cleanTextureUrl ? 'Tự tách nền chất liệu ảnh mẫu' : `Nền ${bgHex}`,
          preset.template.titleStyle === 'black_box_white' ? 'Title hộp đen chữ trắng' : (preset.template.titleStyle || ''),
          preset.template.partStyle === 'black_box' ? 'Part hộp đen' : '',
          preset.template.titleFont ? `Font ${preset.template.titleFont}` : ''
        ].filter(Boolean).join(' • ');
      } else if (preset._backdropType === 'solid' && preset.template?.enabled !== false) {
        // Solid flat top/bottom bars: keep video clean Cover without unwanted blur bars
        preset.template.outerBlur = false;
        if (preset.fitMode === 'blur_bg') preset.fitMode = 'cover';
        if (!preset.template.customBox && preset._videoBox && Number.isFinite(Number(preset._videoBox.yTop)) && Number.isFinite(Number(preset._videoBox.yBot))) {
          const vTop = Math.max(0.14, Math.min(0.45, Number(preset._videoBox.yTop)));
          const vBot = Math.max(vTop + 0.22, Math.min(0.86, Number(preset._videoBox.yBot)));
          preset.template.customBox = { x: 0, y: Number(vTop.toFixed(4)), w: 1, h: Number((vBot - vTop).toFixed(4)), radius: 0 };
          preset.template.boxOffsetY = 0;
        }
      }
      delete preset._isGraphicFrame;
      delete preset._backdropType;
      delete preset._videoBox;

      preset.topic = String($('tplSaveTopicInput')?.value || (activeTplTopicFilter !== 'all' ? activeTplTopicFilter : 'Chung')).trim() || 'Chung';
      preset.voiceFilter = structuredClone(store.project.voiceFilter || createDefaultVoiceFilter());
      preset.updatedAt = Date.now();
      applyTemplatePreset(preset);
      // Save automatically into custom template library so user can reuse it anytime!
      const customs = loadCustomTemplates();
      customs.unshift(preset);
      saveCustomTemplates(customs.slice(0, 80));
      renderTemplatePresetList();
      if (fallbackNotice) {
        showToast(fallbackNotice, 'warn');
      }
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

  let drag = null;

  const snapCenterX = (nx, threshold = 0.013) => {
    if (Math.abs(nx - 0.5) <= threshold) return { x: 0.5, snapped: true };
    return { x: nx, snapped: false };
  };

  const vbCursorMap = {
    nw: 'nwse-resize',
    se: 'nwse-resize',
    ne: 'nesw-resize',
    sw: 'nesw-resize',
    n: 'ns-resize',
    s: 'ns-resize',
    w: 'ew-resize',
    e: 'ew-resize'
  };

  // Visual cursor cue on hover over ANY draggable element (Overlay handles, Video Box 8 resize/stretch handles, Title, Part, Watermark, Subtitles)
  cvs.addEventListener('pointermove', (e) => {
    if (drag) return;
    const pt = canvasPoint(e);
    const ovHit = engine.hitTestOverlayAt?.(pt.x, pt.y);
    if (ovHit) {
      cvs.style.cursor = ovHit.mode === 'rotate' ? 'crosshair' : ovHit.mode === 'scale' ? 'nwse-resize' : 'grab';
      return;
    }
    const delHit = engine.hitTestSelectedDeleteBtnAt?.(pt.x, pt.y);
    if (delHit) {
      cvs.style.cursor = 'pointer';
      return;
    }
    const vbHandle = engine.hitTestVideoBoxHandleAt?.(pt.x, pt.y);
    if (vbHandle) {
      cvs.style.cursor = vbCursorMap[vbHandle.handle] || 'nwse-resize';
      return;
    }
    const hit = engine.hitTestTextAt?.(pt.x, pt.y);
    cvs.style.cursor = hit ? 'grab' : '';
  });
  cvs.addEventListener('pointerleave', () => {
    if (!drag) cvs.style.cursor = '';
  });

  cvs.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.altKey) return;
    const pt = canvasPoint(e);

    // 0. Click on floating red ✕ delete button of the selected on-screen text/Part/Watermark!
    const delBtnHit = engine.hitTestSelectedDeleteBtnAt?.(pt.x, pt.y);
    if (delBtnHit) {
      e.preventDefault();
      e.stopPropagation();
      deleteSelectedCanvasElement(delBtnHit.id);
      return;
    }

    // 1. Interactive CapCut-style Overlay Keyframe drag / scale / rotate
    const ovHit = engine.hitTestOverlayAt?.(pt.x, pt.y);
    if (ovHit) {
      engine.videoBoxSelected = false;
      const ov = (store.project.overlayClips || []).find((o) => o.id === ovHit.id);
      if (ov) {
        e.preventDefault();
        e.stopPropagation();
        if (store.isPlaying) engine.pause();
        store.pushUndo();
        store.selected = { track: 'overlay', id: ov.id };
        const localT = Math.max(0, Math.min(ov.duration || 10, store.currentTime - (ov.start || 0)));
        const st = evaluateOverlayState(ov, localT);
        drag = {
          ov,
          ovMode: ovHit.mode,
          localT,
          offX: ovHit.cx - pt.x,
          offY: ovHit.cy - pt.y,
          cx: ovHit.cx,
          cy: ovHit.cy,
          startDist: Math.max(10, Math.hypot(pt.x - ovHit.cx, pt.y - ovHit.cy)),
          origScale: st.scale,
          startAngle: Math.atan2(pt.y - ovHit.cy, pt.x - ovHit.cx),
          origRotation: st.rotation
        };
        cvs.style.cursor = ovHit.mode === 'rotate' ? 'crosshair' : ovHit.mode === 'scale' ? 'nwse-resize' : 'grabbing';
        try { cvs.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        store.emit('select');
        return;
      }
    }

    // 2. Direct 8-handle Resize / Stretch on the Main Video Box (corners = phóng to/thu nhỏ, edges = kéo giãn ngang/dọc)
    const vbHandle = engine.hitTestVideoBoxHandleAt?.(pt.x, pt.y);
    if (vbHandle) {
      const tpl = store.project.template;
      if (tpl && tpl.enabled) {
        e.preventDefault();
        e.stopPropagation();
        if (store.isPlaying) engine.pause();
        store.pushUndo();
        const W = Math.max(1, cvs.width);
        const H = Math.max(1, cvs.height);
        const vp = engine.getTemplateViewport(W, H);
        const origRect = {
          x: vp.x / W,
          y: vp.y / H,
          w: vp.w / W,
          h: vp.h / H,
          radius: Number(tpl.customBox?.radius || 0)
        };
        drag = {
          tpl,
          kind: 'videoBoxResize',
          handle: vbHandle.handle,
          startX: pt.x,
          startY: pt.y,
          origRect
        };
        cvs.style.cursor = vbCursorMap[vbHandle.handle] || 'nwse-resize';
        try { cvs.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        return;
      }
    }

    const hit = engine.hitTestTextAt?.(pt.x, pt.y);
    if (!hit) {
      let needRedraw = false;
      if (engine.videoBoxSelected) {
        engine.videoBoxSelected = false;
        needRedraw = true;
      }
      if (engine.selectedTextElementId) {
        engine.selectedTextElementId = null;
        needRedraw = true;
      }
      if (needRedraw) engine.renderCurrentFrame();
      return;
    }

    if (hit.id !== 'tpl:videoBox' && engine.videoBoxSelected) {
      engine.videoBoxSelected = false;
    }
    if (hit.id === 'tpl:videoBox' && engine.selectedTextElementId) {
      engine.selectedTextElementId = null;
    }

    if (hit.id === 'tpl:titleTop' || hit.id === 'tpl:titleBottom' || hit.id === 'tpl:part' || hit.id === 'tpl:watermark') {
      const tpl = store.project.template;
      if (!tpl || !tpl.enabled) return;
      e.preventDefault();
      e.stopPropagation();
      if (store.isPlaying) engine.pause();
      engine.selectedTextElementId = hit.id;
      engine.renderCurrentFrame();
      // For moving watermark, selecting shows the red ✕ delete button without dragging fixed coords
      if (hit.id === 'tpl:watermark' && tpl.watermarkMove !== false) {
        return;
      }
      store.pushUndo();
      const kindMap = {
        'tpl:titleTop': 'titleTop',
        'tpl:titleBottom': 'titleBottom',
        'tpl:part': 'part',
        'tpl:watermark': 'watermark'
      };
      drag = {
        tpl,
        kind: kindMap[hit.id],
        offX: hit.cx - pt.x,
        offY: hit.cy - pt.y,
        halfW: hit.halfW,
        halfH: hit.halfH
      };
      cvs.style.cursor = 'grabbing';
      try { cvs.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      return;
    }

    if (hit.id === 'tpl:videoBox') {
      const tpl = store.project.template;
      if (!tpl || !tpl.enabled) return;
      // Hold Space/Shift to pan zoomed stage instead of dragging video box
      if (e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (store.isPlaying) engine.pause();
      store.pushUndo();
      engine.videoBoxSelected = true;
      if (store.selected?.track === 'overlay' && store.project.videoClips[0]) {
        store.selected = { track: 'video', id: store.project.videoClips[0].id };
      }
      const vp = engine.getTemplateViewport(cvs.width, cvs.height);
      drag = {
        tpl,
        kind: 'videoBox',
        startX: pt.x,
        startY: pt.y,
        origBoxOffsetX: Number(tpl.boxOffsetX || 0),
        origBoxOffsetY: Number(tpl.boxOffsetY || 0),
        origCustomBox: tpl.customBox ? structuredClone(tpl.customBox) : null,
        vpW: vp.w,
        vpH: vp.h
      };
      cvs.style.cursor = 'grabbing';
      try { cvs.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      engine.renderCurrentFrame();
      return;
    }

    const tc = store.project.textClips.find((t) => t.id === hit.id);
    if (!tc) return;
    e.preventDefault();
    e.stopPropagation();
    if (store.isPlaying) engine.pause();
    store.pushUndo();
    store.selected = { track: 'text', id: tc.id };
    engine.selectedTextElementId = tc.id;
    drag = { tc, offX: hit.cx - pt.x, offY: hit.cy - pt.y, halfW: hit.halfW, halfH: hit.halfH };
    cvs.style.cursor = 'grabbing';
    try { cvs.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    store.emit('select');
  });

  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const pt = canvasPoint(e);
    const W = Math.max(1, cvs.width);
    const H = Math.max(1, cvs.height);

    if (drag.ov) {
      const ov = drag.ov;
      const patch = {};
      let label = '';
      let snapped = false;
      let guideCx = drag.cx;
      let guideCy = drag.cy;

      if (drag.ovMode === 'move') {
        const rawNx = Math.max(-0.25, Math.min(1.25, (pt.x + drag.offX) / W));
        const ny = Math.max(-0.25, Math.min(1.25, (pt.y + drag.offY) / H));
        const sn = snapCenterX(rawNx, 0.014);
        snapped = sn.snapped;
        patch.x = Number(sn.x.toFixed(4));
        patch.y = Number(ny.toFixed(4));
        guideCx = patch.x * W;
        guideCy = patch.y * H;
        label = `◆ Lớp phủ • X ${Math.round(patch.x * 100)}% • Y ${Math.round(patch.y * 100)}%`;
      } else if (drag.ovMode === 'scale') {
        const curDist = Math.max(10, Math.hypot(pt.x - drag.cx, pt.y - drag.cy));
        const nextScale = Math.max(0.15, Math.min(1.4, drag.origScale * (curDist / drag.startDist)));
        patch.scale = Number(nextScale.toFixed(3));
        label = `◆ Kích thước • ${Math.round(patch.scale * 100)}%`;
      } else if (drag.ovMode === 'rotate') {
        const curAngle = Math.atan2(pt.y - drag.cy, pt.x - drag.cx);
        let deg = Math.round(drag.origRotation + ((curAngle - drag.startAngle) * 180) / Math.PI);
        while (deg > 180) deg -= 360;
        while (deg < -180) deg += 360;
        if (Math.abs(deg) <= 3) deg = 0;
        patch.rotation = deg;
        label = `◆ Xoay • ${deg}°`;
      }

      applyOverlayTransformPatch(ov, patch, { emit: false });
      engine.activeDragGuide = {
        snapCenterX: snapped,
        cx: guideCx,
        cy: guideCy,
        box: null,
        label
      };
      engine.renderCurrentFrame();
      syncOverlayPlayheadUi();
      return;
    }

    if (drag.tpl && drag.kind === 'videoBoxResize') {
      const dxN = (pt.x - drag.startX) / W;
      const dyN = (pt.y - drag.startY) / H;
      const r = drag.origRect;
      const h = drag.handle;
      const minW = 0.20;
      const minH = 0.15;

      let left = r.x;
      let right = r.x + r.w;
      let top = r.y;
      let bottom = r.y + r.h;

      const isCorner = h.length === 2;
      if (h.includes('w')) left = Math.max(0, Math.min(right - minW, r.x + dxN));
      if (h.includes('e')) right = Math.min(1, Math.max(left + minW, r.x + r.w + dxN));
      if (h.includes('n')) top = Math.max(0, Math.min(bottom - minH, r.y + dyN));
      if (h.includes('s')) bottom = Math.min(1, Math.max(top + minH, r.y + r.h + dyN));

      // Corner drag preserves aspect ratio unless holding Shift (for free corner stretch); edge bars ALWAYS stretch freely!
      if (isCorner && !e.shiftKey) {
        const origPxRatio = (r.w * W) / Math.max(1, r.h * H);
        const curW = Math.max(minW, right - left);
        let nextH = (curW * W) / (origPxRatio * H);
        nextH = Math.max(minH, Math.min(1, nextH));
        if (h.includes('n')) {
          top = Math.max(0, bottom - nextH);
          nextH = bottom - top;
        } else {
          bottom = Math.min(1, top + nextH);
          nextH = bottom - top;
        }
        const adjW = Math.max(minW, Math.min(1, (nextH * H * origPxRatio) / W));
        if (h.includes('w')) left = Math.max(0, right - adjW);
        else right = Math.min(1, left + adjW);
      }

      const nw = Math.max(minW, Math.min(1, right - left));
      const nh = Math.max(minH, Math.min(1, bottom - top));
      const nx = Math.max(0, Math.min(1 - nw, left));
      const ny = Math.max(0, Math.min(1 - nh, top));
      const centerX = nx + nw / 2;
      const snapped = Math.abs(centerX - 0.5) <= 0.014;
      const finalX = snapped ? Math.max(0, (1 - nw) / 2) : nx;

      drag.tpl.customBox = {
        x: Number(finalX.toFixed(4)),
        y: Number(ny.toFixed(4)),
        w: Number(nw.toFixed(4)),
        h: Number(nh.toFixed(4)),
        radius: r.radius
      };
      drag.tpl.boxOffsetX = 0;
      drag.tpl.boxOffsetY = 0;

      const vp = engine.getTemplateViewport(W, H);
      const wPct = Number((nw * 100).toFixed(1));
      const hPct = Number((nh * 100).toFixed(1));
      engine.activeDragGuide = {
        snapCenterX: snapped,
        cx: vp.x + vp.w / 2,
        cy: vp.y + vp.h / 2,
        box: null,
        label: `${isCorner && !e.shiftKey ? 'Phóng/Thu' : 'Kéo giãn'} • W ${wPct}% × H ${hPct}%`
      };
      if ($('tplBoxW')) $('tplBoxW').value = String(wPct);
      if ($('tplBoxH')) $('tplBoxH').value = String(hPct);
      if ($('valTplBoxSize')) $('valTplBoxSize').textContent = `W ${wPct}% • H ${hPct}%`;
      engine.renderCurrentFrame();
      return;
    }

    if (drag.tpl && drag.kind === 'videoBox') {
      const dx = pt.x - drag.startX;
      const dy = pt.y - drag.startY;
      if (drag.origCustomBox) {
        let nx = Math.max(0, Math.min(1 - drag.origCustomBox.w, drag.origCustomBox.x + dx / W));
        const ny = Math.max(0.02, Math.min(0.98 - drag.origCustomBox.h, drag.origCustomBox.y + dy / H));
        const centerX = nx + drag.origCustomBox.w / 2;
        const snapped = Math.abs(centerX - 0.5) <= 0.014;
        if (snapped) nx = Math.max(0, (1 - drag.origCustomBox.w) / 2);
        drag.tpl.customBox = {
          ...drag.origCustomBox,
          x: Number(nx.toFixed(4)),
          y: Number(ny.toFixed(4))
        };
        drag.tpl.boxOffsetX = 0;
        drag.tpl.boxOffsetY = 0;
        const vp = engine.getTemplateViewport(W, H);
        engine.activeDragGuide = {
          snapCenterX: snapped,
          cx: vp.x + vp.w / 2,
          cy: vp.y + vp.h / 2,
          box: { x: vp.x, y: vp.y, w: vp.w, h: vp.h },
          label: `Khung video • X ${Math.round(nx * 100)}% • Y ${Math.round(ny * 100)}%`
        };
      } else {
        let nextOffX = Math.round(Math.max(-100, Math.min(100, drag.origBoxOffsetX + (dx / (W * 0.25)) * 100)));
        const nextOffY = Math.round(Math.max(-100, Math.min(100, drag.origBoxOffsetY + (dy / (H * 0.25)) * 100)));
        const snapped = Math.abs(nextOffX) <= 4;
        if (snapped) nextOffX = 0;
        drag.tpl.boxOffsetX = nextOffX;
        drag.tpl.boxOffsetY = nextOffY;
        const vp = engine.getTemplateViewport(W, H);
        engine.activeDragGuide = {
          snapCenterX: snapped,
          cx: vp.x + vp.w / 2,
          cy: vp.y + vp.h / 2,
          box: { x: vp.x, y: vp.y, w: vp.w, h: vp.h },
          label: `Khung video • X ${nextOffX}% • Y ${nextOffY}%`
        };
        if ($('tplBoxOffsetX')) $('tplBoxOffsetX').value = String(nextOffX);
        if ($('tplBoxOffsetY')) $('tplBoxOffsetY').value = String(nextOffY);
        if ($('valTplOffsetY')) $('valTplOffsetY').textContent = `X ${nextOffX}% • Y ${nextOffY}%`;
      }
      engine.renderCurrentFrame();
      return;
    }

    if (drag.tpl) {
      const rawNx = Math.max(0.02, Math.min(0.98, (pt.x + drag.offX) / W));
      const ny = Math.max(0.02, Math.min(0.98, (pt.y + drag.offY) / H));
      const { x: nx, snapped } = snapCenterX(rawNx, 0.014);
      const rx = Number(nx.toFixed(4));
      const ry = Number(ny.toFixed(4));
      const xPct = Number((rx * 100).toFixed(1));
      const yPct = Number((ry * 100).toFixed(1));

      let labelPrefix = '';
      if (drag.kind === 'titleTop' || drag.kind === 'titleBottom') {
        const k = drag.kind === 'titleTop' ? 'Top' : 'Bottom';
        drag.tpl[`title${k}X`] = rx;
        drag.tpl[`title${k}Y`] = ry;
        if ($(`tplTitle${k}X`)) $(`tplTitle${k}X`).value = String(Math.round(xPct));
        if ($(`tplTitle${k}Y`)) $(`tplTitle${k}Y`).value = String(Math.round(yPct));
        if ($(`valTplTitle${k}`)) $(`valTplTitle${k}`).textContent = `X ${Math.round(xPct)}% • Y ${Math.round(yPct)}%`;
        labelPrefix = k === 'Top' ? 'Title trên' : 'Title dưới';
      } else if (drag.kind === 'part') {
        drag.tpl.partX = rx;
        drag.tpl.partY = ry;
        if ($('tplPartX')) $('tplPartX').value = String(xPct);
        if ($('tplPartY')) $('tplPartY').value = String(yPct);
        if ($('valTplPart')) $('valTplPart').textContent = `X ${xPct}% • Y ${yPct}%`;
        labelPrefix = 'PART';
      } else if (drag.kind === 'watermark') {
        drag.tpl.watermarkX = rx;
        drag.tpl.watermarkY = ry;
        if ($('tplWatermarkX')) $('tplWatermarkX').value = String(xPct);
        if ($('tplWatermarkY')) $('tplWatermarkY').value = String(yPct);
        if ($('valTplWatermark')) $('valTplWatermark').textContent = `X ${xPct}% • Y ${yPct}%`;
        labelPrefix = 'Watermark';
      }

      const cx = rx * W;
      const cy = ry * H;
      engine.activeDragGuide = {
        snapCenterX: snapped,
        cx,
        cy,
        box: { x: cx - drag.halfW, y: cy - drag.halfH, w: drag.halfW * 2, h: drag.halfH * 2 },
        label: `${labelPrefix} • X ${xPct}% • Y ${yPct}%`
      };
      engine.renderCurrentFrame();
      return;
    }

    // Free drag across FULL 9:16 canvas for subtitles & text clips
    const rawNx = Math.max(0.02, Math.min(0.98, (pt.x + drag.offX) / W));
    const ny = Math.max(0.02, Math.min(0.98, (pt.y + drag.offY) / H));
    const { x: nx, snapped } = snapCenterX(rawNx, 0.014);
    const rx = Number(nx.toFixed(4));
    const ry = Number(ny.toFixed(4));
    if (drag.tc.isSubtitle) {
      for (const tc of getSubtitleTargets()) {
        tc.posX = rx;
        tc.posY = ry;
      }
      syncSubtitleAppearanceToBase();
    } else {
      drag.tc.posX = rx;
      drag.tc.posY = ry;
    }
    const xPct = Math.round(rx * 100);
    const yPct = Math.round(ry * 100);
    const cx = rx * W;
    const cy = ry * H;
    engine.activeDragGuide = {
      snapCenterX: snapped,
      cx,
      cy,
      box: { x: cx - (drag.halfW || 60), y: cy - (drag.halfH || 24), w: (drag.halfW || 60) * 2, h: (drag.halfH || 24) * 2 },
      label: `${drag.tc.isSubtitle ? 'Phụ đề' : 'Chữ'} • X ${xPct}% • Y ${yPct}%`
    };
    engine.renderCurrentFrame();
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
    const wasOv = Boolean(drag.ov);
    drag = null;
    cvs.style.cursor = '';
    engine.activeDragGuide = null;
    if (wasOv) {
      store.emit('timeline');
      return;
    }
    if (wasTpl) {
      renderTemplateControls();
      schedulePersistActiveForm();
      engine.renderCurrentFrame();
      if (!partEditSyncMode && !isApplyingPartEdits && activePreviewPartId) {
        saveActivePartEditsIfNeeded(activePreviewPartId);
      }
      return;
    }
    engine.renderCurrentFrame();
    store.emit('subtitles');
  };
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);

  // Keyboard Delete / Backspace removes the currently selected on-screen element (Title Top/Bottom, Part, Watermark, Text)
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Delete' && e.key !== 'Backspace') return;
    const tag = (document.activeElement?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || document.activeElement?.isContentEditable) return;
    if (!engine.selectedTextElementId) return;
    e.preventDefault();
    deleteSelectedCanvasElement(engine.selectedTextElementId);
  });
}

function syncScreenElementsDeleteUi() {
  const tpl = store.project.template || {};
  const labelMap = {
    titleTop: { prop: 'hideTitleTop', on: '✕ Title trên', off: '👁 Hiện Title trên' },
    titleBottom: { prop: 'hideTitleBottom', on: '✕ Title dưới', off: '👁 Hiện Title dưới' },
    part: { prop: 'hidePartText', on: '✕ Chữ Part', off: '👁 Hiện Chữ Part' },
    watermark: { prop: 'hideWatermark', on: '✕ Watermark', off: '👁 Hiện Watermark' }
  };
  document.querySelectorAll('.screen-del-btn[data-screendel]').forEach((btn) => {
    const info = labelMap[btn.dataset.screendel];
    if (!info) return;
    const isHidden = Boolean(tpl[info.prop]);
    btn.classList.toggle('is-hidden', isHidden);
    btn.textContent = isHidden ? info.off : info.on;
  });
  const allHidden = Boolean(tpl.hideTitleTop && tpl.hideTitleBottom && tpl.hidePartText && tpl.hideWatermark);
  if ($('btnClearAllScreenElements')) {
    $('btnClearAllScreenElements').textContent = allHidden ? '👁 Hiện lại hết' : 'Xóa hết';
  }
}

function toggleOrDeleteScreenElement(kind, forceHide = null) {
  const tpl = store.project.template;
  if (!tpl) return;
  const map = {
    titleTop: { prop: 'hideTitleTop', name: 'Title trên' },
    titleBottom: { prop: 'hideTitleBottom', name: 'Title dưới' },
    part: { prop: 'hidePartText', name: 'Chữ Part' },
    watermark: { prop: 'hideWatermark', name: 'Watermark' }
  };
  const info = map[kind];
  if (!info) return;
  const nextHide = forceHide !== null ? Boolean(forceHide) : !Boolean(tpl[info.prop]);
  store.pushUndo();
  tpl[info.prop] = nextHide;
  if (nextHide && engine.selectedTextElementId === `tpl:${kind}`) {
    engine.selectedTextElementId = null;
  }
  store.emit('template');
  renderTemplateControls();
  schedulePersistActiveForm();
  if (!partEditSyncMode && !isApplyingPartEdits && activePreviewPartId) {
    saveActivePartEditsIfNeeded(activePreviewPartId);
  }
  engine.renderCurrentFrame();
  showToast(
    nextHide
      ? `🗑 Đã xóa/ẩn ${info.name} khỏi màn hình & bản xuất (Ctrl+Z hoặc bấm lại để hiện)!`
      : `👁 Đã hiện lại ${info.name}!`,
    'success'
  );
}

function clearAllScreenElements() {
  const tpl = store.project.template;
  if (!tpl) return;
  const allHidden = Boolean(tpl.hideTitleTop && tpl.hideTitleBottom && tpl.hidePartText && tpl.hideWatermark);
  const nextHide = !allHidden;
  store.pushUndo();
  tpl.hideTitleTop = nextHide;
  tpl.hideTitleBottom = nextHide;
  tpl.hidePartText = nextHide;
  tpl.hideWatermark = nextHide;
  engine.selectedTextElementId = null;
  store.emit('template');
  renderTemplateControls();
  schedulePersistActiveForm();
  if (!partEditSyncMode && !isApplyingPartEdits && activePreviewPartId) {
    saveActivePartEditsIfNeeded(activePreviewPartId);
  }
  engine.renderCurrentFrame();
  showToast(
    nextHide
      ? '🧹 Đã xóa sạch toàn bộ Title trên, Title dưới, Chữ Part & Watermark trên màn hình!'
      : '👁 Đã hiện lại toàn bộ chữ trên màn hình!',
    'success'
  );
}

function deleteSelectedCanvasElement(elemId = engine.selectedTextElementId) {
  if (!elemId) return;
  if (elemId === 'tpl:titleTop') return toggleOrDeleteScreenElement('titleTop', true);
  if (elemId === 'tpl:titleBottom') return toggleOrDeleteScreenElement('titleBottom', true);
  if (elemId === 'tpl:part') return toggleOrDeleteScreenElement('part', true);
  if (elemId === 'tpl:watermark') return toggleOrDeleteScreenElement('watermark', true);

  // Regular text/subtitle clip selected directly on canvas
  const idx = (store.project.textClips || []).findIndex((t) => t.id === elemId);
  if (idx >= 0) {
    store.pushUndo();
    const removed = store.project.textClips.splice(idx, 1)[0];
    engine.selectedTextElementId = null;
    if (store.selected?.id === elemId) store.selected = null;
    store.emit('timeline');
    engine.renderCurrentFrame();
    showToast(`🗑 Đã xóa dòng chữ "${String(removed?.text || '').slice(0, 28)}" khỏi màn hình!`, 'success');
  }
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

// ---------------- VOICE FILTER PRESETS (STUDIO VOICE FX) ----------------
function renderVoiceFxControls() {
  const grid = $('voiceFxPresetGrid');
  if (!grid) return;
  if (!store.project.voiceFilter) {
    store.project.voiceFilter = createDefaultVoiceFilter();
  }
  const vf = store.project.voiceFilter;
  const activeId = vf.preset || 'none';
  const activeMeta = VOICE_FILTER_PRESETS.find((p) => p.id === activeId) || VOICE_FILTER_PRESETS[0];

  const badge = $('voiceFxActiveBadge');
  if (badge) {
    badge.textContent = activeId === 'none' ? 'Giọng gốc' : activeMeta.badge;
    badge.classList.toggle('active', activeId !== 'none');
  }

  grid.innerHTML = VOICE_FILTER_PRESETS.map((p) => `
    <button type="button" class="voice-fx-card${p.id === activeId ? ' active' : ''}" data-vfx="${p.id}">
      <div class="voice-fx-card-top">
        <span class="voice-fx-card-title">${escapeHtml(p.name)}</span>
        <span class="voice-fx-card-tag">${escapeHtml(p.badge)}</span>
      </div>
      <div class="voice-fx-card-desc">${escapeHtml(p.desc)}</div>
    </button>
  `).join('');

  const tuning = $('voiceFxTuningBox');
  if (tuning) tuning.classList.toggle('hidden', activeId === 'none');
  const abBtn = $('btnVfxAbToggle');
  if (abBtn) {
    const bypassed = Boolean(engine.voiceBypass);
    abBtn.textContent = bypassed
      ? '🔇 Đang nghe: GIỌNG GỐC (bấm bật lại bộ lọc)'
      : '🎧 Đang nghe: ĐÃ LỌC (bấm so sánh Gốc)';
    abBtn.style.borderColor = bypassed ? '#f59e0b' : '#2dd4bf';
    abBtn.style.color = bypassed ? '#fde68a' : '#5eead4';
  }

  const pitchVal = Number(vf.pitchPct ?? 0);
  if ($('vfxPitchPct')) $('vfxPitchPct').value = String(pitchVal);
  if ($('valVfxPitch')) $('valVfxPitch').textContent = `${pitchVal > 0 ? '+' : ''}${pitchVal}%`;
  $('vfxPitchPills')?.querySelectorAll('[data-pitch]').forEach((b) => {
    b.classList.toggle('active', Math.abs(Number(b.dataset.pitch) - pitchVal) < 0.01);
  });

  $('vfxStealthBox')?.classList.toggle('hidden', activeId !== 'anime_stealth');
  if ($('vfxReverbMs')) $('vfxReverbMs').value = String(vf.reverbMs ?? 20);
  if ($('valVfxReverb')) $('valVfxReverb').textContent = `${Math.round(vf.reverbMs ?? 20)} ms`;
  if ($('vfxHaasMs')) $('vfxHaasMs').value = String(vf.haasMs ?? 8);
  if ($('valVfxHaas')) $('valVfxHaas').textContent = `${Math.round(vf.haasMs ?? 8)} ms`;

  $('vfxComedyBox')?.classList.toggle('hidden', activeId !== 'punchy_comedy');

  $('vfxBgmSwapBox')?.classList.toggle('hidden', activeId !== 'bgm_swap');
  const bgmVol = Number(vf.bgmVol ?? 0.1);
  if ($('vfxBgmVol')) $('vfxBgmVol').value = String(bgmVol);
  if ($('valVfxBgmVol')) $('valVfxBgmVol').textContent = `${Math.round(bgmVol * 100)}%`;
  if ($('vfxUseDemucs')) $('vfxUseDemucs').checked = vf.useDemucs !== false;
  const demucsEl = $('vfxDemucsStatus');
  if (demucsEl) {
    const hasDemucs = Boolean(store.serverCapabilities?.demucs);
    demucsEl.textContent = hasDemucs
      ? '✅ Demucs sẵn sàng (tách Vocal 100%)'
      : '⚡ FFmpeg Vocal Focus (cài Demucs để tách 100%)';
    demucsEl.classList.toggle('ready', hasDemucs);
  }

  $('vfxAmbientBox')?.classList.toggle('hidden', activeId !== 'ambient_bed');
  const noiseDb = Number(vf.noiseDb ?? -38);
  if ($('vfxNoiseDb')) $('vfxNoiseDb').value = String(noiseDb);
  if ($('valVfxNoiseDb')) $('valVfxNoiseDb').textContent = `${Math.round(noiseDb)} dB`;
  if ($('vfxDynaudnorm')) $('vfxDynaudnorm').checked = vf.dynaudnorm !== false;
}

function bindVoiceFxControls() {
  const applyVfx = (mutator, { toastMsg = '' } = {}) => {
    if (!store.project.voiceFilter) store.project.voiceFilter = createDefaultVoiceFilter();
    mutator(store.project.voiceFilter);
    engine.voiceBypass = false;
    engine.ensureVoiceRackAndAttachAll(true);
    engine.renderCurrentFrame();
    renderVoiceFxControls();
    schedulePersistActiveForm();
    if (toastMsg) showToast(toastMsg, 'success');
  };

  $('btnVfxAbToggle')?.addEventListener('click', () => {
    engine.voiceBypass = !engine.voiceBypass;
    engine.ensureVoiceRackAndAttachAll(true);
    renderVoiceFxControls();
    showToast(engine.voiceBypass ? 'Đang nghe GIỌNG GỐC (tạm tắt bộ lọc để so sánh)' : 'Đã bật lại BỘ LỌC GIỌNG!', 'info');
  });

  $('voiceFxPresetGrid')?.addEventListener('click', (e) => {
    const card = e.target.closest('[data-vfx]');
    if (!card) return;
    const presetId = card.dataset.vfx;
    const meta = VOICE_FILTER_PRESETS.find((p) => p.id === presetId);
    if (!meta) return;
    store.pushUndo();
    applyVfx((vf) => {
      vf.preset = presetId;
      vf.pitchPct = meta.defaults.pitchPct;
      vf.reverbMs = meta.defaults.reverbMs || 20;
      vf.haasMs = meta.defaults.haasMs ?? 8;
      vf.noiseDb = meta.defaults.noiseDb ?? -38;
      vf.bgmVol = meta.defaults.bgmVol ?? 0.1;
      vf.useDemucs = meta.defaults.useDemucs !== false;
      vf.dynaudnorm = meta.defaults.dynaudnorm !== false;
    }, {
      toastMsg: presetId === 'none'
        ? 'Đã tắt bộ lọc giọng nói (về giọng gốc).'
        : `Đã bật bộ lọc giọng: ${meta.name}!`
    });
    if (presetId === 'bgm_swap') {
      const bgm = store.getBgmClip();
      if (bgm) {
        bgm.volume = store.project.voiceFilter.bgmVol;
        renderBgmSlot();
      }
    }
  });

  $('vfxPitchPct')?.addEventListener('input', (e) => {
    applyVfx((vf) => { vf.pitchPct = Number(e.target.value) || 0; });
  });
  $('vfxPitchPills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pitch]');
    if (!btn) return;
    applyVfx((vf) => { vf.pitchPct = Number(btn.dataset.pitch) || 0; });
  });
  $('vfxReverbMs')?.addEventListener('input', (e) => {
    applyVfx((vf) => { vf.reverbMs = Number(e.target.value) || 20; });
  });
  $('vfxHaasMs')?.addEventListener('input', (e) => {
    applyVfx((vf) => { vf.haasMs = Number(e.target.value) || 0; });
  });
  $('vfxComedyBox')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.vfx-speed-btn');
    if (!btn) return;
    const spd = Number(btn.dataset.speed) || 1.08;
    if (store.project.videoClips.length === 0) {
      return showToast('Chưa có clip video trên timeline để chỉnh tốc độ.', 'warn');
    }
    store.pushUndo();
    for (const c of store.project.videoClips) c.speed = spd;
    store.emit('video');
    showToast(`🔥 Đã áp tốc độ ${spd}x kết hợp Punchy Comedy cho toàn bộ clip!`, 'success');
  });
  $('vfxBgmVol')?.addEventListener('input', (e) => {
    const v = Number(e.target.value) || 0.1;
    applyVfx((vf) => { vf.bgmVol = v; });
    const bgm = store.getBgmClip();
    if (bgm) {
      bgm.volume = v;
      renderBgmSlot();
    }
  });
  $('vfxUseDemucs')?.addEventListener('change', (e) => {
    applyVfx((vf) => { vf.useDemucs = e.target.checked; });
  });
  $('btnVfxPickBgm')?.addEventListener('click', () => $('bgmFileInput')?.click());
  $('vfxNoiseDb')?.addEventListener('input', (e) => {
    applyVfx((vf) => { vf.noiseDb = Number(e.target.value) || -38; });
  });
  $('vfxDynaudnorm')?.addEventListener('change', (e) => {
    applyVfx((vf) => { vf.dynaudnorm = e.target.checked; });
  });

  store.subscribe((reason) => {
    if (reason === 'undo' || reason === 'redo' || reason === 'init') {
      renderVoiceFxControls();
      engine.syncVoiceFilterChain(store.isPlaying);
    }
  });
  renderVoiceFxControls();
}

// ---------------- OVERLAY KEYFRAME CONTROLS (CAPCUT-STYLE) ----------------
function getSelectedOverlayClip() {
  const ovs = Array.isArray(store.project.overlayClips) ? store.project.overlayClips : [];
  if (store.selected?.track === 'overlay') {
    const found = ovs.find((o) => o.id === store.selected.id);
    if (found) return found;
  }
  return ovs[0] || null;
}

function formatPctText(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return '0';
  return n < 10 || Math.abs(n - Math.round(n)) > 0.01 ? Number(n.toFixed(1)).toString() : String(Math.round(n));
}

function getOverlayAutoOptions() {
  return {
    preset: $('ovAutoPreset')?.value || 'turbo_spin',
    intervalSec: Number($('ovAutoInterval')?.value) || 0.5,
    maxRotation: Number($('ovAutoMaxRot')?.value) ?? 360,
    speed: Number($('ovAutoSpeed')?.value) || 2.5,
    scale: (Number($('ovAutoScale')?.value) || 48) / 100,
    opacity: Math.max(0.001, Math.min(1, (Number($('ovAutoOpacityNum')?.value || $('ovAutoOpacity')?.value) || 15) / 100))
  };
}

function applyOverlayTransformPatch(ov, patch, { emit = true, forceKeyframe = false } = {}) {
  if (!ov) return;
  const localT = Math.max(0, Math.min(Number(ov.duration) || 10, store.currentTime - (Number(ov.start) || 0)));
  const useKf = forceKeyframe || ov.autoKeyframe !== false || (Array.isArray(ov.keyframes) && ov.keyframes.length > 0);
  if (useKf) {
    upsertOverlayKeyframe(ov, localT, patch);
  } else {
    if (patch.x !== undefined) ov.x = Number(patch.x);
    if (patch.y !== undefined) ov.y = Number(patch.y);
    if (patch.scale !== undefined) ov.scale = Number(patch.scale);
    if (patch.rotation !== undefined) ov.rotation = Number(patch.rotation);
    if (patch.opacity !== undefined) ov.opacity = Number(patch.opacity);
  }
  if (patch.opacity !== undefined) {
    ov.opacity = Number(patch.opacity);
  }
  if (emit) {
    engine.renderCurrentFrame();
    timeline.render();
    syncOverlayPlayheadUi();
  }
}

function syncOverlayPlayheadUi() {
  const ov = getSelectedOverlayClip();
  const editor = $('ovKeyframeEditor');
  if (!ov) {
    editor?.classList.add('hidden');
    return;
  }
  editor?.classList.remove('hidden');

  const ovs = store.project.overlayClips || [];
  const ovIdx = ovs.indexOf(ov);
  const localT = Math.max(0, Math.min(Number(ov.duration) || 10, store.currentTime - (Number(ov.start) || 0)));
  const st = evaluateOverlayState(ov, localT);
  const nearKf = findOverlayKeyframeNear(ov, localT, 0.12);
  const kfCount = Array.isArray(ov.keyframes) ? ov.keyframes.length : 0;

  if ($('ovSelectedTitle')) $('ovSelectedTitle').textContent = `O${ovIdx + 1} · ${ov.name}`;
  if ($('ovKfStatusPill')) $('ovKfStatusPill').textContent = `◆ ${kfCount} KF`;

  const xPct = Number((st.x * 100).toFixed(1));
  const yPct = Number((st.y * 100).toFixed(1));
  const scalePct = Math.round(st.scale * 100);
  const rotDeg = Math.round(st.rotation);
  const opPctNum = Number(Math.max(0.1, Math.min(100, st.opacity * 100)).toFixed(1));
  const opPctStr = formatPctText(opPctNum);
  const spdVal = Number(Math.max(0.25, Math.min(16, Number(ov.speed) || 1)).toFixed(2));

  if ($('ovPosX')) $('ovPosX').value = String(xPct);
  if ($('ovPosY')) $('ovPosY').value = String(yPct);
  if ($('valOvPosX')) $('valOvPosX').textContent = `${Math.round(xPct)}%`;
  if ($('valOvPosY')) $('valOvPosY').textContent = `${Math.round(yPct)}%`;
  if ($('ovScale')) $('ovScale').value = String(scalePct);
  if ($('valOvScale')) $('valOvScale').textContent = `${scalePct}%`;
  if ($('ovRotation')) $('ovRotation').value = String(Math.max(-1080, Math.min(1080, rotDeg)));
  if ($('valOvRotation')) $('valOvRotation').textContent = `${rotDeg}°`;
  if ($('ovOpacity')) $('ovOpacity').value = String(opPctNum);
  if ($('ovOpacityNum') && document.activeElement !== $('ovOpacityNum')) $('ovOpacityNum').value = opPctStr;
  if ($('ovSpeed')) $('ovSpeed').value = String(Math.min(10, spdVal));
  if ($('ovSpeedNum') && document.activeElement !== $('ovSpeedNum')) $('ovSpeedNum').value = String(spdVal);
  if ($('ovLoop')) $('ovLoop').checked = ov.loop !== false;
  if ($('ovFitVideo')) $('ovFitVideo').checked = ov.fitToVideo !== false;
  if ($('ovAutoKfToggle')) $('ovAutoKfToggle').checked = ov.autoKeyframe !== false;

  // Sync Right Inspector sliders too
  if ($('insOvX')) $('insOvX').value = String(xPct);
  if ($('insOvY')) $('insOvY').value = String(yPct);
  if ($('valInsOvX')) $('valInsOvX').textContent = `${Math.round(xPct)}%`;
  if ($('valInsOvY')) $('valInsOvY').textContent = `${Math.round(yPct)}%`;
  if ($('insOvScale')) $('insOvScale').value = String(scalePct);
  if ($('valInsOvScale')) $('valInsOvScale').textContent = `${scalePct}%`;
  if ($('insOvRot')) $('insOvRot').value = String(Math.max(-1080, Math.min(1080, rotDeg)));
  if ($('valInsOvRot')) $('valInsOvRot').textContent = `${rotDeg}°`;
  if ($('insOvOpacity')) $('insOvOpacity').value = String(opPctNum);
  if ($('insOvOpacityNum') && document.activeElement !== $('insOvOpacityNum')) $('insOvOpacityNum').value = opPctStr;

  const toggleBtn = $('btnOvToggleKf');
  const insToggleBtn = $('btnInsOvToggleKf');
  for (const btn of [toggleBtn, insToggleBtn]) {
    if (!btn) continue;
    btn.classList.toggle('on-kf', Boolean(nearKf));
    btn.textContent = nearKf ? `◆ Đang ở KF (${nearKf.time.toFixed(1)}s)` : '◆ Thêm Keyframe';
  }

  document.querySelectorAll('.ov-op-pill[data-ovop]').forEach((p) => {
    p.classList.toggle('active', Math.abs(Number(p.dataset.ovop) - opPctNum) <= 0.15);
  });
  document.querySelectorAll('.ov-spd-pill[data-ovspd]').forEach((p) => {
    p.classList.toggle('active', Math.abs(Number(p.dataset.ovspd) - spdVal) <= 0.05);
  });

  // Update active state on keyframe chips without rebuilding DOM during playback
  const chipsEl = $('ovKeyframeChips');
  if (chipsEl) {
    chipsEl.querySelectorAll('.ov-kf-chip').forEach((chip) => {
      const kt = Number(chip.dataset.kfTime);
      chip.classList.toggle('active', Math.abs(kt - localT) <= 0.12);
    });
  }
}

function renderOverlayPanel() {
  const ovs = Array.isArray(store.project.overlayClips) ? store.project.overlayClips : [];
  if ($('ovCountBadge')) $('ovCountBadge').textContent = `${ovs.length} lớp`;

  const listEl = $('overlayLayerList');
  if (listEl) {
    if (ovs.length === 0) {
      listEl.innerHTML = '<div class="ov-layer-empty">Chưa có lớp phủ nào. Bấm <b>➕ Thêm Lớp phủ</b> hoặc kéo thả 1–3 video/ảnh vào ô trên — tool sẽ tự tạo Keyframe bay, xoay, zoom y hệt CapCut!</div>';
    } else {
      const selOv = getSelectedOverlayClip();
      listEl.innerHTML = '';
      ovs.forEach((ov, idx) => {
        const media = store.getMediaById(ov.mediaId);
        const isSel = selOv && selOv.id === ov.id;
        const kfCount = Array.isArray(ov.keyframes) ? ov.keyframes.length : 0;
        const row = document.createElement('div');
        row.className = `ov-layer-item${isSel ? ' selected' : ''}${ov.enabled === false ? ' disabled' : ''}`;
        row.innerHTML = `
          <div class="ov-layer-thumb" ${media?.thumbnail ? `style="background-image:url('${media.thumbnail}')"` : ''}>${media?.thumbnail ? '' : '◆'}</div>
          <div class="ov-layer-meta">
            <span class="ov-layer-name" title="${escapeHtml(ov.name)}">O${idx + 1} · ${escapeHtml(ov.name)}</span>
            <span class="ov-layer-sub">◆ ${kfCount} KF • Mờ ${formatPctText((ov.opacity ?? 0.15) * 100)}% • ${(ov.speed || 1).toFixed(1)}x</span>
          </div>
          <div class="ov-layer-actions">
            <button type="button" class="bgm-icon-btn ov-act-eye" title="Ẩn / Hiện lớp phủ này">${ov.enabled === false ? '🚫' : '👁'}</button>
            <button type="button" class="bgm-icon-btn ov-act-dup" title="Nhân đôi lớp phủ (Keyframe lệch pha)">⧉</button>
            <button type="button" class="bgm-icon-btn danger ov-act-del" title="Xóa lớp phủ này">✕</button>
          </div>
        `;
        row.addEventListener('click', (e) => {
          if (e.target.closest('button')) return;
          store.selected = { track: 'overlay', id: ov.id };
          store.emit('select');
        });
        row.querySelector('.ov-act-eye').addEventListener('click', () => {
          store.pushUndo();
          ov.enabled = ov.enabled === false;
          store.emit('timeline');
        });
        row.querySelector('.ov-act-dup').addEventListener('click', () => {
          store.selected = { track: 'overlay', id: ov.id };
          doDuplicate();
        });
        row.querySelector('.ov-act-del').addEventListener('click', () => {
          store.pushUndo();
          store.project.overlayClips = ovs.filter((o) => o.id !== ov.id);
          store.ensureValidSelection();
          store.emit('timeline');
          showToast(`Đã xóa lớp phủ O${idx + 1}`);
        });
        listEl.appendChild(row);
      });
    }
  }

  const selOv = getSelectedOverlayClip();
  const chipsEl = $('ovKeyframeChips');
  if (chipsEl) {
    chipsEl.innerHTML = '';
    if (selOv && Array.isArray(selOv.keyframes) && selOv.keyframes.length > 0) {
      const localT = Math.max(0, store.currentTime - (selOv.start || 0));
      for (const kf of selOv.keyframes) {
        const chip = document.createElement('span');
        chip.className = `ov-kf-chip${Math.abs(kf.time - localT) <= 0.12 ? ' active' : ''}`;
        chip.dataset.kfTime = String(kf.time);
        chip.title = `X:${Math.round(kf.x * 100)}% Y:${Math.round(kf.y * 100)}% • Scale:${Math.round(kf.scale * 100)}% • Xoay:${Math.round(kf.rotation)}° • Mờ:${Math.round(kf.opacity * 100)}%`;
        chip.innerHTML = `◆ ${kf.time.toFixed(1)}s <span class="ov-kf-chip-del" title="Xóa Keyframe này">×</span>`;
        chip.addEventListener('click', (e) => {
          if (e.target.closest('.ov-kf-chip-del')) {
            store.pushUndo();
            removeOverlayKeyframe(selOv, kf.id);
            store.emit('timeline');
            return;
          }
          if (store.isPlaying) engine.pause();
          store.selected = { track: 'overlay', id: selOv.id };
          engine.seek((selOv.start || 0) + kf.time);
          store.emit('select');
        });
        chipsEl.appendChild(chip);
      }
    } else if (selOv) {
      chipsEl.innerHTML = '<span class="tpl-hint">Chưa có Keyframe — bấm <b>◆ Thêm Keyframe</b> hoặc <b>🎲 Random KF</b>.</span>';
    }
  }

  syncOverlayPlayheadUi();
}

const KF_UI_STEALTH_STORAGE_KEY = 'promptcut_kf_ui_stealth_v1';
const KF_SHOW_GIZMO_STORAGE_KEY = 'promptcut_kf_show_gizmo_v1';
const KF_AUTO_OPTS_STORAGE_KEY = 'promptcut_kf_auto_opts_v1';
let cachedDefaultKfConfig = null;

function applyOverlayAutoOptionsToUi(opts) {
  if (!opts || typeof opts !== 'object') return;
  if (opts.preset && $('ovAutoPreset')) $('ovAutoPreset').value = String(opts.preset);
  if (Number.isFinite(Number(opts.intervalSec))) {
    const v = Math.max(0.15, Math.min(5, Number(opts.intervalSec)));
    if ($('ovAutoInterval')) $('ovAutoInterval').value = String(v);
    if ($('valOvAutoInterval')) $('valOvAutoInterval').textContent = `${v.toFixed(2)}s`;
  }
  if (Number.isFinite(Number(opts.maxRotation))) {
    const v = Math.max(0, Math.min(1080, Math.round(Number(opts.maxRotation))));
    if ($('ovAutoMaxRot')) $('ovAutoMaxRot').value = String(v);
    if ($('valOvAutoMaxRot')) $('valOvAutoMaxRot').textContent = `${v}°`;
  }
  if (Number.isFinite(Number(opts.speed))) {
    const v = Math.max(0.25, Math.min(16, Number(opts.speed)));
    if ($('ovAutoSpeed')) $('ovAutoSpeed').value = String(Math.min(10, v));
    if ($('valOvAutoSpeed')) $('valOvAutoSpeed').textContent = `${v.toFixed(2).replace(/\.?0+$/, '')}x`;
  }
  if (Number.isFinite(Number(opts.scale))) {
    const pct = Math.max(15, Math.min(140, Math.round(Number(opts.scale) * 100)));
    if ($('ovAutoScale')) $('ovAutoScale').value = String(Math.max(20, Math.min(95, pct)));
    if ($('valOvAutoScale')) $('valOvAutoScale').textContent = `${pct}%`;
  }
  if (Number.isFinite(Number(opts.opacity))) {
    const pct = Math.max(0.1, Math.min(100, Number(opts.opacity) * 100));
    if ($('ovAutoOpacity')) $('ovAutoOpacity').value = String(pct);
    if ($('ovAutoOpacityNum')) $('ovAutoOpacityNum').value = formatPctText(pct);
  }
}

function saveOverlayAutoOptionsLocal() {
  try {
    localStorage.setItem(KF_AUTO_OPTS_STORAGE_KEY, JSON.stringify(getOverlayAutoOptions()));
  } catch { /* ignore */ }
}

function updateDefaultKfBadge() {
  const badge = $('ovDefaultFormBadge');
  if (!badge) return;
  const layers = cachedDefaultKfConfig?.layers || [];
  if (layers.length > 0) {
    const firstClip = layers[0]?.clip || {};
    const opPct = formatPctText((Number(firstClip.opacity) || 0.15) * 100);
    const spd = Number(firstClip.speed || 1).toFixed(1).replace(/\.0$/, '');
    badge.textContent = `⭐ ${layers.length} lớp • Mờ ${opPct}% • ${spd}x`;
  } else if (cachedDefaultKfConfig?.autoOptions) {
    badge.textContent = '⭐ Đã lưu thông số';
  } else {
    badge.textContent = 'Chưa lưu';
  }
}

async function saveDefaultKfForm() {
  const btn = $('btnSaveDefaultKfForm');
  const prevText = btn?.textContent || '⭐ Lưu làm mặc định';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Đang lưu...';
  }
  try {
    const ovs = Array.isArray(store.project.overlayClips) ? store.project.overlayClips : [];
    const autoOptions = getOverlayAutoOptions();
    saveOverlayAutoOptionsLocal();

    const serializedLayers = [];
    for (let i = 0; i < ovs.length; i++) {
      const ov = ovs[i];
      const media = store.getMediaById(ov.mediaId);
      if (!media) continue;

      let fileName = media.savedFileName || '';
      if (!fileName) {
        const blob = media.blob || (media.url ? await (await fetch(media.url)).blob() : null);
        if (!blob) continue;
        const upRes = await fetch(`/api/overlays/upload?name=${encodeURIComponent(media.name || 'overlay.mp4')}`, {
          method: 'POST',
          headers: { 'x-ov-name': encodeURIComponent(media.name || 'overlay.mp4') },
          body: blob
        });
        const upJson = await upRes.json();
        if (!upRes.ok || !upJson?.ok || !upJson.fileName) {
          throw new Error(upJson?.error || `Không thể lưu file lớp phủ O${i + 1}`);
        }
        fileName = upJson.fileName;
        media.savedFileName = fileName;
      }

      serializedLayers.push({
        name: ov.name || media.name || `Overlay ${i + 1}`,
        kind: media.kind === 'image' ? 'image' : 'video',
        fileName,
        duration: Number(media.duration) || 10,
        width: Number(media.width) || 1080,
        height: Number(media.height) || 1920,
        clip: {
          duration: Number(ov.duration) || 15,
          preset: ov.preset || 'turbo_spin',
          intervalSec: Number(ov.intervalSec) || 0.5,
          maxRotation: Number.isFinite(Number(ov.maxRotation)) ? Number(ov.maxRotation) : 360,
          speed: Number(ov.speed) || 2.5,
          scale: Number(ov.scale) || 0.48,
          opacity: Number.isFinite(Number(ov.opacity)) ? Number(ov.opacity) : 0.15,
          loop: ov.loop !== false,
          fitToVideo: ov.fitToVideo !== false,
          enabled: ov.enabled !== false,
          autoKeyframe: ov.autoKeyframe !== false,
          x: Number.isFinite(Number(ov.x)) ? Number(ov.x) : 0.5,
          y: Number.isFinite(Number(ov.y)) ? Number(ov.y) : 0.5,
          rotation: Number.isFinite(Number(ov.rotation)) ? Number(ov.rotation) : 0,
          layerIndex: i,
          keyframes: Array.isArray(ov.keyframes) ? ov.keyframes.map((k) => ({
            id: k.id,
            time: Number(k.time) || 0,
            x: Number(k.x) || 0.5,
            y: Number(k.y) || 0.5,
            scale: Number(k.scale) || 0.48,
            rotation: Number(k.rotation) || 0,
            opacity: Number.isFinite(Number(k.opacity)) ? Number(k.opacity) : 0.15
          })) : []
        }
      });
    }

    const res = await fetch('/api/overlays/default', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoOptions, layers: serializedLayers })
    });
    const data = await res.json();
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || 'Không thể lưu Form Keyframe mặc định.');
    }
    cachedDefaultKfConfig = data.config;
    updateDefaultKfBadge();
    showToast(
      serializedLayers.length > 0
        ? `⭐ Đã lưu sẵn Form Keyframe mặc định (${serializedLayers.length} lớp phủ + toàn bộ Keyframe) — mỗi lần mở app tự nạp sẵn!`
        : '⭐ Đã lưu thông số Keyframe mặc định (hãy thêm lớp phủ rồi bấm lưu lại nếu muốn tự nạp cả file phủ)!',
      'success'
    );
  } catch (err) {
    showToast(err?.message || 'Lỗi khi lưu Form Keyframe mặc định.', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }
}

async function loadAndApplyDefaultKfForm({ silent = false, replaceExisting = false } = {}) {
  try {
    const res = await fetch('/api/overlays/default', { cache: 'no-store' });
    const data = await res.json();
    if (!data?.ok || !data.config) {
      cachedDefaultKfConfig = null;
      updateDefaultKfBadge();
      if (!silent) showToast('Chưa có Form Keyframe mặc định nào được lưu.', 'error');
      return;
    }
    cachedDefaultKfConfig = data.config;
    if (data.config.autoOptions) {
      applyOverlayAutoOptionsToUi(data.config.autoOptions);
      saveOverlayAutoOptionsLocal();
    }
    updateDefaultKfBadge();

    const layers = Array.isArray(data.config.layers) ? data.config.layers : [];
    const curCount = (store.project.overlayClips || []).length;
    if (layers.length > 0 && (replaceExisting || curCount === 0)) {
      await restoreOverlayLayersFromDefault(layers, { replaceExisting: true });
      renderOverlayPanel();
      engine.renderCurrentFrame();
      if (!silent) showToast(`⭐ Đã nạp lại ${layers.length} lớp Form Keyframe mặc định!`, 'success');
    } else if (!silent) {
      showToast('Đã nạp thông số Keyframe mặc định.', 'success');
    }
  } catch {
    if (!silent) showToast('Không thể đọc Form Keyframe mặc định từ máy chủ.', 'error');
  }
}

async function clearDefaultKfForm() {
  try {
    await fetch('/api/overlays/default', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clear: true })
    });
    cachedDefaultKfConfig = null;
    try { localStorage.removeItem(KF_AUTO_OPTS_STORAGE_KEY); } catch { /* ignore */ }
    updateDefaultKfBadge();
    showToast('Đã xóa Form Keyframe mặc định.');
  } catch {
    showToast('Không thể xóa Form Keyframe mặc định.', 'error');
  }
}

// ---------------- BACKGROUND VIDEO (SPANS ALL CUT PARTS!) ----------------
function ensureBgVideoState() {
  if (!store.project.bgVideo || typeof store.project.bgVideo !== 'object') {
    store.project.bgVideo = createDefaultBgVideo();
  }
  return store.project.bgVideo;
}

function syncBgVideoUi() {
  const bg = ensureBgVideoState();
  const hasMedia = Boolean(bg.mediaId && store.getMediaById(bg.mediaId));
  if ($('tplBgVideoEnabled')) {
    $('tplBgVideoEnabled').checked = Boolean(bg.enabled && hasMedia);
    $('tplBgVideoEnabled').disabled = !hasMedia;
  }
  if ($('tplBgVideoStatus')) {
    if (hasMedia) {
      const m = store.getMediaById(bg.mediaId);
      const durStr = m?.duration ? `${m.duration.toFixed(1)}s` : '';
      const stateTag = bg.enabled ? '🟢 Đang bật' : '⏸ Đang tắt';
      $('tplBgVideoStatus').textContent = `${stateTag} • ${m?.name || bg.name || 'Video nền'}${durStr ? ` (${durStr})` : ''} • Tự lặp qua mọi Part`;
      $('tplBgVideoStatus').style.color = bg.enabled ? '#6ee7b7' : '#94a3b8';
    } else {
      $('tplBgVideoStatus').textContent = 'Chưa chọn video nền (tự chạy xuyên suốt & lặp qua mọi Part đã cắt)';
      $('tplBgVideoStatus').style.color = '#94a3b8';
    }
  }
  if ($('tplBgVideoControls')) {
    $('tplBgVideoControls').style.display = hasMedia ? 'block' : 'none';
  }
  const brPct = Math.round((Number(bg.brightness ?? 0.78)) * 100);
  if ($('tplBgVideoBrightness')) $('tplBgVideoBrightness').value = String(brPct);
  if ($('valBgVideoBrightness')) $('valBgVideoBrightness').textContent = `${brPct}%`;
  const blurPx = Math.round(Number(bg.blur) || 0);
  if ($('tplBgVideoBlur')) $('tplBgVideoBlur').value = String(blurPx);
  if ($('valBgVideoBlur')) $('valBgVideoBlur').textContent = `${blurPx}px`;
  const spdVal = Number(bg.speed) || 1;
  if ($('tplBgVideoSpeed')) $('tplBgVideoSpeed').value = String(spdVal);
  if ($('valBgVideoSpeed')) $('valBgVideoSpeed').textContent = `${spdVal.toFixed(2).replace(/\.?0+$/, '')}x`;
  const scPct = Math.round((Number(bg.scale) || 1) * 100);
  const scXPct = Math.round((Number(bg.scaleX) || 1) * 100);
  const scYPct = Math.round((Number(bg.scaleY) || 1) * 100);
  const bxPct = Math.round(Number(bg.x) || 0);
  const byPct = Math.round(Number(bg.y) || 0);
  if ($('tplBgVideoScale')) $('tplBgVideoScale').value = String(scPct);
  if ($('valBgVideoScale')) $('valBgVideoScale').textContent = `${scPct}%`;
  if ($('tplBgVideoScaleX')) $('tplBgVideoScaleX').value = String(scXPct);
  if ($('valBgVideoScaleX')) $('valBgVideoScaleX').textContent = `${scXPct}%`;
  if ($('tplBgVideoScaleY')) $('tplBgVideoScaleY').value = String(scYPct);
  if ($('valBgVideoScaleY')) $('valBgVideoScaleY').textContent = `${scYPct}%`;
  if ($('tplBgVideoX')) $('tplBgVideoX').value = String(bxPct);
  if ($('valBgVideoX')) $('valBgVideoX').textContent = `${bxPct}%`;
  if ($('tplBgVideoY')) $('tplBgVideoY').value = String(byPct);
  if ($('valBgVideoY')) $('valBgVideoY').textContent = `${byPct}%`;
}

function syncInspectorBoxRatioUi() {
  const tpl = store.project.template || {};
  const vpNow = engine.getTemplateViewport(720, 1280);
  const boxWPct = vpNow?.enabled ? Number(((vpNow.w / 720) * 100).toFixed(1)) : 100;
  const boxHPct = vpNow?.enabled ? Number(((vpNow.h / 1280) * 100).toFixed(1)) : 100;
  if ($('insBoxW')) $('insBoxW').value = String(boxWPct);
  if ($('valInsBoxW')) $('valInsBoxW').textContent = `${boxWPct}%`;
  if ($('insBoxH')) $('insBoxH').value = String(boxHPct);
  if ($('valInsBoxH')) $('valInsBoxH').textContent = `${boxHPct}%`;
  const activeRatio = !tpl.enabled ? '9:16' : (tpl.videoBoxRatio || (tpl.customBox ? `${boxWPct}%×${boxHPct}%` : '4:3'));
  const ratioLabelMap = { tall: 'Khung dài (62%)' };
  if ($('valInsBoxRatio')) $('valInsBoxRatio').textContent = ratioLabelMap[activeRatio] || activeRatio;
  document.querySelectorAll('.ins-box-ratio, .tpl-box-shape').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.boxshape === activeRatio);
  });
  syncTallFrameModeUi();
}

function syncTallFrameModeUi() {
  const curFit = store.project.videoClips?.[0]?.fitMode || store.project.globalFitMode || 'cover';
  const modeLabel = curFit === 'stretch'
    ? '↕️ Bóp dọc xem đủ 100%'
    : (curFit === 'cover' ? '🔍 Zoom to đầy khung' : curFit);
  if ($('valTallFrameMode')) $('valTallFrameMode').textContent = modeLabel;
  document.querySelectorAll('.tall-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tallmode === curFit);
  });
}

function applyTallFrameFitMode(mode, { ensureTallShape = true } = {}) {
  const nextMode = mode === 'stretch' ? 'stretch' : 'cover';
  store.pushUndo();

  // If user is still on a short landscape box (4:3 / 16:9 / 21:9), automatically switch to Tall Frame ('tall')!
  // If user already chose a tall shape (1:1 / tall / 4:5 / 3:4 / 9:16), keep their exact chosen height!
  const tpl = store.project.template;
  const tallShapes = new Set(['tall', '1:1', '4:5', '3:4', '9:16']);
  const curShape = tpl?.videoBoxRatio || (tpl?.customBox ? '' : '4:3');
  const curH = Number(tpl?.customBox?.h) || 0;
  if (ensureTallShape && tpl && !tallShapes.has(curShape) && curH < 0.54) {
    applyVideoBoxShape('tall', { silent: true, skipUndo: true });
  }

  store.project.globalFitMode = nextMode;
  for (const c of store.project.videoClips) {
    c.fitMode = nextMode;
    // Reset residual manual non-uniform stretch so switching Mode 1 <-> Mode 2 is always crisp & predictable
    c.scaleX = 1;
    c.scaleY = 1;
  }
  if (partEditSyncMode && isSnapshotValidForCurrentProject()) {
    for (const sc of multiPartSourceSnapshot.videoClips) {
      sc.fitMode = nextMode;
      sc.scaleX = 1;
      sc.scaleY = 1;
    }
  }
  if ($('globalFitSelect')) $('globalFitSelect').value = nextMode;
  if ($('insFitMode')) $('insFitMode').value = nextMode;
  if ($('tplVideoStretchToggle')) $('tplVideoStretchToggle').checked = nextMode === 'stretch';

  store.emit('template');
  renderTemplateControls();
  renderInspector();
  syncTallFrameModeUi();
  schedulePersistActiveForm();
  if (!partEditSyncMode && !isApplyingPartEdits && activePreviewPartId) {
    saveActivePartEditsIfNeeded(activePreviewPartId);
  }
  engine.renderCurrentFrame();
  showToast(
    nextMode === 'stretch'
      ? '↕️ Chế độ 2: Bóp dọc vào khung dài — hiển thị đầy đủ 100% khung hình video gốc!'
      : '🔍 Chế độ 1: Zoom to đầy khung dài — hình ảnh phóng to rõ nét, không méo!',
    'success'
  );
}

function applyVideoBoxShape(shape, { silent = false, skipUndo = false } = {}) {
  if (!shape) return;
  if (!skipUndo) store.pushUndo();
  const t = store.project.template;
  t.enabled = true;
  t.boxOffsetX = 0;
  t.boxOffsetY = 0;
  t.videoBoxRatio = shape;
  if (shape === '4:3') {
    t.customBox = null;
  } else if (shape === 'tall') {
    // Tall TikTok reference frame: full 100% width x 62% height, centered (leaving ~19% top for Title & ~19% bottom for Sub/Part)
    t.customBox = {
      x: 0,
      y: 0.19,
      w: 1,
      h: 0.62,
      radius: Number(t.customBox?.radius || 0)
    };
  } else {
    // Target box aspect ratio (w/h) inside 9:16 (720x1280) canvas: h_norm = (9/16) / (rw/rh)
    const ratioMap = {
      '16:9': 16 / 9,
      '1:1': 1,
      '4:5': 4 / 5,
      '3:4': 3 / 4,
      '9:16': 9 / 16,
      '21:9': 21 / 9
    };
    const r = ratioMap[shape] || (4 / 3);
    const w = 1;
    const h = Math.min(1, Math.max(0.15, (9 / 16) / r));
    t.customBox = {
      x: 0,
      y: Number((shape === '9:16' ? 0 : Math.max(0, (1 - h) * 0.49)).toFixed(4)),
      w: Number(w.toFixed(4)),
      h: Number(h.toFixed(4)),
      radius: Number(t.customBox?.radius || 0)
    };
  }
  store.emit('template');
  renderTemplateControls();
  syncInspectorBoxRatioUi();
  schedulePersistActiveForm();
  if (!partEditSyncMode && !isApplyingPartEdits && activePreviewPartId) {
    saveActivePartEditsIfNeeded(activePreviewPartId);
  }
  engine.renderCurrentFrame();
  if (!silent) {
    const label = shape === 'tall' ? 'Khung dài (62%)' : shape;
    showToast(`📐 Đã đổi khung video sang ${label}!`, 'success');
  }
}

function setBackgroundVideoFromMedia(media, { silent = false } = {}) {
  if (!media || media.kind !== 'video') {
    if (!silent) showToast('Vui lòng chọn file định dạng Video (.mp4, .mov, .webm...) làm video nền.', 'error');
    return;
  }
  store.pushUndo();
  const bg = ensureBgVideoState();
  bg.enabled = true;
  bg.mediaId = media.id;
  bg.name = media.name || 'bg_video.mp4';
  bg.duration = Number(media.duration) || 10;
  bg.loop = true;
  bg.muted = true;
  engine.syncMediaPool();
  engine.syncElementsAtTime(store.currentTime, store.isPlaying);
  store.emit('template');
  syncBgVideoUi();
  engine.renderCurrentFrame();
  if (!silent) {
    showToast(`🎬 Đã đặt "${media.name}" làm Video Nền — tự chạy xuyên suốt toàn bộ các Part!`, 'success');
  }
}

let _bgVideoControlsBound = false;
function initBgVideoControls() {
  if (_bgVideoControlsBound) return;
  _bgVideoControlsBound = true;

  $('btnPickBgVideo')?.addEventListener('click', () => {
    $('tplBgVideoInput')?.click();
  });

  $('tplBgVideoInput')?.addEventListener('change', async (e) => {
    const files = e.target?.files;
    if (!files || !files.length) return;
    try {
      const added = await importFiles(files, { autoAddToTimeline: false });
      const vid = added.find((m) => m.kind === 'video');
      if (!vid) {
        showToast('File vừa chọn không phải video hợp lệ.', 'error');
        return;
      }
      renderMediaGrid();
      setBackgroundVideoFromMedia(vid);
    } catch (err) {
      showToast(err?.message || 'Không thể nạp video nền.', 'error');
    } finally {
      e.target.value = '';
    }
  });

  $('btnClearBgVideo')?.addEventListener('click', () => {
    const bg = ensureBgVideoState();
    if (!bg.mediaId && !bg.enabled) return;
    store.pushUndo();
    bg.enabled = false;
    bg.mediaId = '';
    bg.name = '';
    bg.duration = 0;
    engine.syncMediaPool();
    store.emit('template');
    syncBgVideoUi();
    engine.renderCurrentFrame();
    showToast('Đã gỡ Video Nền.');
  });

  $('tplBgVideoEnabled')?.addEventListener('change', (e) => {
    const bg = ensureBgVideoState();
    if (!bg.mediaId || !store.getMediaById(bg.mediaId)) {
      e.target.checked = false;
      return;
    }
    store.pushUndo();
    bg.enabled = Boolean(e.target.checked);
    engine.syncMediaPool();
    engine.syncElementsAtTime(store.currentTime, store.isPlaying);
    store.emit('template');
    syncBgVideoUi();
    engine.renderCurrentFrame();
  });

  $('tplBgVideoBrightness')?.addEventListener('input', (e) => {
    const bg = ensureBgVideoState();
    bg.brightness = Math.max(0.15, Math.min(1.2, (Number(e.target.value) || 78) / 100));
    if ($('valBgVideoBrightness')) $('valBgVideoBrightness').textContent = `${Math.round(bg.brightness * 100)}%`;
    engine.renderCurrentFrame();
  });

  $('tplBgVideoBlur')?.addEventListener('input', (e) => {
    const bg = ensureBgVideoState();
    bg.blur = Math.max(0, Math.min(24, Number(e.target.value) || 0));
    if ($('valBgVideoBlur')) $('valBgVideoBlur').textContent = `${Math.round(bg.blur)}px`;
    engine.renderCurrentFrame();
  });

  $('tplBgVideoSpeed')?.addEventListener('input', (e) => {
    const bg = ensureBgVideoState();
    bg.speed = Math.max(0.5, Math.min(2, Number(e.target.value) || 1));
    if ($('valBgVideoSpeed')) $('valBgVideoSpeed').textContent = `${bg.speed.toFixed(2).replace(/\.?0+$/, '')}x`;
    engine.syncElementsAtTime(store.currentTime, store.isPlaying);
    engine.renderCurrentFrame();
  });

  $('tplBgVideoScale')?.addEventListener('input', (e) => {
    const bg = ensureBgVideoState();
    bg.scale = Math.max(0.3, Math.min(2.5, (Number(e.target.value) || 100) / 100));
    if ($('valBgVideoScale')) $('valBgVideoScale').textContent = `${Math.round(bg.scale * 100)}%`;
    engine.renderCurrentFrame();
  });

  $('tplBgVideoScaleX')?.addEventListener('input', (e) => {
    const bg = ensureBgVideoState();
    bg.scaleX = Math.max(0.3, Math.min(2, (Number(e.target.value) || 100) / 100));
    if ($('valBgVideoScaleX')) $('valBgVideoScaleX').textContent = `${Math.round(bg.scaleX * 100)}%`;
    engine.renderCurrentFrame();
  });

  $('tplBgVideoScaleY')?.addEventListener('input', (e) => {
    const bg = ensureBgVideoState();
    bg.scaleY = Math.max(0.3, Math.min(2, (Number(e.target.value) || 100) / 100));
    if ($('valBgVideoScaleY')) $('valBgVideoScaleY').textContent = `${Math.round(bg.scaleY * 100)}%`;
    engine.renderCurrentFrame();
  });

  $('tplBgVideoX')?.addEventListener('input', (e) => {
    const bg = ensureBgVideoState();
    bg.x = Math.max(-50, Math.min(50, Number(e.target.value) || 0));
    if ($('valBgVideoX')) $('valBgVideoX').textContent = `${Math.round(bg.x)}%`;
    engine.renderCurrentFrame();
  });

  $('tplBgVideoY')?.addEventListener('input', (e) => {
    const bg = ensureBgVideoState();
    bg.y = Math.max(-50, Math.min(50, Number(e.target.value) || 0));
    if ($('valBgVideoY')) $('valBgVideoY').textContent = `${Math.round(bg.y)}%`;
    engine.renderCurrentFrame();
  });

  $('btnResetBgVideoSize')?.addEventListener('click', () => {
    const bg = ensureBgVideoState();
    store.pushUndo();
    bg.scale = 1;
    bg.scaleX = 1;
    bg.scaleY = 1;
    bg.x = 0;
    bg.y = 0;
    syncBgVideoUi();
    engine.renderCurrentFrame();
    showToast('Đã đặt lại kích thước Video Nền về 100%.');
  });

  $('btnSaveDefaultBgVideo')?.addEventListener('click', () => void saveDefaultBgVideo());
  $('btnClearDefaultBgVideo')?.addEventListener('click', () => void clearDefaultBgVideo());
  syncBgVideoUi();
}

async function saveDefaultBgVideo() {
  const bg = ensureBgVideoState();
  const media = bg.mediaId ? store.getMediaById(bg.mediaId) : null;
  if (!media || media.kind !== 'video') {
    showToast('Hãy chọn một Video Nền trước khi lưu mặc định.', 'error');
    return;
  }
  const btn = $('btnSaveDefaultBgVideo');
  const prevText = btn?.textContent || '⭐ Lưu nền mặc định';
  try {
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Đang lưu...';
    }
    const blob = media.blob || await (await fetch(media.url)).blob();
    const upRes = await fetch(`/api/bg-video/upload?name=${encodeURIComponent(media.name || 'bg_video.mp4')}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Bg-Name': encodeURIComponent(media.name || 'bg_video.mp4')
      },
      body: blob
    });
    const upData = await upRes.json();
    if (!upRes.ok || !upData?.ok || !upData?.fileName) {
      throw new Error(upData?.error || 'Không thể tải file video nền lên máy chủ.');
    }
    const saveRes = await fetch('/api/bg-video/default', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: media.name || 'bg_video.mp4',
        fileName: upData.fileName,
        duration: media.duration || 10,
        width: media.width || 1080,
        height: media.height || 1920,
        brightness: bg.brightness ?? 0.78,
        blur: bg.blur ?? 0,
        speed: bg.speed ?? 1,
        scale: bg.scale ?? 1,
        scaleX: bg.scaleX ?? 1,
        scaleY: bg.scaleY ?? 1,
        x: bg.x ?? 0,
        y: bg.y ?? 0
      })
    });
    const saveData = await saveRes.json();
    if (!saveRes.ok || !saveData?.ok) {
      throw new Error(saveData?.error || 'Không thể lưu cấu hình Video Nền mặc định.');
    }
    showToast(`⭐ Đã lưu "${media.name}" làm Video Nền mặc định (tự nạp mỗi lần mở tool)!`, 'success');
  } catch (err) {
    showToast(err?.message || 'Lỗi khi lưu Video Nền mặc định.', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }
}

async function loadDefaultBgVideo({ silent = false } = {}) {
  try {
    const res = await fetch('/api/bg-video/default', { cache: 'no-store' });
    const data = await res.json();
    if (!data?.ok || !data.config?.url) return;
    const cfg = data.config;
    const fileRes = await fetch(cfg.url, { cache: 'no-store' });
    if (!fileRes.ok) return;
    const blob = await fileRes.blob();
    const file = new File([blob], cfg.name || cfg.fileName || 'bg_video.mp4', { type: blob.type || 'video/mp4' });
    const added = await importFiles([file], {
      autoAddToTimeline: false,
      metadataOverride: {
        duration: Number(cfg.duration) || 10,
        width: Number(cfg.width) || 1080,
        height: Number(cfg.height) || 1920,
        thumbnail: ''
      }
    });
    const vid = added[0];
    if (!vid) return;
    const bg = ensureBgVideoState();
    bg.enabled = true;
    bg.mediaId = vid.id;
    bg.name = vid.name;
    bg.duration = vid.duration || Number(cfg.duration) || 10;
    bg.brightness = Number.isFinite(Number(cfg.brightness)) ? Number(cfg.brightness) : 0.78;
    bg.blur = Number.isFinite(Number(cfg.blur)) ? Number(cfg.blur) : 0;
    bg.speed = Number.isFinite(Number(cfg.speed)) ? Number(cfg.speed) : 1;
    bg.scale = Number.isFinite(Number(cfg.scale)) ? Number(cfg.scale) : 1;
    bg.scaleX = Number.isFinite(Number(cfg.scaleX)) ? Number(cfg.scaleX) : 1;
    bg.scaleY = Number.isFinite(Number(cfg.scaleY)) ? Number(cfg.scaleY) : 1;
    bg.x = Number.isFinite(Number(cfg.x)) ? Number(cfg.x) : 0;
    bg.y = Number.isFinite(Number(cfg.y)) ? Number(cfg.y) : 0;
    bg.loop = true;
    bg.muted = true;
    renderMediaGrid();
    engine.syncMediaPool();
    engine.syncElementsAtTime(store.currentTime, store.isPlaying);
    syncBgVideoUi();
    engine.renderCurrentFrame();
    if (!silent) showToast(`🎬 Đã tự nạp Video Nền mặc định: ${vid.name}`, 'success');
  } catch { /* ignore */ }
}

async function clearDefaultBgVideo() {
  try {
    await fetch('/api/bg-video/default', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clear: true })
    });
    showToast('Đã xóa Video Nền mặc định đã lưu.');
  } catch {
    showToast('Không thể xóa Video Nền mặc định.', 'error');
  }
}

function applyKfUiVisibility(hidden, { silent = false } = {}) {
  const isHidden = Boolean(hidden);
  engine.stealthHideOverlays = isHidden;
  document.body.classList.toggle('kf-ui-hidden', isHidden);

  const btn = $('btnToggleKfUi');
  if (btn) {
    btn.classList.toggle('kf-on', !isHidden);
    btn.textContent = isHidden ? '◇' : '◆';
    btn.title = isHidden
      ? 'Đang ẩn chức năng Phủ KF trên thanh công cụ (vẫn xuất bình thường) • Bấm hoặc Ctrl+Shift+K để bật'
      : 'Đang hiện chức năng Phủ KF trên thanh công cụ • Bấm hoặc Ctrl+Shift+K để ẩn lại';
  }

  if (isHidden) {
    if (document.querySelector('.nav-tab[data-tab="overlay"]')?.classList.contains('active')) {
      document.querySelector('.nav-tab[data-tab="media"]')?.click();
    }
    if (store.selected?.track === 'overlay') {
      store.selected = store.project.videoClips[0] ? { track: 'video', id: store.project.videoClips[0].id } : null;
      store.emit('select');
    }
  }
  engine.renderCurrentFrame();
  if (!silent) {
    showToast(
      isHidden
        ? 'Đã ẩn chức năng Phủ KF khỏi thanh công cụ (vẫn xuất video bình thường • bấm ◇ hoặc Ctrl+Shift+K để bật lại).'
        : 'Đã bật chức năng Phủ KF trên thanh công cụ.',
      'success'
    );
  }
}

function toggleKfUiStealth() {
  applyKfUiVisibility(!engine.stealthHideOverlays);
}

function applyKfGizmoVisibility(showBox, { silent = false } = {}) {
  const visible = Boolean(showBox);
  engine.showOverlayGizmo = visible;
  try { localStorage.setItem(KF_SHOW_GIZMO_STORAGE_KEY, visible ? '1' : '0'); } catch { /* ignore */ }

  if ($('ovShowGizmoToggle')) $('ovShowGizmoToggle').checked = visible;

  const topBtn = $('btnToggleKfBox');
  if (topBtn) {
    topBtn.classList.toggle('box-on', visible);
    topBtn.textContent = visible ? '▣' : '▢';
    topBtn.title = visible
      ? 'Đang hiện khung hộp xanh trên Preview • Bấm để chỉ ẩn hộp xanh (hộp công cụ Phủ KF vẫn hiện)'
      : 'Đang ẩn khung hộp xanh trên Preview (hộp công cụ Phủ KF vẫn hiện) • Bấm để hiện khung chỉnh tay';
  }

  const paneBtn = $('btnToggleKfBoxInPane');
  if (paneBtn) {
    paneBtn.classList.toggle('primary', visible);
    paneBtn.textContent = visible ? '▣ Đang hiện hộp' : '▢ Đang ẩn hộp';
  }

  engine.renderCurrentFrame();
  if (!silent) {
    showToast(
      visible
        ? 'Đã bật khung hộp xanh chỉnh tay trên Preview.'
        : 'Đã ẩn khung hộp xanh trên Preview (hộp công cụ Phủ KF vẫn hiện bình thường).',
      'success'
    );
  }
}

function bindOverlayControls() {
  // Always hide Phủ KF toolbar & overlay UI by default on startup unless the user presses the toggle button (◇ / Ctrl+Shift+K).
  let savedGizmo = false;
  try {
    localStorage.removeItem(KF_UI_STEALTH_STORAGE_KEY);
    savedGizmo = localStorage.getItem(KF_SHOW_GIZMO_STORAGE_KEY) === '1';
  } catch { /* ignore */ }
  applyKfGizmoVisibility(savedGizmo, { silent: true });
  applyKfUiVisibility(true, { silent: true });

  $('btnToggleKfUi')?.addEventListener('click', () => toggleKfUiStealth());
  $('btnHideKfWorkspace')?.addEventListener('click', () => applyKfUiVisibility(true));
  $('btnToggleKfBox')?.addEventListener('click', () => applyKfGizmoVisibility(!engine.showOverlayGizmo));
  $('btnToggleKfBoxInPane')?.addEventListener('click', () => applyKfGizmoVisibility(!engine.showOverlayGizmo));
  $('ovShowGizmoToggle')?.addEventListener('change', (e) => applyKfGizmoVisibility(e.target.checked));

  const dropZone = $('overlayDropZone');
  const fileInput = $('overlayFileInput');

  const handleOverlayImport = async (fileList) => {
    try {
      const opts = getOverlayAutoOptions();
      const added = await importOverlayFiles(fileList, opts);
      if (added.length) {
        showToast(`◆ Đã thêm ${added.length} lớp phủ kèm Keyframe tự động!`, 'success');
      }
    } catch (err) {
      showToast(err.message || 'Không thể nạp file lớp phủ.', 'error');
    }
  };

  $('btnPickOverlays')?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', (e) => {
    if (e.target.files?.length) handleOverlayImport(e.target.files);
    e.target.value = '';
  });

  if (dropZone) {
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.add('dragover');
    });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('dragover');
      if (e.dataTransfer?.files?.length) handleOverlayImport(e.dataTransfer.files);
    });
  }

  $('btnClearOverlays')?.addEventListener('click', () => {
    if (!(store.project.overlayClips || []).length) return showToast('Chưa có lớp phủ nào để xóa.');
    store.pushUndo();
    store.project.overlayClips = [];
    store.ensureValidSelection();
    store.emit('timeline');
    showToast('Đã xóa toàn bộ lớp phủ Keyframe.');
  });

  // Restore saved auto-generator options immediately from localStorage, then hydrate full Default Keyframe Form (layers + media files) from server disk!
  try {
    const localAuto = JSON.parse(localStorage.getItem(KF_AUTO_OPTS_STORAGE_KEY) || 'null');
    if (localAuto) applyOverlayAutoOptionsToUi(localAuto);
  } catch { /* ignore */ }
  void loadAndApplyDefaultKfForm({ silent: true, replaceExisting: false });
  void loadDefaultBgVideo({ silent: true });

  $('btnSaveDefaultKfForm')?.addEventListener('click', () => void saveDefaultKfForm());
  $('btnReloadDefaultKfForm')?.addEventListener('click', () => void loadAndApplyDefaultKfForm({ silent: false, replaceExisting: true }));
  $('btnClearDefaultKfForm')?.addEventListener('click', () => void clearDefaultKfForm());

  // Live auto-generator slider value labels (auto-persist local defaults too)
  $('ovAutoPreset')?.addEventListener('change', () => saveOverlayAutoOptionsLocal());
  $('ovAutoInterval')?.addEventListener('input', (e) => {
    if ($('valOvAutoInterval')) $('valOvAutoInterval').textContent = `${Number(e.target.value).toFixed(2)}s`;
    saveOverlayAutoOptionsLocal();
  });
  $('ovAutoMaxRot')?.addEventListener('input', (e) => {
    if ($('valOvAutoMaxRot')) $('valOvAutoMaxRot').textContent = `${Math.round(Number(e.target.value))}°`;
    saveOverlayAutoOptionsLocal();
  });
  $('ovAutoSpeed')?.addEventListener('input', (e) => {
    if ($('valOvAutoSpeed')) $('valOvAutoSpeed').textContent = `${Number(e.target.value).toFixed(2).replace(/\.?0+$/, '')}x`;
    saveOverlayAutoOptionsLocal();
  });
  $('ovAutoScale')?.addEventListener('input', (e) => {
    if ($('valOvAutoScale')) $('valOvAutoScale').textContent = `${Math.round(Number(e.target.value))}%`;
    saveOverlayAutoOptionsLocal();
  });
  $('ovAutoOpacity')?.addEventListener('input', (e) => {
    const v = Math.max(0.1, Math.min(100, Number(e.target.value) || 0.1));
    if ($('ovAutoOpacityNum')) $('ovAutoOpacityNum').value = formatPctText(v);
    saveOverlayAutoOptionsLocal();
  });
  $('ovAutoOpacityNum')?.addEventListener('input', (e) => {
    const v = Math.max(0.1, Math.min(100, Number(e.target.value) || 0.1));
    if ($('ovAutoOpacity')) $('ovAutoOpacity').value = String(v);
    saveOverlayAutoOptionsLocal();
  });

  const regenClipKeyframes = (ov, idx, customOpts = null) => {
    const opts = customOpts || getOverlayAutoOptions();
    ov.preset = opts.preset;
    ov.intervalSec = opts.intervalSec;
    ov.maxRotation = opts.maxRotation;
    ov.speed = Math.max(0.25, Math.min(16, Number(opts.speed) || ov.speed || 2.5));
    ov.scale = opts.scale;
    ov.opacity = opts.opacity;
    ov.layerIndex = idx;
    ov.keyframes = generateOverlayKeyframes(ov, opts.preset, {
      duration: ov.duration,
      intervalSec: opts.intervalSec,
      maxRotation: opts.maxRotation,
      opacity: opts.opacity,
      scale: opts.scale,
      layerIndex: idx
    });
  };

  $('btnOvMaxSpeed')?.addEventListener('click', () => {
    const ovs = store.project.overlayClips || [];
    if ($('ovAutoPreset')) $('ovAutoPreset').value = 'turbo_spin';
    if ($('ovAutoInterval')) $('ovAutoInterval').value = '0.2';
    if ($('valOvAutoInterval')) $('valOvAutoInterval').textContent = '0.20s';
    if ($('ovAutoMaxRot')) $('ovAutoMaxRot').value = '1080';
    if ($('valOvAutoMaxRot')) $('valOvAutoMaxRot').textContent = '1080°';
    if ($('ovAutoSpeed')) $('ovAutoSpeed').value = '8';
    if ($('valOvAutoSpeed')) $('valOvAutoSpeed').textContent = '8x';
    if (!ovs.length) {
      return showToast('⚡ Đã đặt sẵn chế độ MAX tốc độ (xoay 1080° • 0.2s/KF • lặp 8x) cho lớp phủ mới!', 'success');
    }
    store.pushUndo();
    const curOpts = getOverlayAutoOptions();
    ovs.forEach((ov, idx) => regenClipKeyframes(ov, idx, { ...curOpts, opacity: ov.opacity }));
    store.emit('timeline');
    showToast(`⚡ Đã kích hoạt MAX Tốc độ (xoay 1080° + lặp 8x + 0.2s/KF) cho ${ovs.length} lớp phủ!`, 'success');
  });

  $('btnOvRegenOne')?.addEventListener('click', () => {
    const ov = getSelectedOverlayClip();
    if (!ov) return showToast('Hãy thêm ít nhất 1 lớp phủ trước.', 'error');
    store.pushUndo();
    const idx = (store.project.overlayClips || []).indexOf(ov);
    regenClipKeyframes(ov, Math.max(0, idx));
    store.selected = { track: 'overlay', id: ov.id };
    store.emit('timeline');
    showToast(`🎲 Đã tạo lại ${ov.keyframes.length} Keyframe cho lớp O${idx + 1}!`, 'success');
  });

  $('btnOvRegenAll')?.addEventListener('click', () => {
    const ovs = store.project.overlayClips || [];
    if (!ovs.length) return showToast('Hãy thêm ít nhất 1 lớp phủ trước.', 'error');
    store.pushUndo();
    ovs.forEach((ov, idx) => regenClipKeyframes(ov, idx));
    store.emit('timeline');
    showToast(`🎲 Đã random lại Keyframe cho toàn bộ ${ovs.length} lớp phủ!`, 'success');
  });

  const jumpRelativeKf = (dir) => {
    const ov = getSelectedOverlayClip();
    if (!ov || !Array.isArray(ov.keyframes) || !ov.keyframes.length) return;
    if (store.isPlaying) engine.pause();
    const localT = store.currentTime - (ov.start || 0);
    let target = null;
    if (dir < 0) {
      for (let i = ov.keyframes.length - 1; i >= 0; i -= 1) {
        if (ov.keyframes[i].time < localT - 0.08) { target = ov.keyframes[i]; break; }
      }
      if (!target) target = ov.keyframes[0];
    } else {
      for (let i = 0; i < ov.keyframes.length; i += 1) {
        if (ov.keyframes[i].time > localT + 0.08) { target = ov.keyframes[i]; break; }
      }
      if (!target) target = ov.keyframes[ov.keyframes.length - 1];
    }
    if (target) {
      store.selected = { track: 'overlay', id: ov.id };
      engine.seek((ov.start || 0) + target.time);
      store.emit('select');
    }
  };

  const addOrUpdateKfAtPlayhead = () => {
    const ov = getSelectedOverlayClip();
    if (!ov) return;
    store.pushUndo();
    const localT = Math.max(0, Math.min(Number(ov.duration) || 10, store.currentTime - (ov.start || 0)));
    const st = evaluateOverlayState(ov, localT);
    upsertOverlayKeyframe(ov, localT, st);
    store.selected = { track: 'overlay', id: ov.id };
    store.emit('timeline');
    showToast(`◆ Đã ghi Keyframe tại ${localT.toFixed(2)}s`, 'success');
  };

  const deleteKfAtPlayhead = () => {
    const ov = getSelectedOverlayClip();
    if (!ov) return;
    const localT = Math.max(0, store.currentTime - (ov.start || 0));
    store.pushUndo();
    if (removeOverlayKeyframe(ov, localT)) {
      store.emit('timeline');
      showToast('Đã xóa Keyframe tại vị trí kim thời gian.');
    } else {
      showToast('Kim thời gian không nằm trên Keyframe nào.', 'error');
    }
  };

  for (const id of ['btnOvPrevKf', 'btnInsOvPrevKf']) $(id)?.addEventListener('click', () => jumpRelativeKf(-1));
  for (const id of ['btnOvNextKf', 'btnInsOvNextKf']) $(id)?.addEventListener('click', () => jumpRelativeKf(1));
  for (const id of ['btnOvToggleKf', 'btnInsOvToggleKf']) $(id)?.addEventListener('click', addOrUpdateKfAtPlayhead);
  for (const id of ['btnOvDelKf', 'btnInsOvDelKf']) $(id)?.addEventListener('click', deleteKfAtPlayhead);

  $('btnInsOvRandomKf')?.addEventListener('click', () => $('btnOvRegenOne')?.click());
  $('btnInsOvOpenTab')?.addEventListener('click', () => document.querySelector('.nav-tab[data-tab="overlay"]')?.click());

  $('btnOvClearKfs')?.addEventListener('click', () => {
    const ov = getSelectedOverlayClip();
    if (!ov) return;
    store.pushUndo();
    const localT = Math.max(0, store.currentTime - (ov.start || 0));
    const st = evaluateOverlayState(ov, localT);
    ov.x = st.x; ov.y = st.y; ov.scale = st.scale; ov.rotation = st.rotation; ov.opacity = st.opacity;
    ov.keyframes = [];
    ov.preset = 'manual';
    store.emit('timeline');
    showToast('Đã xóa hết Keyframe của lớp phủ này.');
  });

  $('ovAutoKfToggle')?.addEventListener('change', (e) => {
    const ov = getSelectedOverlayClip();
    if (!ov) return;
    ov.autoKeyframe = e.target.checked;
  });

  const bindTransformSlider = (ids, toPatch) => {
    for (const id of ids) {
      const el = $(id);
      if (!el) continue;
      el.addEventListener('pointerdown', () => {
        if (getSelectedOverlayClip()) store.pushUndo();
      });
      el.addEventListener('input', (e) => {
        const ov = getSelectedOverlayClip();
        if (!ov) return;
        applyOverlayTransformPatch(ov, toPatch(Number(e.target.value)), { emit: true });
      });
      el.addEventListener('change', () => store.emit('timeline'));
    }
  };

  bindTransformSlider(['ovPosX', 'insOvX'], (v) => ({ x: v / 100 }));
  bindTransformSlider(['ovPosY', 'insOvY'], (v) => ({ y: v / 100 }));
  bindTransformSlider(['ovScale', 'insOvScale'], (v) => ({ scale: v / 100 }));
  bindTransformSlider(['ovRotation', 'insOvRot'], (v) => ({ rotation: v }));

  // Opacity supports ultra-fine values down to 0.1% (0.5%, 1%, 2%...) via both slider and number box!
  const applyOpacityToOverlay = (pct) => {
    const ov = getSelectedOverlayClip();
    if (!ov) return;
    const clampedPct = Math.max(0.1, Math.min(100, Number(pct)));
    if (!Number.isFinite(clampedPct)) return;
    const op = clampedPct / 100;
    ov.opacity = Number(op.toFixed(4));
    if (Array.isArray(ov.keyframes)) {
      for (const kf of ov.keyframes) kf.opacity = ov.opacity;
    }
    engine.renderCurrentFrame();
    timeline.render();
    syncOverlayPlayheadUi();
  };

  for (const id of ['ovOpacity', 'insOvOpacity', 'ovOpacityNum', 'insOvOpacityNum']) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener('pointerdown', () => { if (getSelectedOverlayClip()) store.pushUndo(); });
    el.addEventListener('input', (e) => {
      const raw = e.target.value;
      if (raw === '' || raw === '.' || raw === '0.') return;
      applyOpacityToOverlay(Number(raw));
    });
    el.addEventListener('change', (e) => {
      applyOpacityToOverlay(Number(e.target.value) || 0.1);
      store.emit('timeline');
    });
  }

  document.querySelectorAll('.ov-op-pill[data-ovop]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!getSelectedOverlayClip()) return;
      store.pushUndo();
      applyOpacityToOverlay(Number(btn.dataset.ovop));
      store.emit('timeline');
    });
  });

  const applySpeedToOverlay = (spd) => {
    const ov = getSelectedOverlayClip();
    if (!ov) return;
    const val = Math.max(0.25, Math.min(16, Number(spd)));
    if (!Number.isFinite(val)) return;
    ov.speed = Number(val.toFixed(2));
    engine.syncElementsAtTime(store.currentTime, store.isPlaying);
    syncOverlayPlayheadUi();
  };

  for (const id of ['ovSpeed', 'ovSpeedNum']) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener('input', (e) => {
      if (e.target.value === '') return;
      applySpeedToOverlay(Number(e.target.value));
    });
    el.addEventListener('change', () => store.emit('timeline'));
  }

  document.querySelectorAll('.ov-spd-pill[data-ovspd]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!getSelectedOverlayClip()) return;
      store.pushUndo();
      applySpeedToOverlay(Number(btn.dataset.ovspd));
      store.emit('timeline');
    });
  });

  $('ovLoop')?.addEventListener('change', (e) => {
    const ov = getSelectedOverlayClip();
    if (!ov) return;
    store.pushUndo();
    ov.loop = e.target.checked;
    store.emit('timeline');
  });

  $('ovFitVideo')?.addEventListener('change', (e) => {
    const ov = getSelectedOverlayClip();
    if (!ov) return;
    store.pushUndo();
    ov.fitToVideo = e.target.checked;
    store.emit('timeline');
  });
}

// Boot
initPresetGrids();
bindPreviewControls();
bindPreviewTextDrag();
bindOverlayControls();
bindMultiPartAiCutter();
bindBgmControls();
bindVideoInspector();
bindSubtitleControls();
bindCensorBeepControls();
bindTemplateControls();
bindVoiceFxControls();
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
  renderVoiceFxControls();
}).catch(() => {});
