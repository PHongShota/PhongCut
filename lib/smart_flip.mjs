import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const smartFlipCache = new Map(); // cacheKey -> visualRemix[]

function detectSceneCuts(ffmpegExe, videoPath, startSec, spanSec, sceneThresh = 0.28) {
  return new Promise((resolve) => {
    const args = [
      '-hide_banner', '-loglevel', 'info',
      '-ss', Math.max(0, startSec).toFixed(3),
      '-t', Math.max(0.2, spanSec).toFixed(3),
      '-i', videoPath,
      '-vf', `scale=240:-2:flags=fast_bilinear,select='gt(scene,${sceneThresh.toFixed(2)})',showinfo`,
      '-an', '-f', 'null', '-'
    ];
    const proc = spawn(ffmpegExe, args, { windowsHide: true });
    const cuts = [];
    let buf = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      resolve(cuts);
    }, 25000);

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.includes('showinfo') || !line.includes('pts_time:')) continue;
        const m = line.match(/pts_time:\s*([0-9.]+)/);
        if (m) {
          const t = Number(m[1]);
          if (Number.isFinite(t) && t > 0.2 && t < spanSec - 0.2) {
            cuts.push(Number((startSec + t).toFixed(3)));
          }
        }
      }
    });
    proc.on('error', () => { clearTimeout(timer); resolve(cuts); });
    proc.on('close', () => { clearTimeout(timer); resolve(cuts); });
  });
}

function extractSampleFrame(ffmpegExe, videoPath, sampleSec, outPng) {
  return new Promise((resolve) => {
    execFile(
      ffmpegExe,
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-ss', Math.max(0, sampleSec).toFixed(3),
        '-i', videoPath,
        '-vframes', '1',
        '-vf', 'scale=640:-2:flags=fast_bilinear',
        outPng
      ],
      { windowsHide: true, timeout: 10000 },
      (err) => resolve(!err && fs.existsSync(outPng))
    );
  });
}

function runWindowsBatchOcr(pngDir) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    const safeDir = pngDir.replace(/'/g, "''");
    const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
  })[0]
  function AwaitOp($op, $resultType) {
    $netTask = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
  }
  [void][Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
  [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  [void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
  [void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
  [void][Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]

  $ocr = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -eq $ocr) { Write-Output '{}'; exit 0 }

  $out = @{}
  $files = Get-ChildItem -LiteralPath '${safeDir}' -Filter '*.png' | Sort-Object Name
  foreach ($f in $files) {
    try {
      $sf = AwaitOp ([Windows.Storage.StorageFile]::GetFileFromPathAsync($f.FullName)) ([Windows.Storage.StorageFile])
      $stream = AwaitOp ($sf.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
      $dec = AwaitOp ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $bmp = AwaitOp ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      $res = AwaitOp ($ocr.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
      $out[$f.Name] = [string]$res.Text
      $stream.Dispose()
      $bmp.Dispose()
    } catch {
      $out[$f.Name] = ''
    }
  }
  Write-Output ($out | ConvertTo-Json -Compress)
} catch {
  Write-Output '{}'
}
`;
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
          const last = lines[lines.length - 1] || '{}';
          const parsed = JSON.parse(last);
          resolve(parsed && typeof parsed === 'object' ? parsed : null);
        } catch {
          resolve(null);
        }
      }
    );
  });
}

function ocrTextIndicatesOnScreenText(rawText) {
  const txt = String(rawText || '').trim();
  if (!txt) return false;
  const alnum = txt.replace(/[^A-Za-z0-9\u00C0-\u024F\u1E00-\u1EFF]+/g, '');
  if (alnum.length >= 4) return true;
  const words = txt.split(/\s+/).filter((w) => w.replace(/[^A-Za-z0-9]+/g, '').length >= 2);
  return words.length >= 2;
}

/**
 * Auto Smart-Flip (v5.3):
 * Detects scene cuts in [startSec, endSec], samples midpoint frames of every shot >= minShotSec (2.0s),
 * runs fast Windows WinRT OCR in 1 batch, and alternates `hflip` (+ zoom 1.06) ONLY on text-free shots!
 * Never flips mid-shot and never flips shots containing on-screen text.
 */
export async function analyzeAutoSmartFlip({
  ffmpegExe,
  videoPath,
  startSec = 0,
  endSec = 0,
  minShotSec = 2.0,
  zoom = 1.06,
  excludeRanges = []
}) {
  const span = endSec - startSec;
  if (!videoPath || !fs.existsSync(videoPath) || span < minShotSec) {
    return { remixes: [], shotsTotal: 0, textShots: 0, flippedShots: 0 };
  }

  const cacheKey = `${videoPath}|${startSec.toFixed(2)}|${endSec.toFixed(2)}|${minShotSec}`;
  if (smartFlipCache.has(cacheKey)) {
    return smartFlipCache.get(cacheKey);
  }

  // 1. Detect scene cuts inside [startSec, endSec]
  const rawCuts = await detectSceneCuts(ffmpegExe, videoPath, startSec, span, 0.28);
  const pts = [startSec, ...rawCuts, endSec].sort((a, b) => a - b);
  const uniqPts = [];
  for (const p of pts) {
    if (uniqPts.length === 0 || p - uniqPts[uniqPts.length - 1] >= 0.35) {
      uniqPts.push(p);
    }
  }
  if (uniqPts[uniqPts.length - 1] < endSec - 0.1) uniqPts.push(endSec);

  const shots = [];
  for (let i = 0; i < uniqPts.length - 1; i++) {
    const s = uniqPts[i];
    const e = uniqPts[i + 1];
    if (e - s >= minShotSec) {
      const overlapsExcluded = (excludeRanges || []).some((ex) => ex && ex.end > s + 0.05 && ex.start < e - 0.05);
      if (!overlapsExcluded) {
        shots.push({ idx: i, start: Number(s.toFixed(3)), end: Number(e.toFixed(3)) });
      }
    }
  }

  if (shots.length === 0) {
    const empty = { remixes: [], shotsTotal: uniqPts.length - 1, textShots: 0, flippedShots: 0 };
    smartFlipCache.set(cacheKey, empty);
    return empty;
  }

  // Cap sample count cleanly for ultra-long single clips
  const sampledShots = shots.slice(0, 40);
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pc_smartflip_'));
  let ocrMap = null;
  try {
    // 2. Extract 1 midpoint PNG per candidate shot (batches of 4 in parallel)
    for (let b = 0; b < sampledShots.length; b += 4) {
      const batch = sampledShots.slice(b, b + 4);
      await Promise.all(
        batch.map((sh) => {
          const mid = (sh.start + sh.end) / 2;
          const outPng = path.join(tmpDir, `shot_${String(sh.idx).padStart(3, '0')}.png`);
          return extractSampleFrame(ffmpegExe, videoPath, mid, outPng);
        })
      );
    }

    // 3. Batch OCR all candidate shot frames in 1 PowerShell WinRT call
    ocrMap = await runWindowsBatchOcr(tmpDir);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  // 4. Alternately assign `hflip` (+ zoom 1.06) ONLY to text-free shots >= 2.0s!
  const remixes = [];
  let textShots = 0;
  let flipToggle = true; // Flip 1st clean shot, skip 2nd, flip 3rd, etc.
  for (const sh of sampledShots) {
    const fname = `shot_${String(sh.idx).padStart(3, '0')}.png`;
    const detectedTxt = ocrMap ? String(ocrMap[fname] || '') : '';
    const hasText = ocrMap ? ocrTextIndicatesOnScreenText(detectedTxt) : true; // Fail-safe: if OCR unavailable, don't risk flipping text
    if (hasText) {
      textShots += 1;
      continue;
    }
    if (flipToggle) {
      remixes.push({
        id: `sf_${sh.idx}`,
        action: 'hflip',
        start: sh.start,
        end: sh.end,
        zoom,
        enabled: true,
        autoSmartFlip: true
      });
    }
    flipToggle = !flipToggle;
  }

  const result = {
    remixes,
    shotsTotal: sampledShots.length,
    textShots,
    flippedShots: remixes.length
  };
  smartFlipCache.set(cacheKey, result);
  if (smartFlipCache.size > 60) {
    const firstKey = smartFlipCache.keys().next().value;
    if (firstKey) smartFlipCache.delete(firstKey);
  }
  return result;
}
