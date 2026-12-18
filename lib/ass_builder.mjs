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

export function computeTemplateViewport(width, height, template) {
  if (!template?.enabled) {
    return { enabled: false, x: 0, y: 0, w: width, h: height };
  }
  const ratio = 4 / 3;
  let boxW = width;
  let boxH = Math.round(boxW / ratio);
  if (boxH > height * 0.62) {
    boxH = Math.round(height * 0.62);
    boxW = Math.round(boxH * ratio);
  }
  const boxX = Math.round((width - boxW) / 2);
  const baseBoxY = Math.round((height - boxH) * 0.49);
  const offsetPx = Math.round(((template.boxOffsetY || 0) / 100) * height * 0.25);
  const boxY = clamp(baseBoxY + offsetPx, Math.round(height * 0.14), Math.round(height - boxH - height * 0.12));
  return { enabled: true, x: boxX, y: boxY, w: boxW, h: boxH };
}

// Estimate character width ratio (Impact is condensed ~0.50, Arial Black ~0.62) to pick clean 1-line or max-2-line font size
function computeFittedFontSize(text, boxW, baseFontSize, isImpact = true) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const maxW = boxW * 0.90;
  const charRatio = isImpact ? 0.52 : 0.58;
  const estOneLineW = clean.length * baseFontSize * charRatio;
  const minOneLine = Math.max(20, Math.round(boxW * 0.037));
  const minTwoLine = Math.max(16, Math.round(boxW * 0.030));

  if (estOneLineW <= maxW) {
    return { fontSize: baseFontSize, lines: [clean] };
  }
  if (estOneLineW <= maxW * 1.48) {
    const fitted = Math.max(minOneLine, Math.floor(baseFontSize * (maxW / estOneLineW)));
    return { fontSize: fitted, lines: [clean] };
  }

  // Split cleanly into 2 balanced lines (NEVER 3 lines!)
  const words = clean.split(' ').filter(Boolean);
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
  const line1 = words.slice(0, bestSplit).join(' ');
  const line2 = words.slice(bestSplit).join(' ');
  const longestLen = Math.max(line1.length, line2.length);
  const estLineW = longestLen * baseFontSize * charRatio;
  let fitted = baseFontSize;
  if (estLineW > maxW) {
    fitted = Math.max(minTwoLine, Math.floor(baseFontSize * (maxW / estLineW)));
  }
  return { fontSize: fitted, lines: [line1, line2].filter(Boolean) };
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
  const blackAss = '&H00000000';
  const boxBackAss = '&H46000000';

  const baseSubFont = Math.round(vp.w * 0.062);
  const outlinePx = Math.max(4, Math.round(baseSubFont * 0.13));
  const heavyOutlinePx = Math.max(5, Math.round(baseSubFont * 0.17));
  const marginLR = Math.max(16, Math.round(vp.x + vp.w * 0.04));

  // Bottom margin: strictly INSIDE the bottom edge of the 4:3 video frame!
  const edgePad = Math.max(10, Math.round(vp.h * 0.032));
  const bottomMarginV = vp.enabled
    ? Math.max(10, Math.round(height - (vp.y + vp.h) + edgePad))
    : Math.round(height * 0.11);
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
Style: CcLemonStroke,Arial Black,${Math.round(baseSubFont * 0.90)},${ccLemonAss},${ccLemonAss},${blackAss},&H90000000,-1,0,0,0,100,100,0,0,1,${heavyOutlinePx},2,2,${marginLR},${marginLR},${bottomMarginV},1
Style: CcMintItalic,Arial Black,${Math.round(baseSubFont * 0.92)},${ccMintAss},${ccMintAss},${blackAss},&H96000000,-1,-1,0,0,100,100,0,0,1,${heavyOutlinePx},3,2,${marginLR},${marginLR},${bottomMarginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events = [];
  const sorted = [...textClips].sort((a, b) => a.start - b.start);

  for (const tc of sorted) {
    const rawStart = Number(tc.start) || 0;
    const rawEnd = rawStart + Math.max(0.2, Number(tc.duration) || 1);
    if (rawEnd <= windowStart || rawStart >= windowEnd) continue;

    const style = tc.style || 'viral_red';
    const isViralRed = style === 'viral_red';
    const isKaraoke = style === 'capcut_karaoke';
    const isBox = style === 'capcut_box' || style === 'subtitle';
    const isYellow = style === 'capcut_yellow';
    const isWordHighlight = isViralRed || style === 'cc_cyan_hi' || style === 'cc_yellow_hi' || style === 'cc_green_hi';
    const wordHiAss =
      style === 'cc_cyan_hi'
        ? ccCyanAss
        : style === 'cc_yellow_hi'
          ? yellowAss
          : style === 'cc_green_hi'
            ? ccGreenAss
            : accentAss;

    const styleNameMap = {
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
      cc_lemon_stroke: 'CcLemonStroke',
      cc_mint_italic: 'CcMintItalic'
    };
    const styleName = styleNameMap[style] || 'BoldSub';
    const isCcStyle = style.startsWith('cc_');
    const wantsUpper =
      isViralRed ||
      style === 'cc_red_glow' ||
      style === 'cc_cyan_hi' ||
      style === 'cc_yellow_hi' ||
      style === 'cc_green_hi' ||
      style === 'cc_mint_italic';

    const pos = tc.position || 'bottom';
    const hasFreePos = tc.posX !== null && tc.posX !== undefined && tc.posY !== null && tc.posY !== undefined &&
      Number.isFinite(Number(tc.posX)) && Number.isFinite(Number(tc.posY));
    const align = hasFreePos ? 5 : (pos === 'top' ? 8 : pos === 'center' ? 5 : 2);
    const mV = pos === 'top' ? topMarginV : pos === 'center' ? 0 : bottomMarginV;
    const freePosTag = hasFreePos
      ? `\\pos(${Math.round(clamp(vp.x + vp.w * Number(tc.posX), vp.x, vp.x + vp.w))},${Math.round(clamp(vp.y + vp.h * Number(tc.posY), vp.y, vp.y + vp.h))})`
      : '';

    // Strict clip inside 4:3 box so ASS can NEVER bleed below the 4:3 frame
    const clipTag = vp.enabled ? `\\clip(${vp.x},${vp.y},${vp.x + vp.w},${vp.y + vp.h})` : '';
    const displayText = wantsUpper ? String(tc.text || '').toUpperCase() : String(tc.text || '');
    const isImpactLike = isViralRed || isKaraoke || style === 'cc_red_glow' || style === 'cc_cyan_hi';
    const { fontSize, lines } = computeFittedFontSize(displayText, vp.w, baseSubFont, isImpactLike);
    const fsTag = `\\fs${fontSize}`;
    const anTag = hasFreePos ? `\\an5${freePosTag}` : (align !== 2 ? `\\an${align}` : '');
    const extraTag = style === 'cc_red_glow' ? '\\blur2' : '';
    const colorOverride = (!isWordHighlight && !isKaraoke && !isCcStyle && tc.color && tc.color.toLowerCase() !== '#ffffff' && !isYellow)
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
        for (let wi = 0; wi < flatWords.length; wi++) {
          const escaped = escapeAssText(flatWords[wi]);
          const sep = wi === lineBreakAfterIdx ? '\\N' : (wi < flatWords.length - 1 ? ' ' : '');
          if (isWordHighlight) {
            const cTag = wi === activeIdx ? `{\\c${wordHiAss}}` : `{\\c${whiteAss}}`;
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

      const joined = lines.map(escapeAssText).join('\\N');
      const activeColor = isWordHighlight ? `\\c${wordHiAss}` : colorOverride;
      const prefix = `{${anTag}${fsTag}${extraTag}${activeColor}${clipTag}}`;
      events.push(
        `Dialogue: 0,${formatAssTime(s0)},${formatAssTime(s1)},${styleName},,0,0,${mV},,${prefix}${joined}`
      );
    }
  }

  return header + events.join('\n') + '\n';
}
