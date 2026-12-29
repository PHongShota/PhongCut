// Generates pixel-accurate ASS karaoke & 4:3 viral subtitles from word-timed textClips

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function hexToAssBgr(hex, alphaHex = '00') {
  const clean = String(hex || '#ffffff').replace('#', '').trim();
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean.padEnd(6, 'f').slice(0, 6);
  const r = full.slice(0, 2);
  const g = full.slice(2, 4);
  const b = full.slice(4, 6);
  return `&H${alphaHex}${b}${g}${r}`.toUpperCase();
}

function formatAssTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const csTotal = Math.round(s * 100);
  const h = Math.floor(csTotal / 360000);
  const m = Math.floor((csTotal % 360000) / 6000);
  const whole = Math.floor((csTotal % 6000) / 100);
  const cs = csTotal % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, '\\N');
}

function stripPunctuationClean(text) {
  return String(text || '')
    .replace(/(?<=[\p{L}\p{N}])['’](?=[\p{L}\p{N}])/gu, '')
    .replace(/[^\p{L}\p{N}\s*]+/gu, ' ')
    .replace(/(?<![\p{L}\p{N}\*])\*+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getEffectiveSubtitleKeywords(template) {
  if (!template || typeof template !== 'object') return { rules: [], cfg: null };
  const cfg = template.titleHighlightSettings && typeof template.titleHighlightSettings === 'object'
    ? template.titleHighlightSettings
    : { enabled: true, default_scale: 1.22, default_color: '#FFE600', stroke_width: 3, stroke_color: '#000000' };
  if (cfg.enabled === false) return { rules: [], cfg };
  const rawList = (Array.isArray(template.subtitleHighlights) && template.subtitleHighlights.length > 0)
    ? template.subtitleHighlights
    : (template.subtitleHighlightSync !== false && Array.isArray(template.titleHighlights) ? template.titleHighlights : []);
  if (rawList.length === 0) return { rules: [], cfg };

  const defColor = /^#[0-9a-fA-F]{3,8}$/.test(String(cfg.default_color || '').trim()) ? String(cfg.default_color).trim() : '#FFE600';
  const defScale = Number.isFinite(Number(cfg.default_scale)) ? clamp(Number(cfg.default_scale), 0.7, 2.0) : 1.22;
  const expanded = [];
  const seen = new Set();
  const pushRule = (text, color, scale) => {
    const t = String(text || '').trim();
    if (!t) return;
    const key = t.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    expanded.push({ text: t, lower: key, color, scale });
  };

  for (const item of rawList) {
    if (!item) continue;
    const rawText = String(typeof item === 'string' ? item : (item.text ?? item.word ?? '')).trim();
    const color = (typeof item === 'object' && /^#[0-9a-fA-F]{3,8}$/.test(String(item.color || '').trim()))
      ? String(item.color).trim()
      : defColor;
    const scale = (typeof item === 'object' && Number.isFinite(Number(item.scale)))
      ? clamp(Number(item.scale), 0.7, 2.0)
      : defScale;
    pushRule(rawText, color, scale);
    const noDigitComma = rawText.replace(/(?<=\d),(?=\d)/g, '');
    const collapsedClean = stripPunctuationClean(noDigitComma);
    if (collapsedClean && collapsedClean.toLowerCase() !== rawText.toLowerCase()) {
      pushRule(collapsedClean, color, scale);
    }
    const cleaned = stripPunctuationClean(rawText);
    if (cleaned && cleaned.toLowerCase() !== rawText.toLowerCase()) {
      pushRule(cleaned, color, scale);
    }
  }
  expanded.sort((a, b) => b.text.length - a.text.length);
  return { rules: expanded, cfg };
}

function formatLineWithAssKeywordHighlights(rawLine, rules, resetTag = '\\r') {
  if (!Array.isArray(rules) || rules.length === 0) return escapeAssText(rawLine);
  const str = String(rawLine || '');
  const low = str.toLowerCase();
  const isWordChar = (ch) => Boolean(ch && /[\p{L}\p{N}]/u.test(ch));
  let out = '';
  let pos = 0;
  let plainStart = 0;
  let anyMatched = false;

  while (pos < str.length) {
    let matched = null;
    for (const rule of rules) {
      if (!low.startsWith(rule.lower, pos)) continue;
      const endPos = pos + rule.lower.length;
      const startsWord = isWordChar(rule.text[0]);
      const endsWord = isWordChar(rule.text[rule.text.length - 1]);
      const leftOk = !startsWord || pos === 0 || !isWordChar(str[pos - 1]);
      const rightOk = !endsWord || endPos >= str.length || !isWordChar(str[endPos]);
      if (leftOk && rightOk) {
        matched = rule;
        break;
      }
    }
    if (matched) {
      anyMatched = true;
      if (pos > plainStart) out += escapeAssText(str.slice(plainStart, pos));
      const endPos = pos + matched.lower.length;
      const assCol = hexToAssBgr(matched.color);
      const pct = Math.round(clamp(Number(matched.scale) || 1.22, 0.7, 2.0) * 100);
      out += `{\\c${assCol}\\fscx${pct}\\fscy${pct}\\b1}${escapeAssText(str.slice(pos, endPos))}{${resetTag}}`;
      pos = endPos;
      plainStart = pos;
    } else {
      pos += 1;
    }
  }
  if (!anyMatched) return escapeAssText(str);
  if (plainStart < str.length) out += escapeAssText(str.slice(plainStart));
  return out;
}

export function computeTemplateViewport(width, height, template) {
  if (!template?.enabled) {
    return { enabled: false, x: 0, y: 0, w: width, h: height, radius: 0 };
  }
  const cb = template.customBox;
  if (
    cb &&
    typeof cb === 'object' &&
    Number.isFinite(Number(cb.x)) &&
    Number.isFinite(Number(cb.y)) &&
    Number.isFinite(Number(cb.w)) &&
    Number.isFinite(Number(cb.h)) &&
    Number(cb.w) >= 0.20 &&
    Number(cb.h) >= 0.15
  ) {
    const nx = clamp(Number(cb.x), 0, 0.80);
    const ny = clamp(Number(cb.y), 0, 0.85);
    const nw = clamp(Number(cb.w), 0.20, 1 - nx);
    const nh = clamp(Number(cb.h), 0.15, 1 - ny);
    const boxW = Math.max(64, Math.round(nw * width) & ~1);
    const boxH = Math.max(64, Math.round(nh * height) & ~1);
    const offsetX = Math.round(((template.boxOffsetX || 0) / 100) * width * 0.25);
    const offsetY = Math.round(((template.boxOffsetY || 0) / 100) * height * 0.2);
    const boxX = clamp(Math.round(nx * width) + offsetX, 0, Math.max(0, width - boxW));
    const boxY = clamp(Math.round(ny * height) + offsetY, 0, Math.max(0, height - boxH));
    const radius = Math.max(0, Math.round(clamp(Number(cb.radius) || 0, 0, 0.18) * width));
    return { enabled: true, x: boxX, y: boxY, w: boxW, h: boxH, radius };
  }
  const ratio = 4 / 3;
  let boxW = width;
  let boxH = Math.round(boxW / ratio);
  if (boxH > height * 0.62) {
    boxH = Math.round(height * 0.62);
    boxW = Math.round(boxH * ratio);
  }
  const offsetX = Math.round(((template.boxOffsetX || 0) / 100) * width * 0.25);
  const boxX = clamp(Math.round((width - boxW) / 2) + offsetX, 0, Math.max(0, width - boxW));
  const baseBoxY = Math.round((height - boxH) * 0.49);
  const offsetPx = Math.round(((template.boxOffsetY || 0) / 100) * height * 0.25);
  const boxY = clamp(baseBoxY + offsetPx, Math.round(height * 0.04), Math.round(height - boxH - height * 0.04));
  return { enabled: true, x: boxX, y: boxY, w: boxW, h: boxH, radius: 0 };
}

// Estimate character width ratio (Impact is condensed ~0.50, Arial Black ~0.62) to pick clean 1..3-line font size
// Always guarantees horizontal width stays strictly within 90% of video width!
function computeFittedFontSize(text, boxW, baseFontSize, isImpact = true, fontScale = 1) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const maxW = boxW * 0.90;
  const charRatio = isImpact ? 0.52 : 0.58;
  const safeScale = clamp(Number(fontScale) || 1, 0.45, 2.2);
  const targetSize = Math.max(14, Math.round(baseFontSize * safeScale));
  const estOneLineW = clean.length * targetSize * charRatio;
  const minOneLine = Math.max(14, Math.round(boxW * 0.024));
  const minMultiLine = Math.max(12, Math.round(boxW * 0.020));

  if (estOneLineW <= maxW) {
    return { fontSize: targetSize, lines: [clean], estLineW: estOneLineW };
  }
  if (estOneLineW <= maxW * 1.38 && safeScale <= 1.25) {
    const fitted = Math.max(minOneLine, Math.floor(targetSize * (maxW / estOneLineW)));
    return { fontSize: fitted, lines: [clean], estLineW: clean.length * fitted * charRatio };
  }

  // Split cleanly into 2 (or 3 if enlarged) balanced lines so it never exceeds maxW
  const words = clean.split(' ').filter(Boolean);
  const lineCount = safeScale > 1.35 && words.length >= 4 && estOneLineW > maxW * 2.0 ? 3 : 2;
  let lines = [];
  if (lineCount === 2) {
    let bestSplit = Math.ceil(words.length / 2);
    let bestDiff = Infinity;
    for (let i = 1; i < words.length; i++) {
      const l1 = words.slice(0, i).join(' ').length;
      const l2 = words.slice(i).join(' ').length;
      const diff = Math.abs(l1 - l2);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestSplit = i;
      }
    }
    lines = [words.slice(0, bestSplit).join(' '), words.slice(bestSplit).join(' ')].filter(Boolean);
  } else {
    const perLine = Math.ceil(words.length / lineCount);
    for (let i = 0; i < words.length; i += perLine) {
      lines.push(words.slice(i, i + perLine).join(' '));
    }
    lines = lines.filter(Boolean);
  }
  const longestLen = Math.max(...lines.map((l) => l.length), 1);
  const estLineW = longestLen * targetSize * charRatio;
  let fitted = targetSize;
  if (estLineW > maxW) {
    fitted = Math.max(minMultiLine, Math.floor(targetSize * (maxW / estLineW)));
  }
  return { fontSize: fitted, lines, estLineW: longestLen * fitted * charRatio };
}

/**
 * Builds a complete ASS subtitle document matching PromptCut's 4:3 viral layout and word-by-word karaoke timing.
 * Supports optional `timeOffsetSec` & `clipWindow` when rendering parallel FFmpeg chunks.
 */
export function buildAssSubtitles({
  textClips = [],
  width = 720,
  height = 1280,
  template = null,
  windowStart = 0,
  windowEnd = Infinity,
  partWindowStart = null,
  partWindowEnd = null,
  speedScale = 1
}) {
  const spd = clamp(Number(speedScale) || 1, 0.25, 4);
  const vp = computeTemplateViewport(width, height, template);
  const accentHex = template?.highlightColor || template?.accentColor || '#f02229';
  const accentAss = hexToAssBgr(accentHex);
  const whiteAss = '&H00FFFFFF';
  const yellowAss = '&H0000E6FF';
  const cyanAss = template?.highlightColor ? hexToAssBgr(template.highlightColor) : '&H00FFE500';
  const ccCyanAss = hexToAssBgr('#00c8ff');
  const ccGreenAss = hexToAssBgr('#4ade80');
  const ccRedAss = hexToAssBgr('#ff1e1e');
  const ccGoldAss = hexToAssBgr('#ffe45e');
  const ccLemonAss = hexToAssBgr('#f2ff00');
  const ccMintAss = hexToAssBgr('#2ee89a');
  const vtCyanAss = hexToAssBgr('#38e8ff');
  const vtBlueOutlineAss = hexToAssBgr('#0077ff');
  const vtCrimsonAss = hexToAssBgr('#ff2942');
  const vtCrimsonPillBgAss = hexToAssBgr('#d61e32', '20');
  const vtPinkAss = hexToAssBgr('#ff3d94');
  const vtMintPopAss = hexToAssBgr('#34f5a5');
  const vtGoldAss = hexToAssBgr('#ffd42e');
  const vtGoldGlowAss = hexToAssBgr('#cc7a00');
  const vtMagentaAss = hexToAssBgr('#f39eff');
  const vtMagentaGlowAss = hexToAssBgr('#c026d3');
  const vtIceAss = hexToAssBgr('#b8f5ff');
  const vtEmeraldAss = hexToAssBgr('#4ade80');
  const vtEmeraldDarkAss = hexToAssBgr('#064e3b');
  const vtLimeAquaAss = hexToAssBgr('#b9ff4a');
  const vtAquaGlowAss = hexToAssBgr('#0891b2');
  const blackAss = '&H00000000';
  const boxBackAss = '&H46000000';

  const baseSubFont = Math.round(vp.w * 0.062);
  const outlinePx = Math.max(4, Math.round(baseSubFont * 0.13));
  const heavyOutlinePx = Math.max(5, Math.round(baseSubFont * 0.17));
  const marginLR = Math.max(16, Math.round(vp.x + vp.w * 0.04));

  // Bottom margin: lowered ~70px (at 1920p) cleanly inside the bottom dark bar below the 16:9 / 4:3 video frame!
  const edgePad = Math.max(10, Math.round(vp.h * 0.032));
  const subDropPx = Math.round(70 * (height / 1920));
  const bottomMarginV = vp.enabled
    ? Math.max(24, Math.round(height - (vp.y + vp.h) - subDropPx))
    : Math.round(height * 0.09);
  const topMarginV = vp.enabled
    ? Math.max(10, Math.round(vp.y + edgePad))
    : Math.round(height * 0.12);

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: TikTokClassicWhite,Segoe UI Semibold,${Math.round(baseSubFont * 0.92)},${blackAss},${blackAss},${whiteAss},${whiteAss},0,0,0,0,100,100,0,0,3,14,0,2,${marginLR},${marginLR},${bottomMarginV},1
Style: ViralRed,Impact,${baseSubFont},${whiteAss},${accentAss},${blackAss},&H80000000,-1,0,0,0,100,100,0,0,1,${outlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: Karaoke,Impact,${baseSubFont},${whiteAss},${cyanAss},${blackAss},&H80000000,-1,0,0,0,100,100,0,0,1,${outlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: Yellow,Arial Black,${Math.round(baseSubFont * 0.88)},${yellowAss},${whiteAss},${blackAss},&H80000000,-1,0,0,0,100,100,0,0,1,${outlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: BoxSub,Segoe UI,${Math.round(baseSubFont * 0.80)},${whiteAss},${whiteAss},${boxBackAss},${boxBackAss},-1,0,0,0,100,100,0,0,3,10,0,2,${marginLR},${marginLR},${bottomMarginV},1
Style: BoldSub,Arial Black,${Math.round(baseSubFont * 0.90)},${whiteAss},${whiteAss},${blackAss},&H80000000,-1,0,0,0,100,100,0,0,1,${outlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: CcRedGlow,Impact,${baseSubFont},${ccRedAss},${ccRedAss},${whiteAss},&H601E1EFF,-1,-1,0,0,100,100,0,0,1,${heavyOutlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: CcWhiteStroke,Arial Black,${Math.round(baseSubFont * 0.90)},${whiteAss},${whiteAss},${blackAss},&H90000000,-1,0,0,0,100,100,0,0,1,${heavyOutlinePx},3,2,${marginLR},${marginLR},${bottomMarginV},1
Style: CcCyanHi,Impact,${baseSubFont},${whiteAss},${ccCyanAss},${blackAss},&H80000000,-1,0,0,0,100,100,0,0,1,${outlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: CcYellowHi,Arial Black,${Math.round(baseSubFont * 0.92)},${whiteAss},${yellowAss},${blackAss},&H80000000,-1,0,0,0,100,100,0,0,1,${heavyOutlinePx},3,2,${marginLR},${marginLR},${bottomMarginV},1
Style: CcGreenHi,Arial Black,${Math.round(baseSubFont * 0.92)},${whiteAss},${ccGreenAss},${blackAss},&H80000000,-1,0,0,0,100,100,0,0,1,${heavyOutlinePx},3,2,${marginLR},${marginLR},${bottomMarginV},1
Style: CcGoldBold,Arial Black,${Math.round(baseSubFont * 0.90)},${ccGoldAss},${ccGoldAss},${blackAss},&H96000000,-1,0,0,0,100,100,0,0,1,${outlinePx},4,2,${marginLR},${marginLR},${bottomMarginV},1
Style: CcSettingCap,Arial Black,${Math.round(baseSubFont * 0.94)},${ccGoldAss},${ccGoldAss},${blackAss},&HA0000000,-1,0,0,0,100,100,0,0,1,${Math.max(6, Math.round(baseSubFont * 0.21))},3,2,${marginLR},${marginLR},${bottomMarginV},1
Style: CcSettingUpper,Arial Black,${Math.round(baseSubFont * 0.94)},${ccGoldAss},${ccGoldAss},${blackAss},&HA0000000,-1,0,0,0,100,100,0,0,1,${Math.max(6, Math.round(baseSubFont * 0.21))},3,2,${marginLR},${marginLR},${bottomMarginV},1
Style: CcLemonStroke,Arial Black,${Math.round(baseSubFont * 0.90)},${ccLemonAss},${ccLemonAss},${blackAss},&H90000000,-1,0,0,0,100,100,0,0,1,${heavyOutlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: CcYellowItalic,Arial Black,${Math.round(baseSubFont * 0.94)},${yellowAss},${yellowAss},${blackAss},&H90000000,-1,-1,0,0,100,100,0,0,1,${heavyOutlinePx},3,2,${marginLR},${marginLR},${bottomMarginV},1
Style: CcMintItalic,Arial Black,${Math.round(baseSubFont * 0.92)},${ccMintAss},${ccMintAss},${blackAss},&H96000000,-1,-1,0,0,100,100,0,0,1,${heavyOutlinePx},3,2,${marginLR},${marginLR},${bottomMarginV},1
Style: VtElectricCyan,Arial Black,${Math.round(baseSubFont * 0.94)},${vtCyanAss},${whiteAss},${vtBlueOutlineAss},&H80003388,-1,0,0,0,100,100,0,0,1,${outlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: VtCrimsonPill,Arial Black,${Math.round(baseSubFont * 0.88)},${whiteAss},${whiteAss},${vtCrimsonPillBgAss},${vtCrimsonPillBgAss},-1,0,0,0,100,100,0,0,3,10,0,2,${marginLR},${marginLR},${bottomMarginV},1
Style: VtHotPinkMint,Arial Black,${Math.round(baseSubFont * 0.94)},${vtPinkAss},${vtMintPopAss},&H00260418,&H80440028,-1,0,0,0,100,100,0,0,1,${outlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: VtGoldLuxury,Arial Black,${Math.round(baseSubFont * 0.94)},${vtGoldAss},${whiteAss},${vtGoldGlowAss},&H90001224,-1,0,0,0,100,100,0,0,1,${outlinePx},3,2,${marginLR},${marginLR},${bottomMarginV},1
Style: VtMagentaVelvet,Arial Black,${Math.round(baseSubFont * 0.94)},${vtMagentaAss},${whiteAss},${vtMagentaGlowAss},&H80300040,-1,0,0,0,100,100,0,0,1,${outlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: VtIceCrimson,Impact,${baseSubFont},${vtIceAss},${vtCrimsonAss},${blackAss},&H80000000,-1,0,0,0,100,100,0,0,1,${outlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: VtEmeraldNature,Arial Black,${Math.round(baseSubFont * 0.94)},${vtEmeraldAss},${whiteAss},${vtEmeraldDarkAss},&H80042210,-1,0,0,0,100,100,0,0,1,${heavyOutlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: VtLimeAqua,Arial Black,${Math.round(baseSubFont * 0.95)},${vtLimeAquaAss},${vtCyanAss},${vtAquaGlowAss},&H80041F1A,-1,-1,0,0,100,100,0,0,1,${outlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events = [];
  const { rules: subKeywordRules } = getEffectiveSubtitleKeywords(template);
  const sorted = [...textClips].sort((a, b) => a.start - b.start);

  for (const tc of sorted) {
    const rawStart = Number(tc.start) || 0;
    const rawEnd = rawStart + Math.max(0.06, Number(tc.duration) || 1);
    if (rawEnd <= windowStart || rawStart >= windowEnd) continue;
    // Prevent 0.05-0.12s ghost word flashes leaking from an adjacent Part at outer Part boundaries
    if (tc.isSubtitle) {
      const mid = (rawStart + rawEnd) / 2;
      if (partWindowStart !== null && mid < partWindowStart && (rawEnd - partWindowStart) < 0.13) continue;
      if (partWindowEnd !== null && mid > partWindowEnd && (partWindowEnd - rawStart) < 0.13) continue;
    }

    const style = tc.style || 'viral_red';
    const isVtStyle = style.startsWith('vt_');
    const isViralRed = style === 'viral_red';
    const isKaraoke = style === 'capcut_karaoke';
    const isBox = style === 'capcut_box' || style === 'subtitle';
    const isYellow = style === 'capcut_yellow';
    const isWordHighlight =
      isViralRed ||
      style === 'cc_cyan_hi' ||
      style === 'cc_yellow_hi' ||
      style === 'cc_yellow_italic' ||
      style === 'cc_green_hi' ||
      style === 'vt_hot_pink_mint' ||
      style === 'vt_ice_crimson' ||
      style === 'vt_electric_cyan';
    const wordHiAss =
      style === 'cc_cyan_hi'
        ? ccCyanAss
        : style === 'cc_yellow_hi'
          ? yellowAss
          : style === 'cc_green_hi'
            ? ccGreenAss
            : style === 'vt_hot_pink_mint'
              ? vtMintPopAss
              : style === 'vt_ice_crimson'
                ? vtCrimsonAss
                : style === 'vt_electric_cyan'
                  ? whiteAss
                  : accentAss;
    const wordBaseAss =
      style === 'vt_hot_pink_mint'
        ? vtPinkAss
        : style === 'vt_ice_crimson'
          ? vtIceAss
          : style === 'vt_electric_cyan'
            ? vtCyanAss
            : whiteAss;

    const styleNameMap = {
      tiktok_classic_white: 'TikTokClassicWhite',
      viral_red: 'ViralRed',
      capcut_karaoke: 'Karaoke',
      capcut_box: 'BoxSub',
      subtitle: 'BoxSub',
      capcut_yellow: 'Yellow',
      cc_red_glow: 'CcRedGlow',
      cc_white_stroke: 'CcWhiteStroke',
      cc_cyan_hi: 'CcCyanHi',
      cc_yellow_hi: 'CcYellowHi',
      cc_green_hi: 'CcGreenHi',
      cc_gold_bold: 'CcGoldBold',
      cc_setting_cap: 'CcSettingCap',
      cc_setting_upper: 'CcSettingUpper',
      cc_lemon_stroke: 'CcLemonStroke',
      cc_yellow_italic: 'CcYellowItalic',
      cc_mint_italic: 'CcMintItalic',
      vt_electric_cyan: 'VtElectricCyan',
      vt_crimson_pill: 'VtCrimsonPill',
      vt_hot_pink_mint: 'VtHotPinkMint',
      vt_gold_luxury: 'VtGoldLuxury',
      vt_magenta_velvet: 'VtMagentaVelvet',
      vt_ice_crimson: 'VtIceCrimson',
      vt_emerald_nature: 'VtEmeraldNature',
      vt_lime_aqua: 'VtLimeAqua'
    };
    const styleName = styleNameMap[style] || 'BoldSub';
    const isCcStyle = style.startsWith('cc_') || isVtStyle;
    const wantsUpper =
      isViralRed ||
      style === 'cc_red_glow' ||
      style === 'cc_cyan_hi' ||
      style === 'cc_yellow_hi' ||
      style === 'cc_yellow_italic' ||
      style === 'cc_green_hi' ||
      style === 'cc_mint_italic' ||
      isVtStyle;

    const pos = tc.position || 'bottom';
    const hasFreePos = tc.posX !== null && tc.posX !== undefined && tc.posY !== null && tc.posY !== undefined &&
      Number.isFinite(Number(tc.posX)) && Number.isFinite(Number(tc.posY));
    const align = hasFreePos ? 5 : (pos === 'top' ? 8 : pos === 'center' ? 5 : 2);
    const mV = pos === 'top' ? topMarginV : pos === 'center' ? 0 : bottomMarginV;

    // Free positioning across FULL 9:16 video height (can extend above/below 4:3 box!),
    // while keeping horizontal width cleanly clamped inside video width!
    const clipTag = '';
    const baseSubText = tc.isSubtitle ? stripPunctuationClean(tc.text) : String(tc.text || '');
    let displayText;
    if (style === 'cc_setting_cap') {
      const cleaned = stripPunctuationClean(tc.text);
      displayText = cleaned ? (cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase()) : '';
    } else if (style === 'cc_setting_upper') {
      displayText = stripPunctuationClean(tc.text).toUpperCase();
    } else {
      displayText = wantsUpper ? baseSubText.toUpperCase() : baseSubText;
    }
    if (!displayText.trim()) continue;
    const rawWordsCount = displayText.trim().split(/\s+/).filter(Boolean).length;
    const isSingleWordSub = Boolean(tc.isSubtitle && rawWordsCount === 1);
    const isImpactLike = isViralRed || isKaraoke || style === 'cc_red_glow' || style === 'cc_cyan_hi' || style === 'vt_ice_crimson';
    const userFontScale = clamp(Number(tc.fontScale) || 1, 0.45, 2.2);
    const effScale = userFontScale * (isSingleWordSub ? 1.24 : 1);
    const { fontSize, lines, estLineW } = computeFittedFontSize(displayText, width, baseSubFont, isImpactLike, effScale);
    const safeMarginX = Math.max(14, Math.round(width * 0.04));
    const halfLineW = Math.min(width * 0.45, (estLineW || width * 0.4) / 2);
    const minPosX = Math.min(width / 2, safeMarginX + halfLineW);
    const maxPosX = Math.max(width / 2, width - safeMarginX - halfLineW);
    const halfBlockH = Math.round((lines.length * fontSize * 1.18) / 2 + 10);
    const minPosY = Math.min(height / 2, halfBlockH + Math.round(height * 0.015));
    const maxPosY = Math.max(height / 2, height - halfBlockH - Math.round(height * 0.015));
    const freePosTag = hasFreePos
      ? `\\pos(${Math.round(clamp(width * Number(tc.posX), minPosX, maxPosX))},${Math.round(clamp(height * Number(tc.posY), minPosY, maxPosY))})`
      : '';
    const fsTag = `\\fs${fontSize}`;
    const anTag = hasFreePos ? `\\an5${freePosTag}` : (align !== 2 ? `\\an${align}` : '');
    const blurTag = style === 'cc_red_glow' ? '\\blur2' : (isVtStyle && style !== 'vt_crimson_pill' ? '\\blur1.8' : '');
    const popTag = isSingleWordSub ? '\\fscx118\\fscy118\\t(0,90,\\fscx100\\fscy100)' : '';
    const extraTag = `${blurTag}${popTag}`;
    const colorOverride = (!isWordHighlight && !isKaraoke && !isCcStyle && style !== 'tiktok_classic_white' && tc.color && tc.color.toLowerCase() !== '#ffffff' && !isYellow)
      ? `\\c${hexToAssBgr(tc.color)}`
      : '';

    const flatWords = lines.flatMap((l) => l.split(/\s+/).filter(Boolean));
    const lineBreakAfterIdx = lines.length > 1 ? lines[0].split(/\s+/).filter(Boolean).length - 1 : -1;

    if ((isWordHighlight || isKaraoke) && flatWords.length > 1) {
      // Build exact per-word slices using faster-whisper word_timestamps when available!
      const hasWordTimes = Array.isArray(tc.words) && tc.words.length === flatWords.length;
      const wordSlices = flatWords.map((word, idx) => {
        if (hasWordTimes) {
          const ws = clamp(Number(tc.words[idx].start) || rawStart, rawStart, rawEnd - 0.04);
          const nextStart = idx < flatWords.length - 1
            ? clamp(Number(tc.words[idx + 1].start) || rawEnd, ws + 0.04, rawEnd)
            : rawEnd;
          return { start: idx === 0 ? rawStart : ws, end: idx === flatWords.length - 1 ? rawEnd : nextStart };
        }
        const seg = (rawEnd - rawStart) / flatWords.length;
        return { start: rawStart + idx * seg, end: rawStart + (idx + 1) * seg };
      });

      // Emit one crisp Dialogue event per active word (true CapCut/Viral active-word pop, scaled by exportSpeed!)
      for (let activeIdx = 0; activeIdx < flatWords.length; activeIdx++) {
        const s0 = (Math.max(windowStart, wordSlices[activeIdx].start) - windowStart) / spd;
        const s1 = (Math.min(windowEnd, wordSlices[activeIdx].end) - windowStart) / spd;
        if (s1 - s0 < 0.02) continue;

        const parts = [];
        const lineTextAll = flatWords.join(' ');
        const wordKwHits = subKeywordRules.length > 0 ? (() => {
          // Mark each flatWord index if it falls inside a matched keyword phrase!
          const hits = new Array(flatWords.length).fill(null);
          const lowLine = lineTextAll.toLowerCase();
          const spans = [];
          let off = 0;
          for (let wi = 0; wi < flatWords.length; wi++) {
            spans.push([off, off + flatWords[wi].length]);
            off += flatWords[wi].length + 1;
          }
          const isW = (ch) => Boolean(ch && /[\p{L}\p{N}]/u.test(ch));
          let p = 0;
          while (p < lowLine.length) {
            let mRule = null;
            for (const r of subKeywordRules) {
              if (!lowLine.startsWith(r.lower, p)) continue;
              const ep = p + r.lower.length;
              const lOk = !isW(r.text[0]) || p === 0 || !isW(lowLine[p - 1]);
              const rOk = !isW(r.text[r.text.length - 1]) || ep >= lowLine.length || !isW(lowLine[ep]);
              if (lOk && rOk) { mRule = r; break; }
            }
            if (mRule) {
              const ep = p + mRule.lower.length;
              for (let wi = 0; wi < spans.length; wi++) {
                if (spans[wi][1] > p && spans[wi][0] < ep) hits[wi] = mRule;
              }
              p = ep;
            } else {
              p += 1;
            }
          }
          return hits;
        })() : null;

        for (let wi = 0; wi < flatWords.length; wi++) {
          const escaped = escapeAssText(flatWords[wi]);
          const sep = wi === lineBreakAfterIdx ? '\\N' : (wi < flatWords.length - 1 ? ' ' : '');
          const kwHit = tc.isSubtitle && wordKwHits ? wordKwHits[wi] : null;
          if (kwHit) {
            const kwCol = hexToAssBgr(kwHit.color);
            const kwPct = Math.round(clamp(Number(kwHit.scale) || 1.22, 0.7, 2.0) * (wi === activeIdx ? 105 : 100));
            parts.push(`{\\c${kwCol}\\fscx${kwPct}\\fscy${kwPct}\\b1}${escaped}${sep}`);
          } else if (isWordHighlight) {
            const cTag = wi === activeIdx ? `{\\c${wordHiAss}\\fscx106\\fscy106}` : `{\\c${wordBaseAss}\\fscx100\\fscy100}`;
            parts.push(`${cTag}${escaped}${sep}`);
          } else {
            // Karaoke: active word cyan + slightly popped, spoken words yellow, upcoming words white
            const cTag = wi === activeIdx
              ? `{\\c${cyanAss}\\fscx108\\fscy108}`
              : wi < activeIdx
                ? `{\\c${yellowAss}\\fscx100\\fscy100}`
                : `{\\c${whiteAss}\\fscx100\\fscy100}`;
            parts.push(`${cTag}${escaped}${sep}`);
          }
        }
        const prefix = `{${anTag}${fsTag}${extraTag}${clipTag}}`;
        events.push(
          `Dialogue: 0,${formatAssTime(s0)},${formatAssTime(s1)},${styleName},,0,0,${mV},,${prefix}${parts.join('')}`
        );
      }
    } else {
      const s0 = (Math.max(windowStart, rawStart) - windowStart) / spd;
      const s1 = (Math.min(windowEnd, rawEnd) - windowStart) / spd;
      if (s1 - s0 < 0.02) continue;

      const activeColor = isWordHighlight && !isVtStyle ? `\\c${wordHiAss}` : colorOverride;
      const resetBaseTag = `${activeColor || `\\c${style === 'tiktok_classic_white' ? blackAss : whiteAss}`}\\fscx100\\fscy100`;
      const joined = (tc.isSubtitle && subKeywordRules.length > 0)
        ? lines.map((ln) => formatLineWithAssKeywordHighlights(ln, subKeywordRules, resetBaseTag)).join('\\N')
        : lines.map(escapeAssText).join('\\N');
      const prefix = `{${anTag}${fsTag}${extraTag}${activeColor}${clipTag}}`;
      events.push(
        `Dialogue: 0,${formatAssTime(s0)},${formatAssTime(s1)},${styleName},,0,0,${mV},,${prefix}${joined}`
      );
    }
  }

  return header + events.join('\n') + '\n';
}
