import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const WORKER_SCRIPT = path.join(ROOT_DIR, 'scripts', 'whisper_worker.py');

let resolvedPython = undefined; // string | null

function detectPythonExecutable() {
  if (resolvedPython !== undefined) return resolvedPython;
  if (!fs.existsSync(WORKER_SCRIPT)) {
    resolvedPython = null;
    return null;
  }

  const candidates = [
    path.join(ROOT_DIR, '.venv', 'Scripts', 'python.exe'), // Windows local .venv
    path.join(ROOT_DIR, '.venv', 'bin', 'python'),         // Linux/macOS local .venv
    'python3',                                             // Render / Linux system python3
    'python'
  ];

  for (const exe of candidates) {
    if (exe.includes(path.sep) && !fs.existsSync(exe)) continue;
    try {
      const probe = spawnSync(exe, ['-c', 'import faster_whisper'], {
        cwd: ROOT_DIR,
        stdio: 'ignore',
        timeout: 8000,
        windowsHide: true
      });
      if (probe.status === 0) {
        resolvedPython = exe;
        return exe;
      }
    } catch { /* try next candidate */ }
  }

  resolvedPython = null;
  return null;
}

let workerProc = null;
let readyPromise = null;
let reqSeq = 0;
let activeReq = null; // { id, resolve, reject, onProgress }
let stdoutBuf = '';

export function isFasterWhisperAvailable() {
  return Boolean(detectPythonExecutable());
}

function killWorker(reason = 'Whisper worker reset') {
  const proc = workerProc;
  workerProc = null;
  readyPromise = null;
  stdoutBuf = '';
  if (activeReq) {
    const req = activeReq;
    activeReq = null;
    req.reject(new Error(reason));
  }
  if (proc && !proc.killed) {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

function ensureWorker() {
  if (workerProc && !workerProc.killed && readyPromise) {
    return readyPromise;
  }
  const pythonExe = detectPythonExecutable();
  if (!pythonExe) {
    return Promise.reject(new Error('Không tìm thấy môi trường Python faster-whisper.'));
  }

  readyPromise = new Promise((resolve, reject) => {
    const proc = spawn(pythonExe, ['-u', WORKER_SCRIPT], {
      cwd: ROOT_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    workerProc = proc;
    stdoutBuf = '';
    let isReady = false;

    const readyTimer = setTimeout(() => {
      if (!isReady) {
        killWorker('Khởi động faster-whisper bị quá thời gian.');
        reject(new Error('Khởi động faster-whisper bị quá thời gian.'));
      }
    }, 30000);

    proc.stdout.setEncoding('utf-8');
    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isReady && msg.ready) {
          isReady = true;
          clearTimeout(readyTimer);
          resolve(proc);
          continue;
        }
        if (activeReq && msg.id === activeReq.id) {
          if (msg.event === 'progress' || msg.event === 'status') {
            if (activeReq.onProgress) activeReq.onProgress(msg);
          } else {
            const req = activeReq;
            activeReq = null;
            if (msg.ok) req.resolve(msg);
            else req.reject(new Error(msg.error || 'Lỗi faster-whisper.'));
          }
        }
      }
    });

    proc.stderr.setEncoding('utf-8');
    proc.stderr.on('data', (chunk) => {
      const txt = chunk.trim();
      if (txt) console.log(txt);
    });

    proc.on('error', (err) => {
      clearTimeout(readyTimer);
      if (!isReady) reject(err);
      if (workerProc === proc) killWorker(err.message);
    });

    proc.on('exit', (code) => {
      clearTimeout(readyTimer);
      if (!isReady) reject(new Error(`faster-whisper worker thoát sớm (code ${code})`));
      if (workerProc === proc) killWorker(`faster-whisper worker stopped (code ${code})`);
    });
  });

  return readyPromise;
}

export function abortActiveWhisperJob() {
  if (activeReq) {
    killWorker('Đã hủy tiến trình tạo phụ đề trước đó.');
  }
}

export async function transcribeWithFasterWhisper({
  audioPath,
  model = 'small.en',
  language = 'en',
  device = 'cpu',
  computeType = 'int8',
  maxWords = 6,
  maxChars = 36,
  stream = true,
  onProgress = null,
  signal = null
}) {
  if (activeReq) {
    killWorker('Tiến trình cũ đã bị thay thế bởi yêu cầu mới.');
  }

  const proc = await ensureWorker();
  const id = `fw_${++reqSeq}_${Date.now()}`;

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (activeReq && activeReq.id === id) {
        killWorker('Đã hủy tạo phụ đề.');
      }
    };
    if (signal) {
      if (signal.aborted) return reject(new Error('Đã hủy tạo phụ đề.'));
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    activeReq = {
      id,
      onProgress,
      resolve: (v) => { cleanup(); resolve(v); },
      reject: (e) => { cleanup(); reject(e); }
    };

    const payload = JSON.stringify({
      id,
      action: 'transcribe',
      audioPath,
      model,
      language,
      device,
      computeType,
      maxWords,
      maxChars,
      stream
    });
    proc.stdin.write(payload + '\n', 'utf-8');
  });
}

export async function snapBoundariesWithFasterWhisper({
  mediaPath,
  ffmpegPath = 'ffmpeg',
  segments = [],
  totalDuration = 0,
  model = 'small.en',
  language = 'en',
  device = 'cpu',
  computeType = 'int8'
}) {
  if (activeReq) {
    throw new Error('Whisper đang bận tạo phụ đề, hãy thử căn khít lại sau vài giây.');
  }
  const proc = await ensureWorker();
  const id = `snap_${++reqSeq}_${Date.now()}`;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (activeReq && activeReq.id === id) {
        killWorker('Quá thời gian căn khít ranh giới lời nói.');
      }
    }, 60000);

    const cleanup = () => clearTimeout(timer);
    activeReq = {
      id,
      onProgress: null,
      resolve: (v) => { cleanup(); resolve(v); },
      reject: (e) => { cleanup(); reject(e); }
    };

    const payload = JSON.stringify({
      id,
      action: 'snap_boundaries',
      mediaPath,
      ffmpegPath,
      segments,
      totalDuration,
      model,
      language,
      device,
      computeType
    });
    proc.stdin.write(payload + '\n', 'utf-8');
  });
}
