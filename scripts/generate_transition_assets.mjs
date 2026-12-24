import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ovDir = path.join(ROOT_DIR, 'assets', 'transitions', 'overlays');
const sfxDir = path.join(ROOT_DIR, 'assets', 'transitions', 'sfx');

fs.mkdirSync(ovDir, { recursive: true });
fs.mkdirSync(sfxDir, { recursive: true });

const ffmpeg = fs.existsSync(path.join(ROOT_DIR, 'bin', 'ffmpeg.exe'))
  ? path.join(ROOT_DIR, 'bin', 'ffmpeg.exe')
  : 'ffmpeg';

function runFf(args) {
  const r = spawnSync(ffmpeg, args, { stdio: 'pipe', windowsHide: true });
  if (r.status !== 0) {
    throw new Error('FFmpeg failed: ' + (r.stderr || '').toString().slice(-500));
  }
}

// 1. tv_static.mp4 (0.5s, 60fps, 1280x720, crisp monochrome CRT snow + horizontal scanlines on black)
runFf([
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i',
  "nullsrc=s=1280x720:r=60:d=0.5,geq=lum=16:cb=128:cr=128,noise=alls=95:allf=t+u,hue=s=0,geq=lum='if(mod(Y,4),lum(X,Y)*0.82,lum(X,Y)*1.45)':cb=128:cr=128,eq=contrast=1.65:brightness=-0.12",
  '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
  path.join(ovDir, 'tv_static.mp4')
]);

// 2. glitch_rgb.mp4 (0.5s, 60fps, 1280x720, RGB chromatic horizontal tear bands on pure black for screen blend)
runFf([
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i',
  "nullsrc=s=640x360:r=60:d=0.5,format=rgb24,geq=" +
    "r='if(gt(sin(Y*0.16+T*54)*cos(Y*0.045-T*37),0.56),255*abs(sin(X*0.04+T*45)),if(lt(abs(Y-180-120*sin(T*40)),10),235,0))':" +
    "g='if(gt(sin(Y*0.16+T*54+0.4)*cos(Y*0.05+T*29),0.72),220*abs(cos(X*0.03-T*33)),0)':" +
    "b='if(gt(sin(Y*0.16+T*54+0.9)*cos(Y*0.045-T*37),0.52),255*abs(sin(X*0.045-T*50)),if(lt(abs(Y-176-120*sin(T*40)),10),245,0))',scale=1280:720:flags=neighbor",
  '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
  path.join(ovDir, 'glitch_rgb.mp4')
]);

// 3. film_burn.mp4 (0.5s, 60fps, 1280x720, sweeping warm orange-gold light leak on pure black for screen blend)
runFf([
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i',
  "nullsrc=s=320x180:r=60:d=0.5,format=rgb24,geq=" +
    "r='clip(255*sin(PI*T/0.5)*exp(-pow((X/320-(T/0.5))/0.28,2))*1.45+150*sin(PI*T/0.5)*exp(-pow((Y/180-0.25)/0.38,2))*exp(-pow((X/320-0.85+T)/0.35,2)),0,255)':" +
    "g='clip(165*sin(PI*T/0.5)*exp(-pow((X/320-(T/0.5))/0.22,2))*1.18+65*sin(PI*T/0.5)*exp(-pow((Y/180-0.25)/0.38,2))*exp(-pow((X/320-0.85+T)/0.35,2)),0,255)':" +
    "b='clip(42*sin(PI*T/0.5)*exp(-pow((X/320-(T/0.5))/0.16,2)),0,255)',gblur=sigma=9,scale=1280:720:flags=bicubic",
  '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
  path.join(ovDir, 'film_burn.mp4')
]);

function writeWav(filePath, durationSec, sampleFn) {
  const sr = 48000;
  const numSamples = Math.floor(sr * durationSec);
  const dataSize = numSamples * 4;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  const state = { lpL: 0, lpR: 0, bpL: 0, bpR: 0, seed: 1337, ph: 0, ph2: 0 };
  const rand = () => {
    state.seed = (state.seed * 1664525 + 1013904223) >>> 0;
    return (state.seed / 2147483648) - 1;
  };
  for (let i = 0; i < numSamples; i++) {
    const t = i / sr;
    const u = i / Math.max(1, numSamples - 1);
    const [l, r] = sampleFn(t, u, sr, state, rand);
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, l)) * 32000), 44 + i * 4);
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, r)) * 32000), 44 + i * 4 + 2);
  }
  fs.writeFileSync(filePath, buf);
}

writeWav(path.join(sfxDir, 'whoosh_fast.wav'), 0.24, (t, u, sr, st, rand) => {
  const env = Math.sin(Math.PI * u) ** 1.6;
  const fc = 250 + 2800 * Math.sin(Math.PI * u);
  const alpha = Math.min(0.85, (2 * Math.PI * fc) / sr);
  const n = rand();
  st.lpL += alpha * (n - st.lpL);
  st.bpL += (alpha * 0.25) * (st.lpL - st.bpL);
  const sig = (st.lpL - st.bpL) * env * 1.45;
  const pan = 0.35 + 0.3 * u;
  return [sig * (1 - pan) * 1.3, sig * pan * 1.3];
});

writeWav(path.join(sfxDir, 'bass_pop.wav'), 0.22, (t, u, sr, st, rand) => {
  const freq = 42 + 135 * Math.exp(-t * 28);
  st.ph += (2 * Math.PI * freq) / sr;
  const env = Math.min(1, t / 0.004) * Math.exp(-t * 14);
  const click = t < 0.012 ? rand() * (1 - t / 0.012) * 0.35 : 0;
  const sub = Math.tanh(Math.sin(st.ph) * 1.6) * env * 0.92 + click;
  return [sub, sub];
});

writeWav(path.join(sfxDir, 'camera_flash.wav'), 0.20, (t, u, sr, st, rand) => {
  const snap = t < 0.018 ? rand() * Math.exp(-t * 160) * 1.2 : 0;
  const tail = rand() * Math.exp(-t * 22) * 0.45;
  st.ph += (2 * Math.PI * (2400 + 900 * Math.exp(-t * 30))) / sr;
  const shimmer = Math.sin(st.ph) * Math.exp(-t * 18) * 0.22;
  const s = snap + tail + shimmer;
  return [s, s * 0.96];
});

writeWav(path.join(sfxDir, 'tv_static.wav'), 0.24, (t, u, sr, st, rand) => {
  const env = Math.min(1, t / 0.008) * Math.min(1, (0.24 - t) / 0.018);
  const nL = rand();
  const nR = rand();
  st.ph += (2 * Math.PI * 9800) / sr;
  const whine = Math.sin(st.ph) * 0.06;
  return [(nL * 0.55 + whine) * env, (nR * 0.55 + whine) * env];
});

writeWav(path.join(sfxDir, 'digital_glitch.wav'), 0.24, (t, u, sr, st, rand) => {
  const gate = (Math.floor(t * 55) % 3 !== 0) ? 1 : 0.15;
  const env = Math.min(1, t / 0.005) * Math.min(1, (0.24 - t) / 0.025) * gate;
  const stepF = [320, 1480, 620, 2900, 410, 1820][Math.floor(t * 42) % 6];
  st.ph += (2 * Math.PI * stepF) / sr;
  const sq = Math.sign(Math.sin(st.ph)) * 0.32 + rand() * 0.35;
  const crushed = Math.round(sq * 6) / 6;
  return [crushed * env * 0.85, crushed * env * 0.78];
});

writeWav(path.join(sfxDir, 'film_whoosh.wav'), 0.34, (t, u, sr, st, rand) => {
  const env = Math.sin(Math.PI * u) ** 1.4;
  const fc = 140 + 1100 * (Math.sin(Math.PI * u) ** 1.2);
  const alpha = Math.min(0.6, (2 * Math.PI * fc) / sr);
  const n = rand();
  st.lpL += alpha * (n - st.lpL);
  st.ph += (2 * Math.PI * (85 + 45 * Math.sin(Math.PI * u))) / sr;
  const warm = st.lpL * 1.1 + Math.sin(st.ph) * 0.28;
  return [warm * env * 0.9, warm * env * 0.9];
});

console.log('Overlays:', fs.readdirSync(ovDir).map(f => `${f} (${Math.round(fs.statSync(path.join(ovDir, f)).size / 1024)}KB)`));
console.log('SFX:', fs.readdirSync(sfxDir).map(f => `${f} (${Math.round(fs.statSync(path.join(sfxDir, f)).size / 1024)}KB)`));
