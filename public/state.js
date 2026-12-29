// Central Project State, Undo/Redo History, and Preset Catalogs

export const ASPECT_RATIOS = {
  '9:16': { width: 720, height: 1280, hdWidth: 1080, hdHeight: 1920, label: '9:16 TikTok' },
  '16:9': { width: 1280, height: 720, hdWidth: 1920, hdHeight: 1080, label: '16:9 YouTube' },
  '4:3': { width: 960, height: 720, hdWidth: 1440, hdHeight: 1080, label: '4:3 Classic' },
  '1:1': { width: 1080, height: 1080, hdWidth: 1080, hdHeight: 1080, label: '1:1 Vuông' },
  '4:5': { width: 864, height: 1080, hdWidth: 1080, hdHeight: 1350, label: '4:5 Instagram' }
};

export const MOTION_EFFECTS = [
  { id: 'none', name: 'Không có', icon: '○', desc: 'Giữ nguyên khung' },
  { id: 'zoom_in', name: 'Zoom In', icon: '🔍', desc: 'Phóng to mượt dần' },
  { id: 'zoom_out', name: 'Zoom Out', icon: '🔎', desc: 'Thu nhỏ mượt dần' },
  { id: 'zoom_punch', name: 'Zoom Punch', icon: '💥', desc: 'Giật zoom đầu clip' },
  { id: 'ken_burns', name: 'Ken Burns', icon: '🎥', desc: 'Zoom + lia chéo' },
  { id: 'shake_light', name: 'Shake Nhẹ', icon: '〰️', desc: 'Rung camera nhẹ' },
  { id: 'shake_heavy', name: 'Shake Mạnh', icon: '⚡', desc: 'Rung mạnh giật beat' },
  { id: 'handheld', name: 'Handheld', icon: '📹', desc: 'Cầm tay tự nhiên' },
  { id: 'pulse_beat', name: 'Pulse Beat', icon: '🎵', desc: 'Nhún theo nhịp 120BPM' }
];

export const COLOR_FILTERS = [
  { id: 'none', name: 'Gốc', icon: '🎨', desc: 'Không lọc màu', css: '' },
  { id: 'cinematic', name: 'Cinematic', icon: '🎬', desc: 'Tương phản điện ảnh', css: 'contrast(1.18) saturate(0.88) sepia(0.12)' },
  { id: 'vibrant', name: 'Vibrant', icon: '🌈', desc: 'Rực rỡ nổi bật', css: 'saturate(1.45) contrast(1.08)' },
  { id: 'vintage', name: 'Vintage', icon: '🎞️', desc: 'Phim cổ ấm áp', css: 'sepia(0.35) contrast(1.05) brightness(0.96)' },
  { id: 'bw', name: 'Trắng Đen', icon: '⬛', desc: 'Mono nghệ thuật', css: 'grayscale(1) contrast(1.25)' },
  { id: 'warm', name: 'Warm Sunset', icon: '🌅', desc: 'Ánh vàng ấm', css: 'sepia(0.22) saturate(1.25) brightness(1.04)' },
  { id: 'cool', name: 'Cool Teal', icon: '❄️', desc: 'Tông lạnh hiện đại', css: 'hue-rotate(15deg) saturate(1.12) contrast(1.08)' },
  { id: 'cyberpunk', name: 'Cyberpunk', icon: '💜', desc: 'Neon tương phản cao', css: 'contrast(1.28) saturate(1.6) hue-rotate(-14deg)' }
];

export const TRANSITIONS = [
  { id: 'none', name: 'Cắt thẳng', icon: '✂️', desc: 'Không chuyển cảnh (có khử tách 0.03s)', group: 'none', defaultDur: 0, sfx: '' },
  { id: 'random', name: 'Ngẫu nhiên (3 kiểu sạch)', icon: '🎲', desc: 'Tự chọn ngẫu nhiên: whip_pan / zoom_punch / flash_white', group: 'A', defaultDur: 0.20, minDur: 0.12, maxDur: 0.35, sfx: 'whoosh_fast' },
  // Nhóm A — Chuyển cảnh Chồng khung (Overlap: xfade + acrossfade đúng d giây!)
  { id: 'whip_pan', name: 'Whip Pan (Mặc định)', icon: '💨', desc: 'Nhóm A • Lia cực nhanh (left/right/up/down) + whoosh_fast', group: 'A', defaultDur: 0.20, minDur: 0.12, maxDur: 0.35, sfx: 'whoosh_fast' },
  { id: 'zoom_punch', name: 'Zoom Punch', icon: '💥', desc: 'Nhóm A • Phóng 1.0→1.12 cắt thu 1.08→1.0 + bass_pop', group: 'A', defaultDur: 0.18, minDur: 0.12, maxDur: 0.35, sfx: 'bass_pop' },
  { id: 'flash_white', name: 'Flash Trắng', icon: '⚡', desc: 'Nhóm A • Lóe sáng trắng cực gắt (fadewhite) + camera_flash', group: 'A', defaultDur: 0.14, minDur: 0.12, maxDur: 0.35, sfx: 'camera_flash' },
  // Nhóm B — Chuyển cảnh Phủ lớp (Overlay: cắt thẳng + khử tách 0.03s + screen overlay căn giữa điểm cắt!)
  { id: 'tv_static', name: 'TV Static (CRT)', icon: '📺', desc: 'Nhóm B • Nhiễu CRT đen trắng + rung ±4px + tv_static', group: 'B', defaultDur: 0.18, minDur: 0.12, maxDur: 0.35, sfx: 'tv_static', overlay: 'tv_static.mp4', blend: 'lighten' },
  { id: 'glitch_rgb', name: 'Glitch RGB', icon: '🌈', desc: 'Nhóm B • Tách kênh RGB + xé ngang (screen) + digital_glitch', group: 'B', defaultDur: 0.20, minDur: 0.12, maxDur: 0.35, sfx: 'digital_glitch', overlay: 'glitch_rgb.mp4', blend: 'screen' },
  { id: 'film_burn', name: 'Film Burn (Cháy phim)', icon: '🔥', desc: 'Nhóm B • Tia sáng cam vàng (screen) + film_whoosh', group: 'B', defaultDur: 0.28, minDur: 0.12, maxDur: 0.35, sfx: 'film_whoosh', overlay: 'film_burn.mp4', blend: 'screen' },
  // Legacy transitions (vẫn giữ tương thích project cũ)
  { id: 'dissolve', name: 'Dissolve', icon: '✨', desc: 'Hòa tan mượt', group: 'A', defaultDur: 0.25, sfx: '' },
  { id: 'zoom_in', name: 'Zoom In', icon: '🚀', desc: 'Phóng vào clip sau', group: 'A', defaultDur: 0.22, sfx: 'bass_pop' },
  { id: 'zoom_out', name: 'Zoom Out', icon: '🌀', desc: 'Thu ra clip sau', group: 'A', defaultDur: 0.22, sfx: '' },
  { id: 'slide_left', name: 'Trượt Trái', icon: '⬅️', desc: 'Đẩy ngang sang trái', group: 'A', defaultDur: 0.20, sfx: 'whoosh_fast' },
  { id: 'slide_right', name: 'Trượt Phải', icon: '➡️', desc: 'Đẩy ngang sang phải', group: 'A', defaultDur: 0.20, sfx: 'whoosh_fast' },
  { id: 'wipe_left', name: 'Wipe Ngang', icon: '🪟', desc: 'Quét rèm ngang', group: 'A', defaultDur: 0.22, sfx: 'whoosh_fast' },
  { id: 'fade', name: 'Fade Đen', icon: '🌑', desc: 'Mờ dần qua đen', group: 'A', defaultDur: 0.28, sfx: '' },
  { id: 'glitch', name: 'Glitch (Cũ)', icon: '📟', desc: 'Nhiễu kỹ thuật số', group: 'B', defaultDur: 0.20, sfx: 'digital_glitch', overlay: 'glitch_rgb.mp4', blend: 'screen' }
];

export const CLEAN_RANDOM_TRANSITIONS = ['whip_pan', 'zoom_punch', 'flash_white'];
export const TRANSITION_META_MAP = new Map(TRANSITIONS.map((t) => [t.id, t]));
const VALID_WHIP_DIRS = new Set(['left', 'right', 'up', 'down']);

export function getTransitionSpec(trans, seedIndex = 0) {
  const normObj = typeof trans === 'string' ? { type: trans } : (trans && typeof trans === 'object' ? trans : {});
  let type = String(normObj.type || normObj.name || normObj.effect || 'none').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (type === 'random' || type === 'auto') {
    type = CLEAN_RANDOM_TRANSITIONS[Math.abs(Number(seedIndex) || 0) % CLEAN_RANDOM_TRANSITIONS.length];
  }
  const meta = TRANSITION_META_MAP.get(type);
  if (!meta || meta.id === 'none') {
    return { type: 'none', group: 'none', duration: 0, sfx: '', overlay: '', blend: 'screen', direction: 'left', sfxVolume: 0.25 };
  }
  const rawDur = Number(normObj.duration ?? normObj.dur);
  const duration = Number.isFinite(rawDur) && rawDur > 0.04
    ? clamp(rawDur, 0.12, 0.35)
    : (meta.defaultDur || 0.20);
  const rawSfx = normObj.sfx !== undefined ? String(normObj.sfx ?? '').trim() : (meta.sfx || '');
  const sfx = (!rawSfx || rawSfx.toLowerCase() === 'none') ? '' : rawSfx.replace(/\.wav$/i, '');
  const rawDir = String(normObj.direction ?? normObj.dir ?? 'left').trim().toLowerCase();
  const direction = VALID_WHIP_DIRS.has(rawDir) ? rawDir : 'left';
  const rawVol = normObj.sfxVolume ?? normObj.sfx_volume;
  const sfxVolume = rawVol !== undefined && Number.isFinite(Number(rawVol))
    ? clamp(Number(rawVol), 0, 1)
    : 0.25;
  return {
    type: meta.id,
    group: meta.group || 'A',
    duration,
    sfx,
    overlay: meta.overlay || '',
    blend: meta.blend || 'screen',
    direction,
    sfxVolume
  };
}

export const TEXT_STYLES = [
  { id: 'cc_setting_cap', name: 'Form A • Setting (Hoa chữ đầu • Bỏ dấu)', icon: '🟡', desc: 'Vàng kem đậm viền đen, hoa chữ đầu, bỏ hết dấu câu' },
  { id: 'cc_setting_upper', name: 'Form B • SETTING (In hoa hết • Bỏ dấu)', icon: '🟨', desc: 'Vàng kem đậm viền đen, IN HOA HẾT, bỏ hết dấu câu' },
  { id: 'viral_red', name: 'Viral Trắng Đỏ', icon: '🔥', desc: 'Trắng + Đỏ viền đen' },
  { id: 'capcut_bold', name: 'CapCut Bold', icon: 'Aa', desc: 'Chữ trắng viền đen' },
  { id: 'capcut_yellow', name: 'TikTok Vàng', icon: '🌟', desc: 'Vàng đậm viền đen' },
  { id: 'capcut_karaoke', name: 'Karaoke Highlight', icon: '🎤', desc: 'Chạy nổi từng từ' },
  { id: 'capcut_box', name: 'Hộp Nền Đen', icon: '💬', desc: 'Sub nền hộp gọn đẹp' },
  { id: 'neon', name: 'Neon Glow', icon: '✨', desc: 'Phát sáng cyan' },
  { id: 'minimal', name: 'Minimal', icon: '▫️', desc: 'Thanh mảnh tinh tế' },
  { id: 'vt_electric_cyan', name: 'Thế Giới Neon', icon: '⚡', desc: 'Gradient xanh dương điện phát sáng' },
  { id: 'vt_crimson_pill', name: 'Đích Thực Pill', icon: '🔴', desc: 'Đỏ rực + khung pill phát sáng' },
  { id: 'vt_hot_pink_mint', name: 'Hồng Ngọc Neon', icon: '💖', desc: 'Hồng Neon + nổi xanh bạc hà' },
  { id: 'vt_gold_luxury', name: 'Vàng Kim Sang', icon: '👑', desc: 'Ánh vàng kim loại phát sáng' },
  { id: 'vt_magenta_velvet', name: 'Tím Hồng Glow', icon: '💜', desc: 'Bạc ánh tím hồng phát sáng mượt' },
  { id: 'vt_ice_crimson', name: 'Băng Xanh Đỏ', icon: '🧊', desc: 'Băng trắng xanh + nhấn đỏ rực' },
  { id: 'vt_emerald_nature', name: 'Xanh Lục Chrome', icon: '🌿', desc: 'Xanh lá ánh kim nổi khối' },
  { id: 'vt_lime_aqua', name: 'Chanh Aqua Nghiêng', icon: '🚀', desc: 'Nghiêng gradient chanh → xanh ngọc' }
];

export const SUBTITLE_PRESETS = [
  { id: 'cc_setting_cap', name: 'Form A • Setting (Hoa đầu)', icon: '🟡', desc: 'Vàng đậm viền đen • Hoa chữ đầu • Chỉ chữ (bỏ , . @...)', color: '#ffe45e' },
  { id: 'cc_setting_upper', name: 'Form B • SETTING (Hoa hết)', icon: '🟨', desc: 'Vàng đậm viền đen • IN HOA HẾT • Chỉ chữ (bỏ , . @...)', color: '#ffe45e' },
  { id: 'viral_red', name: 'Viral Trắng Đỏ', icon: '🔥', desc: 'Chuẩn form mẫu (Trắng + Đỏ)', color: '#ffffff' },
  { id: 'capcut_yellow', name: 'TikTok Vàng', icon: '🌟', desc: 'Vàng nổi viền đen', color: '#ffe600' },
  { id: 'capcut_karaoke', name: 'Karaoke Pop', icon: '🎤', desc: 'Nổi bật theo từng từ', color: '#ffffff' },
  { id: 'capcut_box', name: 'Hộp Phụ Đề', icon: '💬', desc: 'Trắng trên nền đen mờ', color: '#ffffff' },
  { id: 'capcut_bold', name: 'Trắng Viền Đen', icon: 'Aa', desc: 'Chuẩn CapCut cổ điển', color: '#ffffff' },
  { id: 'neon', name: 'Neon Glow', icon: '✨', desc: 'Phát sáng hiện đại', color: '#ffffff' },
  { id: 'cc_red_glow', name: 'THE Đỏ Glow', icon: '🔴', desc: 'Đỏ nghiêng viền trắng phát sáng', color: '#ff1e1e' },
  { id: 'cc_white_stroke', name: 'quick Trắng Đen', icon: '⚪', desc: 'Trắng đậm viền đen dày', color: '#ffffff' },
  { id: 'cc_cyan_hi', name: 'Cao Hẹp Cyan', icon: '🔵', desc: 'Trắng cao hẹp nổi xanh Cyan', color: '#00c8ff' },
  { id: 'cc_yellow_hi', name: 'THE QUICK Vàng', icon: '🟡', desc: 'Chữ nổi Vàng + Trắng viền đen', color: '#ffe600' },
  { id: 'cc_green_hi', name: 'THE QUICK Xanh', icon: '🟢', desc: 'Chữ nổi Xanh lá + Trắng viền đen', color: '#4ade80' },
  { id: 'cc_gold_bold', name: 'The Vàng Kem', icon: '✨', desc: 'Vàng kem đậm đổ bóng đen', color: '#ffe45e' },
  { id: 'cc_lemon_stroke', name: 'quick Vàng Chanh', icon: '⚡', desc: 'Vàng chanh viền đen dày', color: '#f2ff00' },
  { id: 'cc_mint_italic', name: 'QUICK Xanh Ngọc', icon: '💚', desc: 'Xanh ngọc nghiêng viền đen dày', color: '#2ee89a' }
];

export const API_MODELS = {
  gemini: [
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (Khuyên dùng - Free Tier chạy ngon)' },
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon (Cần Billing / Trả phí)' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite' },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }
  ],
  openai: [
    { id: 'gpt-4o-mini', label: 'GPT-4o Mini (Khuyên dùng - Nhanh & Rẻ)' },
    { id: 'gpt-4o', label: 'GPT-4o' },
    { id: 'gpt-4.1-mini', label: 'GPT-4.1 Mini' },
    { id: 'gpt-4.1', label: 'GPT-4.1' }
  ]
};

let uidCounter = 1;
export function nextId(prefix = 'id') {
  uidCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${uidCounter}`;
}

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function formatTime(sec) {
  const safe = Math.max(0, Number(sec) || 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const whole = Math.floor(totalMs / 1000);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

export function getClipDuration(clip) {
  const sourceSpan = Math.max(0.1, (clip.trimEnd ?? 5) - (clip.trimStart ?? 0));
  const speed = clamp(Number(clip.speed) || 1, 0.25, 4);
  return sourceSpan / speed;
}

export const VISUAL_CENSOR_ACTIONS = [
  { id: 'zoom_crop', label: 'Zoom Lệch Tâm', icon: '🔍', desc: 'Phóng to lệch tâm đẩy vùng nhạy cảm ra khỏi khung' },
  { id: 'patch', label: 'Che Tàng Hình', icon: '⬜', desc: 'Tô đè tiệp màu nền bóng thoại (Manga/Meme)' },
  { id: 'sticker', label: 'Dán Sticker', icon: '🤬', desc: 'Dán Emoji/Nhãn TikTok đè đúng chữ tục' },
  { id: 'box_blur', label: 'Làm Mờ Cục Bộ', icon: '🌫️', desc: 'Chỉ làm mờ đúng vùng nhỏ, giữ 90% nét' },
  { id: 'freeze_zoom', label: 'Đóng Băng + Zoom', icon: '🧊', desc: 'Đóng băng khung sạch + zoom chậm, giữ nguyên tiếng' }
];

export const STICKER_ASSETS = [
  { id: 'curse_emoji', label: '🤬 Mặt chửi thề (#@!$%)', file: '/stickers/curse_emoji.png' },
  { id: 'censored_bar', label: '🟨 Băng rôn CENSORED', file: '/stickers/censored_bar.png' },
  { id: 'skull', label: '💀 Đầu lâu TikTok', file: '/stickers/skull.png' },
  { id: 'no_entry', label: '🚫 Biển cấm đỏ', file: '/stickers/no_entry.png' },
  { id: 'warning', label: '⚠️ Tam giác cảnh báo', file: '/stickers/warning.png' },
  { id: 'bleep_bubble', label: '💥 Bong bóng #@!$%', file: '/stickers/bleep_bubble.png' }
];

export function createVideoClipFromMedia(media, fitMode = 'cover') {
  return {
    id: nextId('vclip'),
    mediaId: media.id,
    name: media.name,
    kind: media.kind, // 'video' | 'image'
    trimStart: 0,
    trimEnd: media.duration || 5,
    speed: 1,
    fitMode,
    scale: 1,
    scaleX: 1,
    scaleY: 1,
    x: 0,
    y: 0,
    rotation: 0,
    flipH: false,
    flipV: false,
    effect: 'none',
    effectIntensity: 0.7,
    transitionIn: { type: 'none', duration: 0.6 },
    filter: 'none',
    brightness: 1,
    contrast: 1,
    saturation: 1,
    volume: 1,
    muted: false,
    muteRanges: [],
    visualCensors: [],
    visualRemixes: []
  };
}

export function createTextClip(opts = {}) {
  const style = opts.style || 'capcut_bold';
  const defaultColor = style === 'capcut_yellow' ? '#ffe600' : '#ffffff';
  return {
    id: nextId('tclip'),
    text: opts.text || 'PROMPTCUT PRO',
    start: Math.max(0, Number(opts.start) || 0),
    duration: Math.max(0.06, Number(opts.duration) || 3),
    position: opts.position || (opts.isSubtitle ? 'bottom' : 'center'),
    posX: (opts.posX === null || opts.posX === undefined || !Number.isFinite(Number(opts.posX))) ? null : clamp(Number(opts.posX), 0, 1),
    posY: (opts.posY === null || opts.posY === undefined || !Number.isFinite(Number(opts.posY))) ? null : clamp(Number(opts.posY), 0, 1),
    fontScale: (opts.fontScale === null || opts.fontScale === undefined || !Number.isFinite(Number(opts.fontScale))) ? 1 : clamp(Number(opts.fontScale), 0.45, 2.2),
    style,
    animation: opts.animation || 'pop',
    color: opts.color || defaultColor,
    isSubtitle: Boolean(opts.isSubtitle),
    words: Array.isArray(opts.words) ? opts.words : null
  };
}

export function createAudioClipFromMedia(media, start = 0, opts = {}) {
  const isBgm = Boolean(opts.isBgm);
  return {
    id: nextId('aclip'),
    mediaId: media.id,
    name: media.name,
    start: Math.max(0, Number(start) || 0),
    trimStart: Math.max(0, Number(opts.trimStart) || 0),
    duration: Math.max(0.5, Number(opts.duration) || media.duration || 10),
    volume: opts.volume !== undefined ? clamp(Number(opts.volume), 0, 2) : (isBgm ? 0.2 : 0.8),
    muted: Boolean(opts.muted),
    isBgm,
    loop: opts.loop !== undefined ? Boolean(opts.loop) : isBgm
  };
}

export const OVERLAY_KEYFRAME_PRESETS = [
  {
    id: 'turbo_spin',
    name: '⚡ Xoay & Lặp Siêu Tốc (MAX)',
    desc: 'Xoay vòng liên tục tốc độ cực cao + bay đổi góc nhanh + zoom giật nhịp'
  },
  {
    id: 'reup_chaos',
    name: '🔥 Lách mạnh (Giống mẫu)',
    desc: 'Bay giữa các góc + xoay nghiêng mạnh + zoom nhịp liên tục kiểu CapCut'
  },
  {
    id: 'pip_slide',
    name: '↔ Trôi cạnh + Zoom',
    desc: 'Trượt mượt qua lại hai bên/trên dưới + nghiêng nhẹ'
  },
  {
    id: 'orbit_spin',
    name: '🔄 Xoay lắc nhịp',
    desc: 'Quay vòng quanh khung hình + xoay góc liên tục'
  },
  {
    id: 'corner_jump',
    name: '📐 Đảo 4 góc',
    desc: 'Chạy qua 4 góc màn hình và tâm giữa kèm đổi cỡ'
  },
  {
    id: 'subtle_drift',
    name: '💨 Trôi nhẹ ẩn nền',
    desc: 'Di chuyển chậm, góc xoay nhỏ, hợp lớp phủ độ mờ thấp (0.5–5%)'
  }
];

export function sortOverlayKeyframes(keyframes) {
  if (!Array.isArray(keyframes)) return [];
  return [...keyframes]
    .filter((k) => k && Number.isFinite(Number(k.time)))
    .map((k) => ({
      id: k.id || nextId('kf'),
      time: Math.max(0, Number(Number(k.time).toFixed(3))),
      x: clamp(Number(k.x ?? 0.5), -0.35, 1.35),
      y: clamp(Number(k.y ?? 0.5), -0.35, 1.35),
      scale: clamp(Number(k.scale ?? 0.48), 0.12, 1.6),
      rotation: clamp(Number(k.rotation ?? 0), -7200, 7200),
      opacity: clamp(Number(k.opacity ?? 0.55), 0.001, 1)
    }))
    .sort((a, b) => a.time - b.time);
}

export function evaluateOverlayState(clip, localTime) {
  const base = {
    x: clamp(Number(clip?.x ?? 0.5), -0.35, 1.35),
    y: clamp(Number(clip?.y ?? 0.5), -0.35, 1.35),
    scale: clamp(Number(clip?.scale ?? 0.48), 0.12, 1.6),
    rotation: clamp(Number(clip?.rotation ?? 0), -7200, 7200),
    opacity: clamp(Number(clip?.opacity ?? 0.55), 0.001, 1)
  };
  const kfs = Array.isArray(clip?.keyframes) ? clip.keyframes : [];
  if (kfs.length === 0) return base;
  const t = Math.max(0, Number(localTime) || 0);
  if (kfs.length === 1 || t <= kfs[0].time) {
    const k = kfs[0];
    return { x: k.x, y: k.y, scale: k.scale, rotation: k.rotation, opacity: k.opacity };
  }
  const last = kfs[kfs.length - 1];
  if (t >= last.time) {
    return { x: last.x, y: last.y, scale: last.scale, rotation: last.rotation, opacity: last.opacity };
  }
  for (let i = 0; i < kfs.length - 1; i += 1) {
    const k0 = kfs[i];
    const k1 = kfs[i + 1];
    if (t >= k0.time && t <= k1.time) {
      const span = Math.max(0.0001, k1.time - k0.time);
      const p = clamp((t - k0.time) / span, 0, 1);
      return {
        x: k0.x + (k1.x - k0.x) * p,
        y: k0.y + (k1.y - k0.y) * p,
        scale: k0.scale + (k1.scale - k0.scale) * p,
        rotation: k0.rotation + (k1.rotation - k0.rotation) * p,
        opacity: k0.opacity + (k1.opacity - k0.opacity) * p
      };
    }
  }
  return { x: last.x, y: last.y, scale: last.scale, rotation: last.rotation, opacity: last.opacity };
}

export function findOverlayKeyframeNear(clip, localTime, tolSec = 0.12) {
  if (!clip || !Array.isArray(clip.keyframes)) return null;
  const t = Math.max(0, Number(localTime) || 0);
  let best = null;
  let bestDist = Infinity;
  for (const kf of clip.keyframes) {
    const d = Math.abs(kf.time - t);
    if (d <= tolSec && d < bestDist) {
      best = kf;
      bestDist = d;
    }
  }
  return best;
}

export function upsertOverlayKeyframe(clip, localTime, patch = {}) {
  if (!clip) return null;
  const t = clamp(Number(Number(localTime || 0).toFixed(3)), 0, Math.max(0.1, Number(clip.duration) || 10));
  const cur = evaluateOverlayState(clip, t);
  const nextVal = {
    x: patch.x !== undefined ? clamp(Number(patch.x), -0.35, 1.35) : cur.x,
    y: patch.y !== undefined ? clamp(Number(patch.y), -0.35, 1.35) : cur.y,
    scale: patch.scale !== undefined ? clamp(Number(patch.scale), 0.12, 1.6) : cur.scale,
    rotation: patch.rotation !== undefined ? clamp(Number(patch.rotation), -7200, 7200) : cur.rotation,
    opacity: patch.opacity !== undefined ? clamp(Number(patch.opacity), 0.001, 1) : cur.opacity
  };
  if (!Array.isArray(clip.keyframes)) clip.keyframes = [];
  const near = findOverlayKeyframeNear(clip, t, 0.1);
  if (near) {
    Object.assign(near, nextVal);
    clip.keyframes = sortOverlayKeyframes(clip.keyframes);
    return near;
  }
  const created = { id: nextId('kf'), time: t, ...nextVal };
  clip.keyframes = sortOverlayKeyframes([...clip.keyframes, created]);
  return created;
}

export function removeOverlayKeyframe(clip, timeOrId) {
  if (!clip || !Array.isArray(clip.keyframes) || !clip.keyframes.length) return false;
  if (typeof timeOrId === 'string') {
    const before = clip.keyframes.length;
    clip.keyframes = clip.keyframes.filter((k) => k.id !== timeOrId);
    return clip.keyframes.length !== before;
  }
  const near = findOverlayKeyframeNear(clip, Number(timeOrId) || 0, 0.15);
  if (!near) return false;
  clip.keyframes = clip.keyframes.filter((k) => k.id !== near.id);
  return true;
}

export function generateOverlayKeyframes(clip, preset = 'reup_chaos', opts = {}) {
  const duration = Math.max(1, Number(opts.duration ?? clip?.duration) || 15);
  const intervalSec = clamp(Number(opts.intervalSec ?? clip?.intervalSec) || 0.5, 0.12, 8);
  const maxRot = clamp(Number(opts.maxRotation ?? clip?.maxRotation ?? 360), 0, 1440);
  const baseOpacity = clamp(Number(opts.opacity ?? clip?.opacity ?? 0.15), 0.001, 1);
  const baseScale = clamp(Number(opts.scale ?? clip?.scale ?? 0.48), 0.15, 1.2);
  const layerIndex = Math.max(0, Number(opts.layerIndex ?? clip?.layerIndex ?? 0));

  // Build keyframe timestamps evenly + organic jitter (cap at 240 KFs to keep FFmpeg expressions ultra-fast)
  const effectiveInterval = Math.max(intervalSec, duration / 240);
  const times = [0];
  let cur = effectiveInterval * (0.7 + ((layerIndex * 0.23) % 0.45));
  while (cur < duration - Math.min(0.25, effectiveInterval * 0.5)) {
    times.push(Number(cur.toFixed(3)));
    const jitter = (preset === 'reup_chaos' || preset === 'turbo_spin') ? (0.72 + Math.random() * 0.56) : 1;
    cur += effectiveInterval * jitter;
  }
  if (duration - times[times.length - 1] > 0.08) {
    times.push(Number(duration.toFixed(3)));
  }

  const randRange = (a, b) => a + Math.random() * (b - a);
  const anchorsChaos = [
    [0.74, 0.72], [0.28, 0.66], [0.54, 0.52], [0.80, 0.44],
    [0.24, 0.36], [0.68, 0.26], [0.46, 0.74], [0.34, 0.48], [0.76, 0.60]
  ];
  const anchorsCorner = [
    [0.24, 0.28], [0.76, 0.30], [0.76, 0.72], [0.24, 0.72], [0.50, 0.52]
  ];
  const phaseOffset = layerIndex * 2;
  const kfs = [];
  let spinAccum = 0;
  const spinDir = layerIndex % 2 === 0 ? 1 : -1;

  for (let i = 0; i < times.length; i += 1) {
    const t = times[i];
    let x = 0.5;
    let y = 0.5;
    let scale = baseScale;
    let rotation = 0;

    if (preset === 'turbo_spin') {
      // Continuous ultra-fast multi-turn spinning + rapid corner-to-corner zipping + aggressive scale bounce
      const idx = (i * 2 + phaseOffset + Math.floor(Math.random() * 2)) % anchorsChaos.length;
      const [ax, ay] = anchorsChaos[idx];
      x = clamp(ax + randRange(-0.12, 0.12), 0.1, 0.9);
      y = clamp(ay + randRange(-0.12, 0.12), 0.14, 0.86);
      scale = clamp(baseScale * randRange(0.7, 1.42), 0.2, 1.2);
      if (i > 0) {
        const stepDeg = Math.max(180, maxRot) * randRange(0.75, 1.15);
        const dir = (i % 5 === 0) ? -spinDir : spinDir;
        spinAccum = clamp(spinAccum + dir * stepDeg, -7000, 7000);
        if (Math.abs(spinAccum) > 6000) spinAccum *= -0.2;
      }
      rotation = Math.round(spinAccum);
    } else if (preset === 'pip_slide') {
      const side = (i + layerIndex) % 2 === 0 ? 0.76 : 0.24;
      x = clamp(side + randRange(-0.07, 0.07), 0.14, 0.86);
      y = clamp(0.32 + ((i + layerIndex) % 3) * 0.19 + randRange(-0.05, 0.05), 0.18, 0.84);
      scale = clamp(baseScale * randRange(0.84, 1.18), 0.2, 1.1);
      rotation = Math.round(randRange(-Math.min(maxRot, 45), Math.min(maxRot, 45)));
    } else if (preset === 'orbit_spin') {
      const ang = ((i + layerIndex * 1.3) * 1.35);
      x = clamp(0.5 + Math.cos(ang) * 0.28, 0.14, 0.86);
      y = clamp(0.52 + Math.sin(ang) * 0.25, 0.18, 0.86);
      scale = clamp(baseScale * (0.82 + 0.34 * Math.sin(ang * 0.7 + 0.5)), 0.2, 1.15);
      if (maxRot >= 180) {
        if (i > 0) spinAccum = clamp(spinAccum + spinDir * maxRot * 0.8, -7000, 7000);
        rotation = Math.round(spinAccum);
      } else {
        rotation = Math.round(Math.sin(ang) * maxRot);
      }
    } else if (preset === 'corner_jump') {
      const [ax, ay] = anchorsCorner[(i + phaseOffset) % anchorsCorner.length];
      x = clamp(ax + randRange(-0.06, 0.06), 0.14, 0.86);
      y = clamp(ay + randRange(-0.06, 0.06), 0.16, 0.84);
      scale = clamp(baseScale * randRange(0.82, 1.24), 0.2, 1.15);
      rotation = Math.round(((i % 2 === 0 ? 1 : -1) * randRange(0.35, 1.0)) * maxRot);
    } else if (preset === 'subtle_drift') {
      const ang = i * 0.85 + layerIndex * 1.7;
      x = clamp(0.5 + Math.cos(ang) * 0.18, 0.22, 0.78);
      y = clamp(0.52 + Math.sin(ang * 0.8) * 0.16, 0.24, 0.8);
      scale = clamp(baseScale * randRange(0.92, 1.1), 0.2, 1.2);
      rotation = Math.round(randRange(-Math.min(maxRot, 25), Math.min(maxRot, 25)));
    } else {
      // reup_chaos: y hệt CapCut video mẫu — xoay nhanh + lắc vị trí mạnh + zoom liên tục
      const idx = (i + phaseOffset + (i > 0 ? Math.floor(Math.random() * 2) : 0)) % anchorsChaos.length;
      const [ax, ay] = anchorsChaos[idx];
      x = clamp(ax + randRange(-0.1, 0.1), 0.12, 0.88);
      y = clamp(ay + randRange(-0.1, 0.1), 0.16, 0.84);
      scale = clamp(baseScale * randRange(0.76, 1.38), 0.22, 1.15);
      if (maxRot >= 180) {
        if (i > 0) {
          const dir = (i % 3 === 0) ? -spinDir : spinDir;
          spinAccum = clamp(spinAccum + dir * randRange(maxRot * 0.45, maxRot), -7000, 7000);
        }
        rotation = Math.round(spinAccum);
      } else {
        const dramaticTilt = maxRot >= 45 && i > 0 && (i + layerIndex) % 4 === 2;
        rotation = dramaticTilt
          ? Math.round((Math.random() < 0.5 ? -1 : 1) * Math.min(maxRot * 1.5, 120))
          : Math.round(randRange(-maxRot, maxRot));
      }
    }

    kfs.push({
      id: nextId('kf'),
      time: t,
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      scale: Number(scale.toFixed(3)),
      rotation,
      opacity: Number(baseOpacity.toFixed(4))
    });
  }

  return sortOverlayKeyframes(kfs);
}

export function createOverlayClipFromMedia(media, opts = {}) {
  const duration = Math.max(0.5, Number(opts.duration) || media.duration || 15);
  const preset = opts.preset || 'turbo_spin';
  const intervalSec = clamp(Number(opts.intervalSec) || 0.5, 0.12, 8);
  const maxRotation = clamp(Number(opts.maxRotation ?? 360), 0, 1440);
  const opacity = clamp(Number(opts.opacity ?? 0.15), 0.001, 1);
  const scale = clamp(Number(opts.scale ?? 0.48), 0.15, 1.2);
  const speed = clamp(Number(opts.speed) || 2.5, 0.25, 16);
  const layerIndex = Math.max(0, Number(opts.layerIndex ?? 0));

  const clip = {
    id: nextId('ovclip'),
    mediaId: media.id,
    name: media.name,
    kind: media.kind === 'image' ? 'image' : 'video',
    start: Math.max(0, Number(opts.start) || 0),
    duration,
    trimStart: Math.max(0, Number(opts.trimStart) || 0),
    speed,
    loop: opts.loop !== undefined ? Boolean(opts.loop) : true,
    fitToVideo: opts.fitToVideo !== undefined ? Boolean(opts.fitToVideo) : true,
    enabled: true,
    x: 0.5,
    y: 0.5,
    scale,
    rotation: 0,
    opacity,
    preset,
    intervalSec,
    maxRotation,
    layerIndex,
    autoKeyframe: true,
    keyframes: []
  };

  if (opts.autoGenerate !== false) {
    clip.keyframes = generateOverlayKeyframes(clip, preset, {
      duration,
      intervalSec,
      maxRotation,
      opacity,
      scale,
      layerIndex
    });
    if (clip.keyframes.length > 0) {
      const k0 = clip.keyframes[0];
      clip.x = k0.x;
      clip.y = k0.y;
      clip.scale = k0.scale;
      clip.rotation = k0.rotation;
      clip.opacity = k0.opacity;
    }
  }
  return clip;
}

const API_STORAGE_KEY = 'promptcut_api_config_v1';

export function loadApiConfig() {
  try {
    const raw = localStorage.getItem(API_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        provider: parsed.provider === 'openai' ? 'openai' : 'gemini',
        apiKey: String(parsed.apiKey || ''),
        model: String(parsed.model || (parsed.provider === 'openai' ? 'gpt-4o-mini' : 'gemini-3.8-flash')),
        baseUrl: String(parsed.baseUrl || 'https://api.openai.com/v1')
      };
    }
  } catch { /* ignore */ }
  return {
    provider: 'gemini',
    apiKey: '',
    model: 'gemini-3.8-flash',
    baseUrl: 'https://api.openai.com/v1'
  };
}

export function saveApiConfig(cfg) {
  try {
    localStorage.setItem(API_STORAGE_KEY, JSON.stringify(cfg));
  } catch { /* ignore */ }
}

export const VOICE_FILTER_PRESETS = [
  {
    id: 'none',
    name: '🔊 Giọng gốc (Tắt lọc)',
    badge: 'Gốc',
    desc: 'Giữ nguyên âm thanh gốc của video, không áp bộ lọc giọng.',
    defaults: { pitchPct: 0, reverbMs: 0, haasMs: 0, noiseDb: -38, bgmVol: 0.2, useDemucs: false, dynaudnorm: false }
  },
  {
    id: 'podcast_pro',
    name: '🎙️ Podcast Pro',
    badge: 'Phát thanh',
    desc: 'Pitch vi mô -3% (hoặc +2.5%) tách tốc độ • EQ ấm 120–220Hz, gọn mũi 500Hz, nét 4–8kHz • Nén nhẹ.',
    defaults: { pitchPct: -3, reverbMs: 0, haasMs: 0, noiseDb: -38, bgmVol: 0.2, useDemucs: false, dynaudnorm: false }
  },
  {
    id: 'anime_stealth',
    name: '⚡ Anime Stealth',
    badge: 'Chống trùng',
    desc: 'Pitch siêu nhỏ ±1.5% • Micro-Reverb cực ngắn 18–22ms • Lệch pha Stereo nhẹ (Haas 8ms).',
    defaults: { pitchPct: 1.5, reverbMs: 20, haasMs: 8, noiseDb: -38, bgmVol: 0.2, useDemucs: false, dynaudnorm: false }
  },
  {
    id: 'punchy_comedy',
    name: '🔥 Punchy Comedy',
    badge: 'Sắc nét',
    desc: 'Pitch +3% đến +4% (hợp speed 1.05x–1.15x) • Cắt trầm highpass 95Hz • Tăng độ sắc 3.5kHz.',
    defaults: { pitchPct: 3.5, reverbMs: 0, haasMs: 0, noiseDb: -38, bgmVol: 0.2, useDemucs: false, dynaudnorm: false }
  },
  {
    id: 'bgm_swap',
    name: '🎵 BGM Swap (Tách Vocal)',
    badge: 'Demucs/Vocal',
    desc: 'Tách Vocal (Demucs / lọc giữa) → áp nhẹ Podcast Pro lên Vocal → lồng nhạc nền riêng 8–12%.',
    defaults: { pitchPct: -2, reverbMs: 0, haasMs: 0, noiseDb: -38, bgmVol: 0.1, useDemucs: true, dynaudnorm: false }
  },
  {
    id: 'ambient_bed',
    name: '🌊 Ambient Bed',
    badge: 'Room Tone',
    desc: 'Trộn lớp Room Tone / Pink Noise siêu êm (-36dB đến -40dB) • Cân bằng động Dynamic Norm.',
    defaults: { pitchPct: 0, reverbMs: 0, haasMs: 0, noiseDb: -38, bgmVol: 0.2, useDemucs: false, dynaudnorm: true }
  }
];

export function createDefaultVoiceFilter() {
  return {
    preset: 'none', // 'none' | 'podcast_pro' | 'anime_stealth' | 'punchy_comedy' | 'bgm_swap' | 'ambient_bed'
    pitchPct: 0, // -6 .. +6 (%)
    reverbMs: 20, // 18 .. 22 (ms) for anime_stealth
    haasMs: 8, // 0 .. 14 (ms) right-ear stereo delay for anime_stealth
    bgmVol: 0.1, // 0.08 .. 0.12 for bgm_swap
    useDemucs: true, // try Demucs stem separation for bgm_swap, auto fallback to FFmpeg vocal focus
    noiseDb: -38, // -40 .. -36 (dB) pink noise bed for ambient_bed
    dynaudnorm: true // Dynamic Normalization for ambient_bed
  };
}

export function createDefaultBgVideo() {
  return {
    enabled: false,
    mediaId: '',
    name: '',
    duration: 0,
    brightness: 0.78, // 0.15 .. 1.2 (keep titles & Part pill super legible!)
    blur: 0,          // 0 .. 24 px
    speed: 1,         // 0.5 .. 2.0
    scale: 1,         // 0.3 .. 2.5 (Phóng to / Thu nhỏ video nền)
    scaleX: 1,        // 0.3 .. 2.0 (Giãn ngang video nền)
    scaleY: 1,        // 0.3 .. 2.0 (Giãn dọc video nền)
    x: 0,             // -50 .. +50 (% dịch chuyển ngang)
    y: 0,             // -50 .. +50 (% dịch chuyển dọc)
    loop: true,       // continuously loop across ALL cut Parts!
    muted: true
  };
}

export function createDefaultTemplate() {
  return {
    enabled: true,
    videoBoxRatio: '4:3',
    titleTop: 'HOW DRAGON BALL',
    titleBottom: 'RETCONNED SUPER SAIYAN',
    titleTopX: null,
    titleTopY: null,
    titleBottomX: null,
    titleBottomY: null,
    titleTopColor: '#ffffff',
    titleBottomStroke: '#ffffff',
    titleFont: 'Anton', // 'Anton' | 'Bebas Neue' | 'Impact' | 'Oswald' | 'Bangers' | 'Montserrat' | 'Russo One' | 'Archivo Black'
    titleStyle: 'viral_red_outline', // 'viral_red_outline' | 'black_box_white' | 'white_box_black' | 'white_black_stroke' | 'yellow_red_3d' | 'tall_white_outline'
    titleBoxColor: '', // optional custom background color for boxed title cards
    partText: 'PART 3',
    partStyle: 'underline', // 'underline' | 'black_box' | 'white_box' | 'pill_outline'
    watermark: '@FonggMONKEY',
    accentColor: '#f02229',
    highlightColor: '#f02229',
    titleHighlightSettings: {
      enabled: true,
      default_scale: 1.22,
      default_color: '#FFE600',
      stroke_width: 3,
      stroke_color: '#000000'
    },
    titleHighlights: [],
    subtitleHighlights: [],
    subtitleHighlightSync: true,
    bgColor: '#09090b',
    bgImageDataUrl: '',
    customBox: null, // { x, y, w, h, radius } normalized 0..1 when cloning custom graphic frames
    boxBorderColor: '',
    partX: null, // normalized 0..1 horizontal center for Part (null = 0.5 center)
    partY: null, // normalized 0..1 vertical center for Part
    partScale: 1.0, // 0.5 .. 1.8
    partDrawnInFrame: false, // true if the Part pill/box graphic is already baked into bgImageDataUrl
    partBorderColor: '',
    watermarkX: null, // normalized 0..1 horizontal center for Watermark
    watermarkY: null, // normalized 0..1 vertical center for Watermark
    watermarkScale: 1.0, // 0.5 .. 1.8
    watermarkOpacity: 0.45, // 0.05 .. 1.0 (độ mờ / trong suốt của watermark)
    watermarkMove: true, // mặc định bật watermark di chuyển qua lại khắp màn hình (có thể bật/tắt)
    watermarkMoveSpeed: 0.6, // 0.1 .. 2.5x tốc độ di chuyển (mặc định chậm dịu mắt)
    outerBlur: false,
    titleScale: 1.0,
    titleTopScale: 1.0,
    titleBottomScale: 1.0,
    hideTitleTop: false,
    hideTitleBottom: false,
    hidePartText: false,
    hideWatermark: false,
    boxOffsetX: 0,
    boxOffsetY: 0,
    showPartUnderline: true
  };
}

export const TITLE_STYLE_PRESETS = [
  { id: 'tiktok_classic_white', name: '💬 TikTok Classic', sample: 'Why is he', cls: 'cc-pv-tiktok-classic', desc: 'Chuẩn TikTok Classic: chữ Inter đen thanh nét, nền trắng bo góc ôm sát từng dòng, giữ nguyên hoa/thường & emoji' },
  { id: 'viral_red_outline', name: 'Đỏ viền trắng', sample: 'VIRAL', cls: 'cc-pv-viral-red', desc: 'Đỏ viền trắng (4:3)' },
  { id: 'black_box_white', name: '⬛ Hộp đen chữ trắng', sample: 'TITLE', cls: 'cc-pv-black-box', desc: 'Khung hộp đen bo góc chữ trắng đậm (Mẫu TikTok Card)' },
  { id: 'white_box_black', name: '⬜ Hộp trắng chữ đen', sample: 'TITLE', cls: 'cc-pv-white-box', desc: 'Khung hộp trắng bo góc chữ đen đậm' },
  { id: 'yellow_red_3d', name: 'Vàng bóng đỏ 3D', sample: 'BORUTO', cls: 'cc-pv-yellow-3d', desc: 'Vàng bóng đỏ 3D (Mẫu Boruto)' },
  { id: 'tall_white_outline', name: 'Trắng cao viền đen', sample: 'STEALING', cls: 'cc-pv-tall-white', desc: 'Trắng cao viền đen' },
  { id: 'white_black_stroke', name: 'Trắng viền đen dày', sample: 'BOLD', cls: 'cc-pv-white-stroke', desc: 'Trắng viền đen dày' },
  { id: 'cc_red_glow', name: 'THE Đỏ Glow', sample: 'THE', cls: 'cc-pv-red-glow', desc: 'Đỏ nghiêng viền trắng phát sáng (Hình 2 #1)' },
  { id: 'cc_white_stroke', name: 'quick Trắng Đậm', sample: 'quick', cls: 'cc-pv-white-stroke', desc: 'Trắng đậm viền đen đổ bóng (Hình 2 #2)' },
  { id: 'cc_cyan_hi', name: 'Cao Hẹp Cyan', sample: 'COKELAT <em>YANG</em>', cls: 'cc-pv-cyan-hi', desc: 'Cao hẹp trắng + nổi xanh Cyan (Hình 2 #3)' },
  { id: 'cc_yellow_hi', name: 'THE QUICK Vàng', sample: '<em>THE</em> QUICK', cls: 'cc-pv-yellow-hi', desc: 'Chữ nổi Vàng + Trắng viền đen (Hình 2 #4)' },
  { id: 'cc_green_hi', name: 'THE QUICK Xanh', sample: '<em>THE</em> QUICK', cls: 'cc-pv-green-hi', desc: 'Chữ nổi Xanh lá + Trắng viền đen (Hình 2 #5)' },
  { id: 'cc_gold_bold', name: 'The Vàng Kem', sample: 'The', cls: 'cc-pv-gold-bold', desc: 'Vàng kem đậm đổ bóng đen (Hình 2 #6)' },
  { id: 'cc_lemon_stroke', name: 'quick Vàng Chanh', sample: 'quick', cls: 'cc-pv-lemon-stroke', desc: 'Vàng chanh viền đen dày (Hình 2 #7)' },
  { id: 'cc_mint_italic', name: 'QUICK Xanh Ngọc', sample: 'QUICK', cls: 'cc-pv-mint-italic', desc: 'Xanh ngọc nghiêng viền đen dày (Hình 2 #8)' },
  { id: 'vt_electric_cyan', name: '⚡ Thế Giới Neon', sample: 'THẾ GIỚI', cls: 'vt-pv-electric-cyan', desc: 'Chữ xanh dương điện gradient phát sáng rực (Viral Neon)' },
  { id: 'vt_crimson_pill', name: '🔴 Đích Thực Pill', sample: 'ĐÍCH THỰC', cls: 'vt-pv-crimson-pill', desc: 'Đỏ rực phát sáng kèm khung pill viền trắng' },
  { id: 'vt_hot_pink_mint', name: '💖 Tìm Kiếm Hồng', sample: 'TÌM <em>KIẾM</em>', cls: 'vt-pv-hot-pink-mint', desc: 'Hồng Neon nổi bật kết hợp xanh bạc hà' },
  { id: 'vt_gold_luxury', name: '👑 Vàng Kim Sang', sample: 'THIẾT BỊ', cls: 'vt-pv-gold-luxury', desc: 'Gradient vàng kim loại phát sáng sang trọng' },
  { id: 'vt_magenta_velvet', name: '💜 Điềm Viên Tím', sample: 'ĐIỀM VIÊN', cls: 'vt-pv-magenta-velvet', desc: 'Bạc ánh tím hồng Neon mềm mại' },
  { id: 'vt_ice_crimson', name: '🧊 Sinh Thái Băng', sample: 'SINH <em>THÁI</em>', cls: 'vt-pv-ice-crimson', desc: 'Băng trắng xanh sắc nét + nhấn đỏ rực' },
  { id: 'vt_emerald_nature', name: '🌿 Thiên Nhiên Lục', sample: 'THIÊN NHIÊN', cls: 'vt-pv-emerald-nature', desc: 'Xanh lục ánh kim chrome phát sáng' },
  { id: 'vt_lime_aqua', name: '🚀 Dự Án Chanh', sample: 'DỰ ÁN', cls: 'vt-pv-lime-aqua', desc: 'Chữ nghiêng gradient xanh chanh → aqua rực rỡ' }
];

export const SUBTITLE_STYLE_PRESETS = [
  { id: 'tiktok_classic_white', name: '💬 TikTok Classic', sample: 'Why is he', cls: 'cc-pv-tiktok-classic', desc: 'Chuẩn TikTok Classic: chữ Inter đen thanh nét, nền trắng bo góc ôm sát từng dòng' },
  { id: 'cc_setting_cap', name: '⭐ Form A • Setting (Hoa đầu)', sample: 'Setting', cls: 'cc-pv-setting-cap', desc: 'Vàng đậm viền đen • Chữ đầu viết in hoa • Bỏ sạch dấu , . @ ! ?' },
  { id: 'cc_setting_upper', name: '⭐ Form B • SETTING (Hoa hết)', sample: 'SETTING', cls: 'cc-pv-setting-upper', desc: 'Vàng đậm viền đen • VIẾT IN HOA HẾT • Bỏ sạch dấu , . @ ! ?' },
  { id: 'viral_red', name: '🔥 Viral Trắng Đỏ', sample: 'VIRAL <em>RED</em>', cls: 'cc-pv-viral-red', desc: 'Chữ trắng viền đen, từ đang nói đỏ' },
  { id: 'vt_electric_cyan', name: '⚡ Thế Giới Neon', sample: 'THẾ GIỚI', cls: 'vt-pv-electric-cyan', desc: 'Neon xanh dương điện phát sáng (đỉnh cho Sub 1 chữ!)' },
  { id: 'vt_crimson_pill', name: '🔴 Đích Thực Pill', sample: 'ĐÍCH THỰC', cls: 'vt-pv-crimson-pill', desc: 'Khung pill đỏ phát sáng viền trắng kiểu Viral' },
  { id: 'vt_hot_pink_mint', name: '💖 Hồng Bạc Hà', sample: 'TÌM <em>KIẾM</em>', cls: 'vt-pv-hot-pink-mint', desc: 'Hồng Neon + nhấn từ đang nói xanh bạc hà' },
  { id: 'vt_gold_luxury', name: '👑 Vàng Kim Sang', sample: 'HIỆN ĐẠI', cls: 'vt-pv-gold-luxury', desc: 'Vàng kim loại phát sáng cực sang' },
  { id: 'vt_magenta_velvet', name: '💜 Tím Hồng Glow', sample: 'ĐIỀM VIÊN', cls: 'vt-pv-magenta-velvet', desc: 'Gradient bạc tím hồng phát sáng cực mịn' },
  { id: 'vt_ice_crimson', name: '🧊 Băng Xanh Đỏ', sample: 'SINH <em>THÁI</em>', cls: 'vt-pv-ice-crimson', desc: 'Xanh băng phát sáng + từ đang nói đỏ rực' },
  { id: 'vt_emerald_nature', name: '🌿 Xanh Lục Kim', sample: 'NHÀ PHỐ', cls: 'vt-pv-emerald-nature', desc: 'Xanh lá ánh kim chrome viền sáng' },
  { id: 'vt_lime_aqua', name: '🚀 Chanh Aqua', sample: 'DỰ ÁN', cls: 'vt-pv-lime-aqua', desc: 'Nghiêng gradient chanh → aqua siêu nổi' },
  { id: 'capcut_karaoke', name: '🎤 Karaoke Từng Từ', sample: 'KARAOKE', cls: 'cc-pv-karaoke', desc: 'Từ đang đọc có hộp màu nổi bật' },
  { id: 'capcut_yellow', name: '💛 TikTok Vàng', sample: 'TikTok', cls: 'cc-pv-gold-bold', desc: 'Chữ vàng viền đen kiểu CapCut' },
  { id: 'capcut_box', name: '⬛ CapCut Box', sample: 'Subtitle', cls: 'cc-pv-box', desc: 'Hộp đen mờ sau chữ trắng' },
  { id: 'minimal', name: '✨ Minimal Trắng', sample: 'Minimal', cls: 'cc-pv-minimal', desc: 'Chữ trắng mảnh bóng mờ tinh tế' },
  { id: 'neon', name: '💡 Neon Cyan', sample: 'NEON', cls: 'cc-pv-neon', desc: 'Chữ trắng phát sáng neon' },
  { id: 'capcut_bold', name: '🔠 Bold Viền Đen', sample: 'BOLD', cls: 'cc-pv-white-stroke', desc: 'Chữ in đậm viền đen cổ điển' },
  { id: 'cc_red_glow', name: '🔴 THE Đỏ Glow', sample: 'THE', cls: 'cc-pv-red-glow', desc: 'Đỏ nghiêng viền trắng phát sáng (Hình 2 #1)' },
  { id: 'cc_white_stroke', name: '⚪ quick Trắng Đen', sample: 'quick', cls: 'cc-pv-white-stroke', desc: 'Trắng đậm viền đen đổ bóng (Hình 2 #2)' },
  { id: 'cc_cyan_hi', name: '🔵 Cao Hẹp Cyan', sample: 'COKELAT <em>YANG</em>', cls: 'cc-pv-cyan-hi', desc: 'Cao hẹp trắng nổi xanh Cyan từng từ (Hình 2 #3)' },
  { id: 'cc_yellow_hi', name: '🟡 THE QUICK Vàng', sample: '<em>THE</em> QUICK', cls: 'cc-pv-yellow-hi', desc: 'Chữ trắng nổi từ Vàng viền đen (Hình 2 #4)' },
  { id: 'cc_green_hi', name: '🟢 THE QUICK Xanh', sample: '<em>THE</em> QUICK', cls: 'cc-pv-green-hi', desc: 'Chữ trắng nổi từ Xanh lá viền đen (Hình 2 #5)' },
  { id: 'cc_gold_bold', name: '✨ The Vàng Kem', sample: 'The', cls: 'cc-pv-gold-bold', desc: 'Vàng kem đậm đổ bóng đen (Hình 2 #6)' },
  { id: 'cc_lemon_stroke', name: '⚡ quick Vàng Chanh', sample: 'quick', cls: 'cc-pv-lemon-stroke', desc: 'Vàng chanh viền đen dày (Hình 2 #7)' },
  { id: 'cc_yellow_italic', name: '⚡ BEING Vàng Nghiêng', sample: 'BEING', cls: 'cc-pv-yellow-italic', desc: 'Vàng rực nghiêng đậm viền đen sắc nét' },
  { id: 'cc_mint_italic', name: '💚 QUICK Xanh Ngọc', sample: 'QUICK', cls: 'cc-pv-mint-italic', desc: 'Xanh ngọc nghiêng viền đen dày (Hình 2 #8)' }
];

export const TITLE_FONTS = [
  { id: 'Inter', label: 'Inter • TikTok Classic (Thanh nét • Nền trắng chữ đen)', css: '"Inter", "Segoe UI", "Helvetica Neue", Arial, sans-serif' },
  { id: 'Anton', label: 'Anton (Cao hẹp • Mẫu Boruto/STEALING)', css: '"Anton", Impact, "Arial Black", sans-serif' },
  { id: 'Bebas Neue', label: 'Bebas Neue (Cao gọn siêu nét)', css: '"Bebas Neue", "Anton", Impact, sans-serif' },
  { id: 'Impact', label: 'Impact (Đậm cổ điển)', css: 'Impact, "Arial Black", "Segoe UI", sans-serif' },
  { id: 'Oswald', label: 'Oswald Bold (Hiện đại gọn)', css: '"Oswald", Impact, sans-serif' },
  { id: 'Bangers', label: 'Bangers (Comic / Anime)', css: '"Bangers", Impact, sans-serif' },
  { id: 'Montserrat', label: 'Montserrat Black (Tròn dày)', css: '"Montserrat", "Arial Black", sans-serif' },
  { id: 'Poppins', label: 'Poppins Black (Tròn mập • Form Setting)', css: '"Poppins", "Montserrat", "Arial Black", sans-serif' },
  { id: 'Russo One', label: 'Russo One (Vuông dày • Hộp đen TikTok)', css: '"Russo One", "Montserrat", "Arial Black", sans-serif' },
  { id: 'Archivo Black', label: 'Archivo Black (Ngang siêu dày)', css: '"Archivo Black", "Montserrat", "Arial Black", sans-serif' }
];

export const TEMPLATE_TOPICS = [
  'Anime / Phim',
  'Hài / Parody',
  'Kinh dị / Bí ẩn',
  'Kiến thức / Review',
  'Tin tức / Drama',
  'Podcast / Kể chuyện',
  'Chung'
];

export const BUILTIN_TEMPLATES = [
  {
    id: 'teke_teke_form',
    name: '👻 Mẹ Teke Teke (Form Hình 1)',
    topic: 'Kinh dị / Bí ẩn',
    fitMode: 'blur_bg',
    subtitleStyle: 'cc_white_stroke',
    template: {
      enabled: true,
      videoBoxRatio: '4:3',
      titleTop: 'WHAT IF TEKE TEKE WAS YOUR',
      titleBottom: 'MOM? (SHE HAS NO LEGS)',
      titleTopX: 0.5,
      titleTopY: 0.18,
      titleBottomX: 0.5,
      titleBottomY: 0.228,
      titleTopColor: '#ffffff',
      titleBottomStroke: '#ffffff',
      titleFont: 'Bebas Neue',
      titleStyle: 'viral_red_outline',
      partText: 'Part 1',
      partStyle: 'white_box',
      watermark: '@Fonggcauca',
      accentColor: '#f02229',
      highlightColor: '#f02229',
      bgColor: '#09090b',
      outerBlur: true,
      titleScale: 1.0,
      boxOffsetY: 0,
      showPartUnderline: false
    }
  },
  {
    id: 'dragonball_43',
    name: '🔥 Viral Đỏ Đen (4:3)',
    topic: 'Anime / Phim',
    fitMode: 'cover',
    subtitleStyle: 'viral_red',
    template: createDefaultTemplate()
  },
  {
    id: 'boruto_yellow_3d',
    name: '💛 Vàng Bóng Đỏ 3D (Mẫu Boruto/Anton)',
    topic: 'Anime / Phim',
    fitMode: 'cover',
    subtitleStyle: 'viral_red',
    template: {
      enabled: true,
      videoBoxRatio: '4:3',
      titleTop: 'WHY SEQUELS RUIN HEROES',
      titleBottom: 'BORUTO DID NARUTO DIRTY! 😭 🔥',
      titleTopColor: '#ffd400',
      titleBottomStroke: '#dc2626',
      titleFont: 'Anton',
      titleStyle: 'yellow_red_3d',
      partText: 'PART 1',
      partStyle: 'underline',
      watermark: '@FonggMONKEY',
      accentColor: '#ffd400',
      highlightColor: '#dc2626',
      bgColor: '#141210',
      outerBlur: false,
      titleScale: 1.0,
      boxOffsetY: 0,
      showPartUnderline: true
    }
  },
  {
    id: 'tiktok_blur_box',
    name: '✨ Blur Nền + Hộp Trắng (Hình 1)',
    topic: 'Tin tức / Drama',
    fitMode: 'blur_bg',
    subtitleStyle: 'capcut_yellow',
    template: {
      enabled: true,
      videoBoxRatio: '4:3',
      titleTop: 'TIKTOK FEMINISTS',
      titleBottom: 'ARE UNHINGED',
      titleTopColor: '#ffffff',
      titleBottomStroke: '#000000',
      titleFont: 'Anton',
      titleStyle: 'tall_white_outline',
      partText: 'Part 2',
      partStyle: 'white_box',
      watermark: '@NOEL',
      accentColor: '#ffffff',
      highlightColor: '#ffe600',
      bgColor: '#09090b',
      outerBlur: true,
      titleScale: 1.0,
      boxOffsetY: 0,
      showPartUnderline: false
    }
  },
  {
    id: 'capcut_pill_dark',
    name: '⚡ CapCut Pill Đen Trắng (Hình 2)',
    topic: 'Kiến thức / Review',
    fitMode: 'cover',
    subtitleStyle: 'viral_red',
    template: {
      enabled: true,
      videoBoxRatio: '4:3',
      titleTop: "CHINA'S IKEA TURNED",
      titleBottom: 'INTO A PUBLIC BEDROOM',
      titleTopColor: '#ffffff',
      titleBottomStroke: '#000000',
      titleFont: 'Anton',
      titleStyle: 'tall_white_outline',
      partText: 'PART 1',
      partStyle: 'pill_outline',
      watermark: '@FonggSenpai',
      accentColor: '#ffffff',
      highlightColor: '#00e5ff',
      bgColor: '#09090b',
      outerBlur: false,
      titleScale: 0.92,
      boxOffsetY: 0,
      showPartUnderline: false
    }
  }
];

class StudioStore {
  constructor() {
    this.listeners = new Set();
    this.mediaPool = []; // { id, name, kind: 'video'|'image'|'audio', url, duration, width, height, thumbnail }
    this.project = {
      title: 'Dự án Video 4:3 Viral',
      aspectRatio: '9:16',
      globalFitMode: 'cover',
      template: createDefaultTemplate(),
      bgVideo: createDefaultBgVideo(),
      voiceFilter: createDefaultVoiceFilter(),
      videoClips: [],
      overlayClips: [],
      textClips: [],
      audioClips: [],
      beepRanges: [],
      censorConfig: {
        autoBeep: true,
        maskSubtitle: true,
        useDefaultList: true,
        includeViolence: false,
        beepVolume: 0.4,
        customWords: []
      },
      antiUnoriginal: {
        enabled: true,
        autoSilenceTrim: false,
        autoSmartFlip: false,
        ambientLayerVolume: 0.025,
        audioPitchShift: 1.02
      }
    };
    this.selected = null; // { track: 'video'|'text'|'audio', id }
    this.currentTime = 0;
    this.isPlaying = false;
    this.masterMuted = false;
    this.pxPerSec = 70;
    this.undoStack = [];
    this.redoStack = [];
    this.promptHistory = [];
    this.apiConfig = loadApiConfig();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(reason = 'change') {
    if (reason !== 'playback') {
      this.syncBgmDurations();
      this.syncOverlayDurations();
    }
    for (const fn of this.listeners) {
      fn(reason);
    }
  }

  snapshot() {
    return JSON.stringify({
      aspectRatio: this.project.aspectRatio,
      globalFitMode: this.project.globalFitMode,
      template: this.project.template,
      bgVideo: this.project.bgVideo || createDefaultBgVideo(),
      voiceFilter: this.project.voiceFilter,
      videoClips: this.project.videoClips,
      overlayClips: this.project.overlayClips || [],
      textClips: this.project.textClips,
      audioClips: this.project.audioClips,
      beepRanges: this.project.beepRanges || [],
      censorConfig: this.project.censorConfig || { autoBeep: true, maskSubtitle: true, useDefaultList: true, includeViolence: false, beepVolume: 0.4, customWords: [] }
    });
  }

  pushUndo() {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > 40) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  undo() {
    if (!this.undoStack.length) return false;
    this.redoStack.push(this.snapshot());
    const prev = JSON.parse(this.undoStack.pop());
    Object.assign(this.project, prev);
    this.ensureValidSelection();
    this.currentTime = Math.min(this.currentTime, this.getTotalDuration());
    this.emit('undo');
    return true;
  }

  redo() {
    if (!this.redoStack.length) return false;
    this.undoStack.push(this.snapshot());
    const next = JSON.parse(this.redoStack.pop());
    Object.assign(this.project, next);
    this.ensureValidSelection();
    this.currentTime = Math.min(this.currentTime, this.getTotalDuration());
    this.emit('redo');
    return true;
  }

  ensureValidSelection() {
    if (!this.selected) return;
    if (this.selected.track === 'video' && !this.project.videoClips.some((c) => c.id === this.selected.id)) {
      this.selected = this.project.videoClips[0] ? { track: 'video', id: this.project.videoClips[0].id } : null;
    } else if (this.selected.track === 'overlay' && !(this.project.overlayClips || []).some((c) => c.id === this.selected.id)) {
      this.selected = null;
    } else if (this.selected.track === 'text' && !this.project.textClips.some((c) => c.id === this.selected.id)) {
      this.selected = null;
    } else if (this.selected.track === 'audio' && !this.project.audioClips.some((c) => c.id === this.selected.id)) {
      this.selected = null;
    }
  }

  getMediaById(id) {
    return this.mediaPool.find((m) => m.id === id) || null;
  }

  // Returns video clips with computed sequential timelineStart & timelineEnd
  // Group A (overlap) transitions shift clip[i] earlier by overlap `d` so total duration shortens by `d` (matching xfade + acrossfade 100%!)
  // Group B (overlay) transitions keep cut straight (0 overlap) so total duration & audio sync never shift!
  getComputedVideoClips() {
    let cursor = 0;
    const out = [];
    for (let index = 0; index < this.project.videoClips.length; index++) {
      const clip = this.project.videoClips[index];
      const duration = getClipDuration(clip);
      let overlapIn = 0;
      if (index > 0) {
        const spec = getTransitionSpec(clip.transitionIn, index);
        if (spec.group === 'A' && spec.duration > 0.02) {
          const prevDur = out[index - 1].duration;
          // Biên an toàn bắt buộc: không bao giờ vượt quá 1/3 độ dài segment ngắn hơn
          overlapIn = Math.min(spec.duration, Math.max(0, prevDur / 3), Math.max(0, duration / 3));
        }
      }
      const start = Math.max(0, cursor - overlapIn);
      const end = start + duration;
      cursor = end;
      out.push({ clip, index, start, end, duration, overlapIn });
    }
    return out;
  }

  getVideoDuration() {
    let maxEnd = 0;
    for (const item of this.getComputedVideoClips()) {
      if (item.end > maxEnd) maxEnd = item.end;
    }
    return maxEnd;
  }

  getBgmClip() {
    return this.project.audioClips.find((a) => a.isBgm) || null;
  }

  syncBgmDurations() {
    const videoDur = this.getVideoDuration();
    if (videoDur <= 0.05) return;
    for (const a of this.project.audioClips) {
      if (!a.isBgm) continue;
      const media = this.getMediaById(a.mediaId);
      const rawDur = Math.max(0.5, media?.duration || a.duration || 10);
      a.start = 0;
      a.duration = a.loop ? videoDur : Math.min(rawDur, videoDur);
    }
  }

  syncOverlayDurations() {
    const videoDur = this.getVideoDuration();
    if (videoDur <= 0.05) return;
    if (!Array.isArray(this.project.overlayClips)) {
      this.project.overlayClips = [];
      return;
    }
    for (const ov of this.project.overlayClips) {
      if (!ov.fitToVideo) continue;
      const prevDur = Number(ov.duration) || 0;
      ov.start = 0;
      ov.duration = videoDur;
      // If video grew significantly beyond the last keyframe and clip uses an auto preset, extend keyframes cleanly
      const lastKf = Array.isArray(ov.keyframes) && ov.keyframes.length ? ov.keyframes[ov.keyframes.length - 1] : null;
      if (ov.preset && ov.preset !== 'manual' && lastKf && videoDur - lastKf.time > Math.max(2.5, (ov.intervalSec || 2) * 1.5) && videoDur > prevDur + 1) {
        const extra = generateOverlayKeyframes(ov, ov.preset, {
          duration: videoDur - lastKf.time,
          intervalSec: ov.intervalSec || 2.0,
          maxRotation: ov.maxRotation ?? 55,
          opacity: ov.opacity ?? 0.55,
          scale: ov.scale ?? 0.48,
          layerIndex: ov.layerIndex ?? 0
        })
          .filter((k) => k.time > 0.25)
          .map((k) => ({ ...k, time: Number((lastKf.time + k.time).toFixed(3)) }));
        ov.keyframes = sortOverlayKeyframes([...ov.keyframes, ...extra]);
      }
    }
  }

  getTotalDuration() {
    let maxEnd = this.getVideoDuration();
    const hasVideo = maxEnd > 0.05;
    for (const ov of (this.project.overlayClips || [])) {
      if (hasVideo && ov.fitToVideo) continue;
      if (ov.start + ov.duration > maxEnd) maxEnd = ov.start + ov.duration;
    }
    for (const t of this.project.textClips) {
      if (t.start + t.duration > maxEnd) maxEnd = t.start + t.duration;
    }
    for (const a of this.project.audioClips) {
      // Background music should fit the video length and never inflate export duration with black screen
      if (hasVideo && a.isBgm) continue;
      if (a.start + a.duration > maxEnd) maxEnd = a.start + a.duration;
    }
    return maxEnd;
  }

  getSelectedClip() {
    if (!this.selected) return null;
    if (this.selected.track === 'video') {
      return this.project.videoClips.find((c) => c.id === this.selected.id) || null;
    }
    if (this.selected.track === 'overlay') {
      return (this.project.overlayClips || []).find((c) => c.id === this.selected.id) || null;
    }
    if (this.selected.track === 'text') {
      return this.project.textClips.find((c) => c.id === this.selected.id) || null;
    }
    if (this.selected.track === 'audio') {
      return this.project.audioClips.find((c) => c.id === this.selected.id) || null;
    }
    return null;
  }

  // Compact state representation sent to Gemini / OpenAI
  getAiContextSnapshot() {
    const computed = this.getComputedVideoClips();
    return {
      aspectRatio: this.project.aspectRatio,
      globalFitMode: this.project.globalFitMode,
      template: this.project.template,
      bgVideo: this.project.bgVideo || createDefaultBgVideo(),
      voiceFilter: this.project.voiceFilter,
      playheadTime: Number(this.currentTime.toFixed(3)),
      totalDuration: Number(this.getTotalDuration().toFixed(3)),
      mediaPool: this.mediaPool.map((m, i) => ({
        mediaIndex: i,
        name: m.name,
        kind: m.kind,
        duration: Number((m.duration || 0).toFixed(3)),
        width: m.width || 0,
        height: m.height || 0
      })),
      videoClips: computed.map(({ clip, index, start, end, duration }) => ({
        clipIndex: index,
        name: clip.name,
        timelineStart: Number(start.toFixed(3)),
        timelineEnd: Number(end.toFixed(3)),
        timelineDuration: Number(duration.toFixed(3)),
        sourceTrimStart: Number(clip.trimStart.toFixed(3)),
        sourceTrimEnd: Number(clip.trimEnd.toFixed(3)),
        speed: clip.speed,
        fitMode: clip.fitMode,
        scale: clip.scale,
        effect: clip.effect,
        effectIntensity: clip.effectIntensity,
        transitionIn: clip.transitionIn,
        filter: clip.filter,
        volume: clip.volume,
        muted: clip.muted
      })),
      textClips: this.project.textClips.map((t, i) => ({
        index: i,
        text: t.text,
        start: Number(t.start.toFixed(3)),
        end: Number((t.start + t.duration).toFixed(3)),
        duration: Number(t.duration.toFixed(3)),
        position: t.position,
        style: t.style,
        color: t.color,
        isSubtitle: Boolean(t.isSubtitle)
      }))
    };
  }
}

export const store = new StudioStore();
