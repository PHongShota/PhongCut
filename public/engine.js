import { store, ASPECT_RATIOS, COLOR_FILTERS, TITLE_FONTS, STICKER_ASSETS, clamp, evaluateOverlayState, getTransitionSpec } from './state.js';

const BUILTIN_STICKER_SET = new Set(STICKER_ASSETS.map((s) => s.id));

function easeOutCubic(t) {
  return 1 - Math.pow(1 - clamp(t, 0, 1), 3);
}

function easeInOutQuad(t) {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
}

export class VideoEngine {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.mediaElements = new Map(); // clipId -> { el, mediaId, kind }
    this.overlayElements = new Map(); // overlayClipId -> { el, mediaId, kind }
    this.audioElements = new Map(); // audioClipId -> { el, mediaId }
    this.bgVideoElement = null; // { el, mediaId, kind }
    this.overlayHitBoxes = [];
    this.videoBoxSelected = false;
    this.videoBoxHandles = null;
    this.stealthHideOverlays = true;
    this.showOverlayGizmo = false;
    this.rafId = null;
    this.lastFrameMs = 0;
    this.onTimeUpdate = null;
    this.onHudUpdate = null;
    this.isExporting = false;
    this._beepCtx = null;
    this._beepOsc = null;
    this._beepGain = null;
    this._beepActive = false;
    this._vcCanvas = null;
    this._vcZoomCanvas = null;
    this._vcPixCanvas = null;
    this._stickerImages = new Map(); // assetId -> { img, loaded, failed }
    this._freezeFrameCache = new Map(); // key -> HTMLCanvasElement
    this._freezePending = new Set();
    this._voiceRack = null;
    this._voiceSources = new WeakMap();
    this.voiceBypass = false; // A/B live comparison toggle (true = hear original dry voice)
    this._transOverlayVideos = new Map(); // overlayFile -> HTMLVideoElement
    this._transSfxCtx = null;
    this._transSfxBuffers = new Map(); // sfxName -> AudioBuffer | 'loading' | null
    this._lastSfxFireAt = new Map(); // cutKey -> timestamp ms
  }

  getTransitionOverlayVideo(fileName) {
    if (!fileName) return null;
    let vid = this._transOverlayVideos.get(fileName);
    if (!vid) {
      vid = document.createElement('video');
      vid.src = `/assets/transitions/overlays/${encodeURIComponent(fileName)}`;
      vid.preload = 'auto';
      vid.muted = true;
      vid.playsInline = true;
      vid.crossOrigin = 'anonymous';
      this._transOverlayVideos.set(fileName, vid);
    }
    return vid;
  }

  playTransitionSfx(sfxName, volume = 0.25, cutKey = '') {
    if (!sfxName || sfxName === 'none' || store.masterMuted || this.isExporting) return;
    const nowMs = performance.now();
    if (cutKey && (nowMs - (this._lastSfxFireAt.get(cutKey) || 0)) < 350) return;
    if (cutKey) this._lastSfxFireAt.set(cutKey, nowMs);

    try {
      if (!this._transSfxCtx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        this._transSfxCtx = new AudioCtx();
      }
      if (this._transSfxCtx.state === 'suspended') {
        this._transSfxCtx.resume().catch(() => {});
      }
      const cached = this._transSfxBuffers.get(sfxName);
      if (cached && cached !== 'loading') {
        const src = this._transSfxCtx.createBufferSource();
        const gain = this._transSfxCtx.createGain();
        src.buffer = cached;
        gain.gain.value = clamp(Number(volume ?? 0.25), 0, 1);
        src.connect(gain).connect(this._transSfxCtx.destination);
        src.start();
        return;
      }
      if (cached === 'loading') return;
      this._transSfxBuffers.set(sfxName, 'loading');
      fetch(`/assets/transitions/sfx/${encodeURIComponent(sfxName)}.wav`)
        .then((r) => (r.ok ? r.arrayBuffer() : null))
        .then((ab) => (ab && this._transSfxCtx ? this._transSfxCtx.decodeAudioData(ab) : null))
        .then((buf) => {
          this._transSfxBuffers.set(sfxName, buf || null);
          if (buf && store.isPlaying && !store.masterMuted && !this.isExporting) {
            const src = this._transSfxCtx.createBufferSource();
            const gain = this._transSfxCtx.createGain();
            src.buffer = buf;
            gain.gain.value = clamp(Number(volume ?? 0.25), 0, 1);
            src.connect(gain).connect(this._transSfxCtx.destination);
            src.start();
          }
        })
        .catch(() => {
          this._transSfxBuffers.set(sfxName, null);
        });
    } catch { /* ignore */ }
  }

  // Real-time WebAudio Studio Voice FX Rack with true sample-accurate Dual-Delay Pitch Shifter, Mid-Side Vocal Focus, Broadcast EQ, Micro-Reverb, Haas 8ms & Pink Noise!
  ensureVoiceRack() {
    if (this._voiceRack) return this._voiceRack;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      const ctx = new AudioCtx();
      const input = ctx.createGain();

      // 1. Sample-accurate Dual-Delay Real-Time Pitch Shifter (decoupled from video speed!)
      const PITCH_WIN = 0.06; // 60ms crossfade window -> ultra-smooth at ±1.5%..±6%
      const sr = ctx.sampleRate;
      const rampA = ctx.createBuffer(1, sr, sr);
      const rampB = ctx.createBuffer(1, sr, sr);
      const fadeA = ctx.createBuffer(1, sr, sr);
      const fadeB = ctx.createBuffer(1, sr, sr);
      const rAD = rampA.getChannelData(0);
      const rBD = rampB.getChannelData(0);
      const fAD = fadeA.getChannelData(0);
      const fBD = fadeB.getChannelData(0);
      for (let i = 0; i < sr; i++) {
        const pA = i / sr;
        const pB = (pA + 0.5) % 1;
        rAD[i] = pA;
        rBD[i] = pB;
        fAD[i] = Math.sin(Math.PI * pA) ** 2;
        fBD[i] = Math.sin(Math.PI * pB) ** 2;
      }

      const pitchDry = ctx.createGain();
      pitchDry.gain.value = 1;
      const pitchWet = ctx.createGain();
      pitchWet.gain.value = 0;
      const pitchOut = ctx.createGain();

      const pDelayA = ctx.createDelay(0.2);
      const pDelayB = ctx.createDelay(0.2);
      pDelayA.delayTime.value = 0.004;
      pDelayB.delayTime.value = 0.004;
      const pGainA = ctx.createGain();
      const pGainB = ctx.createGain();
      pGainA.gain.value = 0;
      pGainB.gain.value = 0;
      const pScaleA = ctx.createGain();
      const pScaleB = ctx.createGain();
      pScaleA.gain.value = 0;
      pScaleB.gain.value = 0;

      const mkLoop = (buf) => {
        const s = ctx.createBufferSource();
        s.buffer = buf;
        s.loop = true;
        s.playbackRate.value = 0.001;
        s.start();
        return s;
      };
      const srcRampA = mkLoop(rampA);
      const srcRampB = mkLoop(rampB);
      const srcFadeA = mkLoop(fadeA);
      const srcFadeB = mkLoop(fadeB);
      srcRampA.connect(pScaleA); pScaleA.connect(pDelayA.delayTime);
      srcRampB.connect(pScaleB); pScaleB.connect(pDelayB.delayTime);
      srcFadeA.connect(pGainA.gain);
      srcFadeB.connect(pGainB.gain);

      input.connect(pitchDry);
      pitchDry.connect(pitchOut);
      input.connect(pDelayA); pDelayA.connect(pGainA); pGainA.connect(pitchWet);
      input.connect(pDelayB); pDelayB.connect(pGainB); pGainB.connect(pitchWet);
      pitchWet.connect(pitchOut);

      // 2. Mid-Side Vocal Focus stage (for bgm_swap live preview: boosts center vocal, attenuates stereo side BGM!)
      const msSplit = ctx.createChannelSplitter(2);
      const msMerge = ctx.createChannelMerger(2);
      const msDryGain = ctx.createGain();
      msDryGain.gain.value = 1;
      const msMidGain = ctx.createGain();
      msMidGain.gain.value = 0;
      const msOut = ctx.createGain();

      pitchOut.connect(msDryGain);
      msDryGain.connect(msOut);
      // Mono center sum (L*0.58 + R*0.58 -> both L & R cancels out-of-phase stereo instruments!)
      pitchOut.connect(msSplit);
      const midSum = ctx.createGain();
      midSum.gain.value = 0.58;
      msSplit.connect(midSum, 0);
      msSplit.connect(midSum, 1);
      midSum.connect(msMidGain);
      msMidGain.connect(msMerge, 0, 0);
      msMidGain.connect(msMerge, 0, 1);
      msMerge.connect(msOut);

      // 3. Broadcast EQ + Presence + Lowpass
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 10;

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 20000;

      const eqLow = ctx.createBiquadFilter();
      eqLow.type = 'peaking';
      eqLow.frequency.value = 165;
      eqLow.Q.value = 1.0;
      eqLow.gain.value = 0;

      const eqMid = ctx.createBiquadFilter();
      eqMid.type = 'peaking';
      eqMid.frequency.value = 500;
      eqMid.Q.value = 1.5;
      eqMid.gain.value = 0;

      const eqPresence = ctx.createBiquadFilter();
      eqPresence.type = 'peaking';
      eqPresence.frequency.value = 3500;
      eqPresence.Q.value = 1.1;
      eqPresence.gain.value = 0;

      const eqHigh = ctx.createBiquadFilter();
      eqHigh.type = 'peaking';
      eqHigh.frequency.value = 5600;
      eqHigh.Q.value = 0.85;
      eqHigh.gain.value = 0;

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = 0;
      comp.ratio.value = 1;
      comp.attack.value = 0.01;
      comp.release.value = 0.14;

      const makeupGain = ctx.createGain();
      makeupGain.gain.value = 1;

      // 4. Parallel ultra-short micro-reverb (18-22ms)
      const dryGain = ctx.createGain();
      dryGain.gain.value = 1;
      const revDelay1 = ctx.createDelay(0.1);
      revDelay1.delayTime.value = 0.019;
      const revDelay2 = ctx.createDelay(0.1);
      revDelay2.delayTime.value = 0.022;
      const revWet = ctx.createGain();
      revWet.gain.value = 0;

      // 5. Haas stereo delay (0-18ms on right channel)
      const splitter = ctx.createChannelSplitter(2);
      const merger = ctx.createChannelMerger(2);
      const haasRight = ctx.createDelay(0.05);
      haasRight.delayTime.value = 0;

      const sumBus = ctx.createGain();
      sumBus.gain.value = 1;

      // 6. Stereo Pink Noise Room Tone generator (Paul Kellet filter)
      const bufLen = ctx.sampleRate * 3;
      const noiseBuf = ctx.createBuffer(2, bufLen, ctx.sampleRate);
      for (let ch = 0; ch < 2; ch++) {
        const out = noiseBuf.getChannelData(ch);
        let b0 = 0; let b1 = 0; let b2 = 0; let b3 = 0; let b4 = 0; let b5 = 0; let b6 = 0;
        for (let i = 0; i < bufLen; i++) {
          const white = Math.random() * 2 - 1;
          b0 = 0.99886 * b0 + white * 0.0555179;
          b1 = 0.99332 * b1 + white * 0.0750759;
          b2 = 0.96900 * b2 + white * 0.1538520;
          b3 = 0.86650 * b3 + white * 0.3104856;
          b4 = 0.55000 * b4 + white * 0.5329522;
          b5 = -0.7616 * b5 - white * 0.0168980;
          out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
          b6 = white * 0.115926;
        }
      }
      const noiseSrc = ctx.createBufferSource();
      noiseSrc.buffer = noiseBuf;
      noiseSrc.loop = true;
      const noiseHp = ctx.createBiquadFilter();
      noiseHp.type = 'highpass';
      noiseHp.frequency.value = 60;
      const noiseLp = ctx.createBiquadFilter();
      noiseLp.type = 'lowpass';
      noiseLp.frequency.value = 4500;
      const noiseGain = ctx.createGain();
      noiseGain.gain.value = 0;
      noiseSrc.connect(noiseHp);
      noiseHp.connect(noiseLp);
      noiseLp.connect(noiseGain);
      noiseGain.connect(ctx.destination);
      noiseSrc.start();

      // Wire main chain
      msOut.connect(hp);
      hp.connect(lp);
      lp.connect(eqLow);
      eqLow.connect(eqMid);
      eqMid.connect(eqPresence);
      eqPresence.connect(eqHigh);
      eqHigh.connect(comp);
      comp.connect(makeupGain);

      makeupGain.connect(dryGain);
      dryGain.connect(sumBus);
      makeupGain.connect(revDelay1);
      makeupGain.connect(revDelay2);
      revDelay1.connect(revWet);
      revDelay2.connect(revWet);
      revWet.connect(sumBus);

      sumBus.connect(splitter);
      splitter.connect(merger, 0, 0);
      splitter.connect(haasRight, 1);
      haasRight.connect(merger, 0, 1);
      merger.connect(ctx.destination);

      this._voiceRack = {
        ctx, input, PITCH_WIN,
        pitchDry, pitchWet, pDelayA, pDelayB, pScaleA, pScaleB,
        srcRampA, srcRampB, srcFadeA, srcFadeB,
        msDryGain, msMidGain,
        hp, lp, eqLow, eqMid, eqPresence, eqHigh, comp, makeupGain,
        revDelay1, revDelay2, revWet, haasRight, noiseGain
      };
      return this._voiceRack;
    } catch {
      return null;
    }
  }

  attachVideoToVoiceRack(videoEl) {
    const rack = this.ensureVoiceRack();
    if (!rack || !videoEl || this._voiceSources.has(videoEl)) return;
    try {
      const src = rack.ctx.createMediaElementSource(videoEl);
      src.connect(rack.input);
      this._voiceSources.set(videoEl, src);
    } catch { /* ignore if cross-origin or already connected */ }
  }

  // Call inside user click handlers (Play, Preset card, A/B compare) so Chrome immediately unlocks AudioContext & connects all videos!
  ensureVoiceRackAndAttachAll(resumeCtx = true) {
    const rack = this.ensureVoiceRack();
    if (!rack) return;
    if (resumeCtx && rack.ctx.state === 'suspended') {
      rack.ctx.resume().catch(() => {});
    }
    for (const entry of this.mediaElements.values()) {
      if (entry.kind === 'video' && entry.el) {
        this.attachVideoToVoiceRack(entry.el);
      }
    }
    this.syncVoiceFilterChain(store.isPlaying);
  }

  syncVoiceFilterChain(playing = false) {
    const vf = store.project.voiceFilter || {};
    const preset = this.voiceBypass ? 'none' : (vf.preset || 'none');
    if (preset === 'none' && !this._voiceRack) return;
    const rack = this.ensureVoiceRack();
    if (!rack) return;
    if (playing && rack.ctx.state === 'suspended') {
      rack.ctx.resume().catch(() => {});
    }

    const t = rack.ctx.currentTime;
    // Defaults (transparent bypass)
    let pitchPct = 0;
    let msDry = 1; let msMid = 0;
    let hpFreq = 10; let lpFreq = 20000;
    let lowG = 0; let midG = 0; let presG = 0; let highG = 0;
    let compThr = 0; let compRatio = 1; let makeup = 1.0;
    let revWet = 0; let r1 = 0.019; let r2 = 0.022;
    let haasSec = 0;
    let noiseVol = 0;

    if (preset === 'podcast_pro') {
      pitchPct = Number.isFinite(Number(vf.pitchPct)) ? Number(vf.pitchPct) : -3;
      hpFreq = 75; lowG = 4.5; midG = -4.2; highG = 4.5;
      compThr = -22; compRatio = 3.5; makeup = 1.28;
    } else if (preset === 'anime_stealth') {
      pitchPct = Number.isFinite(Number(vf.pitchPct)) ? Number(vf.pitchPct) : 1.5;
      const rCenter = clamp(Number(vf.reverbMs) || 20, 16, 26);
      r1 = Math.max(0.012, (rCenter - 2) / 1000);
      r2 = (rCenter + 2) / 1000;
      revWet = 0.22;
      haasSec = clamp(Number(vf.haasMs ?? 8), 0, 18) / 1000;
    } else if (preset === 'punchy_comedy') {
      pitchPct = Number.isFinite(Number(vf.pitchPct)) ? Number(vf.pitchPct) : 3.5;
      hpFreq = 95; presG = 5.2; highG = 2.0;
      compThr = -20; compRatio = 3.2; makeup = 1.24;
    } else if (preset === 'bgm_swap') {
      pitchPct = Number.isFinite(Number(vf.pitchPct)) ? Number(vf.pitchPct) : -2;
      msDry = 0.32; msMid = 0.85; // Strong center-vocal focus (attenuates stereo side music live!)
      hpFreq = 90; lpFreq = 12500;
      lowG = 3.0; midG = -3.0; highG = 3.2;
      compThr = -22; compRatio = 2.8; makeup = 1.22;
    } else if (preset === 'ambient_bed') {
      pitchPct = Number.isFinite(Number(vf.pitchPct)) ? Number(vf.pitchPct) : 0;
      if (vf.dynaudnorm !== false) { compThr = -26; compRatio = 3.0; makeup = 1.32; }
      const db = clamp(Number(vf.noiseDb ?? -38), -44, -28);
      noiseVol = playing && !store.masterMuted ? Math.pow(10, db / 20) * 1.35 : 0;
    }

    // Apply real-time Pitch Shifter (exact ratio decoupled from video playbackRate!)
    const safePitchPct = clamp(pitchPct, -12, 12);
    const pitchRatio = clamp(1 + safePitchPct / 100, 0.85, 1.18);
    const rateDelta = 1 - pitchRatio; // >0 = pitch down (delay increases), <0 = pitch up (delay decreases)
    if (Math.abs(rateDelta) > 0.002) {
      const modFreq = Math.abs(rateDelta) / rack.PITCH_WIN;
      const baseD = rateDelta > 0 ? 0.004 : (0.004 + rack.PITCH_WIN);
      const scaleD = rateDelta > 0 ? rack.PITCH_WIN : -rack.PITCH_WIN;
      rack.pDelayA.delayTime.setTargetAtTime(baseD, t, 0.015);
      rack.pDelayB.delayTime.setTargetAtTime(baseD, t, 0.015);
      rack.pScaleA.gain.setTargetAtTime(scaleD, t, 0.015);
      rack.pScaleB.gain.setTargetAtTime(scaleD, t, 0.015);
      rack.srcRampA.playbackRate.setTargetAtTime(modFreq, t, 0.015);
      rack.srcRampB.playbackRate.setTargetAtTime(modFreq, t, 0.015);
      rack.srcFadeA.playbackRate.setTargetAtTime(modFreq, t, 0.015);
      rack.srcFadeB.playbackRate.setTargetAtTime(modFreq, t, 0.015);
      rack.pitchDry.gain.setTargetAtTime(0, t, 0.02);
      rack.pitchWet.gain.setTargetAtTime(1, t, 0.02);
    } else {
      rack.pitchDry.gain.setTargetAtTime(1, t, 0.02);
      rack.pitchWet.gain.setTargetAtTime(0, t, 0.02);
    }

    rack.msDryGain.gain.setTargetAtTime(msDry, t, 0.02);
    rack.msMidGain.gain.setTargetAtTime(msMid, t, 0.02);
    rack.hp.frequency.setTargetAtTime(hpFreq, t, 0.02);
    rack.lp.frequency.setTargetAtTime(lpFreq, t, 0.02);
    rack.eqLow.gain.setTargetAtTime(lowG, t, 0.02);
    rack.eqMid.gain.setTargetAtTime(midG, t, 0.02);
    rack.eqPresence.gain.setTargetAtTime(presG, t, 0.02);
    rack.eqHigh.gain.setTargetAtTime(highG, t, 0.02);
    rack.comp.threshold.setTargetAtTime(compThr, t, 0.02);
    rack.comp.ratio.setTargetAtTime(compRatio, t, 0.02);
    rack.makeupGain.gain.setTargetAtTime(makeup, t, 0.02);
    rack.revDelay1.delayTime.setTargetAtTime(r1, t, 0.02);
    rack.revDelay2.delayTime.setTargetAtTime(r2, t, 0.02);
    rack.revWet.gain.setTargetAtTime(revWet, t, 0.02);
    rack.haasRight.delayTime.setTargetAtTime(haasSec, t, 0.02);
    rack.noiseGain.gain.setTargetAtTime(noiseVol, t, 0.04);
  }

  getStickerImage(assetId) {
    if (!BUILTIN_STICKER_SET.has(assetId)) return null;
    let rec = this._stickerImages.get(assetId);
    if (!rec) {
      const img = new Image();
      rec = { img, loaded: false, failed: false };
      img.onload = () => {
        rec.loaded = true;
        if (!this.isExporting) this.renderCurrentFrame();
      };
      img.onerror = () => {
        rec.failed = true;
      };
      img.src = `/stickers/${assetId}.png`;
      this._stickerImages.set(assetId, rec);
    }
    return rec.loaded && !rec.failed ? rec.img : null;
  }

  captureCleanFreezeFrameAsync(clip, freezeSec, cacheKey) {
    if (this._freezePending.has(cacheKey) || this._freezeFrameCache.has(cacheKey)) return;
    const media = store.getMediaById(clip.mediaId);
    if (!media || media.kind !== 'video' || !media.url) return;
    this._freezePending.add(cacheKey);

    const v = document.createElement('video');
    v.src = media.url;
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.crossOrigin = 'anonymous';

    const cleanup = () => {
      this._freezePending.delete(cacheKey);
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch { /* ignore */ }
    };

    const grab = () => {
      try {
        const vw = v.videoWidth || 640;
        const vh = v.videoHeight || 360;
        const scale = Math.min(1, 1280 / Math.max(vw, vh));
        const cw = Math.max(2, Math.round(vw * scale));
        const ch = Math.max(2, Math.round(vh * scale));
        const c = document.createElement('canvas');
        c.width = cw;
        c.height = ch;
        c.getContext('2d').drawImage(v, 0, 0, cw, ch);
        this._freezeFrameCache.set(cacheKey, c);
        if (!this.isExporting) this.renderCurrentFrame();
      } catch { /* ignore */ }
      cleanup();
    };

    const timer = setTimeout(cleanup, 4000);
    v.addEventListener('seeked', () => { clearTimeout(timer); grab(); }, { once: true });
    v.addEventListener('error', () => { clearTimeout(timer); cleanup(); }, { once: true });
    v.addEventListener('loadeddata', () => {
      const safeT = clamp(freezeSec, 0, Math.max(0, (v.duration || freezeSec) - 0.04));
      if (Math.abs(v.currentTime - safeT) < 0.03) {
        clearTimeout(timer);
        grab();
      } else {
        try { v.currentTime = safeT; } catch { clearTimeout(timer); grab(); }
      }
    }, { once: true });
    v.load();
  }

  sampleBorderColor(vcCtx, workW, workH, x, y, w, h) {
    try {
      const pad = 4;
      const pts = [
        [x - pad, y + h * 0.25], [x - pad, y + h * 0.75],
        [x + w + pad, y + h * 0.25], [x + w + pad, y + h * 0.75],
        [x + w * 0.25, y - pad], [x + w * 0.75, y - pad],
        [x + w * 0.25, y + h + pad], [x + w * 0.75, y + h + pad]
      ];
      let r = 0; let g = 0; let b = 0; let cnt = 0;
      for (const [px, py] of pts) {
        const ix = Math.round(clamp(px, 0, workW - 1));
        const iy = Math.round(clamp(py, 0, workH - 1));
        const d = vcCtx.getImageData(ix, iy, 1, 1).data;
        r += d[0]; g += d[1]; b += d[2]; cnt += 1;
      }
      if (cnt > 0) {
        return `rgb(${Math.round(r / cnt)}, ${Math.round(g / cnt)}, ${Math.round(b / cnt)})`;
      }
    } catch { /* ignore */ }
    return '#FFFFFF';
  }

  getActiveVisualCensors(clip, localTime) {
    const list = clip?.visualCensors;
    if (!Array.isArray(list) || list.length === 0) return [];
    const speed = clamp(clip.speed || 1, 0.25, 4);
    const srcTime = (Number(clip.trimStart) || 0) + localTime * speed;
    return list.filter((vc) => vc && vc.enabled !== false && srcTime >= vc.start && srcTime < vc.end);
  }

  composeVisualCensoredFrame(clip, localTime, srcW, srcH, rawDrawFn, sampleOverride, el) {
    const list = Array.isArray(clip?.visualCensors) ? clip.visualCensors : [];
    const remixList = Array.isArray(clip?.visualRemixes) ? clip.visualRemixes : [];
    if (list.length === 0 && remixList.length === 0) return null;
    const speed = clamp(clip.speed || 1, 0.25, 4);
    const srcTime = (Number(clip.trimStart) || 0) + localTime * speed;

    // Opportunistically snapshot clean frame strictly BEFORE entering any freeze_zoom window (start - 0.15s) during playback
    if (!sampleOverride && el && el.videoWidth > 0 && list.length > 0) {
      for (const vc of list) {
        if (!vc || vc.enabled === false || vc.action !== 'freeze_zoom') continue;
        const freezeSec = Math.max(0, vc.freeze_at ?? (vc.start - 0.15));
        const cacheKey = `${clip.mediaId}_${freezeSec.toFixed(2)}`;
        if (!this._freezeFrameCache.has(cacheKey) && srcTime <= vc.start - 0.08 && Math.abs(srcTime - freezeSec) <= 0.14) {
          const scale = Math.min(1, 1280 / Math.max(srcW, srcH));
          const c = document.createElement('canvas');
          c.width = Math.max(2, Math.round(srcW * scale));
          c.height = Math.max(2, Math.round(srcH * scale));
          try {
            c.getContext('2d').drawImage(el, 0, 0, c.width, c.height);
            this._freezeFrameCache.set(cacheKey, c);
          } catch { /* ignore */ }
        }
      }
    }

    const activeVcs = list.filter((vc) => vc && vc.enabled !== false && srcTime >= vc.start && srcTime < vc.end);
    const activeRemix = remixList.find((vr) => vr && vr.enabled !== false && srcTime >= vr.start && srcTime < vr.end) || null;
    if (activeVcs.length === 0 && !activeRemix) return null;

    const workScale = Math.min(1, 1280 / Math.max(srcW, srcH));
    const workW = Math.max(2, Math.round(srcW * workScale));
    const workH = Math.max(2, Math.round(srcH * workScale));

    if (!this._vcCanvas) this._vcCanvas = document.createElement('canvas');
    if (this._vcCanvas.width !== workW || this._vcCanvas.height !== workH) {
      this._vcCanvas.width = workW;
      this._vcCanvas.height = workH;
    }
    const vcCtx = this._vcCanvas.getContext('2d');
    vcCtx.save();
    vcCtx.setTransform(1, 0, 0, 1, 0, 0);
    vcCtx.filter = 'none';
    vcCtx.globalAlpha = 1;
    vcCtx.clearRect(0, 0, workW, workH);

    // 1. Check freeze_zoom first (replaces sensitive frames with clean frozen frame + smooth zoom)
    const activeFreeze = activeVcs.find((vc) => vc.action === 'freeze_zoom');
    if (activeFreeze) {
      const progress = clamp((srcTime - activeFreeze.start) / Math.max(0.05, activeFreeze.end - activeFreeze.start), 0, 1);
      const zFrom = clamp(Number(activeFreeze.zoom_from) || 1.0, 1.0, 1.5);
      const zTo = clamp(Number(activeFreeze.zoom_to) || 1.08, 1.0, 1.5);
      const z = zFrom + (zTo - zFrom) * progress;
      const fx = clamp(Number(activeFreeze.focus_x ?? 0.5), 0, 1);
      const fy = clamp(Number(activeFreeze.focus_y ?? 0.5), 0, 1);

      if (sampleOverride) {
        // WebCodecs export already decoded the exact clean frame at freezeSec!
        rawDrawFn(vcCtx, 0, 0, workW, workH);
        const cw = workW / z;
        const ch = workH / z;
        const cx = clamp(fx * workW - cw / 2, 0, workW - cw);
        const cy = clamp(fy * workH - ch / 2, 0, workH - ch);
        if (!this._vcZoomCanvas) this._vcZoomCanvas = document.createElement('canvas');
        if (this._vcZoomCanvas.width !== workW || this._vcZoomCanvas.height !== workH) {
          this._vcZoomCanvas.width = workW;
          this._vcZoomCanvas.height = workH;
        }
        const zCtx = this._vcZoomCanvas.getContext('2d');
        zCtx.clearRect(0, 0, workW, workH);
        zCtx.drawImage(this._vcCanvas, cx, cy, cw, ch, 0, 0, workW, workH);
        vcCtx.restore();
        return this._vcZoomCanvas;
      }

      const freezeSec = Math.max(0, activeFreeze.freeze_at ?? (activeFreeze.start - 0.15));
      const cacheKey = `${clip.mediaId}_${freezeSec.toFixed(2)}`;
      const cachedFrame = this._freezeFrameCache.get(cacheKey);
      if (cachedFrame) {
        const cw = cachedFrame.width / z;
        const ch = cachedFrame.height / z;
        const cx = clamp(fx * cachedFrame.width - cw / 2, 0, cachedFrame.width - cw);
        const cy = clamp(fy * cachedFrame.height - ch / 2, 0, cachedFrame.height - ch);
        vcCtx.drawImage(cachedFrame, cx, cy, cw, ch, 0, 0, workW, workH);
      } else {
        // Trigger clean background frame grab and keep sensitive frame safely blurred until ready
        this.captureCleanFreezeFrameAsync(clip, freezeSec, cacheKey);
        vcCtx.filter = 'blur(28px) brightness(0.45)';
        rawDrawFn(vcCtx, 0, 0, workW, workH);
        vcCtx.filter = 'none';
      }
      vcCtx.restore();
      return this._vcCanvas;
    }

    // 2. Draw raw source frame onto scratch canvas
    rawDrawFn(vcCtx, 0, 0, workW, workH);

    // 3. Apply all active spatial overlays (patch, box_blur, sticker) in source-video space
    for (const vc of activeVcs) {
      if (vc.action === 'patch') {
        const px = vc.x * workW;
        const py = vc.y * workH;
        const pw = Math.max(4, vc.w * workW);
        const ph = Math.max(4, vc.h * workH);
        const fill = vc.color === 'auto'
          ? this.sampleBorderColor(vcCtx, workW, workH, px, py, pw, ph)
          : (vc.color || '#FFFFFF');
        const rad = Math.min(pw, ph) * clamp(Number(vc.radius ?? 0.12), 0, 0.5);
        vcCtx.save();
        vcCtx.fillStyle = fill;
        vcCtx.beginPath();
        vcCtx.roundRect(px, py, pw, ph, rad);
        vcCtx.fill();
        if (vc.text) {
          const isDark = /^#0[0-5]|^rgb\(\s*[0-8]?\d\s*,/i.test(fill);
          vcCtx.fillStyle = vc.text_color || (isDark ? '#FFFFFF' : '#111111');
          const fs = Math.max(12, Math.min(ph * 0.55, pw / Math.max(1, vc.text.length * 0.62)));
          vcCtx.font = `900 ${Math.round(fs)}px Impact, "Arial Black", sans-serif`;
          vcCtx.textAlign = 'center';
          vcCtx.textBaseline = 'middle';
          vcCtx.fillText(vc.text, px + pw / 2, py + ph / 2);
        }
        vcCtx.restore();
      } else if (vc.action === 'box_blur') {
        const bx = Math.max(0, Math.round(vc.x * workW));
        const by = Math.max(0, Math.round(vc.y * workH));
        const bw = Math.min(workW - bx, Math.max(8, Math.round(vc.w * workW)));
        const bh = Math.min(workH - by, Math.max(8, Math.round(vc.h * workH)));
        vcCtx.save();
        vcCtx.beginPath();
        vcCtx.roundRect(bx, by, bw, bh, Math.min(bw, bh) * 0.08);
        vcCtx.clip();
        if (vc.mode === 'pixelate') {
          const pw = Math.max(4, Math.round(bw / 12));
          const ph = Math.max(4, Math.round(bh / 12));
          if (!this._vcPixCanvas) this._vcPixCanvas = document.createElement('canvas');
          this._vcPixCanvas.width = pw;
          this._vcPixCanvas.height = ph;
          const pCtx = this._vcPixCanvas.getContext('2d');
          pCtx.imageSmoothingEnabled = true;
          pCtx.clearRect(0, 0, pw, ph);
          pCtx.drawImage(this._vcCanvas, bx, by, bw, bh, 0, 0, pw, ph);
          vcCtx.imageSmoothingEnabled = false;
          vcCtx.drawImage(this._vcPixCanvas, 0, 0, pw, ph, bx, by, bw, bh);
        } else {
          const blurPx = Math.max(4, Math.round((Number(vc.sigma) || 18) * (workW / 1280) * 0.85));
          vcCtx.filter = `blur(${blurPx}px)`;
          rawDrawFn(vcCtx, 0, 0, workW, workH);
        }
        vcCtx.restore();
      } else if (vc.action === 'sticker') {
        const sx = vc.x * workW;
        const sy = vc.y * workH;
        const sw = Math.max(12, vc.w * workW);
        const sh = Math.max(12, vc.h * workH);
        const img = this.getStickerImage(vc.asset);
        vcCtx.save();
        if (img) {
          // Preserve native image aspect ratio (1:1 for emojis) centered inside [x, y, w, h] so stickers never stretch wide!
          const natW = img.naturalWidth || 256;
          const natH = img.naturalHeight || 256;
          const fit = Math.min(sw / natW, sh / natH);
          const drawW = Math.max(12, natW * fit);
          const drawH = Math.max(12, natH * fit);
          const drawX = sx + (sw - drawW) / 2;
          const drawY = sy + (sh - drawH) / 2;
          vcCtx.drawImage(img, drawX, drawY, drawW, drawH);
        } else {
          // Custom emoji or text fallback sticker (centered 1:1 square)
          const side = Math.max(12, Math.min(sw, sh));
          const drawX = sx + (sw - side) / 2;
          const drawY = sy + (sh - side) / 2;
          vcCtx.fillStyle = '#ffd60a';
          vcCtx.strokeStyle = '#111111';
          vcCtx.lineWidth = Math.max(3, Math.round(side * 0.06));
          vcCtx.beginPath();
          vcCtx.roundRect(drawX, drawY, side, side, side * 0.22);
          vcCtx.fill();
          vcCtx.stroke();
          const label = BUILTIN_STICKER_SET.has(vc.asset) ? '🤬' : (vc.asset || '🤬');
          const fs = Math.max(14, Math.round(side * 0.62));
          vcCtx.font = `900 ${fs}px "Segoe UI Emoji", "Apple Color Emoji", Impact, sans-serif`;
          vcCtx.fillStyle = '#111111';
          vcCtx.textAlign = 'center';
          vcCtx.textBaseline = 'middle';
          vcCtx.fillText(label, drawX + side / 2, drawY + side / 2);
        }
        vcCtx.restore();
      }
    }

    // 4. Apply zoom_crop (crops zoomed safe focus window out of source space, pushing banned edge off-screen!)
    let resultCanvas = this._vcCanvas;
    const activeZoom = activeVcs.find((vc) => vc.action === 'zoom_crop');
    if (activeZoom) {
      const z = clamp(Number(activeZoom.zoom) || 1.32, 1.05, 3.0);
      const cw = workW / z;
      const ch = workH / z;
      const cx = clamp((activeZoom.focus_x ?? 0.5) * workW - cw / 2, 0, workW - cw);
      const cy = clamp((activeZoom.focus_y ?? 0.5) * workH - ch / 2, 0, workH - ch);
      if (!this._vcZoomCanvas) this._vcZoomCanvas = document.createElement('canvas');
      if (this._vcZoomCanvas.width !== workW || this._vcZoomCanvas.height !== workH) {
        this._vcZoomCanvas.width = workW;
        this._vcZoomCanvas.height = workH;
      }
      const zCtx = this._vcZoomCanvas.getContext('2d');
      zCtx.clearRect(0, 0, workW, workH);
      zCtx.drawImage(this._vcCanvas, cx, cy, cw, ch, 0, 0, workW, workH);
      resultCanvas = this._vcZoomCanvas;
    }

    // 5. Apply visual_remix (v5.3) AFTER visual_censor & BEFORE 9:16 canvas / Title / Sub / Watermark!
    if (activeRemix) {
      if (!this._vcRemixCanvas) this._vcRemixCanvas = document.createElement('canvas');
      if (this._vcRemixCanvas.width !== workW || this._vcRemixCanvas.height !== workH) {
        this._vcRemixCanvas.width = workW;
        this._vcRemixCanvas.height = workH;
      }
      const rCtx = this._vcRemixCanvas.getContext('2d');
      rCtx.save();
      rCtx.setTransform(1, 0, 0, 1, 0, 0);
      rCtx.clearRect(0, 0, workW, workH);

      const prog = clamp((srcTime - activeRemix.start) / Math.max(0.05, activeRemix.end - activeRemix.start), 0, 1);
      const doFlip = activeRemix.action === 'hflip' || activeRemix.action === 'hflip_pan';
      let z = 1.06;
      let panFrac = 0.5;
      if (activeRemix.action === 'hflip') {
        z = clamp(Number(activeRemix.zoom) || 1.06, 1.0, 1.35);
      } else if (activeRemix.action === 'hflip_pan') {
        z = clamp(Number(activeRemix.zoom) || 1.07, 1.03, 1.35);
        panFrac = activeRemix.pan === 'right_to_left' ? (1 - prog) : prog;
      } else {
        const isOut = activeRemix.action === 'micro_zoom_out';
        const zFrom = clamp(Number(activeRemix.from) || (isOut ? 1.07 : 1.0), 1.0, 1.40);
        const zTo = clamp(Number(activeRemix.to) || (isOut ? 1.0 : 1.07), 1.0, 1.40);
        z = zFrom + (zTo - zFrom) * prog;
      }

      const drawW = workW * z;
      const drawH = workH * z;
      const dx = -(drawW - workW) * panFrac;
      const dy = -(drawH - workH) * 0.5;
      if (doFlip) {
        rCtx.translate(workW, 0);
        rCtx.scale(-1, 1);
      }
      rCtx.drawImage(resultCanvas, dx, dy, drawW, drawH);
      rCtx.restore();
      resultCanvas = this._vcRemixCanvas;
    }

    vcCtx.restore();
    return resultCanvas;
  }

  syncBeepAudio(t, playing) {
    const beeps = store.project.beepRanges || [];
    const shouldBeep = Boolean(
      playing &&
      !store.masterMuted &&
      !this.isExporting &&
      beeps.some((b) => b && b.enabled !== false && t >= Number(b.start) && t <= Number(b.end))
    );
    if (shouldBeep) {
      try {
        if (!this._beepCtx) {
          const AudioCtx = window.AudioContext || window.webkitAudioContext;
          if (!AudioCtx) return;
          this._beepCtx = new AudioCtx();
          this._beepOsc = this._beepCtx.createOscillator();
          this._beepGain = this._beepCtx.createGain();
          this._beepOsc.type = 'sine';
          this._beepOsc.frequency.value = 1000;
          this._beepGain.gain.setValueAtTime(0.0001, this._beepCtx.currentTime);
          this._beepOsc.connect(this._beepGain).connect(this._beepCtx.destination);
          this._beepOsc.start();
        }
        if (this._beepCtx.state === 'suspended') {
          this._beepCtx.resume().catch(() => {});
        }
        if (!this._beepActive) {
          const vol = clamp(Number(store.project.censorConfig?.beepVolume ?? 0.4), 0.05, 1.0);
          const now = this._beepCtx.currentTime;
          this._beepGain.gain.cancelScheduledValues(now);
          this._beepGain.gain.setTargetAtTime(vol, now, 0.008);
          this._beepActive = true;
        }
      } catch { /* ignore Web Audio errors */ }
    } else if (this._beepActive && this._beepCtx && this._beepGain) {
      try {
        const now = this._beepCtx.currentTime;
        this._beepGain.gain.cancelScheduledValues(now);
        this._beepGain.gain.setTargetAtTime(0.0001, now, 0.008);
      } catch { /* ignore */ }
      this._beepActive = false;
    }
  }

  getCanvasDimensions(hd = false) {
    const spec = ASPECT_RATIOS[store.project.aspectRatio] || ASPECT_RATIOS['9:16'];
    return {
      width: hd ? spec.hdWidth : spec.width,
      height: hd ? spec.hdHeight : spec.height
    };
  }

  resizeCanvasToAspect() {
    const { width, height } = this.getCanvasDimensions(false);
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
  }

  syncMediaPool() {
    const activeVideoIds = new Set(store.project.videoClips.map((c) => c.id));
    for (const [id, entry] of this.mediaElements.entries()) {
      if (!activeVideoIds.has(id)) {
        if (entry.kind === 'video') {
          entry.el.pause();
          entry.el.removeAttribute('src');
          entry.el.load();
        }
        this.mediaElements.delete(id);
      }
    }

    for (const clip of store.project.videoClips) {
      const media = store.getMediaById(clip.mediaId);
      if (!media) continue;
      const existing = this.mediaElements.get(clip.id);
      if (existing && existing.mediaId === media.id) continue;

      if (media.kind === 'image') {
        const img = new Image();
        img.src = media.url;
        img.onload = () => { if (!store.isPlaying) this.renderCurrentFrame(); };
        this.mediaElements.set(clip.id, { el: img, mediaId: media.id, kind: 'image' });
      } else {
        const video = document.createElement('video');
        video.src = media.url;
        video.preload = 'auto';
        video.playsInline = true;
        video.crossOrigin = 'anonymous';
        video.addEventListener('seeked', () => {
          if (!store.isPlaying && !this.isExporting) this.renderCurrentFrame();
        });
        video.addEventListener('loadeddata', () => {
          if (!store.isPlaying && !this.isExporting) this.renderCurrentFrame();
        });
        this.mediaElements.set(clip.id, { el: video, mediaId: media.id, kind: 'video' });
      }
    }

    const activeAudioIds = new Set(store.project.audioClips.map((a) => a.id));
    for (const [id, entry] of this.audioElements.entries()) {
      if (!activeAudioIds.has(id)) {
        entry.el.pause();
        entry.el.removeAttribute('src');
        this.audioElements.delete(id);
      }
    }

    for (const aClip of store.project.audioClips) {
      const media = store.getMediaById(aClip.mediaId);
      if (!media) continue;
      const existing = this.audioElements.get(aClip.id);
      if (existing && existing.mediaId === media.id) continue;
      const audio = document.createElement('audio');
      audio.src = media.url;
      audio.preload = 'auto';
      this.audioElements.set(aClip.id, { el: audio, mediaId: media.id, kind: 'audio' });
    }

    const overlayClips = Array.isArray(store.project.overlayClips) ? store.project.overlayClips : [];
    const activeOverlayIds = new Set(overlayClips.map((o) => o.id));
    for (const [id, entry] of this.overlayElements.entries()) {
      if (!activeOverlayIds.has(id)) {
        if (entry.kind === 'video') {
          entry.el.pause();
          entry.el.removeAttribute('src');
          entry.el.load();
        }
        this.overlayElements.delete(id);
      }
    }

    for (const ov of overlayClips) {
      const media = store.getMediaById(ov.mediaId);
      if (!media) continue;
      const existing = this.overlayElements.get(ov.id);
      if (existing && existing.mediaId === media.id) continue;

      if (media.kind === 'image') {
        const img = new Image();
        img.src = media.url;
        img.onload = () => { if (!store.isPlaying && !this.isExporting) this.renderCurrentFrame(); };
        this.overlayElements.set(ov.id, { el: img, mediaId: media.id, kind: 'image' });
      } else {
        const video = document.createElement('video');
        video.src = media.url;
        video.preload = 'auto';
        video.muted = true;
        video.loop = true;
        video.playsInline = true;
        video.crossOrigin = 'anonymous';
        video.addEventListener('seeked', () => {
          if (!store.isPlaying && !this.isExporting) this.renderCurrentFrame();
        });
        video.addEventListener('loadeddata', () => {
          if (!store.isPlaying && !this.isExporting) this.renderCurrentFrame();
        });
        this.overlayElements.set(ov.id, { el: video, mediaId: media.id, kind: 'video' });
      }
    }

    // Background video element (spans across ALL cut Parts, auto-looped & muted)
    const bgCfg = store.project.bgVideo;
    const bgMedia = bgCfg?.enabled && bgCfg?.mediaId ? store.getMediaById(bgCfg.mediaId) : null;
    if (!bgMedia || bgMedia.kind !== 'video') {
      if (this.bgVideoElement) {
        try {
          this.bgVideoElement.el.pause();
          this.bgVideoElement.el.removeAttribute('src');
          this.bgVideoElement.el.load();
        } catch { /* ignore */ }
        this.bgVideoElement = null;
      }
    } else if (!this.bgVideoElement || this.bgVideoElement.mediaId !== bgMedia.id) {
      if (this.bgVideoElement) {
        try {
          this.bgVideoElement.el.pause();
          this.bgVideoElement.el.removeAttribute('src');
          this.bgVideoElement.el.load();
        } catch { /* ignore */ }
      }
      const video = document.createElement('video');
      video.src = bgMedia.url;
      video.preload = 'auto';
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.crossOrigin = 'anonymous';
      video.addEventListener('seeked', () => {
        if (!store.isPlaying && !this.isExporting) this.renderCurrentFrame();
      });
      video.addEventListener('loadeddata', () => {
        if (!store.isPlaying && !this.isExporting) this.renderCurrentFrame();
      });
      this.bgVideoElement = { el: video, mediaId: bgMedia.id, kind: 'video' };
    }
  }

  pauseAllMedia() {
    for (const { el, kind } of this.mediaElements.values()) {
      if (kind === 'video' && !el.paused) el.pause();
    }
    for (const { el, kind } of this.overlayElements.values()) {
      if (kind === 'video' && !el.paused) el.pause();
    }
    for (const { el } of this.audioElements.values()) {
      if (!el.paused) el.pause();
    }
    if (this.bgVideoElement?.el && !this.bgVideoElement.el.paused) {
      this.bgVideoElement.el.pause();
    }
  }

  play() {
    const total = store.getTotalDuration();
    if (total <= 0) return;
    if (store.currentTime >= total - 0.03) {
      store.currentTime = 0;
    }
    store.isPlaying = true;
    this.syncMediaPool();
    if (store.project.voiceFilter?.preset && store.project.voiceFilter.preset !== 'none') {
      this.ensureVoiceRackAndAttachAll(true);
    } else if (this._voiceRack) {
      this.syncVoiceFilterChain(true);
    }
    this.lastFrameMs = performance.now();
    store.emit('playback');
    this.tick();
  }

  pause() {
    store.isPlaying = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.pauseAllMedia();
    this.syncBeepAudio(store.currentTime, false);
    this.syncVoiceFilterChain(false);
    store.emit('playback');
    this.renderCurrentFrame();
  }

  togglePlay() {
    if (store.isPlaying) this.pause();
    else this.play();
  }

  seek(timeSec) {
    const total = store.getTotalDuration();
    store.currentTime = clamp(timeSec, 0, Math.max(0, total));
    this.syncMediaPool();
    this.syncElementsAtTime(store.currentTime, store.isPlaying);
    this.renderCurrentFrame();
    if (this.onTimeUpdate) this.onTimeUpdate(store.currentTime);
  }

  tick = () => {
    if (!store.isPlaying) return;
    const now = performance.now();
    const rawDt = Math.max(0, (now - this.lastFrameMs) / 1000);
    this.lastFrameMs = now;

    const total = store.getTotalDuration();
    let nextTime = store.currentTime + Math.min(0.25, rawDt);

    // Master audio/video clock sync: keep subtitles & playhead locked to the actual spoken video audio!
    const computed = store.getComputedVideoClips();
    const curItem = computed.find((item) => store.currentTime >= item.start && store.currentTime < item.end);
    if (curItem) {
      const entry = this.mediaElements.get(curItem.clip.id);
      if (entry && entry.kind === 'video') {
        const video = entry.el;
        if (!video.paused && !video.seeking && video.readyState >= 2) {
          const speed = clamp(curItem.clip.speed || 1, 0.25, 4);
          const mediaTimelineTime = curItem.start + (video.currentTime - curItem.clip.trimStart) / speed;
          // Follow video's real audio clock whenever it is valid inside this clip
          if (
            Number.isFinite(mediaTimelineTime) &&
            mediaTimelineTime >= curItem.start - 0.05 &&
            mediaTimelineTime <= curItem.end + 0.05 &&
            mediaTimelineTime >= store.currentTime - 0.04
          ) {
            nextTime = clamp(mediaTimelineTime, curItem.start, curItem.end);
          }
        }
      }
    }

    store.currentTime = nextTime;
    if (store.currentTime >= total) {
      store.currentTime = total;
      this.pause();
      if (this.onTimeUpdate) this.onTimeUpdate(store.currentTime);
      return;
    }

    this.syncElementsAtTime(store.currentTime, true);
    this.renderCurrentFrame();
    if (this.onTimeUpdate) this.onTimeUpdate(store.currentTime);
    this.rafId = requestAnimationFrame(this.tick);
  };

  // Syncs video & audio DOM elements to timeline time t
  syncElementsAtTime(t, playing) {
    const computed = store.getComputedVideoClips();
    const activeIds = new Set();

    // Find current clip and potentially outgoing clip during transition
    for (let i = 0; i < computed.length; i++) {
      const item = computed[i];
      const { clip, start, end, duration } = item;
      const inRange = t >= start && t < end;
      const nextItem = computed[i + 1];
      let inNextTransition = false;
      if (nextItem) {
        const nextSpec = getTransitionSpec(nextItem.clip.transitionIn, i + 1);
        if (nextSpec.type !== 'none') {
          const td = Math.min(nextSpec.duration, nextItem.duration / 3, duration / 3);
          if (t >= nextItem.start && t < nextItem.start + td) {
            inNextTransition = true;
          }
        }
      }

      if (!inRange && !inNextTransition) continue;
      activeIds.add(clip.id);

      const entry = this.mediaElements.get(clip.id);
      if (!entry || entry.kind !== 'video') continue;
      const video = entry.el;

      const localTime = inRange ? t - start : Math.min(duration, t - start);
      const targetSrcTime = clamp(clip.trimStart + localTime * clip.speed, clip.trimStart, clip.trimEnd);

      const inMuteRange =
        Array.isArray(clip.muteRanges) &&
        clip.muteRanges.some(([ms, me]) => targetSrcTime >= ms && targetSrcTime <= me);
      const inBeepRange = (store.project.beepRanges || []).some(
        (b) => b && b.enabled !== false && t >= Number(b.start) && t <= Number(b.end)
      );

      // Use zero-latency volume ducking for beep/mute ranges instead of toggling video.muted,
      // which avoids Chrome's 200-400ms audio pipeline dropout after unmuting!
      video.muted = Boolean(store.masterMuted || clip.muted || !inRange);
      video.volume = (inMuteRange || inBeepRange) ? 0 : clamp(clip.volume ?? 1, 0, 1);
      video.playbackRate = clamp(clip.speed || 1, 0.25, 4);
      if (store.project.voiceFilter?.preset && store.project.voiceFilter.preset !== 'none') {
        this.attachVideoToVoiceRack(video);
      }

      if (playing && inRange) {
        if (Math.abs(video.currentTime - targetSrcTime) > 0.14) {
          try { video.currentTime = targetSrcTime; } catch { /* ignore */ }
        }
        if (video.paused && video.readyState >= 2) {
          video.play().catch(() => {});
        }
      } else {
        if (!video.paused) video.pause();
        if (Math.abs(video.currentTime - targetSrcTime) > 0.025) {
          try { video.currentTime = targetSrcTime; } catch { /* ignore */ }
        }
      }
    }

    for (const [id, entry] of this.mediaElements.entries()) {
      if (entry.kind === 'video' && !activeIds.has(id) && !entry.el.paused) {
        entry.el.pause();
      }
    }

    // Audio tracks (including looping BGM!)
    for (const aClip of store.project.audioClips) {
      const entry = this.audioElements.get(aClip.id);
      if (!entry) continue;
      const audio = entry.el;
      const inRange = t >= aClip.start && t < aClip.start + aClip.duration;
      if (inRange) {
        const rawDur = Number.isFinite(audio.duration) && audio.duration > 0.1 ? audio.duration : 0;
        const rawPos = (aClip.trimStart || 0) + (t - aClip.start);
        const targetTime = aClip.loop && rawDur > 0 ? rawPos % rawDur : rawPos;
        audio.loop = Boolean(aClip.loop);
        audio.muted = Boolean(store.masterMuted || aClip.muted);
        const bgmOverride = aClip.isBgm && store.project.voiceFilter?.preset === 'bgm_swap'
          ? clamp(Number(store.project.voiceFilter.bgmVol ?? 0.1), 0.04, 0.35)
          : null;
        audio.volume = clamp(bgmOverride !== null ? bgmOverride : (aClip.volume ?? 0.8), 0, 1);
        if (playing) {
          if (Math.abs(audio.currentTime - targetTime) > 0.18) {
            try { audio.currentTime = targetTime; } catch { /* ignore */ }
          }
          if (audio.paused && audio.readyState >= 2) {
            audio.play().catch(() => {});
          }
        } else {
          if (!audio.paused) audio.pause();
          try { audio.currentTime = targetTime; } catch { /* ignore */ }
        }
      } else if (!audio.paused) {
        audio.pause();
      }
    }

    this.syncBeepAudio(t, playing);
    this.syncVoiceFilterChain(playing);

    // Trigger transition SFX & sync Group B overlay videos right around cut boundaries!
    for (let i = 1; i < computed.length; i++) {
      const item = computed[i];
      const spec = getTransitionSpec(item.clip.transitionIn, i);
      if (spec.type === 'none') continue;
      const cutT = item.start;
      const sfxTriggerT = spec.group === 'B' ? Math.max(0, cutT - spec.duration / 2) : cutT;
      if (playing && spec.sfx && t >= sfxTriggerT && t <= sfxTriggerT + 0.08) {
        this.playTransitionSfx(spec.sfx, spec.sfxVolume, `${item.clip.id}_${spec.type}`);
      }
      if (spec.group === 'B' && spec.overlay) {
        const ovVid = this.getTransitionOverlayVideo(spec.overlay);
        if (ovVid) {
          const ovS = cutT - spec.duration / 2;
          const ovE = cutT + spec.duration / 2;
          if (t >= ovS - 0.05 && t <= ovE + 0.05) {
            const ovLocal = clamp(t - ovS, 0, Math.max(0.02, (ovVid.duration || 0.5) - 0.01));
            if (Math.abs((ovVid.currentTime || 0) - ovLocal) > 0.04) {
              try { ovVid.currentTime = ovLocal; } catch { /* ignore */ }
            }
          }
        }
      }
    }

    // Sync animated keyframe overlay video elements (always muted, auto-looped)
    const overlayClips = Array.isArray(store.project.overlayClips) ? store.project.overlayClips : [];
    for (const ov of overlayClips) {
      const entry = this.overlayElements.get(ov.id);
      if (!entry || entry.kind !== 'video') continue;
      const video = entry.el;
      const inRange = ov.enabled !== false && t >= ov.start && t < ov.start + ov.duration;
      video.muted = true;
      if (inRange) {
        const speed = clamp(Number(ov.speed) || 1, 0.25, 16);
        const rawDur = Number.isFinite(video.duration) && video.duration > 0.1 ? video.duration : 0;
        const rawPos = (Number(ov.trimStart) || 0) + (t - ov.start) * speed;
        const targetTime = ov.loop !== false && rawDur > 0 ? (rawPos % rawDur) : clamp(rawPos, 0, Math.max(0.05, rawDur - 0.04));
        video.loop = ov.loop !== false;
        try { video.playbackRate = clamp(speed, 0.25, 16); } catch { /* ignore */ }
        if (playing) {
          if (Math.abs(video.currentTime - targetTime) > Math.max(0.22, speed * 0.08)) {
            try { video.currentTime = targetTime; } catch { /* ignore */ }
          }
          if (video.paused && video.readyState >= 2) {
            video.play().catch(() => {});
          }
        } else {
          if (!video.paused) video.pause();
          if (Math.abs(video.currentTime - targetTime) > 0.03) {
            try { video.currentTime = targetTime; } catch { /* ignore */ }
          }
        }
      } else if (!video.paused) {
        video.pause();
      }
    }

    // Sync persistent background video across the ENTIRE timeline (all cut Parts!)
    const bgCfg = store.project.bgVideo;
    if (this.bgVideoElement?.el) {
      const bgVid = this.bgVideoElement.el;
      bgVid.muted = true;
      if (bgCfg?.enabled) {
        const bgSpd = clamp(Number(bgCfg.speed) || 1, 0.5, 2);
        const rawDur = Number.isFinite(bgVid.duration) && bgVid.duration > 0.1 ? bgVid.duration : 0;
        const rawPos = Math.max(0, t) * bgSpd;
        const targetTime = rawDur > 0 ? (rawPos % rawDur) : 0;
        bgVid.loop = true;
        try { bgVid.playbackRate = bgSpd; } catch { /* ignore */ }
        if (playing) {
          if (rawDur > 0 && Math.abs(bgVid.currentTime - targetTime) > Math.max(0.25, bgSpd * 0.1)) {
            try { bgVid.currentTime = targetTime; } catch { /* ignore */ }
          }
          if (bgVid.paused && bgVid.readyState >= 2) {
            bgVid.play().catch(() => {});
          }
        } else {
          if (!bgVid.paused) bgVid.pause();
          if (rawDur > 0 && Math.abs(bgVid.currentTime - targetTime) > 0.03) {
            try { bgVid.currentTime = targetTime; } catch { /* ignore */ }
          }
        }
      } else if (!bgVid.paused) {
        bgVid.pause();
      }
    }
  }

  renderCurrentFrame() {
    this.resizeCanvasToAspect();
    const hudTags = this.renderFrameAt(this.ctx, this.canvas.width, this.canvas.height, store.currentTime);
    if (this.onHudUpdate) this.onHudUpdate(hudTags);
  }

  buildCssFilter(clip) {
    const preset = COLOR_FILTERS.find((f) => f.id === clip.filter);
    const parts = [];
    if (preset && preset.css) parts.push(preset.css);
    if (clip.brightness !== 1) parts.push(`brightness(${clip.brightness})`);
    if (clip.contrast !== 1) parts.push(`contrast(${clip.contrast})`);
    if (clip.saturation !== 1) parts.push(`saturate(${clip.saturation})`);
    return parts.length ? parts.join(' ') : 'none';
  }

  computeMotionTransform(clip, localTime, duration, width, height) {
    const progress = clamp(localTime / Math.max(0.05, duration), 0, 1);
    const intensity = clamp(clip.effectIntensity ?? 0.7, 0.1, 1);
    let extraScale = 1;
    let dx = 0;
    let dy = 0;
    let dRot = 0;

    switch (clip.effect) {
      case 'zoom_in':
        extraScale = 1 + 0.34 * intensity * easeOutCubic(progress);
        break;
      case 'zoom_out':
        extraScale = 1 + 0.34 * intensity * (1 - easeOutCubic(progress));
        break;
      case 'zoom_punch': {
        const punchT = clamp(localTime / 0.45, 0, 1);
        extraScale = 1 + 0.38 * intensity * (1 - easeOutCubic(punchT));
        break;
      }
      case 'ken_burns':
        extraScale = 1.08 + 0.24 * intensity * progress;
        dx = (progress - 0.5) * width * 0.08 * intensity;
        dy = (progress - 0.5) * height * 0.05 * intensity;
        break;
      case 'shake_light':
        extraScale = 1.07;
        dx = Math.sin(localTime * 34) * 8 * intensity + Math.cos(localTime * 51) * 4 * intensity;
        dy = Math.cos(localTime * 29) * 7 * intensity;
        dRot = Math.sin(localTime * 23) * 0.9 * intensity;
        break;
      case 'shake_heavy':
        extraScale = 1.15;
        dx = Math.sin(localTime * 55) * 24 * intensity + Math.cos(localTime * 87) * 14 * intensity;
        dy = Math.cos(localTime * 49) * 22 * intensity + Math.sin(localTime * 73) * 10 * intensity;
        dRot = Math.sin(localTime * 42) * 2.8 * intensity;
        break;
      case 'handheld':
        extraScale = 1.06;
        dx = Math.sin(localTime * 2.3) * 12 * intensity + Math.sin(localTime * 5.7) * 4 * intensity;
        dy = Math.cos(localTime * 1.9) * 10 * intensity;
        dRot = Math.sin(localTime * 1.4) * 1.1 * intensity;
        break;
      case 'pulse_beat': {
        // 120 BPM = 2 beats/sec
        const beatPhase = (localTime * 2) % 1;
        const kick = Math.pow(1 - beatPhase, 3);
        extraScale = 1 + 0.16 * intensity * kick;
        break;
      }
      default:
        break;
    }
    return { extraScale, dx, dy, dRot };
  }

  drawMediaLayer(ctx, clip, localTime, duration, width, height, extra = {}, frameOverrides = null) {
    const sampleOverride = frameOverrides?.get(clip.id) || null;
    const entry = sampleOverride ? null : this.mediaElements.get(clip.id);
    if (!sampleOverride && !entry) return;
    const el = entry?.el;
    const srcW = sampleOverride ? sampleOverride.displayWidth : (entry.kind === 'video' ? el.videoWidth : el.naturalWidth);
    const srcH = sampleOverride ? sampleOverride.displayHeight : (entry.kind === 'video' ? el.videoHeight : el.naturalHeight);
    if (!srcW || !srcH) return;

    const rawDrawSource = (targetCtx, dx, dy, dw, dh) => {
      if (sampleOverride) {
        sampleOverride.draw(targetCtx, dx, dy, dw, dh);
      } else {
        targetCtx.drawImage(el, dx, dy, dw, dh);
      }
    };

    const censoredCanvas = this.composeVisualCensoredFrame(
      clip,
      localTime,
      srcW,
      srcH,
      rawDrawSource,
      sampleOverride,
      el
    );

    const drawSource = (dx, dy, dw, dh) => {
      if (censoredCanvas) {
        ctx.drawImage(censoredCanvas, dx, dy, dw, dh);
      } else {
        rawDrawSource(ctx, dx, dy, dw, dh);
      }
    };

    const fitMode = clip.fitMode || store.project.globalFitMode || 'cover';
    const motion = this.computeMotionTransform(clip, localTime, duration, width, height);

    const alpha = extra.alpha ?? 1;
    const tx = (extra.tx || 0) + (clip.x || 0) + motion.dx;
    const ty = (extra.ty || 0) + (clip.y || 0) + motion.dy;
    const totalScale = (clip.scale || 1) * motion.extraScale * (extra.scale || 1);
    const totalRot = ((clip.rotation || 0) + motion.dRot) * (Math.PI / 180);

    ctx.save();
    ctx.globalAlpha = clamp(alpha, 0, 1);

    // Fit modes: 'cover' (lấp đầy), 'contain' (vừa khung không cắt), 'blur_bg' (blur nền sáng kiểu TikTok Hình 1)
    if (fitMode === 'blur_bg') {
      const coverScale = Math.max(width / srcW, height / srcH);
      const bw = srcW * coverScale * 1.16;
      const bh = srcH * coverScale * 1.16;
      ctx.save();
      ctx.translate(width / 2, height / 2);
      ctx.scale(clip.flipH ? -1 : 1, clip.flipV ? -1 : 1);
      // Bright, creamy Gaussian blur filling the 4:3 middle box (matching reference Image 1)
      ctx.filter = 'blur(18px) brightness(0.92) saturate(1.08)';
      drawSource(-bw / 2, -bh / 2, bw, bh);
      ctx.restore();
    } else if (fitMode === 'contain') {
      ctx.save();
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, width, height);
      ctx.restore();
    }

    let drawW;
    let drawH;
    if (fitMode === 'stretch') {
      drawW = width;
      drawH = height;
    } else {
      const containScale = Math.min(width / srcW, height / srcH);
      let baseScale = fitMode === 'cover'
        ? Math.max(width / srcW, height / srcH)
        : containScale;

      // For blur_bg: if video fills >92% of both width & height (e.g. 4:3 source in 4:3 box), frame foreground at 86% so blur sides/bars stay visible!
      if (fitMode === 'blur_bg') {
        const fillW = (srcW * containScale) / Math.max(1, width);
        const fillH = (srcH * containScale) / Math.max(1, height);
        if (fillW > 0.92 && fillH > 0.92) {
          baseScale = containScale * 0.86;
        }
      }

      drawW = srcW * baseScale;
      drawH = srcH * baseScale;
    }

    const sx = clamp(Number(clip.scaleX) || 1, 0.2, 4);
    const sy = clamp(Number(clip.scaleY) || 1, 0.2, 4);
    ctx.translate(width / 2 + tx, height / 2 + ty);
    ctx.rotate(totalRot);
    ctx.scale(totalScale * sx * (clip.flipH ? -1 : 1), totalScale * sy * (clip.flipV ? -1 : 1));
    ctx.filter = this.buildCssFilter(clip);
    drawSource(-drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();
  }

  wrapTextLines(ctx, text, maxWidth) {
    const paragraphs = String(text || '').split('\n');
    const out = [];
    for (const para of paragraphs) {
      const words = para.trim().split(/\s+/).filter(Boolean);
      if (words.length === 0) continue;
      let line = words[0];
      for (let i = 1; i < words.length; i++) {
        const candidate = `${line} ${words[i]}`;
        if (ctx.measureText(candidate).width <= maxWidth) {
          line = candidate;
        } else {
          out.push(line);
          line = words[i];
        }
      }
      out.push(line);
    }
    return out.length ? out : [''];
  }

  getTemplateBgImage(dataUrl) {
    const clean = String(dataUrl || '').trim();
    if (!clean) return null;
    if (this._bgFrameCache && this._bgFrameCache.url === clean) {
      return this._bgFrameCache.loaded ? this._bgFrameCache.img : null;
    }
    const img = new Image();
    const entry = { url: clean, img, loaded: false };
    this._bgFrameCache = entry;
    img.onload = () => {
      entry.loaded = true;
      this.renderCurrentFrame();
    };
    img.onerror = () => {
      entry.loaded = false;
    };
    img.src = clean;
    if (img.complete && img.naturalWidth > 0) {
      entry.loaded = true;
      return img;
    }
    return null;
  }

  getTemplateViewport(width, height) {
    const tpl = store.project.template;
    if (!tpl?.enabled) {
      return { enabled: false, x: 0, y: 0, w: width, h: height, radius: 0 };
    }
    const cb = tpl.customBox;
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
      const offsetX = Math.round(((tpl.boxOffsetX || 0) / 100) * width * 0.25);
      const offsetY = Math.round(((tpl.boxOffsetY || 0) / 100) * height * 0.2);
      const boxX = clamp(Math.round(nx * width) + offsetX, 0, Math.max(0, width - boxW));
      const boxY = clamp(Math.round(ny * height) + offsetY, 0, Math.max(0, height - boxH));
      const radius = Math.max(0, Math.round(clamp(Number(cb.radius) || 0, 0, 0.18) * width));
      return { enabled: true, x: boxX, y: boxY, w: boxW, h: boxH, radius, tpl };
    }
    // Exact 4:3 video window centered horizontally inside the vertical canvas
    const ratio = 4 / 3;
    let boxW = width;
    let boxH = Math.round(boxW / ratio);
    if (boxH > height * 0.62) {
      boxH = Math.round(height * 0.62);
      boxW = Math.round(boxH * ratio);
    }
    const offsetX = Math.round(((tpl.boxOffsetX || 0) / 100) * width * 0.25);
    const boxX = clamp(Math.round((width - boxW) / 2) + offsetX, 0, Math.max(0, width - boxW));
    const baseBoxY = Math.round((height - boxH) * 0.49);
    const offsetPx = Math.round(((tpl.boxOffsetY || 0) / 100) * height * 0.25);
    const boxY = clamp(baseBoxY + offsetPx, Math.round(height * 0.04), Math.round(height - boxH - height * 0.04));
    return { enabled: true, x: boxX, y: boxY, w: boxW, h: boxH, radius: 0, tpl };
  }

  fitFontSize(ctx, text, maxWidth, baseSize, fontTemplate) {
    let size = baseSize;
    ctx.font = fontTemplate(size);
    const measured = ctx.measureText(text).width;
    if (measured > maxWidth && measured > 0) {
      size = Math.max(18, Math.floor(size * (maxWidth / measured)));
      ctx.font = fontTemplate(size);
    }
    return size;
  }

  // Apply JSON title_highlights / subtitle_highlights rules onto unhighlighted segments:
  // - Case-insensitive matching, preserving EXACT original text casing
  // - Strict longest-phrase-first so multi-word phrases win over single words
  // - Word-boundary safe for alphanumeric edges ("AI" never matches inside "SAID"),
  //   while currency/symbol-prefixed tokens like "$8,000" or "$1M" still match cleanly.
  applyKeywordHighlightsToSegments(segments, highlights = null, settings = null) {
    if (!Array.isArray(highlights) || highlights.length === 0) return segments;
    if (settings && settings.enabled === false) return segments;

    const defColor = (settings && /^#[0-9a-fA-F]{3,8}$/.test(String(settings.default_color || '')))
      ? String(settings.default_color)
      : '#FFE600';
    const defScale = clamp(Number(settings?.default_scale) || 1.22, 0.7, 2.2);

    const rules = highlights
      .map((item) => {
        if (!item) return null;
        const text = String(typeof item === 'string' ? item : (item.text ?? item.word ?? item.keyword ?? '')).trim();
        if (!text) return null;
        const color = (typeof item === 'object' && /^#[0-9a-fA-F]{3,8}$/.test(String(item.color || '').trim()))
          ? String(item.color).trim()
          : defColor;
        const scale = (typeof item === 'object' && Number.isFinite(Number(item.scale)))
          ? clamp(Number(item.scale), 0.7, 2.2)
          : defScale;
        return { text, lower: text.toLowerCase(), color, scale };
      })
      .filter(Boolean)
      .sort((a, b) => b.text.length - a.text.length);

    if (!rules.length) return segments;

    const isWordChar = (ch) => Boolean(ch) && /[\p{L}\p{N}]/u.test(ch);
    const out = [];

    for (const seg of segments) {
      if (!seg.text || seg.hi || seg.color || Math.abs((seg.scale || 1) - 1) > 0.01) {
        out.push(seg);
        continue;
      }
      const raw = seg.text;
      const lower = raw.toLowerCase();
      const occupied = new Uint8Array(raw.length);
      const matches = [];

      for (const rule of rules) {
        const needle = rule.lower;
        const nLen = needle.length;
        if (!nLen || nLen > raw.length) continue;
        const checkLeftBoundary = isWordChar(needle[0]);
        const checkRightBoundary = isWordChar(needle[nLen - 1]);
        let searchFrom = 0;
        while (searchFrom <= lower.length - nLen) {
          const pos = lower.indexOf(needle, searchFrom);
          if (pos === -1) break;
          const end = pos + nLen;
          searchFrom = pos + 1;

          if (checkLeftBoundary && pos > 0 && isWordChar(raw[pos - 1])) continue;
          if (checkRightBoundary && end < raw.length && isWordChar(raw[end])) continue;

          let busy = false;
          for (let k = pos; k < end; k++) {
            if (occupied[k]) {
              busy = true;
              break;
            }
          }
          if (busy) continue;
          for (let k = pos; k < end; k++) occupied[k] = 1;
          matches.push({ start: pos, end, color: rule.color, scale: rule.scale });
          searchFrom = end;
        }
      }

      if (!matches.length) {
        out.push(seg);
        continue;
      }
      matches.sort((a, b) => a.start - b.start);
      let cursor = 0;
      for (const m of matches) {
        if (m.start > cursor) {
          out.push({ text: raw.slice(cursor, m.start), hi: false, color: null, scale: 1 });
        }
        out.push({
          text: raw.slice(m.start, m.end),
          hi: true,
          color: m.color,
          scale: m.scale,
          fromKeywordRule: true
        });
        cursor = m.end;
      }
      if (cursor < raw.length) {
        out.push({ text: raw.slice(cursor), hi: false, color: null, scale: 1 });
      }
    }
    return out;
  }

  // Parse inline highlighted segments in Title Top / Title Bottom:
  // Supports:
  //   1) Rich per-word tags: [#ff0000@1.35:BROKE] | [#ff0000:BROKE] | [@1.35:BROKE]
  //   2) Classic inline highlight: *BROKE*
  //   3) Structured JSON title_highlights rules (longest-phrase-first, case-insensitive, original case preserved)
  parseHighlightedSegments(rawText, highlights = null, settings = null) {
    const str = String(rawText || '');
    const parts = [];
    const re = /\[(?:#([0-9a-fA-F]{3,8}))?(?:@([0-9]+(?:\.[0-9]+)?))?:([^\]]+)\]|(?:\*([^*]+)\*)/g;
    let last = 0;
    let m;
    while ((m = re.exec(str)) !== null) {
      if (m.index > last) {
        parts.push({ text: str.slice(last, m.index), hi: false, color: null, scale: 1 });
      }
      if (m[3] !== undefined) {
        const hex = m[1] ? `#${m[1]}` : null;
        const sc = m[2] ? clamp(Number(m[2]) || 1, 0.55, 2.2) : 1;
        parts.push({
          text: m[3],
          hi: Boolean(hex || Math.abs(sc - 1) > 0.01),
          color: hex,
          scale: sc
        });
      } else if (m[4] !== undefined) {
        parts.push({ text: m[4], hi: true, color: null, scale: 1 });
      }
      last = m.index + m[0].length;
    }
    if (last < str.length) {
      parts.push({ text: str.slice(last), hi: false, color: null, scale: 1 });
    }
    const baseParts = parts.length ? parts : [{ text: str, hi: false, color: null, scale: 1 }];
    if (settings && settings.enabled === false) {
      const plain = baseParts.map((p) => p.text).join('');
      return [{ text: plain, hi: false, color: null, scale: 1 }];
    }
    return this.applyKeywordHighlightsToSegments(baseParts, highlights, settings);
  }

  stripHighlightMarkup(rawText) {
    return this.parseHighlightedSegments(rawText).map((s) => s.text).join('');
  }

  measureHighlightedLineWidth(ctx, rawText, baseSize = 0, makeFontFn = null, highlights = null, settings = null) {
    const segments = this.parseHighlightedSegments(rawText, highlights, settings);
    const hasStyled = Boolean(makeFontFn && baseSize > 0 && segments.some((s) => s.hi || s.color || Math.abs((s.scale || 1) - 1) > 0.01));
    if (!hasStyled) {
      return ctx.measureText(segments.map((s) => s.text).join('')).width;
    }
    const prevFont = ctx.font;
    let totalW = 0;
    for (const seg of segments) {
      const sc = clamp(Number(seg.scale) || 1, 0.55, 2.2);
      const isHi = Boolean(seg.hi || seg.color || Math.abs(sc - 1) > 0.01);
      ctx.font = makeFontFn(Math.max(10, Math.round(baseSize * sc)), isHi);
      totalW += ctx.measureText(seg.text).width;
    }
    ctx.font = prevFont;
    return totalW;
  }

  getLineMaxHighlightScale(rawText, highlights = null, settings = null) {
    let mx = 1;
    for (const seg of this.parseHighlightedSegments(rawText, highlights, settings)) {
      const sc = clamp(Number(seg.scale) || 1, 0.55, 2.2);
      if (sc > mx) mx = sc;
    }
    return mx;
  }

  // Word-wrap a title line (preserving per-word [#hex@scale:word], *word*, and JSON title_highlights & scaled widths!)
  wrapHighlightedTitleLines(ctx, rawText, maxWidth, baseSize = 0, makeFontFn = null, highlights = null, settings = null) {
    const plain = this.stripHighlightMarkup(rawText).trim();
    if (!plain) return [];
    if (this.measureHighlightedLineWidth(ctx, rawText, baseSize, makeFontFn, highlights, settings) <= maxWidth * 1.01) {
      return [rawText];
    }
    const segments = this.parseHighlightedSegments(rawText, highlights, settings);
    const tokens = [];
    for (const seg of segments) {
      const words = seg.text.split(/\s+/).filter(Boolean);
      for (const w of words) {
        tokens.push({ text: w, hi: seg.hi, color: seg.color || null, scale: seg.scale || 1 });
      }
    }
    if (tokens.length <= 1) return [rawText];

    const serializeToken = (tk) => {
      const hasColor = Boolean(tk.color);
      const hasScale = Math.abs((tk.scale || 1) - 1) > 0.01;
      if (hasColor || hasScale) {
        const cPart = hasColor ? tk.color : '';
        const sPart = hasScale ? `@${Number(tk.scale).toFixed(2).replace(/\.?0+$/, '')}` : '';
        return `[${cPart}${sPart}:${tk.text}]`;
      }
      if (tk.hi) return `*${tk.text}*`;
      return tk.text;
    };

    const joinTokens = (list) => list.map(serializeToken).join(' ');

    const lines = [];
    let current = [];
    for (const tk of tokens) {
      const candidate = [...current, tk];
      const candStr = joinTokens(candidate);
      if (current.length > 0 && this.measureHighlightedLineWidth(ctx, candStr, baseSize, makeFontFn, highlights, settings) > maxWidth) {
        lines.push(joinTokens(current));
        current = [tk];
      } else {
        current = candidate;
      }
    }
    if (current.length > 0) lines.push(joinTokens(current));
    return lines.length ? lines : [rawText];
  }

  // Draw iconic TikTok Classic connected per-line white rounded pill boxes (with smooth inner fillets between lines!)
  drawTikTokConnectedPillBox(ctx, lineRects, bgColor = '#ffffff') {
    if (!Array.isArray(lineRects) || lineRects.length === 0) return;
    ctx.save();
    ctx.fillStyle = bgColor;
    ctx.shadowBlur = 0;

    // 1. Draw each line's tight rounded pill box
    for (const r of lineRects) {
      const rad = Math.min(r.r, r.w * 0.45, r.h * 0.45);
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(r.x, r.y, r.w, r.h, rad);
      else ctx.rect(r.x, r.y, r.w, r.h);
      ctx.fill();
    }

    // 2. Seamlessly bridge consecutive lines & add TikTok concave inner fillets where a wider line meets a narrower line
    for (let i = 0; i < lineRects.length - 1; i++) {
      const top = lineRects[i];
      const bot = lineRects[i + 1];
      const overlapX1 = Math.max(top.x, bot.x);
      const overlapX2 = Math.min(top.x + top.w, bot.x + bot.w);
      if (overlapX2 <= overlapX1 + 2) continue;

      const joinY = (top.y + top.h + bot.y) / 2;
      const bridgeR = Math.min(top.r, bot.r);
      const bandTop = Math.max(top.y + top.h * 0.35, joinY - bridgeR * 1.05);
      const bandBot = Math.min(bot.y + bot.h * 0.65, joinY + bridgeR * 1.05);
      // Fill straight seam between overlapping horizontal span
      ctx.fillRect(overlapX1, bandTop, overlapX2 - overlapX1, bandBot - bandTop);

      // Left & right concave fillets when one line is noticeably wider than the adjacent line
      const drawFillet = (narrowEdgeX, widerEdgeX, isLeftEdge, narrowIsBottom) => {
        const diff = Math.abs(narrowEdgeX - widerEdgeX);
        if (diff < 6) return;
        const fr = Math.min(bridgeR * 0.82, diff * 0.48, (top.h + bot.h) * 0.22);
        if (fr < 2) return;
        const dirX = isLeftEdge ? -1 : 1; // points outward toward wider edge
        const dirY = narrowIsBottom ? 1 : -1; // points vertically along the narrower line
        const seamY = narrowIsBottom ? (top.y + top.h) : bot.y;
        ctx.beginPath();
        ctx.moveTo(narrowEdgeX, seamY);
        ctx.lineTo(narrowEdgeX + dirX * fr, seamY);
        ctx.quadraticCurveTo(narrowEdgeX, seamY, narrowEdgeX, seamY + dirY * fr);
        ctx.closePath();
        ctx.fill();
      };

      // Left side
      if (bot.x > top.x + 4) drawFillet(bot.x, top.x, true, true);
      else if (top.x > bot.x + 4) drawFillet(top.x, bot.x, true, false);
      // Right side
      const topR = top.x + top.w;
      const botR = bot.x + bot.w;
      if (botR < topR - 4) drawFillet(botR, topR, false, true);
      else if (topR < botR - 4) drawFillet(topR, botR, false, false);
    }

    ctx.restore();
  }

  getTitleFontCss(tpl) {
    const id = tpl?.titleFont || 'Anton';
    const found = TITLE_FONTS.find((f) => f.id === id);
    return found ? found.css : '"Anton", Impact, "Arial Black", sans-serif';
  }

  drawHighlightedTitleLine(
    ctx,
    rawText,
    cx,
    cy,
    baseColor,
    hiColor,
    strokeColor = '',
    strokeWidth = 0,
    hardShadow = null,
    makeFontFn = null,
    baseSize = 0,
    highlights = null,
    hiSettings = null
  ) {
    const segments = this.parseHighlightedSegments(rawText, highlights, hiSettings);
    const hasInlineHi = segments.some((s) => s.hi || s.color || Math.abs((s.scale || 1) - 1) > 0.01);
    const cfgStrokeCol = (hiSettings && /^#[0-9a-fA-F]{3,8}$/.test(String(hiSettings.stroke_color || '')))
      ? String(hiSettings.stroke_color)
      : '#000000';
    const cfgStrokeBase = hiSettings && Number.isFinite(Number(hiSettings.stroke_width))
      ? Math.max(0, Number(hiSettings.stroke_width))
      : 3;

    const drawPass = (text, x, y, fill, doStroke, segScale = 1, isHiSeg = false) => {
      let effStrokeCol = strokeColor;
      let effStrokeW = strokeWidth > 0 ? Math.max(1, Math.round(strokeWidth * segScale)) : 0;
      if (isHiSeg && cfgStrokeBase > 0) {
        // Ensure highlighted words keep a crisp outline even on styles with thin/no base stroke
        const resScale = baseSize > 0 ? Math.max(1, baseSize / 42) : 1;
        const hiSw = Math.max(2, Math.round(cfgStrokeBase * resScale * segScale));
        if (!effStrokeCol || effStrokeW < hiSw) {
          effStrokeCol = effStrokeCol || cfgStrokeCol;
          effStrokeW = Math.max(effStrokeW, hiSw);
        }
      }
      if (hardShadow) {
        ctx.save();
        ctx.shadowBlur = 0;
        ctx.fillStyle = hardShadow.color;
        ctx.fillText(text, x + hardShadow.dx * segScale, y + hardShadow.dy * segScale);
        ctx.restore();
      }
      if (doStroke && effStrokeCol && effStrokeW > 0) {
        ctx.lineJoin = 'round';
        ctx.miterLimit = 2;
        ctx.lineWidth = effStrokeW;
        ctx.strokeStyle = effStrokeCol;
        ctx.strokeText(text, x, y);
      }
      ctx.fillStyle = fill;
      ctx.fillText(text, x, y);
    };

    if (!hasInlineHi) {
      drawPass(segments.map((s) => s.text).join(''), cx, cy, baseColor, true, 1, false);
      return;
    }

    const prevFont = ctx.font;
    const widths = segments.map((s) => {
      const sc = clamp(Number(s.scale) || 1, 0.55, 2.2);
      const isHi = Boolean(s.hi || s.color || Math.abs(sc - 1) > 0.01);
      if (makeFontFn && baseSize > 0 && (isHi || Math.abs(sc - 1) > 0.01)) {
        ctx.font = makeFontFn(Math.max(10, Math.round(baseSize * sc)), isHi);
      } else {
        ctx.font = prevFont;
      }
      return ctx.measureText(s.text).width;
    });
    ctx.font = prevFont;

    const totalW = widths.reduce((a, b) => a + b, 0);
    let cursorX = cx - totalW / 2;
    ctx.save();
    ctx.textAlign = 'left';
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const sc = clamp(Number(seg.scale) || 1, 0.55, 2.2);
      const isHi = Boolean(seg.hi || seg.color || Math.abs(sc - 1) > 0.01);
      if (makeFontFn && baseSize > 0 && (isHi || Math.abs(sc - 1) > 0.01)) {
        ctx.font = makeFontFn(Math.max(10, Math.round(baseSize * sc)), isHi);
      } else {
        ctx.font = prevFont;
      }
      const fillCol = seg.color || (seg.hi ? hiColor : baseColor);
      // Subtle upward baseline lift so enlarged words never dip toward line 2
      const yLift = sc > 1.01 && baseSize > 0 ? -Math.round((sc - 1) * baseSize * 0.06) : 0;
      drawPass(seg.text, cursorX, cy + yLift, fillCol, true, sc, isHi);
      cursorX += widths[i];
    }
    ctx.restore();
  }

  drawTemplateOverlay(ctx, width, height, viewport, hasVideo, isExportOverlay = false, currentTime = 0) {
    const tpl = viewport.tpl;
    if (!tpl) return;
    this.titleDefaultAnchors = {};
    this.textHitBoxes = this.textHitBoxes || [];
    // Register the video box as lowest-priority draggable hit-box (all texts/part/watermark/subtitles sit above it!)
    if (!isExportOverlay) {
      this.textHitBoxes.push({
        id: 'tpl:videoBox',
        cx: viewport.x + viewport.w / 2,
        cy: viewport.y + viewport.h / 2,
        halfW: viewport.w / 2,
        halfH: viewport.h / 2
      });
    }

    const hasBgImage = Boolean(tpl.bgImageDataUrl);
    const bgImg = hasBgImage ? this.getTemplateBgImage(tpl.bgImageDataUrl) : null;
    const isInsetFrameBox = Boolean(hasBgImage && tpl.customBox && (Number(tpl.customBox.x) > 0.01 || Number(tpl.customBox.w) < 0.99 || Number(tpl.customBox.radius) > 0));
    const inset = isInsetFrameBox ? Math.max(2, Math.round(width * 0.0028)) : 0;

    const hasActiveBgVideo = Boolean(store.project.bgVideo?.enabled && store.project.bgVideo?.mediaId);
    // For FFmpeg transparent overlay PNG: bake the exact graphic frame with a transparent rounded cutout over the video window!
    if (isExportOverlay && bgImg && !hasActiveBgVideo) {
      ctx.save();
      ctx.drawImage(bgImg, 0, 0, width, height);
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = '#000000';
      const cx = viewport.x + inset;
      const cy = viewport.y + inset;
      const cw = Math.max(10, viewport.w - inset * 2);
      const ch = Math.max(10, viewport.h - inset * 2);
      const cr = Math.max(0, (viewport.radius || 0) - inset);
      ctx.beginPath();
      if (cr > 0 && ctx.roundRect) {
        ctx.roundRect(cx, cy, cw, ch, cr);
      } else {
        ctx.rect(cx, cy, cw, ch);
      }
      ctx.fill();
      ctx.restore();
    } else if (isExportOverlay && !bgImg && (viewport.radius || 0) > 0 && !tpl.outerBlur && store.project.globalFitMode !== 'blur_bg' && !hasActiveBgVideo) {
      // Bake exact rounded-corner mask matching preview ctx.roundRect().clip() onto FFmpeg overlay PNG!
      ctx.save();
      ctx.fillStyle = tpl.bgColor || '#09090b';
      ctx.fillRect(
        Math.max(0, viewport.x - 2),
        Math.max(0, viewport.y - 2),
        Math.min(width, viewport.w + 4),
        Math.min(height, viewport.h + 4)
      );
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = '#000000';
      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(viewport.x, viewport.y, viewport.w, viewport.h, viewport.radius);
      } else {
        ctx.rect(viewport.x, viewport.y, viewport.w, viewport.h);
      }
      ctx.fill();
      ctx.restore();
    }

    // Optional crisp border around custom video box when not using a graphic frame image
    if (!hasBgImage && tpl.boxBorderColor) {
      ctx.save();
      ctx.strokeStyle = tpl.boxBorderColor;
      ctx.lineWidth = Math.max(2, Math.round(width * 0.0035));
      ctx.beginPath();
      if ((viewport.radius || 0) > 0 && ctx.roundRect) {
        ctx.roundRect(viewport.x, viewport.y, viewport.w, viewport.h, viewport.radius);
      } else {
        ctx.rect(viewport.x, viewport.y, viewport.w, viewport.h);
      }
      ctx.stroke();
      ctx.restore();
    }

    const maxTextW = width * 0.92;
    const scaleMul = clamp(Number(tpl.titleScale) || 1, 0.4, 2.2);
    const topScaleMul = clamp(Number(tpl.titleTopScale) || 1, 0.4, 2.2);
    const botScaleMul = clamp(Number(tpl.titleBottomScale) || 1, 0.4, 2.2);
    const topColor = tpl.titleTopColor || '#ffffff';
    const accent = tpl.accentColor || '#f02229';
    const hiColor = tpl.highlightColor || accent;

    // If no video clip yet, render an inviting 4:3 slot placeholder right inside the frame
    if (!hasVideo) {
      ctx.save();
      if (!bgImg) {
        ctx.fillStyle = '#141720';
        ctx.fillRect(viewport.x, viewport.y, viewport.w, viewport.h);
      }
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
      ctx.lineWidth = Math.max(2, Math.round(width * 0.004));
      ctx.setLineDash([12, 9]);
      ctx.beginPath();
      if ((viewport.radius || 0) > 0 && ctx.roundRect) {
        ctx.roundRect(viewport.x + 8, viewport.y + 8, viewport.w - 16, viewport.h - 16, Math.max(0, viewport.radius - 6));
      } else {
        ctx.rect(viewport.x + 8, viewport.y + 8, viewport.w - 16, viewport.h - 16);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#e2e8f0';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `700 ${Math.round(width * 0.038)}px "Segoe UI", sans-serif`;
      ctx.fillText(bgImg ? 'KHUNG VIDEO THEO ẢNH MẪU' : 'KHUNG VIDEO 4:3 MẶC ĐỊNH', width / 2, viewport.y + viewport.h / 2 - width * 0.032);
      ctx.fillStyle = '#94a3b8';
      ctx.font = `500 ${Math.round(width * 0.027)}px "Segoe UI", sans-serif`;
      ctx.fillText('Kéo thả hoặc Import video vào đây', width / 2, viewport.y + viewport.h / 2 + width * 0.028);
      ctx.restore();
    }

    // TOP HEADER (above the 4:3 box)
    const topSpace = viewport.y;
    const tStyle = tpl.titleStyle || 'viral_red_outline';
    const isTikTokClassic = tStyle === 'tiktok_classic_white';
    const rawL1 = tpl.hideTitleTop ? '' : String(tpl.titleTop || '').trim();
    const rawL2 = tpl.hideTitleBottom ? '' : String(tpl.titleBottom || '').trim();
    const preserveTitleCase = isTikTokClassic || (Array.isArray(tpl.titleHighlights) && tpl.titleHighlights.length > 0);
    const line1 = preserveTitleCase ? rawL1 : rawL1.toUpperCase();
    const line2 = preserveTitleCase ? rawL2 : rawL2.toUpperCase();
    const line1Plain = this.stripHighlightMarkup(line1);
    const line2Plain = this.stripHighlightMarkup(line2);

    if (line1Plain || line2Plain) {
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const titleFontCss = isTikTokClassic
        ? (tpl.titleFont && tpl.titleFont !== 'Anton' ? this.getTitleFontCss(tpl) : '"Inter", "Segoe UI", "Helvetica Neue", Arial, sans-serif')
        : this.getTitleFontCss(tpl);
      const isBoxCardTitle = tStyle === 'black_box_white' || tStyle === 'white_box_black';
      const isYellow3D = tStyle === 'yellow_red_3d';
      const isTallWhite = tStyle === 'tall_white_outline';
      const isCcRedGlow = tStyle === 'cc_red_glow';
      const isCcWhiteStroke = tStyle === 'cc_white_stroke';
      const isCcCyanHi = tStyle === 'cc_cyan_hi';
      const isCcYellowHi = tStyle === 'cc_yellow_hi';
      const isCcGreenHi = tStyle === 'cc_green_hi';
      const isCcGoldBold = tStyle === 'cc_gold_bold';
      const isCcLemonStroke = tStyle === 'cc_lemon_stroke';
      const isCcMintItalic = tStyle === 'cc_mint_italic';
      const isVtStyle = tStyle.startsWith('vt_');
      const isItalicTitle = isCcRedGlow || isCcMintItalic || tStyle === 'vt_lime_aqua';
      const isBlackStroke =
        tStyle === 'white_black_stroke' ||
        isTallWhite ||
        isCcWhiteStroke ||
        isCcCyanHi ||
        isCcYellowHi ||
        isCcGreenHi ||
        isCcGoldBold ||
        isCcLemonStroke ||
        isCcMintItalic;
      const defaultBase1 = Math.round(width * (isTikTokClassic ? 0.062 : (isBoxCardTitle ? 0.066 : (isTallWhite || isCcCyanHi ? 0.105 : 0.098))));
      const defaultBase2 = Math.round(width * (isTikTokClassic ? 0.062 : (isBoxCardTitle ? 0.066 : (isYellow3D ? 0.088 : (isTallWhite || isCcCyanHi) ? 0.105 : 0.102))));
      const titleFontWeight = isTikTokClassic ? '600' : '900';
      const makeTitleFont = (sz, isHiWord = false) =>
        `${isItalicTitle ? 'italic ' : ''}${isHiWord ? '900' : titleFontWeight} ${sz}px ${titleFontCss}`;
      const titleHiCfg = {
        enabled: tpl.titleHighlightSettings?.enabled !== false,
        default_scale: clamp(Number(tpl.titleHighlightSettings?.default_scale) || 1.22, 0.7, 2.2),
        default_color: tpl.titleHighlightSettings?.default_color || '#FFE600',
        stroke_width: Number.isFinite(Number(tpl.titleHighlightSettings?.stroke_width))
          ? Math.max(0, Number(tpl.titleHighlightSettings.stroke_width))
          : 3,
        stroke_color: tpl.titleHighlightSettings?.stroke_color || '#000000'
      };
      const titleHiRules = (titleHiCfg.enabled && Array.isArray(tpl.titleHighlights) && tpl.titleHighlights.length > 0)
        ? tpl.titleHighlights
        : null;
      const effHiColor = titleHiCfg.default_color || hiColor;

      // Position nicely right above the 4:3 video box (matching reference proportions)
      const bottomHeaderY = (isBoxCardTitle || isTikTokClassic)
        ? Math.max(Math.round(topSpace * 0.72), topSpace - Math.round(width * 0.095))
        : Math.max(topSpace - Math.round(width * 0.085), Math.round(topSpace * 0.72));

      const renderStyledTitleLine = (rawLine, x, y, sz, isBottomLine) => {
        if (isTikTokClassic) {
          const textFill = (topColor && topColor.toLowerCase() !== '#ffffff') ? topColor : '#000000';
          ctx.shadowBlur = 0;
          ctx.shadowColor = 'transparent';
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, textFill, effHiColor || '#f02229', '', 0, null, makeTitleFont, sz, titleHiRules, titleHiCfg);
          return;
        }
        if (isBoxCardTitle) {
          const textFill = tStyle === 'white_box_black'
            ? (topColor && topColor.toLowerCase() !== '#ffffff' ? topColor : '#09090b')
            : (topColor || '#ffffff');
          ctx.shadowBlur = 0;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, textFill, effHiColor || '#f02229', '', 0, null, makeTitleFont, sz, titleHiRules, titleHiCfg);
          return;
        }
        if (isVtStyle) {
          const hasRichWord = this.parseHighlightedSegments(rawLine, titleHiRules, titleHiCfg).some((s) => s.hi || s.color || Math.abs((s.scale || 1) - 1) > 0.01);
          if (hasRichWord) {
            const sw = Math.max(5, Math.round(sz * 0.14));
            this.drawHighlightedTitleLine(ctx, rawLine, x, y, '#ffffff', effHiColor || '#ffe600', titleHiCfg.stroke_color || '#000000', sw, null, makeTitleFont, sz, titleHiRules, titleHiCfg);
          } else {
            this.drawViralNeonText(ctx, tStyle, this.stripHighlightMarkup(rawLine), x, y, sz, { isBottomLine, isActive: true });
          }
          return;
        }
        if (isYellow3D) {
          const d = Math.max(3, Math.round(sz * 0.075));
          ctx.shadowBlur = 0;
          const fill = isBottomLine ? (accent === '#f02229' ? '#ffd400' : accent) : (topColor === '#ffffff' ? '#ffd400' : topColor);
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, fill, effHiColor, '', 0, { dx: d, dy: d, color: '#dc2626' }, makeTitleFont, sz, titleHiRules, titleHiCfg);
          return;
        }
        if (isCcRedGlow) {
          const sw = Math.max(7, Math.round(sz * 0.18));
          ctx.save();
          ctx.shadowColor = '#ff2b2b';
          ctx.shadowBlur = Math.max(14, Math.round(sz * 0.34));
          ctx.shadowOffsetX = 0;
          ctx.shadowOffsetY = 0;
          const fill = isBottomLine ? '#ff1e1e' : (topColor === '#ffffff' ? '#ff1e1e' : topColor);
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, fill, '#ffe600', '#ffffff', sw, null, makeTitleFont, sz, titleHiRules, titleHiCfg);
          ctx.restore();
          return;
        }
        if (isCcMintItalic) {
          const sw = Math.max(7, Math.round(sz * 0.21));
          const d = Math.max(3, Math.round(sz * 0.06));
          ctx.shadowColor = 'rgba(0,0,0,0.9)';
          ctx.shadowBlur = 4;
          ctx.shadowOffsetY = d;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, '#2ee89a', '#ffffff', '#000000', sw, { dx: 0, dy: d, color: '#000000' }, makeTitleFont, sz, titleHiRules, titleHiCfg);
          return;
        }
        if (isCcGoldBold) {
          const sw = Math.max(5, Math.round(sz * 0.14));
          const d = Math.max(3, Math.round(sz * 0.07));
          ctx.shadowColor = 'rgba(0,0,0,0.85)';
          ctx.shadowBlur = 6;
          ctx.shadowOffsetY = d;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, '#ffe45e', '#ffffff', '#000000', sw, { dx: 0, dy: d, color: 'rgba(0,0,0,0.92)' }, makeTitleFont, sz, titleHiRules, titleHiCfg);
          return;
        }
        if (isCcLemonStroke) {
          const sw = Math.max(7, Math.round(sz * 0.20));
          ctx.shadowColor = 'rgba(0,0,0,0.85)';
          ctx.shadowBlur = 6;
          ctx.shadowOffsetY = 3;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, '#f2ff00', '#ffffff', '#000000', sw, null, makeTitleFont, sz, titleHiRules, titleHiCfg);
          return;
        }
        if (isCcCyanHi) {
          const sw = Math.max(5, Math.round(sz * 0.13));
          ctx.shadowColor = 'rgba(0,0,0,0.85)';
          ctx.shadowBlur = 5;
          const fill = isBottomLine ? '#00c8ff' : '#ffffff';
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, fill, '#00c8ff', '#000000', sw, null, makeTitleFont, sz, titleHiRules, titleHiCfg);
          return;
        }
        if (isCcYellowHi) {
          const sw = Math.max(6, Math.round(sz * 0.16));
          ctx.shadowColor = 'rgba(0,0,0,0.85)';
          ctx.shadowBlur = 6;
          ctx.shadowOffsetY = 3;
          const fill = isBottomLine ? '#ffffff' : '#ffe600';
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, fill, '#ffe600', '#000000', sw, null, makeTitleFont, sz, titleHiRules, titleHiCfg);
          return;
        }
        if (isCcGreenHi) {
          const sw = Math.max(6, Math.round(sz * 0.16));
          ctx.shadowColor = 'rgba(0,0,0,0.85)';
          ctx.shadowBlur = 6;
          ctx.shadowOffsetY = 3;
          const fill = isBottomLine ? '#ffffff' : '#4ade80';
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, fill, '#4ade80', '#000000', sw, null, makeTitleFont, sz, titleHiRules, titleHiCfg);
          return;
        }
        if (isCcWhiteStroke) {
          const sw = Math.max(7, Math.round(sz * 0.18));
          ctx.shadowColor = 'rgba(0,0,0,0.85)';
          ctx.shadowBlur = 8;
          ctx.shadowOffsetY = 4;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, '#ffffff', effHiColor, '#000000', sw, null, makeTitleFont, sz, titleHiRules, titleHiCfg);
          return;
        }

        // Default built-in styles (viral_red_outline, tall_white_outline, white_black_stroke)
        if (!isBottomLine) {
          ctx.shadowColor = 'rgba(0,0,0,0.65)';
          ctx.shadowBlur = isTallWhite ? 4 : 10;
          const topStroke = isBlackStroke ? '#000000' : '';
          const topStrokeW = topStroke ? Math.max(5, Math.round(sz * (isTallWhite ? 0.11 : 0.14))) : 0;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, topColor, effHiColor, topStroke, topStrokeW, null, makeTitleFont, sz, titleHiRules, titleHiCfg);
        } else {
          const sw = Math.max(5, Math.round(sz * (isTallWhite ? 0.11 : 0.14)));
          const strokeCol = isBlackStroke ? '#000000' : (tpl.titleBottomStroke || '#ffffff');
          ctx.shadowColor = 'rgba(0,0,0,0.55)';
          ctx.shadowBlur = isTallWhite ? 4 : 8;
          const fill2 = isTallWhite && accent === '#f02229' ? '#ffffff' : accent;
          this.drawHighlightedTitleLine(ctx, rawLine, x, y, fill2, effHiColor, strokeCol, sw, null, makeTitleFont, sz, titleHiRules, titleHiCfg);
        }
      };

      const hasAnyKeywordHi = Boolean(
        titleHiCfg.enabled && (
          titleHiRules ||
          this.getLineMaxHighlightScale(line1, null, titleHiCfg) > 1.01 ||
          this.getLineMaxHighlightScale(line2, null, titleHiCfg) > 1.01
        )
      );
      // Use comfortable auto-fit width at 100%, and allow user-scaled titles to expand up to 94% of the frame width
      // BEFORE wrapping onto a second line (prevents premature line-breaks while horizontal space is still available!).
      const fitBaseMaxW = (isBoxCardTitle || isTikTokClassic) ? width * 0.86 : (hasAnyKeywordHi ? width * 0.88 : maxTextW);
      const wrapMaxW = (isBoxCardTitle || isTikTokClassic) ? width * 0.90 : width * 0.94;
      const lineStepRatio = isTikTokClassic ? 1.34 : (isBoxCardTitle ? 1.16 : 1.06);
      let l1Layout = null;
      let l2Layout = null;

      const buildTitleLineLayout = (rawLine, plainLine, defaultBase, lineScaleMul) => {
        const userScale = scaleMul * lineScaleMul;
        const fitted = this.fitFontSize(ctx, plainLine, fitBaseMaxW, defaultBase, makeTitleFont);
        let s = Math.max(12, Math.round(fitted * userScale));
        let wrapped = [];
        let w = 0;

        ctx.font = makeTitleFont(s);
        const oneLineW = this.measureHighlightedLineWidth(ctx, rawLine, s, makeTitleFont, titleHiRules, titleHiCfg);

        if (oneLineW <= wrapMaxW * 1.005) {
          // Fits cleanly on 1 line within the full safe frame width — never break early!
          wrapped = [rawLine];
          w = oneLineW;
        } else if (userScale <= 1.02) {
          // At default 100% scale, gently shrink slightly if a scaled highlight keyword pushed past wrapMaxW
          // instead of awkwardly kicking 1 orphan word onto a 2nd line.
          s = Math.max(14, Math.floor(s * (wrapMaxW / oneLineW)));
          ctx.font = makeTitleFont(s);
          wrapped = [rawLine];
          w = this.measureHighlightedLineWidth(ctx, rawLine, s, makeTitleFont, titleHiRules, titleHiCfg);
        } else {
          // User explicitly zoomed past 94% frame width -> wrap cleanly across full wrapMaxW (94%)
          for (let attempt = 0; attempt < 8; attempt++) {
            ctx.font = makeTitleFont(s);
            wrapped = this.wrapHighlightedTitleLines(ctx, rawLine, wrapMaxW, s, makeTitleFont, titleHiRules, titleHiCfg);
            w = wrapped.reduce((mx, ln) => Math.max(mx, this.measureHighlightedLineWidth(ctx, ln, s, makeTitleFont, titleHiRules, titleHiCfg)), 0);
            if (w <= wrapMaxW * 1.01 || s <= 14) break;
            s = Math.max(14, Math.floor(s * Math.min(0.95, wrapMaxW / w)));
          }
        }
        const maxSc = wrapped.reduce((mx, ln) => Math.max(mx, this.getLineMaxHighlightScale(ln, titleHiRules, titleHiCfg)), 1);
        const lineStep = Math.round(s * lineStepRatio * (1 + (maxSc - 1) * 0.65));
        const blockH = Math.max(Math.round(s * maxSc), (wrapped.length - 1) * lineStep + Math.round(s * maxSc));
        return { s, lines: wrapped, w, lineStep, blockH };
      };

      // Tính trước kích thước & số dòng sau khi nhân tỷ lệ người dùng chọn (fit ở 100%, sau đó mới phóng to/thu nhỏ thật!)
      let preL1 = line1Plain ? buildTitleLineLayout(line1, line1Plain, defaultBase1, topScaleMul) : null;
      let preL2 = line2Plain ? buildTitleLineLayout(line2, line2Plain, defaultBase2, botScaleMul) : null;

      const defaultGap = Math.round(
        Math.max(preL1?.s || 0, preL2?.s || 0) * (isTikTokClassic ? 0.34 : (isBoxCardTitle ? 0.22 : 0.08))
      );
      const rawTopHeaderY = preL1 && preL2
        ? bottomHeaderY - Math.round(preL2.blockH / 2 + preL1.blockH / 2 + defaultGap)
        : bottomHeaderY - Math.round((preL1?.s || preL2?.s || 40) * 0.25);
      const minSafeTopY = preL1 ? Math.round(preL1.blockH / 2 + height * 0.015) : Math.round(height * 0.04);
      const topHeaderY = Math.max(minSafeTopY, rawTopHeaderY);

      if (preL1) {
        const defY1 = preL2 ? topHeaderY : bottomHeaderY - Math.round(preL1.s * 0.25);
        this.titleDefaultAnchors.titleTop = { x: 0.5, y: defY1 / Math.max(1, height) };
        const hasTopX = tpl.titleTopX !== null && tpl.titleTopX !== undefined && Number.isFinite(Number(tpl.titleTopX));
        const hasTopY = tpl.titleTopY !== null && tpl.titleTopY !== undefined && Number.isFinite(Number(tpl.titleTopY));
        const x1 = hasTopX ? clamp(Number(tpl.titleTopX), 0, 1) * width : width / 2;
        const y1 = hasTopY ? clamp(Number(tpl.titleTopY), 0, 1) * height : defY1;
        l1Layout = { x: x1, y: y1, ...preL1 };
      }

      if (preL2) {
        this.titleDefaultAnchors.titleBottom = { x: 0.5, y: bottomHeaderY / Math.max(1, height) };
        const hasBotX = tpl.titleBottomX !== null && tpl.titleBottomX !== undefined && Number.isFinite(Number(tpl.titleBottomX));
        const hasBotY = tpl.titleBottomY !== null && tpl.titleBottomY !== undefined && Number.isFinite(Number(tpl.titleBottomY));
        const x2 = hasBotX ? clamp(Number(tpl.titleBottomX), 0, 1) * width : width / 2;
        const y2 = hasBotY ? clamp(Number(tpl.titleBottomY), 0, 1) * height : bottomHeaderY;
        l2Layout = { x: x2, y: y2, ...preL2 };
      }

      // Draw TikTok Classic per-line connected white rounded pill boxes!
      if (isTikTokClassic && (l1Layout || l2Layout)) {
        const pillBg = (tpl.titleBoxColor && /^#[0-9a-fA-F]{3,8}$/.test(String(tpl.titleBoxColor).trim()))
          ? String(tpl.titleBoxColor).trim()
          : '#ffffff';
        const collectPillRects = (layout) => {
          ctx.save();
          ctx.font = makeTitleFont(layout.s);
          const padX = Math.max(14, Math.round(layout.s * 0.42));
          const pillH = Math.round(layout.lineStep);
          const rad = Math.max(8, Math.round(layout.s * 0.28));
          const rects = [];
          const n = layout.lines.length;
          for (let i = 0; i < n; i++) {
            const ly = layout.y + (i - (n - 1) / 2) * layout.lineStep;
            const lw = this.measureHighlightedLineWidth(ctx, layout.lines[i], layout.s, makeTitleFont, titleHiRules, titleHiCfg);
            const lineMaxSc = this.getLineMaxHighlightScale(layout.lines[i], titleHiRules, titleHiCfg);
            const thisPillH = Math.max(pillH, Math.round(layout.s * lineMaxSc * 1.34));
            const pw = Math.min(width * 0.94, lw + padX * 2);
            rects.push({ x: layout.x - pw / 2, y: ly - thisPillH / 2, w: pw, h: thisPillH, r: rad });
          }
          ctx.restore();
          return rects;
        };

        const rects1 = l1Layout ? collectPillRects(l1Layout) : [];
        const rects2 = l2Layout ? collectPillRects(l2Layout) : [];
        const canMerge = rects1.length > 0 && rects2.length > 0 &&
          Math.abs(rects2[0].y - (rects1[rects1.length - 1].y + rects1[rects1.length - 1].h)) <= Math.max(l1Layout.s, l2Layout.s) * 0.55 &&
          Math.abs(l2Layout.x - l1Layout.x) <= width * 0.16;

        if (canMerge) {
          this.drawTikTokConnectedPillBox(ctx, [...rects1, ...rects2], pillBg);
        } else {
          if (rects1.length > 0) this.drawTikTokConnectedPillBox(ctx, rects1, pillBg);
          if (rects2.length > 0) this.drawTikTokConnectedPillBox(ctx, rects2, pillBg);
        }
      }

      // Draw unified rounded background card behind boxed titles (e.g. black_box_white / white_box_black) BEFORE rendering text!
      if (isBoxCardTitle && (l1Layout || l2Layout)) {
        const cardBg = (tpl.titleBoxColor && /^#[0-9a-fA-F]{3,8}$/.test(String(tpl.titleBoxColor).trim()))
          ? String(tpl.titleBoxColor).trim()
          : (tStyle === 'white_box_black' ? '#ffffff' : '#000000');
        const drawCardRect = (cx, topY, botY, contentW, refSize) => {
          const padX = Math.max(Math.round(width * 0.045), Math.round(refSize * 0.52));
          const padY = Math.max(Math.round(refSize * 0.42), 14);
          const cw = Math.min(width * 0.96, Math.max(width * 0.88, contentW + padX * 2));
          const ch = (botY - topY) + padY * 2;
          const rx = clamp(cx - cw / 2, width * 0.02, Math.max(width * 0.02, width - cw - width * 0.02));
          const ry = topY - padY;
          const rad = Math.round(Math.min(ch * 0.30, width * 0.042));
          ctx.save();
          ctx.fillStyle = cardBg;
          ctx.shadowColor = 'rgba(0,0,0,0.22)';
          ctx.shadowBlur = 10;
          ctx.beginPath();
          if (ctx.roundRect) ctx.roundRect(rx, ry, cw, ch, rad);
          else ctx.rect(rx, ry, cw, ch);
          ctx.fill();
          ctx.restore();
        };

        const l1Top = l1Layout ? l1Layout.y - l1Layout.blockH * 0.5 : 0;
        const l1Bot = l1Layout ? l1Layout.y + l1Layout.blockH * 0.5 : 0;
        const l2Top = l2Layout ? l2Layout.y - l2Layout.blockH * 0.5 : 0;
        const l2Bot = l2Layout ? l2Layout.y + l2Layout.blockH * 0.5 : 0;

        if (l1Layout && l2Layout && Math.abs(l2Top - l1Bot) <= Math.max(l1Layout.s, l2Layout.s) * 2.2 && Math.abs(l2Layout.x - l1Layout.x) <= width * 0.16) {
          const minY = Math.min(l1Top, l2Top);
          const maxY = Math.max(l1Bot, l2Bot);
          drawCardRect((l1Layout.x + l2Layout.x) / 2, minY, maxY, Math.max(l1Layout.w, l2Layout.w), Math.max(l1Layout.s, l2Layout.s));
        } else {
          if (l1Layout) drawCardRect(l1Layout.x, l1Top, l1Bot, l1Layout.w, l1Layout.s);
          if (l2Layout) drawCardRect(l2Layout.x, l2Top, l2Bot, l2Layout.w, l2Layout.s);
        }
      }

      if (l1Layout) {
        this.textHitBoxes = this.textHitBoxes || [];
        this.textHitBoxes.push({
          id: 'tpl:titleTop',
          cx: l1Layout.x,
          cy: l1Layout.y,
          halfW: l1Layout.w / 2 + Math.max(14, l1Layout.s * 0.35),
          halfH: Math.max(16, l1Layout.blockH / 2 + l1Layout.s * 0.25)
        });
        ctx.save();
        ctx.font = makeTitleFont(l1Layout.s);
        const n1 = l1Layout.lines.length;
        for (let i = 0; i < n1; i++) {
          const ly = l1Layout.y + (i - (n1 - 1) / 2) * l1Layout.lineStep;
          renderStyledTitleLine(l1Layout.lines[i], l1Layout.x, ly, l1Layout.s, false);
        }
        ctx.restore();
      }

      if (l2Layout) {
        this.textHitBoxes = this.textHitBoxes || [];
        this.textHitBoxes.push({
          id: 'tpl:titleBottom',
          cx: l2Layout.x,
          cy: l2Layout.y,
          halfW: l2Layout.w / 2 + Math.max(14, l2Layout.s * 0.35),
          halfH: Math.max(16, l2Layout.blockH / 2 + l2Layout.s * 0.25)
        });
        ctx.save();
        ctx.font = makeTitleFont(l2Layout.s);
        const n2 = l2Layout.lines.length;
        for (let i = 0; i < n2; i++) {
          const ly = l2Layout.y + (i - (n2 - 1) / 2) * l2Layout.lineStep;
          renderStyledTitleLine(l2Layout.lines[i], l2Layout.x, ly, l2Layout.s, true);
        }
        ctx.restore();
      }
      ctx.restore();
    }

    // BOTTOM FOOTER (below the 4:3 box: PART X [underline | black_box | white_box | pill_outline] + @Watermark)
    const boxBottom = viewport.y + viewport.h;
    const bottomSpace = height - boxBottom;
    const rawPart = tpl.hidePartText ? '' : String(tpl.partText || '').trim();
    const partStyle = tpl.partStyle || 'underline';
    const partText = (partStyle === 'white_box' || partStyle === 'black_box') ? rawPart : rawPart.toUpperCase();
    const watermark = tpl.hideWatermark ? '' : String(tpl.watermark || '').trim();

    if (partText || watermark) {
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const defaultPartY = boxBottom + Math.round(bottomSpace * 0.42);
      this.titleDefaultAnchors.part = { x: 0.5, y: defaultPartY / Math.max(1, height) };
      const hasPartX = tpl.partX !== null && tpl.partX !== undefined && Number.isFinite(Number(tpl.partX));
      const hasPartY = tpl.partY !== null && tpl.partY !== undefined && Number.isFinite(Number(tpl.partY));
      const partX = hasPartX ? Math.round(clamp(Number(tpl.partX), 0.03, 0.97) * width) : Math.round(width / 2);
      const partY = hasPartY ? Math.round(clamp(Number(tpl.partY), 0.03, 0.97) * height) : defaultPartY;
      const partScale = clamp(Number(tpl.partScale) || 1, 0.5, 1.8);

      if (partText) {
        let hitHalfW = Math.max(54, width * 0.14);
        let hitHalfH = Math.max(26, width * 0.055);
        if (tpl.partDrawnInFrame && bgImg) {
          // The Part pill/box graphic is already drawn in the uploaded frame image — render crisp text centered right inside it!
          const partSize = this.fitFontSize(
            ctx,
            partText,
            width * 0.26 * partScale,
            Math.round(width * 0.046 * partScale),
            (sz) => `800 ${sz}px "Montserrat", "Segoe UI", Arial, sans-serif`
          );
          const tw = ctx.measureText(partText).width;
          hitHalfW = Math.max(58, tw / 2 + 24);
          hitHalfH = Math.max(26, partSize * 0.9);
          ctx.shadowColor = 'rgba(0, 0, 0, 0.6)';
          ctx.shadowBlur = 8;
          ctx.fillStyle = '#ffffff';
          ctx.fillText(partText, partX, partY + 1);
          ctx.shadowBlur = 0;
        } else if (partStyle === 'black_box') {
          const partSize = this.fitFontSize(
            ctx,
            partText,
            width * 0.52 * partScale,
            Math.round(width * 0.068 * partScale),
            (sz) => `900 ${sz}px Impact, "Anton", "Arial Black", "Segoe UI", sans-serif`
          );
          const tw = ctx.measureText(partText).width;
          const bw = Math.max(tw + width * 0.095, width * 0.24 * partScale);
          const bh = Math.round(partSize * 1.62);
          hitHalfW = Math.max(54, bw / 2 + 10);
          hitHalfH = Math.max(26, bh / 2 + 10);
          ctx.fillStyle = '#000000';
          ctx.shadowColor = 'rgba(0,0,0,0.30)';
          ctx.shadowBlur = 10;
          ctx.beginPath();
          ctx.roundRect(partX - bw / 2, partY - bh / 2, bw, bh, Math.round(bh * 0.22));
          ctx.fill();
          ctx.shadowBlur = 0;
          ctx.fillStyle = '#ffffff';
          ctx.fillText(partText, partX, partY + 2);
        } else if (partStyle === 'white_box') {
          const partSize = this.fitFontSize(
            ctx,
            partText,
            width * 0.52 * partScale,
            Math.round(width * 0.082 * partScale),
            (sz) => `900 ${sz}px Impact, "Arial Black", "Segoe UI", sans-serif`
          );
          const tw = ctx.measureText(partText).width;
          const bw = Math.max(tw + width * 0.12, width * 0.28 * partScale);
          const bh = Math.round(partSize * 1.55);
          hitHalfW = Math.max(54, bw / 2 + 10);
          hitHalfH = Math.max(26, bh / 2 + 10);
          ctx.fillStyle = '#ffffff';
          ctx.shadowColor = 'rgba(0,0,0,0.45)';
          ctx.shadowBlur = 14;
          ctx.beginPath();
          ctx.roundRect(partX - bw / 2, partY - bh / 2, bw, bh, Math.round(bh * 0.24));
          ctx.fill();
          ctx.shadowBlur = 0;
          ctx.fillStyle = '#09090b';
          ctx.fillText(partText, partX, partY + 2);
        } else if (partStyle === 'pill_outline') {
          const partSize = this.fitFontSize(
            ctx,
            partText,
            width * 0.5 * partScale,
            Math.round(width * 0.058 * partScale),
            (sz) => `900 ${sz}px Impact, "Arial Black", "Segoe UI", sans-serif`
          );
          const tw = ctx.measureText(partText).width;
          const bw = Math.max(tw + width * 0.13, width * 0.28 * partScale);
          const bh = Math.round(partSize * 1.55);
          hitHalfW = Math.max(54, bw / 2 + 10);
          hitHalfH = Math.max(26, bh / 2 + 10);
          ctx.fillStyle = 'rgba(10, 12, 18, 0.72)';
          ctx.strokeStyle = tpl.partBorderColor || '#ffffff';
          ctx.lineWidth = Math.max(3, Math.round(width * 0.0045));
          ctx.beginPath();
          ctx.roundRect(partX - bw / 2, partY - bh / 2, bw, bh, bh / 2);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#ffffff';
          ctx.fillText(partText, partX, partY + 1);
        } else {
          const partSize = this.fitFontSize(
            ctx,
            partText,
            width * 0.65 * partScale,
            Math.round(width * 0.088 * partScale),
            (sz) => `900 ${sz}px Impact, "Arial Black", "Segoe UI", sans-serif`
          );
          const textW = ctx.measureText(partText).width;
          hitHalfW = Math.max(54, textW / 2 + 20);
          hitHalfH = Math.max(28, partSize * 0.85);
          ctx.fillStyle = '#ffffff';
          ctx.fillText(partText, partX, partY);

          if (tpl.showPartUnderline !== false) {
            const barW = Math.max(textW * 1.12, width * 0.2);
            const barH = Math.max(5, Math.round(partSize * 0.11));
            const barY = partY + Math.round(partSize * 0.56);
            ctx.fillStyle = accent;
            ctx.beginPath();
            ctx.roundRect(partX - barW / 2, barY, barW, barH, barH / 2);
            ctx.fill();
          }
        }
        if (!isExportOverlay) {
          this.textHitBoxes.push({
            id: 'tpl:part',
            cx: partX,
            cy: partY,
            halfW: hitHalfW,
            halfH: hitHalfH
          });
        }
      }

      if (watermark) {
        const wmMove = tpl.watermarkMove !== false;
        // When moving watermark is enabled, skip baking static watermark into static template PNG (FFmpeg animates watermark_sprite.png smoothly!)
        if (!(isExportOverlay && wmMove)) {
          const wmScale = clamp(Number(tpl.watermarkScale) || 1, 0.5, 1.8);
          const wmSize = Math.round(width * 0.044 * wmScale);
          const defaultWmY = partText ? partY + Math.round(width * 0.14) : boxBottom + Math.round(bottomSpace * 0.48);
          this.titleDefaultAnchors.watermark = { x: 0.5, y: clamp(defaultWmY / Math.max(1, height), 0.05, 0.96) };
          ctx.font = `700 ${wmSize}px "Segoe UI", Arial, sans-serif`;
          const wmW = Math.max(24, ctx.measureText(watermark).width);
          const wmH = Math.max(16, Math.round(wmSize * 1.25));

          let wmX;
          let wmY;
          if (wmMove) {
            const pos = this.computeMovingWatermarkPos(width, height, wmW, wmH, currentTime, tpl.watermarkMoveSpeed);
            wmX = Math.round(pos.cx);
            wmY = Math.round(pos.cy);
          } else {
            const hasWmX = tpl.watermarkX !== null && tpl.watermarkX !== undefined && Number.isFinite(Number(tpl.watermarkX));
            const hasWmY = tpl.watermarkY !== null && tpl.watermarkY !== undefined && Number.isFinite(Number(tpl.watermarkY));
            wmX = hasWmX ? Math.round(clamp(Number(tpl.watermarkX), 0.03, 0.97) * width) : Math.round(width / 2);
            wmY = hasWmY ? Math.round(clamp(Number(tpl.watermarkY), 0.03, 0.98) * height) : defaultWmY;
          }

          const wmOpacity = clamp(Number.isFinite(Number(tpl.watermarkOpacity)) ? Number(tpl.watermarkOpacity) : 0.45, 0.05, 1);
          if (partStyle === 'white_box' || wmMove) {
            ctx.lineWidth = Math.max(3, Math.round(wmSize * 0.12));
            ctx.strokeStyle = `rgba(0,0,0,${(wmOpacity * 0.85).toFixed(3)})`;
            ctx.strokeText(watermark, wmX, wmY);
            ctx.fillStyle = `rgba(255, 255, 255, ${wmOpacity.toFixed(3)})`;
          } else {
            ctx.fillStyle = `rgba(255, 255, 255, ${wmOpacity.toFixed(3)})`;
          }
          ctx.fillText(watermark, wmX, wmY);
          if (!isExportOverlay) {
            this.textHitBoxes.push({
              id: 'tpl:watermark',
              cx: wmX,
              cy: wmY,
              halfW: Math.max(48, wmW / 2 + 18),
              halfH: Math.max(22, wmSize * 0.85)
            });
          }
        }
      }
      ctx.restore();
    }
  }

  hitTestTextAt(canvasX, canvasY) {
    const boxes = this.textHitBoxes || [];
    for (let i = boxes.length - 1; i >= 0; i--) {
      const b = boxes[i];
      if (Math.abs(canvasX - b.cx) <= b.halfW && Math.abs(canvasY - b.cy) <= b.halfH) return b;
    }
    return null;
  }

  hitTestSelectedDeleteBtnAt(canvasX, canvasY) {
    const btn = this.selectedTextDeleteBtn;
    if (!btn || !this.selectedTextElementId) return null;
    if (Math.hypot(canvasX - btn.x, canvasY - btn.y) <= Math.max(18, btn.r * 1.45)) {
      return btn;
    }
    return null;
  }

  drawSelectedTextDeleteGizmo(ctx, width, height) {
    if (!this.selectedTextElementId || this.isExporting) {
      this.selectedTextDeleteBtn = null;
      return;
    }
    const box = (this.textHitBoxes || []).find((b) => b.id === this.selectedTextElementId);
    if (!box) {
      this.selectedTextDeleteBtn = null;
      return;
    }
    const left = clamp(box.cx - box.halfW, 6, width - 12);
    const top = clamp(box.cy - box.halfH, 6, height - 12);
    const bw = Math.max(24, Math.min(width - left - 6, box.halfW * 2));
    const bh = Math.max(20, Math.min(height - top - 6, box.halfH * 2));
    const r = Math.max(13, Math.round(width * 0.02));
    const bx = clamp(left + bw, r + 6, width - r - 6);
    const by = clamp(top, r + 6, height - r - 6);

    this.selectedTextDeleteBtn = { id: box.id, x: bx, y: by, r };

    ctx.save();
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.9)';
    ctx.lineWidth = Math.max(2, Math.round(width * 0.0028));
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(left, top, bw, bh);
    ctx.setLineDash([]);

    // Floating red circular ✕ delete button on top-right corner
    ctx.fillStyle = '#ef4444';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(2, Math.round(width * 0.003));
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.arc(bx, by, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.shadowBlur = 0;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = Math.max(2.4, Math.round(r * 0.2));
    ctx.lineCap = 'round';
    const d = r * 0.42;
    ctx.beginPath();
    ctx.moveTo(bx - d, by - d);
    ctx.lineTo(bx + d, by + d);
    ctx.moveTo(bx + d, by - d);
    ctx.lineTo(bx - d, by + d);
    ctx.stroke();
    ctx.restore();
  }

  hitTestVideoBoxHandleAt(canvasX, canvasY) {
    const h = this.videoBoxHandles;
    if (!h || !this.videoBoxSelected) return null;
    const hitR = Math.max(20, h.radius * 2.1);
    for (const item of h.handles) {
      if (Math.hypot(canvasX - item.x, canvasY - item.y) <= hitR) {
        return { handle: item.id, vp: h.vp };
      }
    }
    return null;
  }

  drawVideoBoxTransformHandles(ctx, width, viewport) {
    if (!viewport?.enabled || !this.videoBoxSelected || store.selected?.track === 'overlay') {
      this.videoBoxHandles = null;
      return;
    }
    const { x, y, w, h } = viewport;
    const r = Math.max(8, Math.round(width * 0.012));
    const handles = [
      { id: 'nw', x, y, kind: 'corner' },
      { id: 'ne', x: x + w, y, kind: 'corner' },
      { id: 'se', x: x + w, y: y + h, kind: 'corner' },
      { id: 'sw', x, y: y + h, kind: 'corner' },
      { id: 'n', x: x + w / 2, y, kind: 'edgeH' },
      { id: 's', x: x + w / 2, y: y + h, kind: 'edgeH' },
      { id: 'w', x, y: y + h / 2, kind: 'edgeV' },
      { id: 'e', x: x + w, y: y + h / 2, kind: 'edgeV' }
    ];
    this.videoBoxHandles = { vp: { x, y, w, h }, radius: r, handles };

    ctx.save();
    ctx.strokeStyle = '#10b981';
    ctx.lineWidth = Math.max(2.5, width * 0.0035);
    ctx.setLineDash([8, 5]);
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);

    for (const pt of handles) {
      ctx.fillStyle = '#ecfdf5';
      ctx.strokeStyle = '#059669';
      ctx.lineWidth = Math.max(2, width * 0.003);
      if (pt.kind === 'corner') {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else if (pt.kind === 'edgeH') {
        const bw = r * 2.8;
        const bh = r * 1.1;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(pt.x - bw / 2, pt.y - bh / 2, bw, bh, bh / 2);
        else ctx.rect(pt.x - bw / 2, pt.y - bh / 2, bw, bh);
        ctx.fill();
        ctx.stroke();
      } else {
        const bw = r * 1.1;
        const bh = r * 2.8;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(pt.x - bw / 2, pt.y - bh / 2, bw, bh, bw / 2);
        else ctx.rect(pt.x - bw / 2, pt.y - bh / 2, bw, bh);
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  hitTestOverlayAt(canvasX, canvasY) {
    if (this.stealthHideOverlays || !this.showOverlayGizmo) return null;
    const boxes = this.overlayHitBoxes || [];
    // First check handles (rotate / scale) of currently selected overlay
    for (let i = boxes.length - 1; i >= 0; i--) {
      const b = boxes[i];
      if (!b.selected) continue;
      const knobR = Math.max(18, b.handleRadius * 1.6);
      if (b.rotHandle && Math.hypot(canvasX - b.rotHandle.x, canvasY - b.rotHandle.y) <= knobR) {
        return { ...b, mode: 'rotate' };
      }
      if (Array.isArray(b.corners)) {
        for (const c of b.corners) {
          if (Math.hypot(canvasX - c.x, canvasY - c.y) <= knobR) {
            return { ...b, mode: 'scale' };
          }
        }
      }
    }
    // Then check rotated body of any visible overlay top-to-bottom
    for (let i = boxes.length - 1; i >= 0; i--) {
      const b = boxes[i];
      const dx = canvasX - b.cx;
      const dy = canvasY - b.cy;
      const cos = Math.cos(-b.rad);
      const sin = Math.sin(-b.rad);
      const lx = dx * cos - dy * sin;
      const ly = dx * sin + dy * cos;
      if (Math.abs(lx) <= b.halfW && Math.abs(ly) <= b.halfH) {
        return { ...b, mode: 'move' };
      }
    }
    return null;
  }

  drawOverlayClips(ctx, width, height, t, frameOverrides = null) {
    const overlayClips = Array.isArray(store.project.overlayClips) ? store.project.overlayClips : [];
    if (!frameOverrides) {
      this.overlayHitBoxes = [];
    }
    if (!overlayClips.length) return;
    // Stealth mode: completely hide overlay clips & bounding box on the edit preview screen while keeping full export intact!
    if (!frameOverrides && this.stealthHideOverlays) return;

    const selOverlayId = (!frameOverrides && store.selected?.track === 'overlay') ? store.selected.id : null;

    for (const ov of overlayClips) {
      if (ov.enabled === false) continue;
      const start = Number(ov.start) || 0;
      const dur = Math.max(0.1, Number(ov.duration) || 1);
      if (t < start || t >= start + dur) continue;

      const media = store.getMediaById(ov.mediaId);
      const overrideSample = frameOverrides?.get(ov.id) || null;
      const entry = this.overlayElements.get(ov.id);
      if (!overrideSample && !entry) continue;

      const el = entry?.el || null;
      if (!overrideSample) {
        if (entry.kind === 'video' && (!el || el.readyState < 2)) continue;
        if (entry.kind === 'image' && (!el || !el.complete || !el.naturalWidth)) continue;
      }

      const natW = overrideSample
        ? (overrideSample.displayWidth || overrideSample.codedWidth || media?.width || 360)
        : (entry.kind === 'image' ? (el.naturalWidth || 360) : (el.videoWidth || media?.width || 360));
      const natH = overrideSample
        ? (overrideSample.displayHeight || overrideSample.codedHeight || media?.height || 640)
        : (entry.kind === 'image' ? (el.naturalHeight || 640) : (el.videoHeight || media?.height || 640));

      const localTime = clamp(t - start, 0, dur);
      const st = evaluateOverlayState(ov, localTime);

      const drawW = Math.max(24, width * st.scale);
      const drawH = Math.max(24, drawW * (natH / Math.max(1, natW)));
      const cx = st.x * width;
      const cy = st.y * height;
      const rad = (st.rotation * Math.PI) / 180;

      ctx.save();
      ctx.globalAlpha = clamp(st.opacity, 0.001, 1);
      ctx.translate(cx, cy);
      ctx.rotate(rad);
      if (overrideSample) {
        if (typeof overrideSample.draw === 'function') {
          overrideSample.draw(ctx, -drawW / 2, -drawH / 2, drawW, drawH);
        } else {
          ctx.drawImage(overrideSample, -drawW / 2, -drawH / 2, drawW, drawH);
        }
      } else {
        ctx.drawImage(el, -drawW / 2, -drawH / 2, drawW, drawH);
      }
      ctx.restore();

      if (!frameOverrides) {
        const isSel = selOverlayId === ov.id;
        const halfW = drawW / 2;
        const halfH = drawH / 2;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const toWorld = (lx, ly) => ({
          x: cx + lx * cos - ly * sin,
          y: cy + lx * sin + ly * cos
        });
        const handleRadius = Math.max(8, Math.round(width * 0.013));
        const rotOffset = Math.max(30, Math.round(width * 0.055));
        const corners = [
          toWorld(-halfW, -halfH),
          toWorld(halfW, -halfH),
          toWorld(halfW, halfH),
          toWorld(-halfW, halfH)
        ];
        const rotHandle = toWorld(0, -halfH - rotOffset);

        this.overlayHitBoxes.push({
          id: ov.id,
          cx,
          cy,
          halfW,
          halfH,
          rad,
          scale: st.scale,
          rotation: st.rotation,
          opacity: st.opacity,
          selected: isSel,
          handleRadius,
          corners,
          rotHandle
        });

        // CapCut-style cyan bounding box & transform handles on selected overlay (preview only, ONLY when user enables gizmo & paused!)
        if (isSel && this.showOverlayGizmo && !store.isPlaying) {
          ctx.save();
          ctx.translate(cx, cy);
          ctx.rotate(rad);
          ctx.strokeStyle = '#22d3ee';
          ctx.lineWidth = Math.max(2.5, width * 0.0036);
          ctx.strokeRect(-halfW, -halfH, drawW, drawH);

          // Stem & rotation knob at top
          ctx.beginPath();
          ctx.moveTo(0, -halfH);
          ctx.lineTo(0, -halfH - rotOffset);
          ctx.stroke();

          ctx.fillStyle = '#082f49';
          ctx.beginPath();
          ctx.arc(0, -halfH - rotOffset, handleRadius * 1.15, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();

          // Corner scale knobs
          for (const [lx, ly] of [[-halfW, -halfH], [halfW, -halfH], [halfW, halfH], [-halfW, halfH]]) {
            ctx.fillStyle = '#ecfeff';
            ctx.beginPath();
            ctx.arc(lx, ly, handleRadius * 0.85, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
          ctx.restore();
        }
      }
    }
  }

  // Deterministic full-screen DVD-style bouncing watermark position (matches FFmpeg GPU overlay expression 100%!)
  computeMovingWatermarkPos(width, height, wmW, wmH, tSec = 0, moveSpeed = 0.6) {
    const spd = clamp(Number.isFinite(Number(moveSpeed)) ? Number(moveSpeed) : 0.6, 0.1, 2.5);
    const marginX = Math.max(12, Math.round(width * 0.035));
    const marginY = Math.max(16, Math.round(height * 0.04));
    const xMin = marginX;
    const yMin = marginY;
    const spanX = Math.max(2, width - wmW - marginX * 2);
    const spanY = Math.max(2, height - wmH - marginY * 2);
    const vx = 0.11 * spd * width;
    const vy = 0.068 * spd * height;
    const phaseX = spanX * 0.25;
    const phaseY = spanY * 0.35;
    const t = Math.max(0, Number(tSec) || 0);
    const twoX = 2 * spanX;
    const twoY = 2 * spanY;
    const modX = (((phaseX + t * vx) % twoX) + twoX) % twoX;
    const modY = (((phaseY + t * vy) % twoY) + twoY) % twoY;
    const x = xMin + (spanX - Math.abs(modX - spanX));
    const y = yMin + (spanY - Math.abs(modY - spanY));
    return { x, y, cx: x + wmW / 2, cy: y + wmH / 2 };
  }

  // Export transparent PNG containing ONLY the 4:3 viral template header/footer (or full graphic frame with transparent video cutout!) for pixel-identical FFmpeg GPU overlay
  renderTemplateOverlayPng(width, height) {
    const viewport = this.getTemplateViewport(width, height);
    if (!viewport.enabled) return '';
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, width, height);
    this.drawTemplateOverlay(ctx, width, height, viewport, true, true, 0);
    return c.toDataURL('image/png');
  }

  // Export tightly-cropped transparent PNG sprite of the watermark text so FFmpeg GPU can animate it bouncing across the full screen with zero font mismatch!
  renderWatermarkSpritePng(width, height) {
    const tpl = store.project.template;
    if (!tpl || tpl.watermarkMove === false || tpl.hideWatermark) return '';
    const watermark = String(tpl.watermark || '').trim();
    if (!watermark) return '';
    const wmScale = clamp(Number(tpl.watermarkScale) || 1, 0.5, 1.8);
    const wmSize = Math.round(width * 0.044 * wmScale);
    const padX = Math.max(12, Math.round(wmSize * 0.35));
    const padY = Math.max(10, Math.round(wmSize * 0.35));

    const meas = document.createElement('canvas').getContext('2d');
    meas.font = `700 ${wmSize}px "Segoe UI", Arial, sans-serif`;
    const textW = Math.ceil(meas.measureText(watermark).width);
    const spriteW = Math.min(width - 16, Math.max(32, textW + padX * 2)) & ~1;
    const spriteH = Math.min(Math.round(height * 0.25), Math.max(24, Math.ceil(wmSize * 1.25) + padY * 2)) & ~1;

    const c = document.createElement('canvas');
    c.width = spriteW;
    c.height = spriteH;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, spriteW, spriteH);
    ctx.font = `700 ${wmSize}px "Segoe UI", Arial, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    const wmOpacity = clamp(Number.isFinite(Number(tpl.watermarkOpacity)) ? Number(tpl.watermarkOpacity) : 0.45, 0.05, 1);
    ctx.lineWidth = Math.max(3, Math.round(wmSize * 0.12));
    ctx.strokeStyle = `rgba(0,0,0,${(wmOpacity * 0.85).toFixed(3)})`;
    ctx.strokeText(watermark, spriteW / 2, spriteH / 2);
    ctx.fillStyle = `rgba(255, 255, 255, ${wmOpacity.toFixed(3)})`;
    ctx.fillText(watermark, spriteW / 2, spriteH / 2);
    return c.toDataURL('image/png');
  }

  // Shared renderer for the 8 Viral Neon / Glow Typography presets (Titles, Text Overlays & Subtitles)
  drawViralNeonText(ctx, style, text, cx, cy, sz, { isBottomLine = false, isActive = true } = {}) {
    const clean = String(text || '');
    if (!clean) return;
    ctx.save();
    ctx.lineJoin = 'round';
    const w = Math.max(20, ctx.measureText(clean).width);
    const makeVertGrad = (stops) => {
      const g = ctx.createLinearGradient(cx, cy - sz * 0.55, cx, cy + sz * 0.55);
      stops.forEach(([pos, col]) => g.addColorStop(pos, col));
      return g;
    };
    const makeHorizGrad = (stops) => {
      const g = ctx.createLinearGradient(cx - w / 2, cy, cx + w / 2, cy);
      stops.forEach(([pos, col]) => g.addColorStop(pos, col));
      return g;
    };

    if (style === 'vt_crimson_pill') {
      if (isBottomLine || isActive) {
        const padX = Math.round(sz * 0.34);
        const padY = Math.round(sz * 0.18);
        const pw = w + padX * 2;
        const ph = sz * 1.12 + padY;
        const pGrad = ctx.createLinearGradient(cx - pw / 2, cy, cx + pw / 2, cy);
        pGrad.addColorStop(0, 'rgba(235, 38, 56, 0.94)');
        pGrad.addColorStop(1, 'rgba(185, 22, 42, 0.94)');
        ctx.save();
        ctx.shadowColor = '#ff2a40';
        ctx.shadowBlur = Math.max(14, Math.round(sz * 0.36));
        ctx.fillStyle = pGrad;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.lineWidth = Math.max(2.5, Math.round(sz * 0.055));
        ctx.beginPath();
        ctx.roundRect(cx - pw / 2, cy - ph / 2, pw, ph, Math.round(ph * 0.24));
        ctx.fill();
        ctx.stroke();
        ctx.restore();
        ctx.fillStyle = '#ffffff';
        ctx.shadowColor = 'rgba(0,0,0,0.45)';
        ctx.shadowBlur = 4;
        ctx.fillText(clean, cx, cy + 1);
      } else {
        ctx.lineWidth = Math.max(5, Math.round(sz * 0.14));
        ctx.strokeStyle = '#240407';
        ctx.shadowColor = '#ff1e38';
        ctx.shadowBlur = Math.max(16, Math.round(sz * 0.38));
        ctx.strokeText(clean, cx, cy);
        ctx.fillStyle = makeVertGrad([[0, '#ff6b78'], [0.5, '#ff1f36'], [1, '#b80a1c']]);
        ctx.fillText(clean, cx, cy);
      }
      ctx.restore();
      return;
    }

    let fill = '#ffffff';
    let stroke = '#050814';
    let strokeW = Math.max(5, Math.round(sz * 0.14));
    let glowColor = '#00b4ff';
    let glowBlur = Math.max(16, Math.round(sz * 0.38));

    if (style === 'vt_electric_cyan') {
      fill = isActive
        ? makeVertGrad([[0, '#d8fcff'], [0.45, '#38e8ff'], [1, '#1a75ff']])
        : '#d6f4ff';
      stroke = '#041a40';
      glowColor = '#00b4ff';
    } else if (style === 'vt_hot_pink_mint') {
      if (isBottomLine || isActive) {
        fill = makeVertGrad([[0, '#a7ffdc'], [0.5, '#2ef5a0'], [1, '#08b874']]);
        stroke = '#04261a';
        glowColor = '#2ef5a0';
      } else {
        fill = makeVertGrad([[0, '#ff9ec8'], [0.5, '#ff3385'], [1, '#d60d63']]);
        stroke = '#2b0416';
        glowColor = '#ff2a85';
      }
    } else if (style === 'vt_gold_luxury') {
      fill = isActive
        ? makeVertGrad([[0, '#fff7ba'], [0.45, '#ffd42e'], [1, '#cc7a00']])
        : '#f7e6b0';
      stroke = '#1f1200';
      glowColor = '#ffb700';
    } else if (style === 'vt_magenta_velvet') {
      fill = makeHorizGrad([[0, '#ede9fe'], [0.52, '#f59eff'], [1, '#e84ce8']]);
      stroke = '#1e0624';
      glowColor = '#e879f9';
    } else if (style === 'vt_ice_crimson') {
      if (isBottomLine || isActive) {
        fill = makeVertGrad([[0, '#ff7588'], [0.5, '#ff2640'], [1, '#c40c24']]);
        stroke = '#240308';
        glowColor = '#ff2942';
      } else {
        fill = makeVertGrad([[0, '#f0fdff'], [0.5, '#a8f0ff'], [1, '#4cd3f5']]);
        stroke = '#061a24';
        glowColor = '#38bdf8';
      }
    } else if (style === 'vt_emerald_nature') {
      fill = makeVertGrad([[0, '#e2ffe0'], [0.45, '#4ade80'], [1, '#0f7a38']]);
      stroke = '#052e16';
      glowColor = '#22c55e';
    } else if (style === 'vt_lime_aqua') {
      fill = makeHorizGrad([[0, '#d9ff2e'], [0.5, '#66ff99'], [1, '#38f2ff']]);
      stroke = '#041f1a';
      glowColor = '#22d3ee';
    }

    // Pass 1: Vibrant neon outer aura + crisp rim stroke
    ctx.lineWidth = strokeW;
    ctx.strokeStyle = stroke;
    ctx.shadowColor = glowColor;
    ctx.shadowBlur = glowBlur;
    ctx.strokeText(clean, cx, cy);

    // Pass 2: Crisp gradient core with subtle inner glow
    ctx.shadowBlur = Math.max(6, Math.round(glowBlur * 0.45));
    ctx.fillStyle = fill;
    ctx.fillText(clean, cx, cy);
    ctx.restore();
  }

  drawTextOverlays(ctx, width, height, t, viewport = null) {
    for (const tc of store.project.textClips) {
      if (t < tc.start || t > tc.start + tc.duration) continue;
      const local = t - tc.start;
      // Snappy 0.10s pop-in so subtitles never feel delayed behind spoken voice
      const inP = clamp(local / 0.10, 0, 1);
      const outP = clamp((tc.duration - local) / 0.12, 0, 1);

      let alpha = 1;
      let scale = 1;
      let offsetY = 0;

      if (tc.animation === 'pop') {
        scale = 0.88 + 0.12 * easeOutCubic(inP);
        alpha = Math.min(1, 0.85 + inP * 0.15, Math.max(0.2, outP * 2.5));
      } else if (tc.animation === 'fade') {
        alpha = Math.min(inP, outP);
      } else if (tc.animation === 'slide_up') {
        offsetY = (1 - easeOutCubic(inP)) * 22;
        alpha = Math.min(1, 0.7 + inP * 0.3, Math.max(0.2, outP * 2.5));
      }

      const style = tc.style || 'capcut_bold';
      const isVtStyle = style.startsWith('vt_');
      const isSub =
        tc.isSubtitle ||
        style === 'viral_red' ||
        style === 'subtitle' ||
        style === 'capcut_box' ||
        style === 'capcut_yellow' ||
        style === 'capcut_karaoke' ||
        style.startsWith('cc_') ||
        isVtStyle;

      const rawWordList = String(tc.text || '').trim().split(/\s+/).filter(Boolean);
      const isSingleWordSub = Boolean(tc.isSubtitle && rawWordList.length === 1);
      // Punchy 1-word TikTok pop-in bounce (118% -> 100% over first 90ms)
      if (isSingleWordSub && local < 0.11) {
        const popP = clamp(local / 0.095, 0, 1);
        scale = 1.18 - 0.18 * easeOutCubic(popP);
        alpha = Math.min(1, 0.72 + popP * 0.28);
      }

      const inTemplateBox = Boolean(viewport?.enabled);
      const boxX = inTemplateBox ? viewport.x : 0;
      const boxY = inTemplateBox ? viewport.y : 0;
      const boxW = inTemplateBox ? viewport.w : width;
      const boxH = inTemplateBox ? viewport.h : height;

      const buildFont = (sz) => {
        if (style === 'capcut_box' || style === 'subtitle') return `700 ${sz}px "Segoe UI", sans-serif`;
        if (style === 'minimal') return `600 ${Math.round(sz * 0.85)}px "Segoe UI", sans-serif`;
        if (style === 'viral_red') return `900 ${Math.round(sz * 1.06)}px Impact, "Arial Black", "Segoe UI", sans-serif`;
        if (style === 'cc_red_glow') return `italic 900 ${Math.round(sz * 1.08)}px "Anton", Impact, "Arial Black", sans-serif`;
        if (style === 'cc_cyan_hi' || style === 'vt_ice_crimson') return `900 ${Math.round(sz * 1.08)}px "Anton", "Bebas Neue", Impact, sans-serif`;
        if (style === 'cc_yellow_hi' || style === 'cc_green_hi') return `900 ${Math.round(sz * 1.02)}px "Montserrat", "Arial Black", Impact, sans-serif`;
        if (style === 'cc_yellow_italic') return `italic 900 ${Math.round(sz * 1.06)}px "Montserrat", "Arial Black", Impact, sans-serif`;
        if (style === 'cc_mint_italic' || style === 'vt_lime_aqua') return `italic 900 ${Math.round(sz * 1.06)}px "Montserrat", "Arial Black", Impact, sans-serif`;
        if (isVtStyle) return `900 ${Math.round(sz * 1.04)}px "Montserrat", "Arial Black", "Segoe UI", sans-serif`;
        if (style === 'tiktok_classic_white') {
          return `600 ${Math.round(sz * 0.96)}px "Inter", "Segoe UI", "Helvetica Neue", Arial, sans-serif`;
        }
        if (style === 'cc_setting_cap' || style === 'cc_setting_upper') {
          return `900 ${Math.round(sz * 1.04)}px "Poppins", "Montserrat", "Arial Black", sans-serif`;
        }
        if (style === 'cc_white_stroke' || style === 'cc_gold_bold' || style === 'cc_lemon_stroke') {
          return `900 ${Math.round(sz * 1.0)}px "Montserrat", "Arial Black", "Segoe UI", sans-serif`;
        }
        return `900 ${sz}px "Segoe UI", Impact, sans-serif`;
      };

      const cleanLettersOnly = (raw) => String(raw || '')
        .replace(/(?<=[\p{L}\p{N}])['’](?=[\p{L}\p{N}])/gu, '')
        .replace(/[^\p{L}\p{N}\s*]+/gu, ' ')
        .replace(/(?<![\p{L}\p{N}\*])\*+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      const wantsUpper =
        style === 'viral_red' ||
        style === 'cc_red_glow' ||
        style === 'cc_cyan_hi' ||
        style === 'cc_yellow_hi' ||
        style === 'cc_yellow_italic' ||
        style === 'cc_green_hi' ||
        style === 'cc_mint_italic' ||
        style === 'cc_setting_upper' ||
        isVtStyle;

      const baseSubText = isSub ? cleanLettersOnly(tc.text) : String(tc.text || '');
      let renderText;
      if (style === 'cc_setting_cap') {
        const cleaned = cleanLettersOnly(tc.text);
        renderText = cleaned ? (cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase()) : '';
      } else if (style === 'cc_setting_upper') {
        renderText = cleanLettersOnly(tc.text).toUpperCase();
      } else {
        renderText = wantsUpper ? baseSubText.toUpperCase() : baseSubText;
      }
      if (!renderText.trim()) continue;
      // Always keep horizontal subtitle width cleanly inside the video width (90% max) for aesthetics
      const maxTextWidth = width * 0.90;
      const userFontScale = clamp(Number(tc.fontScale) || 1, 0.45, 2.2);
      const singleWordBoost = isSingleWordSub ? 1.24 : 1;
      let baseFontSize = Math.round(Math.min(boxW, boxH) * (isSub ? (inTemplateBox ? 0.072 : 0.056) : 0.072));
      if (inTemplateBox && isSub) {
        // Match reference 4:3 subtitle proportion (~5.4% of width = ~39px on 720px)
        baseFontSize = Math.round(width * 0.054);
      }
      let fontSize = Math.max(12, Math.round(baseFontSize * userFontScale * singleWordBoost));

      ctx.save();
      // Do NOT clip subtitles inside the 4:3 box so X/Y & fontScale can extend freely above/below the 4:3 frame!
      // Horizontal width is enforced below by maxTextWidth + centerX clamping inside [0, width].

      ctx.font = buildFont(fontSize);
      const singleLineText = renderText.replace(/\s+/g, ' ').trim();
      const singleLineW = ctx.measureText(singleLineText).width;
      const minOneLineSize = Math.max(12, Math.round(width * 0.024));
      const minTwoLineSize = Math.max(12, Math.round(width * 0.020));

      let lines;
      if (isSub && !renderText.includes('\n') && singleLineW <= maxTextWidth * 1.38 && userFontScale <= 1.25) {
        // Auto-fit short/medium subtitles cleanly onto 1 single line when at normal scale
        if (singleLineW > maxTextWidth) {
          const fitted = Math.max(minOneLineSize, Math.floor(fontSize * (maxTextWidth / singleLineW)));
          fontSize = fitted;
          ctx.font = buildFont(fontSize);
        }
        lines = this.wrapTextLines(ctx, singleLineText, maxTextWidth);
      } else {
        lines = this.wrapTextLines(ctx, renderText, maxTextWidth);
      }

      // Keep subtitles aesthetically clean (max 2-3 lines when enlarged) and NEVER wider than maxTextWidth!
      if (isSub) {
        const maxLines = userFontScale > 1.35 ? 3 : 2;
        while (lines.length > maxLines && fontSize > minTwoLineSize) {
          fontSize = Math.max(minTwoLineSize, fontSize - 2);
          ctx.font = buildFont(fontSize);
          lines = this.wrapTextLines(ctx, renderText, maxTextWidth);
        }
        if (lines.length > maxLines) {
          const words = singleLineText.split(/\s+/).filter(Boolean);
          const perLine = Math.ceil(words.length / maxLines);
          lines = [];
          for (let li = 0; li < words.length; li += perLine) {
            lines.push(words.slice(li, li + perLine).join(' '));
          }
        }
        const widest = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
        if (widest > maxTextWidth) {
          fontSize = Math.max(12, Math.floor(fontSize * (maxTextWidth / widest)));
          ctx.font = buildFont(fontSize);
        }
      }

      const lineHeight = Math.round(fontSize * 1.18);
      const halfSpan = ((lines.length - 1) * lineHeight) / 2;
      const strokePad = Math.ceil(fontSize * 0.18);
      const boxPadY = (style === 'capcut_box' || style === 'subtitle') ? Math.round(fontSize * 0.34) : strokePad;
      const halfBlockH = halfSpan + fontSize * 0.56 + boxPadY;
      const widestLineFinal = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
      const halfBlockW = widestLineFinal / 2 + strokePad;

      // Free positioning: tc.posX / tc.posY (0..1 across FULL 9:16 canvas height & width — NOT trapped in 4:3 box!).
      // Horizontal centerX is always clamped by halfBlockW so subtitle text NEVER clips outside the video's horizontal edges.
      const hasFreePos = Number.isFinite(Number(tc.posX)) && Number.isFinite(Number(tc.posY)) &&
        tc.posX !== null && tc.posY !== null;
      const safeMarginX = Math.max(12, Math.round(width * 0.04));
      const minCenterX = Math.min(width / 2, safeMarginX + halfBlockW);
      const maxCenterX = Math.max(width / 2, width - safeMarginX - halfBlockW);
      let centerX = width / 2;
      let yPos;
      if (hasFreePos) {
        const fx = clamp(Number(tc.posX), 0, 1);
        const fy = clamp(Number(tc.posY), 0, 1);
        centerX = clamp(width * fx, minCenterX, maxCenterX);
        const padY = Math.max(10, Math.round(height * 0.015));
        const minY = Math.min(height / 2, halfBlockH + padY);
        const maxY = Math.max(height / 2, height - halfBlockH - padY);
        yPos = clamp(height * fy, minY, maxY);
      } else if (inTemplateBox) {
        const edgeMargin = Math.max(8, Math.round(boxH * 0.032));
        if (tc.position === 'top') {
          yPos = boxY + edgeMargin + halfBlockH;
        } else if (tc.position === 'center') {
          yPos = boxY + boxH * 0.5;
        } else {
          // Lowered ~70px (scaled to 1920p) cleanly inside the bottom bar below the 16:9/4:3 video frame!
          const subDropPx = Math.round(70 * (height / 1920));
          yPos = Math.min(height - halfBlockH - 20, boxY + boxH + subDropPx);
        }
      } else {
        if (tc.position === 'top') yPos = height * 0.14 + halfBlockH;
        else if (tc.position === 'center') yPos = height * 0.5;
        else yPos = height * 0.88 - halfBlockH;
      }

      // Store approximate hit-box so the preview canvas can drag subtitles/text anywhere with the mouse
      try {
        const widestLine = Math.max(...lines.map((l) => ctx.measureText(l).width), 1);
        this.textHitBoxes.push({
          id: tc.id,
          cx: centerX,
          cy: yPos,
          halfW: widestLine / 2 + Math.max(10, fontSize * 0.25),
          halfH: halfBlockH + Math.max(6, lineHeight * 0.18),
          fontSize
        });
      } catch { /* ignore */ }

      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.translate(centerX, yPos + offsetY);
      ctx.scale(scale, scale);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      const startY = -halfSpan;

      // Compute active word index using exact word timestamps if available, else character-weighted progress
      const computeActiveWordIdx = (wordList) => {
        const wordCount = Array.isArray(wordList) ? wordList.length : Number(wordList) || 0;
        if (wordCount <= 1) return 0;
        if (Array.isArray(tc.words) && tc.words.length === wordCount) {
          let found = 0;
          for (let wi = 0; wi < tc.words.length; wi++) {
            if (t >= (tc.words[wi].start ?? tc.start) - 0.02) found = wi;
          }
          return found;
        }
        const progress = clamp(local / Math.max(0.08, tc.duration * 0.94), 0, 0.999);
        if (Array.isArray(wordList)) {
          const weights = wordList.map((w) => Math.max(2, String(w || '').replace(/[^\p{L}\p{N}]/gu, '').length));
          const totalW = weights.reduce((a, b) => a + b, 0) || wordCount;
          const targetW = progress * totalW;
          let acc = 0;
          for (let wi = 0; wi < wordList.length; wi++) {
            acc += weights[wi];
            if (targetW < acc) return wi;
          }
          return wordList.length - 1;
        }
        return Math.min(wordCount - 1, Math.floor(progress * wordCount));
      };

      // Resolve active keyword highlight rules for Auto Captions (subtitle_highlights or shared title_highlights)
      const subTpl = store.project.template || {};
      const subHiCfg = {
        enabled: subTpl.titleHighlightSettings?.enabled !== false,
        default_scale: clamp(Number(subTpl.titleHighlightSettings?.default_scale) || 1.22, 0.7, 2.2),
        default_color: subTpl.titleHighlightSettings?.default_color || '#FFE600',
        stroke_width: Number.isFinite(Number(subTpl.titleHighlightSettings?.stroke_width))
          ? Math.max(0, Number(subTpl.titleHighlightSettings.stroke_width))
          : 3,
        stroke_color: subTpl.titleHighlightSettings?.stroke_color || '#000000'
      };
      const rawSubHiList = (Array.isArray(subTpl.subtitleHighlights) && subTpl.subtitleHighlights.length > 0)
        ? subTpl.subtitleHighlights
        : (subTpl.subtitleHighlightSync !== false && Array.isArray(subTpl.titleHighlights) && subTpl.titleHighlights.length > 0
            ? subTpl.titleHighlights
            : null);
      // Expand with punctuation-stripped twins (e.g. "$8,000" -> "8000") since Auto Captions strip punctuation
      const subHiRules = (() => {
        if (!subHiCfg.enabled || !rawSubHiList || !rawSubHiList.length) return null;
        const expanded = [];
        const seen = new Set();
        for (const item of rawSubHiList) {
          if (!item) continue;
          const rawTxt = String(typeof item === 'string' ? item : (item.text ?? item.word ?? item.keyword ?? '')).trim();
          if (!rawTxt) continue;
          const pushItem = (txt) => {
            const key = txt.toLowerCase();
            if (!key || seen.has(key)) return;
            seen.add(key);
            expanded.push(typeof item === 'object' ? { ...item, text: txt } : { text: txt });
          };
          pushItem(rawTxt);
          const noDigitComma = rawTxt.replace(/(?<=\d),(?=\d)/g, '').replace(/[^\p{L}\p{N}\s']/gu, ' ').replace(/\s+/g, ' ').trim();
          if (noDigitComma && noDigitComma.toLowerCase() !== rawTxt.toLowerCase()) pushItem(noDigitComma);
          const cleanTxt = rawTxt.replace(/[^\p{L}\p{N}\s']/gu, '').replace(/\s+/g, ' ').trim();
          if (cleanTxt && cleanTxt.toLowerCase() !== rawTxt.toLowerCase()) pushItem(cleanTxt);
        }
        return expanded.length ? expanded : null;
      })();
      const baseSubFontStr = ctx.font;
      const makeSubHiFont = (sz) => baseSubFontStr.replace(/\b\d+(?:\.\d+)?px\b/, `${Math.max(10, Math.round(sz))}px`);
      const matchSubWordRule = (word) => {
        if (!subHiRules) return null;
        const segs = this.applyKeywordHighlightsToSegments([{ text: String(word || ''), hi: false, color: null, scale: 1 }], subHiRules, subHiCfg);
        const hi = segs.find((s) => s.hi);
        return hi ? { color: hi.color || subHiCfg.default_color, scale: clamp(Number(hi.scale) || subHiCfg.default_scale, 0.7, 2.2) } : null;
      };
      const lineHasSubKeyword = (line) => {
        if (!subHiRules) return false;
        return this.applyKeywordHighlightsToSegments([{ text: String(line || ''), hi: false, color: null, scale: 1 }], subHiRules, subHiCfg).some((s) => s.hi);
      };

      if (isVtStyle) {
        // 8 Viral Neon / Glow Typography Presets (both 1-word punch AND multi-word active highlight!)
        const allWords = lines.flatMap((l) => l.split(/\s+/).filter(Boolean));
        const multiHighlight = allWords.length > 1 && (
          style === 'vt_crimson_pill' ||
          style === 'vt_hot_pink_mint' ||
          style === 'vt_ice_crimson' ||
          style === 'vt_electric_cyan'
        );
        if (multiHighlight) {
          const activeIdx = computeActiveWordIdx(allWords);
          let globalIdx = 0;
          const spaceW = ctx.measureText(' ').width;
          lines.forEach((line, lineIdx) => {
            const ly = startY + lineIdx * lineHeight;
            const words = line.split(/\s+/).filter(Boolean);
            const widths = words.map((w) => ctx.measureText(w).width);
            const totalW = widths.reduce((a, b) => a + b, 0) + spaceW * Math.max(0, words.length - 1);
            let cursorX = -totalW / 2;
            words.forEach((word, wi) => {
              const w = widths[wi];
              const cx = cursorX + w / 2;
              const isAct = globalIdx === activeIdx;
              const kwRule = matchSubWordRule(word);
              ctx.save();
              if (kwRule) {
                const sw = Math.max(6, Math.round(fontSize * 0.16));
                this.drawHighlightedTitleLine(ctx, word, cx, ly, '#ffffff', kwRule.color, subHiCfg.stroke_color || '#000000', sw, null, makeSubHiFont, fontSize, [kwRule && { text: word, color: kwRule.color, scale: isAct ? Math.max(kwRule.scale, 1.07) : kwRule.scale }], subHiCfg);
              } else if (isAct) {
                ctx.translate(cx, ly);
                ctx.scale(1.07, 1.07);
                this.drawViralNeonText(ctx, style, word, 0, 0, fontSize, { isActive: true, isBottomLine: false });
              } else {
                this.drawViralNeonText(ctx, style, word, cx, ly, fontSize, { isActive: false, isBottomLine: false });
              }
              ctx.restore();
              cursorX += w + spaceW;
              globalIdx += 1;
            });
          });
        } else {
          lines.forEach((line, idx) => {
            const ly = startY + idx * lineHeight;
            if (lineHasSubKeyword(line)) {
              const sw = Math.max(6, Math.round(fontSize * 0.16));
              this.drawHighlightedTitleLine(ctx, line, 0, ly, '#ffffff', subHiCfg.default_color, subHiCfg.stroke_color || '#000000', sw, null, makeSubHiFont, fontSize, subHiRules, subHiCfg);
            } else {
              this.drawViralNeonText(ctx, style, line, 0, ly, fontSize, { isActive: true, isBottomLine: idx > 0 });
            }
          });
        }
      } else if (style === 'viral_red' || style === 'cc_cyan_hi' || style === 'cc_yellow_hi' || style === 'cc_green_hi') {
        // Active-word highlight styles: Viral Red, CapCut Cyan, CapCut Yellow, CapCut Neon Green!
        const activeColor =
          style === 'cc_cyan_hi'
            ? '#00c8ff'
            : style === 'cc_yellow_hi'
              ? '#ffe600'
              : style === 'cc_green_hi'
                ? '#4ade80'
                : (store.project.template?.highlightColor || store.project.template?.accentColor || '#ff2424');
        const allWords = lines.flatMap((l) => l.split(/\s+/).filter(Boolean));
        const activeIdx = computeActiveWordIdx(allWords);
        let globalIdx = 0;

        ctx.lineWidth = Math.max(6, Math.round(fontSize * (style === 'cc_cyan_hi' ? 0.15 : 0.18)));
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.85)';
        ctx.shadowBlur = 6;
        ctx.shadowOffsetY = 3;
        const spaceW = ctx.measureText(' ').width;

        lines.forEach((line, lineIdx) => {
          const ly = startY + lineIdx * lineHeight;
          const words = line.split(/\s+/).filter(Boolean);
          const kwRules = words.map((w) => matchSubWordRule(w));
          const widths = words.map((w, wi) => {
            const kw = kwRules[wi];
            if (kw && Math.abs(kw.scale - 1) > 0.01) {
              ctx.font = makeSubHiFont(Math.round(fontSize * kw.scale));
              const mw = ctx.measureText(w).width;
              ctx.font = baseSubFontStr;
              return mw;
            }
            return ctx.measureText(w).width;
          });
          const totalW = widths.reduce((a, b) => a + b, 0) + spaceW * Math.max(0, words.length - 1);
          let cursorX = -totalW / 2;

          words.forEach((word, wi) => {
            const w = widths[wi];
            const cx = cursorX + w / 2;
            const isHi = allWords.length > 1 ? globalIdx === activeIdx : true;
            const kw = kwRules[wi];
            if (kw) {
              const sc = kw.scale;
              ctx.save();
              ctx.font = makeSubHiFont(Math.round(fontSize * sc));
              ctx.lineWidth = Math.max(6, Math.round(fontSize * sc * (style === 'cc_cyan_hi' ? 0.15 : 0.18)));
              ctx.strokeStyle = subHiCfg.stroke_color || '#000000';
              const yLift = sc > 1.01 ? -Math.round((sc - 1) * fontSize * 0.06) : 0;
              ctx.strokeText(word, cx, ly + yLift);
              ctx.fillStyle = kw.color;
              ctx.fillText(word, cx, ly + yLift);
              ctx.restore();
            } else {
              ctx.strokeText(word, cx, ly);
              ctx.fillStyle = isHi ? activeColor : '#ffffff';
              ctx.fillText(word, cx, ly);
            }
            cursorX += w + spaceW;
            globalIdx += 1;
          });
        });
      } else if (style === 'cc_red_glow') {
        // Tile 1 ("THE"): Italic bold red with thick white sticker border + soft red outer glow!
        const sw = Math.max(7, Math.round(fontSize * 0.22));
        ctx.lineWidth = sw;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#ffffff';
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          if (lineHasSubKeyword(line)) {
            this.drawHighlightedTitleLine(ctx, line, 0, ly, '#ff1e1e', subHiCfg.default_color, '#ffffff', sw, null, makeSubHiFont, fontSize, subHiRules, subHiCfg);
          } else {
            ctx.save();
            ctx.shadowColor = '#ff2b2b';
            ctx.shadowBlur = Math.max(16, Math.round(fontSize * 0.42));
            ctx.strokeText(line, 0, ly);
            ctx.shadowBlur = 0;
            ctx.fillStyle = '#ff1e1e';
            ctx.fillText(line, 0, ly);
            ctx.restore();
          }
        });
      } else if (style === 'cc_white_stroke') {
        // Tile 2 ("quick"): Clean bold white with heavy black outline + crisp dark drop shadow
        const sw = Math.max(7, Math.round(fontSize * 0.20));
        ctx.lineWidth = sw;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.85)';
        ctx.shadowBlur = 8;
        ctx.shadowOffsetY = 4;
        ctx.fillStyle = '#ffffff';
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          if (lineHasSubKeyword(line)) {
            this.drawHighlightedTitleLine(ctx, line, 0, ly, '#ffffff', subHiCfg.default_color, '#000000', sw, null, makeSubHiFont, fontSize, subHiRules, subHiCfg);
          } else {
            ctx.strokeText(line, 0, ly);
            ctx.fillText(line, 0, ly);
          }
        });
      } else if (style === 'cc_setting_cap' || style === 'cc_setting_upper') {
        // Form A ("Setting" - hoa chữ đầu) & Form B ("SETTING" - in hoa hết), bỏ hết dấu câu: vàng đậm viền đen dày mịn
        const sw = Math.max(8, Math.round(fontSize * 0.24));
        ctx.lineWidth = sw;
        ctx.lineJoin = 'round';
        ctx.miterLimit = 2;
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.92)';
        ctx.shadowBlur = 7;
        ctx.shadowOffsetY = 3;
        ctx.fillStyle = '#ffe45e';
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          if (lineHasSubKeyword(line)) {
            this.drawHighlightedTitleLine(ctx, line, 0, ly, '#ffe45e', subHiCfg.default_color, '#000000', sw, null, makeSubHiFont, fontSize, subHiRules, subHiCfg);
          } else {
            ctx.strokeText(line, 0, ly);
            ctx.shadowBlur = 0;
            ctx.shadowOffsetY = 0;
            ctx.fillText(line, 0, ly);
            ctx.shadowBlur = 7;
            ctx.shadowOffsetY = 3;
          }
        });
      } else if (style === 'cc_gold_bold') {
        // Tile 6 ("The"): Warm creamy gold bold text with crisp black outline & solid drop shadow
        const sw = Math.max(5, Math.round(fontSize * 0.14));
        ctx.lineWidth = sw;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.92)';
        ctx.shadowBlur = 6;
        ctx.shadowOffsetY = 5;
        ctx.fillStyle = '#ffe45e';
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          if (lineHasSubKeyword(line)) {
            this.drawHighlightedTitleLine(ctx, line, 0, ly, '#ffe45e', subHiCfg.default_color, '#000000', sw, null, makeSubHiFont, fontSize, subHiRules, subHiCfg);
          } else {
            ctx.strokeText(line, 0, ly);
            ctx.fillText(line, 0, ly);
          }
        });
      } else if (style === 'cc_lemon_stroke' || style === 'cc_yellow_italic') {
        // Tile 7 ("quick") & Italic Yellow ("BEING"): Bright yellow with thick crisp black outline
        const sw = Math.max(7, Math.round(fontSize * 0.22));
        ctx.lineWidth = sw;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.85)';
        ctx.shadowBlur = 6;
        ctx.shadowOffsetY = 3;
        const baseYellow = style === 'cc_yellow_italic' ? '#ffe600' : '#f2ff00';
        ctx.fillStyle = baseYellow;
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          if (lineHasSubKeyword(line)) {
            this.drawHighlightedTitleLine(ctx, line, 0, ly, baseYellow, subHiCfg.default_color, '#000000', sw, null, makeSubHiFont, fontSize, subHiRules, subHiCfg);
          } else {
            ctx.strokeText(line, 0, ly);
            ctx.fillText(line, 0, ly);
          }
        });
      } else if (style === 'cc_mint_italic') {
        // Tile 8 ("QUICK"): Bold italic mint/emerald green with extra thick black outline + hard shadow
        const sw = Math.max(8, Math.round(fontSize * 0.23));
        ctx.lineWidth = sw;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.95)';
        ctx.shadowBlur = 4;
        ctx.shadowOffsetY = 4;
        ctx.fillStyle = '#2ee89a';
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          if (lineHasSubKeyword(line)) {
            this.drawHighlightedTitleLine(ctx, line, 0, ly, '#2ee89a', subHiCfg.default_color, '#000000', sw, null, makeSubHiFont, fontSize, subHiRules, subHiCfg);
          } else {
            ctx.strokeText(line, 0, ly);
            ctx.fillText(line, 0, ly);
          }
        });
      } else if (style === 'tiktok_classic_white') {
        // Iconic TikTok Classic: tight per-line rounded white connected pill boxes + crisp black Inter SemiBold text
        const padX = Math.max(12, Math.round(fontSize * 0.42));
        const pillH = Math.round(lineHeight * 1.12);
        const rad = Math.max(8, Math.round(fontSize * 0.28));
        const pillRects = lines.map((line, idx) => {
          const ly = startY + idx * lineHeight;
          const lw = subHiRules
            ? this.measureHighlightedLineWidth(ctx, line, fontSize, makeSubHiFont, subHiRules, subHiCfg)
            : ctx.measureText(line).width;
          const pw = Math.min(width * 0.94, lw + padX * 2);
          return { x: -pw / 2, y: ly - pillH / 2, w: pw, h: pillH, r: rad };
        });
        this.drawTikTokConnectedPillBox(ctx, pillRects, '#ffffff');
        ctx.shadowBlur = 0;
        ctx.shadowColor = 'transparent';
        ctx.fillStyle = '#000000';
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          if (lineHasSubKeyword(line)) {
            this.drawHighlightedTitleLine(ctx, line, 0, ly, '#000000', subHiCfg.default_color, '', 0, null, makeSubHiFont, fontSize, subHiRules, subHiCfg);
          } else {
            ctx.fillText(line, 0, ly);
          }
        });
      } else if (style === 'capcut_box' || style === 'subtitle') {
        const maxW = Math.max(...lines.map((l) => (subHiRules ? this.measureHighlightedLineWidth(ctx, l, fontSize, makeSubHiFont, subHiRules, subHiCfg) : ctx.measureText(l).width)));
        const padX = Math.round(fontSize * 0.55);
        const padY = Math.round(fontSize * 0.30);
        const bgH = (lines.length - 1) * lineHeight + fontSize + padY * 2;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.74)';
        ctx.beginPath();
        ctx.roundRect(
          -maxW / 2 - padX,
          -bgH / 2,
          maxW + padX * 2,
          bgH,
          12
        );
        ctx.fill();
        const baseFill = tc.color || '#ffffff';
        ctx.fillStyle = baseFill;
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          if (lineHasSubKeyword(line)) {
            this.drawHighlightedTitleLine(ctx, line, 0, ly, baseFill, subHiCfg.default_color, subHiCfg.stroke_color || '#000000', 0, null, makeSubHiFont, fontSize, subHiRules, subHiCfg);
          } else {
            ctx.fillText(line, 0, ly);
          }
        });
      } else if (style === 'capcut_karaoke') {
        const allWords = lines.flatMap((l) => l.split(/\s+/).filter(Boolean));
        const activeWordIdx = computeActiveWordIdx(allWords.length);
        let globalWordIdx = 0;

        ctx.lineWidth = Math.max(5, Math.round(fontSize * 0.13));
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        const spaceW = ctx.measureText(' ').width;

        lines.forEach((line, lineIdx) => {
          const ly = startY + lineIdx * lineHeight;
          const words = line.split(/\s+/).filter(Boolean);
          const widths = words.map((w) => ctx.measureText(w).width);
          const totalW = widths.reduce((a, b) => a + b, 0) + spaceW * Math.max(0, words.length - 1);
          let cursorX = -totalW / 2;

          words.forEach((word, wi) => {
            const w = widths[wi];
            const cx = cursorX + w / 2;
            const isActive = globalWordIdx === activeWordIdx;
            const kw = matchSubWordRule(word);

            if (isActive) {
              const karHi = kw ? kw.color : (store.project.template?.highlightColor || '#00e5ff');
              ctx.save();
              ctx.fillStyle = karHi;
              ctx.beginPath();
              ctx.roundRect(cursorX - 8, ly - fontSize * 0.56, w + 16, fontSize * 1.12, 10);
              ctx.fill();
              ctx.fillStyle = '#07111a';
              ctx.fillText(word, cx, ly);
              ctx.restore();
            } else if (kw) {
              ctx.save();
              ctx.font = makeSubHiFont(Math.round(fontSize * kw.scale));
              ctx.strokeText(word, cx, ly);
              ctx.fillStyle = kw.color;
              ctx.fillText(word, cx, ly);
              ctx.restore();
            } else {
              ctx.strokeText(word, cx, ly);
              ctx.fillStyle = globalWordIdx < activeWordIdx ? '#ffe600' : (tc.color || '#ffffff');
              ctx.fillText(word, cx, ly);
            }
            cursorX += w + spaceW;
            globalWordIdx += 1;
          });
        });
      } else if (style === 'neon') {
        ctx.shadowColor = '#00e5ff';
        ctx.shadowBlur = 24;
        const baseFill = tc.color || '#ffffff';
        ctx.fillStyle = baseFill;
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          if (lineHasSubKeyword(line)) {
            this.drawHighlightedTitleLine(ctx, line, 0, ly, baseFill, subHiCfg.default_color, '', 0, null, makeSubHiFont, fontSize, subHiRules, subHiCfg);
          } else {
            ctx.fillText(line, 0, ly);
          }
        });
      } else if (style === 'minimal') {
        ctx.shadowColor = 'rgba(0,0,0,0.75)';
        ctx.shadowBlur = 10;
        const baseFill = tc.color || '#ffffff';
        ctx.fillStyle = baseFill;
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          if (lineHasSubKeyword(line)) {
            this.drawHighlightedTitleLine(ctx, line, 0, ly, baseFill, subHiCfg.default_color, '', 0, null, makeSubHiFont, fontSize, subHiRules, subHiCfg);
          } else {
            ctx.fillText(line, 0, ly);
          }
        });
      } else {
        const sw = Math.max(6, Math.round(fontSize * 0.15));
        ctx.lineWidth = sw;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = '#000000';
        ctx.shadowColor = 'rgba(0,0,0,0.65)';
        ctx.shadowBlur = 8;
        ctx.shadowOffsetY = 4;
        const baseFill = style === 'capcut_yellow' ? (tc.color || '#ffe600') : (tc.color || '#ffffff');
        ctx.fillStyle = baseFill;
        lines.forEach((line, idx) => {
          const ly = startY + idx * lineHeight;
          if (lineHasSubKeyword(line)) {
            this.drawHighlightedTitleLine(ctx, line, 0, ly, baseFill, subHiCfg.default_color, '#000000', sw, null, makeSubHiFont, fontSize, subHiRules, subHiCfg);
          } else {
            ctx.strokeText(line, 0, ly);
            ctx.fillText(line, 0, ly);
          }
        });
      }
      ctx.restore();
    }
  }

  renderFrameAt(ctx, width, height, t, frameOverrides = null) {
    ctx.save();
    this.textHitBoxes = [];
    const viewport = this.getTemplateViewport(width, height);
    ctx.fillStyle = viewport.enabled ? (viewport.tpl.bgColor || '#09090b') : '#000000';
    ctx.fillRect(0, 0, width, height);

    const bgFrameImg = viewport.enabled && viewport.tpl?.bgImageDataUrl
      ? this.getTemplateBgImage(viewport.tpl.bgImageDataUrl)
      : null;

    // Draw custom Background Video across the entire 9:16 canvas (runs seamlessly through ALL cut Parts!)
    const bgCfg = store.project.bgVideo;
    let drewBgVideo = false;
    if (bgCfg?.enabled && bgCfg?.mediaId) {
      const bgSample = frameOverrides?.get('__bg_video__') || null;
      const bgEl = bgSample ? null : this.bgVideoElement?.el;
      const bw = bgSample ? bgSample.displayWidth : (bgEl && bgEl.readyState >= 2 ? bgEl.videoWidth : 0);
      const bh = bgSample ? bgSample.displayHeight : (bgEl && bgEl.readyState >= 2 ? bgEl.videoHeight : 0);
      if (bw > 0 && bh > 0) {
        const bgScale = Math.max(width / bw, height / bh);
        const userScale = clamp(Number(bgCfg.scale) || 1, 0.3, 2.5);
        const userScaleX = clamp(Number(bgCfg.scaleX) || 1, 0.3, 2.0);
        const userScaleY = clamp(Number(bgCfg.scaleY) || 1, 0.3, 2.0);
        const userOffX = (clamp(Number(bgCfg.x) || 0, -50, 50) / 100) * width;
        const userOffY = (clamp(Number(bgCfg.y) || 0, -50, 50) / 100) * height;
        const dw = bw * bgScale * userScale * userScaleX;
        const dh = bh * bgScale * userScale * userScaleY;
        const br = clamp(Number(bgCfg.brightness ?? 0.78), 0.15, 1.2);
        const blurPx = clamp(Number(bgCfg.blur) || 0, 0, 24);
        ctx.save();
        const filters = [];
        if (blurPx > 0.5) filters.push(`blur(${blurPx}px)`);
        if (Math.abs(br - 1) > 0.01) filters.push(`brightness(${br.toFixed(2)})`);
        ctx.filter = filters.length ? filters.join(' ') : 'none';
        const padScale = blurPx > 0.5 ? 1.08 : 1;
        const fw = dw * padScale;
        const fh = dh * padScale;
        const drawX = (width - fw) / 2 + userOffX;
        const drawY = (height - fh) / 2 + userOffY;
        if (bgSample) bgSample.draw(ctx, drawX, drawY, fw, fh);
        else ctx.drawImage(bgEl, drawX, drawY, fw, fh);
        ctx.restore();
        drewBgVideo = true;
      }
    }

    if (bgFrameImg && !drewBgVideo) {
      ctx.drawImage(bgFrameImg, 0, 0, width, height);
    }

    const computed = store.getComputedVideoClips();
    const hudTags = [];

    let activeIdx = computed.findIndex((item) => t >= item.start && t < item.end);
    if (activeIdx === -1 && computed.length > 0 && t >= computed[computed.length - 1].end - 0.01) {
      activeIdx = computed.length - 1;
    }

    if (activeIdx !== -1) {
      const cur = computed[activeIdx];
      const prev = activeIdx > 0 ? computed[activeIdx - 1] : null;
      const localTime = clamp(t - cur.start, 0, cur.duration);

      if (cur.clip.speed !== 1) hudTags.push(`${cur.clip.speed}x`);
      const vfPreset = store.project.voiceFilter?.preset;
      if (vfPreset && vfPreset !== 'none') {
        const vfMap = {
          podcast_pro: '🎙️ Podcast Pro',
          anime_stealth: '⚡ Anime Stealth',
          punchy_comedy: '🔥 Punchy Comedy',
          bgm_swap: '🎵 BGM Swap',
          ambient_bed: '🌊 Ambient Bed'
        };
        const pVal = Number(store.project.voiceFilter?.pitchPct || 0);
        const pTag = pVal !== 0 ? ` (${pVal > 0 ? '+' : ''}${pVal}%)` : '';
        hudTags.push(`${vfMap[vfPreset] || vfPreset}${pTag}`);
      }
      if (cur.clip.effect !== 'none') hudTags.push(`FX: ${cur.clip.effect}`);
      if (cur.clip.filter !== 'none') hudTags.push(`Màu: ${cur.clip.filter}`);
      const activeVcTags = this.getActiveVisualCensors(cur.clip, localTime);
      if (activeVcTags.length > 0) {
        const iconMap = { zoom_crop: '🔍 Zoom', patch: '⬜ Patch', sticker: '🤬 Sticker', box_blur: '🌫️ Blur', freeze_zoom: '🧊 Freeze' };
        const uniq = [...new Set(activeVcTags.map((v) => iconMap[v.action] || v.action))];
        hudTags.push(uniq.join(' + '));
      }

      // Full-frame frosted dark blur backdrop behind Top Title & Bottom Part when blur_bg (or template.outerBlur) is active (skip when custom graphic frame image or custom background video is active)
      const activeFit = cur.clip.fitMode || store.project.globalFitMode || 'cover';
      if (viewport.enabled && !bgFrameImg && !drewBgVideo && (activeFit === 'blur_bg' || viewport.tpl?.outerBlur)) {
        const sampleOverride = frameOverrides?.get(cur.clip.id) || null;
        const entry = sampleOverride ? null : this.mediaElements.get(cur.clip.id);
        const el = entry?.el;
        const srcW = sampleOverride ? sampleOverride.displayWidth : (entry?.kind === 'video' ? el?.videoWidth : el?.naturalWidth);
        const srcH = sampleOverride ? sampleOverride.displayHeight : (entry?.kind === 'video' ? el?.videoHeight : el?.naturalHeight);
        if (srcW && srcH) {
          const outerScale = Math.max(width / srcW, height / srcH) * 1.22;
          const ow = srcW * outerScale;
          const oh = srcH * outerScale;
          ctx.save();
          ctx.translate(width / 2, height / 2);
          ctx.scale(cur.clip.flipH ? -1 : 1, cur.clip.flipV ? -1 : 1);
          ctx.filter = 'blur(34px) brightness(0.42) saturate(1.12)';
          if (sampleOverride) sampleOverride.draw(ctx, -ow / 2, -oh / 2, ow, oh);
          else ctx.drawImage(el, -ow / 2, -oh / 2, ow, oh);
          ctx.restore();
        }
      }

      const transSpec = getTransitionSpec(cur.clip.transitionIn, activeIdx);
      const transType = transSpec.type;
      const maxTransDur = prev ? Math.min(cur.duration / 3, prev.duration / 3) : cur.duration / 3;
      const transDur = transSpec.type === 'none' ? 0 : Math.min(clamp(transSpec.duration, 0.12, 0.35), Math.max(0.05, maxTransDur));
      const inGroupATrans = transSpec.group === 'A' && Boolean(prev) && transDur > 0 && localTime < transDur;

      // Check if any Group B overlay transition spans across current timeline time t (centered on cut point: [t_cut - d/2, t_cut + d/2])
      let activeGroupB = null;
      for (let bi = 1; bi < computed.length; bi++) {
        const bSpec = getTransitionSpec(computed[bi].clip.transitionIn, bi);
        if (bSpec.group !== 'B' || bSpec.duration <= 0) continue;
        const maxBDur = Math.min(computed[bi].duration / 3, computed[bi - 1].duration / 3);
        const effBDur = Math.min(bSpec.duration, Math.max(0.06, maxBDur));
        const halfD = effBDur / 2;
        const cutT = computed[bi].start;
        if (t >= cutT - halfD && t <= cutT + halfD) {
          activeGroupB = { spec: bSpec, cutT, localP: clamp((t - (cutT - halfD)) / effBDur, 0, 1), localSec: t - (cutT - halfD) };
          break;
        }
      }

      // Clip & translate all video rendering cleanly inside the 4:3 / custom rounded template box (or full canvas when off)
      ctx.save();
      if (viewport.enabled) {
        const isInsetBox = Boolean(bgFrameImg && viewport.tpl?.customBox && (Number(viewport.tpl.customBox.x) > 0.01 || Number(viewport.tpl.customBox.w) < 0.99 || Number(viewport.tpl.customBox.radius) > 0));
        const inset = isInsetBox ? Math.max(2, Math.round(width * 0.0028)) : 0;
        const cx = viewport.x + inset;
        const cy = viewport.y + inset;
        const cw = Math.max(10, viewport.w - inset * 2);
        const ch = Math.max(10, viewport.h - inset * 2);
        const cr = Math.max(0, (viewport.radius || 0) - inset);
        ctx.beginPath();
        if (cr > 0 && ctx.roundRect) {
          ctx.roundRect(cx, cy, cw, ch, cr);
        } else {
          ctx.rect(cx, cy, cw, ch);
        }
        ctx.clip();
        ctx.translate(viewport.x, viewport.y);
      }

      const vw = viewport.w;
      const vh = viewport.h;
      const prevOverlapLocal = prev ? clamp(t - prev.start, 0, prev.duration) : 0;

      if (inGroupATrans) {
        const p = easeInOutQuad(localTime / transDur);
        hudTags.push(`Chuyển cảnh A: ${transType}`);

        if (transType === 'whip_pan') {
          const dStr = transSpec.direction || 'left';
          const isVert = dStr === 'up' || dStr === 'down';
          const sign = (dStr === 'right' || dStr === 'down') ? 1 : -1;
          const blurPeak = Math.sin(p * Math.PI) * 8;
          ctx.save();
          if (blurPeak > 0.5) ctx.filter = `blur(${blurPeak.toFixed(1)}px)`;
          if (isVert) {
            if (prev) this.drawMediaLayer(ctx, prev.clip, prevOverlapLocal, prev.duration, vw, vh, { ty: sign * vh * p }, frameOverrides);
            this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { ty: -sign * vh * (1 - p) }, frameOverrides);
          } else {
            if (prev) this.drawMediaLayer(ctx, prev.clip, prevOverlapLocal, prev.duration, vw, vh, { tx: sign * vw * p }, frameOverrides);
            this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { tx: -sign * vw * (1 - p) }, frameOverrides);
          }
          ctx.restore();
        } else if (transType === 'zoom_punch') {
          // 4-5 cuối Đoạn 1 phóng 1.0 -> 1.12, cắt dứt khoát tại đỉnh sang 4-5 đầu Đoạn 2 thu 1.08 -> 1.0
          if (prev && p < 0.5) {
            const p1 = p * 2;
            this.drawMediaLayer(ctx, prev.clip, prevOverlapLocal, prev.duration, vw, vh, { scale: 1 + 0.12 * p1 }, frameOverrides);
          } else {
            const p2 = (p - 0.5) * 2;
            this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { scale: 1.08 - 0.08 * p2 }, frameOverrides);
          }
        } else if (transType === 'flash_white') {
          if (prev && p < 0.5) {
            this.drawMediaLayer(ctx, prev.clip, prevOverlapLocal, prev.duration, vw, vh, {}, frameOverrides);
          } else {
            this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, {}, frameOverrides);
          }
          const flashAlpha = 1 - Math.abs(p - 0.5) * 2;
          ctx.fillStyle = `rgba(255, 255, 255, ${clamp(flashAlpha * 1.25, 0, 1)})`;
          ctx.fillRect(0, 0, vw, vh);
        } else if (transType === 'fade') {
          if (prev && p < 0.5) {
            this.drawMediaLayer(ctx, prev.clip, prevOverlapLocal, prev.duration, vw, vh, { alpha: 1 - p * 2 }, frameOverrides);
          } else {
            const a = prev ? (p - 0.5) * 2 : p;
            this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { alpha: a }, frameOverrides);
          }
        } else if (transType === 'dissolve') {
          if (prev) this.drawMediaLayer(ctx, prev.clip, prevOverlapLocal, prev.duration, vw, vh, { alpha: 1 - p }, frameOverrides);
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { alpha: p }, frameOverrides);
        } else if (transType === 'zoom_in') {
          if (prev && p < 0.5) {
            this.drawMediaLayer(ctx, prev.clip, prevOverlapLocal, prev.duration, vw, vh, { scale: 1 + p * 1.1, alpha: 1 - p * 1.6 }, frameOverrides);
          }
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { scale: 0.7 + 0.3 * p, alpha: Math.min(1, p * 1.5) }, frameOverrides);
        } else if (transType === 'zoom_out') {
          if (prev) this.drawMediaLayer(ctx, prev.clip, prevOverlapLocal, prev.duration, vw, vh, { scale: 1 - p * 0.35, alpha: 1 - p }, frameOverrides);
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { scale: 1.45 - 0.45 * p, alpha: p }, frameOverrides);
        } else if (transType === 'slide_left') {
          if (prev) this.drawMediaLayer(ctx, prev.clip, prevOverlapLocal, prev.duration, vw, vh, { tx: -vw * p }, frameOverrides);
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { tx: vw * (1 - p) }, frameOverrides);
        } else if (transType === 'slide_right') {
          if (prev) this.drawMediaLayer(ctx, prev.clip, prevOverlapLocal, prev.duration, vw, vh, { tx: vw * p }, frameOverrides);
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { tx: -vw * (1 - p) }, frameOverrides);
        } else if (transType === 'wipe_left') {
          if (prev) this.drawMediaLayer(ctx, prev.clip, prevOverlapLocal, prev.duration, vw, vh, {}, frameOverrides);
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, 0, vw * p, vh);
          ctx.clip();
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, {}, frameOverrides);
          ctx.restore();
        } else {
          this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, {}, frameOverrides);
        }
      } else {
        // Straight cut (or Group B overlay transition centered on cut point!)
        let shakeTx = 0;
        let shakeTy = 0;
        if (activeGroupB && activeGroupB.spec.type === 'tv_static') {
          const amp = 4 * (vw / 720);
          shakeTx = Math.sin(t * 210) * amp;
          shakeTy = Math.cos(t * 270) * amp;
        }
        this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { tx: shakeTx, ty: shakeTy }, frameOverrides);

        if (activeGroupB) {
          const { spec: bSpec, localP } = activeGroupB;
          hudTags.push(`Chuyển cảnh B: ${bSpec.type}`);
          const peak = Math.sin(localP * Math.PI);

          if (bSpec.type === 'glitch_rgb' || bSpec.type === 'glitch') {
            // Subtle RGB chromatic horizontal slices right on cut
            const shift = peak * vw * 0.03;
            ctx.save();
            ctx.globalCompositeOperation = 'screen';
            this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { tx: shift, alpha: 0.35 * peak }, frameOverrides);
            this.drawMediaLayer(ctx, cur.clip, localTime, cur.duration, vw, vh, { tx: -shift, alpha: 0.35 * peak }, frameOverrides);
            ctx.restore();
          }

          const ovVid = this.getTransitionOverlayVideo(bSpec.overlay);
          if (ovVid && ovVid.readyState >= 2) {
            ctx.save();
            ctx.globalCompositeOperation = bSpec.blend === 'lighten' ? 'lighten' : 'screen';
            ctx.globalAlpha = clamp(0.95 * Math.sin(clamp(localP, 0.05, 0.95) * Math.PI) + 0.25, 0, 1);
            ctx.drawImage(ovVid, 0, 0, vw, vh);
            ctx.restore();
          } else if (bSpec.type === 'film_burn') {
            ctx.save();
            ctx.globalCompositeOperation = 'screen';
            const g = ctx.createRadialGradient(vw * localP, vh * 0.45, 10, vw * localP, vh * 0.45, vw * 0.65);
            g.addColorStop(0, `rgba(255, 190, 70, ${(0.95 * peak).toFixed(2)})`);
            g.addColorStop(0.5, `rgba(255, 95, 20, ${(0.65 * peak).toFixed(2)})`);
            g.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.fillStyle = g;
            ctx.fillRect(0, 0, vw, vh);
            ctx.restore();
          }
        }
      }
      ctx.restore();
    }

    if (viewport.enabled) {
      this.drawTemplateOverlay(ctx, width, height, viewport, activeIdx !== -1, false, t);
    } else {
      // Even when 4:3 template frame is disabled, still draw moving watermark if text is set & moving is enabled!
      const tpl = store.project.template;
      const wm = tpl?.hideWatermark ? '' : String(tpl?.watermark || '').trim();
      if (wm && tpl?.watermarkMove !== false) {
        const wmScale = clamp(Number(tpl.watermarkScale) || 1, 0.5, 1.8);
        const wmSize = Math.round(width * 0.044 * wmScale);
        ctx.save();
        ctx.font = `700 ${wmSize}px "Segoe UI", Arial, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineJoin = 'round';
        const wmW = Math.max(24, ctx.measureText(wm).width);
        const wmH = Math.max(16, Math.round(wmSize * 1.25));
        const pos = this.computeMovingWatermarkPos(width, height, wmW, wmH, t, tpl.watermarkMoveSpeed);
        const wmOpacity = clamp(Number.isFinite(Number(tpl.watermarkOpacity)) ? Number(tpl.watermarkOpacity) : 0.45, 0.05, 1);
        ctx.lineWidth = Math.max(3, Math.round(wmSize * 0.12));
        ctx.strokeStyle = `rgba(0,0,0,${(wmOpacity * 0.85).toFixed(3)})`;
        ctx.strokeText(wm, Math.round(pos.cx), Math.round(pos.cy));
        ctx.fillStyle = `rgba(255, 255, 255, ${wmOpacity.toFixed(3)})`;
        ctx.fillText(wm, Math.round(pos.cx), Math.round(pos.cy));
        ctx.restore();
      }
    }

    this.drawOverlayClips(ctx, width, height, t, frameOverrides);

    this.drawTextOverlays(ctx, width, height, t, viewport);

    if (!frameOverrides) {
      this.drawVideoBoxTransformHandles(ctx, width, viewport);
      this.drawSelectedTextDeleteGizmo(ctx, width, height);
    }

    // Live drag alignment guides (center snap line + dashed box + X/Y badge; preview only, never exported!)
    if (!frameOverrides && this.activeDragGuide) {
      const g = this.activeDragGuide;
      ctx.save();
      if (g.snapCenterX) {
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
        ctx.lineWidth = Math.max(2, Math.round(width * 0.0025));
        ctx.setLineDash([8, 6]);
        ctx.beginPath();
        ctx.moveTo(width / 2, 0);
        ctx.lineTo(width / 2, height);
        ctx.stroke();
      }
      if (g.box) {
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = Math.max(2, Math.round(width * 0.003));
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(g.box.x, g.box.y, g.box.w, g.box.h);
      }
      if (g.label) {
        ctx.setLineDash([]);
        const fs = Math.max(18, Math.round(width * 0.026));
        ctx.font = `700 ${fs}px "Segoe UI", sans-serif`;
        const tw = ctx.measureText(g.label).width;
        const pw = tw + 20;
        const ph = fs + 14;
        const px = clamp((g.cx ?? width / 2) - pw / 2, 10, width - pw - 10);
        const py = clamp((g.cy ?? height / 2) - (g.box ? g.box.h / 2 : 24) - ph - 10, 10, height - ph - 10);
        ctx.fillStyle = 'rgba(6, 12, 24, 0.88)';
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(px, py, pw, ph, ph / 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#e0f2fe';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(g.label, px + pw / 2, py + ph / 2 + 1);
      }
      ctx.restore();
    }

    ctx.restore();
    return hudTags;
  }
}
