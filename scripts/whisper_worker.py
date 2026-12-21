import json
import os
import sys
import time
import traceback

# Force UTF-8 stdio on Windows
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
os.environ.setdefault("OMP_NUM_THREADS", str(max(2, (os.cpu_count() or 4))))


def patch_pyav_compat():
    # faster-whisper 1.2.x always passes metadata_errors="ignore" to av.open(),
    # but PyAV 19+ removed that keyword, raising TypeError at transcribe time.
    try:
        import av
    except Exception:
        return
    if getattr(av.open, "_phongcut_compat", False):
        return
    orig_open = av.open
    warned = [False]

    def compat_open(*args, **kwargs):
        try:
            return orig_open(*args, **kwargs)
        except TypeError as exc:
            if "metadata_errors" in kwargs and "metadata_errors" in str(exc):
                kwargs.pop("metadata_errors", None)
                if not warned[0]:
                    warned[0] = True
                    sys.stderr.write(
                        f"[faster-whisper] PyAV {getattr(av, '__version__', '?')} dropped metadata_errors; "
                        "compatibility shim active. Pin av<19 or upgrade faster-whisper.\n"
                    )
                    sys.stderr.flush()
                return orig_open(*args, **kwargs)
            raise

    compat_open._phongcut_compat = True
    av.open = compat_open


patch_pyav_compat()

from faster_whisper import WhisperModel, BatchedInferencePipeline

MODEL_CACHE = {}


def is_low_power_host():
    return bool(os.environ.get("RENDER")) or (os.cpu_count() or 1) < 4


def get_pipeline(model_name="small.en", device="cpu", compute_type="int8"):
    key = (model_name, device, compute_type)
    if key in MODEL_CACHE:
        return MODEL_CACHE[key]

    if len(MODEL_CACHE) >= 2:
        MODEL_CACHE.clear()

    is_render = bool(os.environ.get("RENDER"))
    low_cpu = is_low_power_host()
    cpu_threads = 2 if is_render else max(2, os.cpu_count() or 4)
    t0 = time.perf_counter()
    model = WhisperModel(
        model_name,
        device=device,
        compute_type=compute_type,
        cpu_threads=cpu_threads,
        num_workers=1 if low_cpu else 2,
    )
    batched = BatchedInferencePipeline(model=model)
    elapsed = time.perf_counter() - t0
    sys.stderr.write(
        f"[faster-whisper] Loaded {model_name} (CTranslate2 {device}/{compute_type} + Batched, threads={cpu_threads}) in {elapsed:.2f}s\n"
    )
    sys.stderr.flush()
    MODEL_CACHE[key] = (model, batched)
    return MODEL_CACHE[key]


def sanitize_word_timestamps(words, total_dur=None):
    """Tighten Whisper DTW silence bleed on word starts/ends and enforce monotonic non-overlap."""
    if not words:
        return []
    cleaned = []
    for w in words:
        tok = str(w.get("word") or "").strip()
        if not tok:
            continue
        ws = max(0.0, float(w.get("start", 0.0)))
        we = max(ws + 0.05, float(w.get("end", ws + 0.15)))
        if total_dur is not None and total_dur > 0:
            ws = min(ws, max(0.0, total_dur - 0.05))
            we = min(we, total_dur)
            if we <= ws:
                we = min(total_dur, ws + 0.05)
        cleaned.append({"word": tok, "start": ws, "end": we})

    n = len(cleaned)
    for i, w in enumerate(cleaned):
        core_len = sum(1 for ch in w["word"] if ch.isalnum()) or len(w["word"])
        # Generous upper bound for 1 spoken word (~0.34s to 0.85s); catches DTW attaching 1s+ BGM/silence!
        max_dur = max(0.34, min(0.85, 0.26 + core_len * 0.055))
        dur = w["end"] - w["start"]
        if dur > max_dur:
            prev_end = cleaned[i - 1]["end"] if i > 0 else None
            next_start = cleaned[i + 1]["start"] if i < n - 1 else None
            has_lead_gap = prev_end is None or (w["start"] - prev_end) > 0.15
            has_trail_gap = next_start is None or (next_start - w["end"]) > 0.15
            if has_lead_gap and not has_trail_gap:
                # Whisper DTW commonly stretches preceding silence/BGM into w.start -> real word is at the end
                w["start"] = round(max(w["start"], w["end"] - max_dur), 3)
            elif has_trail_gap and not has_lead_gap:
                w["end"] = round(min(w["end"], w["start"] + max_dur), 3)
            elif prev_end is None and next_start is None:
                # Isolated word in segment after silence -> anchor near end where energy peaks
                w["start"] = round(max(w["start"], w["end"] - max_dur), 3)

    # Enforce strict monotonic non-overlap across adjacent words
    for i in range(n - 1):
        cur = cleaned[i]
        nxt = cleaned[i + 1]
        if nxt["start"] < cur["start"]:
            nxt["start"] = cur["start"]
        if cur["end"] > nxt["start"]:
            if nxt["start"] > cur["start"] + 0.04:
                cur["end"] = round(nxt["start"], 3)
            else:
                nxt["start"] = round(cur["end"], 3)
        if nxt["end"] <= nxt["start"] + 0.04:
            nxt["end"] = round(nxt["start"] + 0.05, 3)

    return cleaned


def group_words_into_captions(all_words, max_words=6, max_chars=36):
    captions = []
    bucket = []
    char_len = 0

    def flush():
        nonlocal bucket, char_len
        if not bucket:
            return
        text = " ".join(w["word"] for w in bucket).strip()
        if text:
            start = max(0.0, float(bucket[0]["start"]))
            end = max(start + 0.2, float(bucket[-1]["end"]))
            captions.append(
                {
                    "start": round(start, 3),
                    "end": round(end, 3),
                    "text": text,
                    "words": [
                        {
                            "word": w["word"],
                            "start": round(float(w["start"]), 3),
                            "end": round(float(w["end"]), 3),
                        }
                        for w in bucket
                    ],
                }
            )
        bucket = []
        char_len = 0

    for w in all_words:
        token = str(w.get("word") or "").strip()
        if not token:
            continue
        w_start = float(w.get("start", 0.0))
        w_end = max(w_start + 0.05, float(w.get("end", w_start + 0.15)))

        if bucket:
            pause = w_start - float(bucket[-1]["end"])
            if (
                pause > 0.35
                or len(bucket) >= max_words
                or (char_len + len(token) + 1 > max_chars)
            ):
                flush()

        bucket.append({"word": token, "start": w_start, "end": w_end})
        char_len += len(token) + 1

        if token.endswith((".", "!", "?", "。", "！", "？")) and len(bucket) >= 2:
            flush()

    flush()
    return captions


def emit_json(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def handle_request(req):
    req_id = req.get("id")
    action = req.get("action", "transcribe")
    if action == "ping":
        return {"ok": True, "engine": "faster-whisper (CTranslate2 Batched)"}

    audio_path = req.get("audioPath")
    if not audio_path or not os.path.exists(audio_path):
        raise ValueError(f"Audio file not found: {audio_path}")

    model_name = str(req.get("model") or "small.en").strip()
    device = str(req.get("device") or "cpu").strip()
    compute_type = str(req.get("computeType") or "int8").strip()
    language = str(req.get("language") or "en").strip().lower()
    max_words = int(req.get("maxWords") or 6)
    max_chars = int(req.get("maxChars") or 36)
    stream_progress = bool(req.get("stream", True))

    if language == "vi" and model_name.endswith(".en"):
        model_name = model_name[:-3]

    lang_arg = None
    if model_name.endswith(".en"):
        lang_arg = "en"
    elif language in ("en", "vi", "ja", "ko", "zh", "fr", "de", "es"):
        lang_arg = language

    t0 = time.perf_counter()
    if stream_progress:
        emit_json({"id": req_id, "event": "status", "message": f"Đang nạp model {model_name} (CTranslate2 {compute_type})..."})

    _model, batched = get_pipeline(model_name=model_name, device=device, compute_type=compute_type)

    if stream_progress:
        emit_json({"id": req_id, "event": "status", "message": f"Đang nhận diện giọng nói ({model_name} • Batched int8)..."})

    # BatchedInferencePipeline + beam_size=1 runs 3x-5x faster on CPU int8 with word_timestamps=True!
    # Keep batch_size=1 on low-RAM cloud hosts (Render Free 512MB) so long chunks never OOM the instance.
    batch_size = 1 if is_low_power_host() else 8
    segments, info = batched.transcribe(
        audio_path,
        language=lang_arg,
        batch_size=batch_size,
        beam_size=1,
        best_of=1,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 280, "speech_pad_ms": 180},
        condition_on_previous_text=False,
    )

    total_dur = max(0.1, float(getattr(info, "duration", 0.0) or 0.0))
    all_captions = []
    total_words = 0

    for seg in segments:
        seg_words = []
        if seg.words:
            for w in seg.words:
                tok = (w.word or "").strip()
                if not tok:
                    continue
                seg_words.append(
                    {
                        "word": tok,
                        "start": round(float(w.start), 3),
                        "end": round(float(w.end), 3),
                    }
                )
        seg_words = sanitize_word_timestamps(seg_words, total_dur=total_dur)
        total_words += len(seg_words)
        if seg_words:
            seg_caps = group_words_into_captions(seg_words, max_words=max_words, max_chars=max_chars)
        else:
            txt = (seg.text or "").strip()
            seg_caps = (
                [{"start": round(float(seg.start), 3), "end": round(float(seg.end), 3), "text": txt, "words": None}]
                if txt
                else []
            )

        all_captions.extend(seg_caps)

        if stream_progress:
            cur_t = float(getattr(seg, "end", 0.0) or 0.0)
            pct = min(99, int(round((cur_t / total_dur) * 100)))
            emit_json(
                {
                    "id": req_id,
                    "event": "progress",
                    "percent": pct,
                    "timeSec": round(cur_t, 2),
                    "duration": round(total_dur, 2),
                    "totalCaptions": len(all_captions),
                    "subtitles": seg_caps,
                }
            )

    elapsed = round(time.perf_counter() - t0, 2)
    return {
        "ok": True,
        "engine": f"faster-whisper ({model_name} • {device}/{compute_type} • Batched)",
        "model": model_name,
        "language": getattr(info, "language", lang_arg or "en"),
        "duration": round(total_dur, 2),
        "elapsedSec": elapsed,
        "wordCount": total_words,
        "subtitles": all_captions,
        "exactTimestamps": True,
        "note": (
            f"Đã tạo {len(all_captions)} câu ({total_words} từ) bằng faster-whisper {model_name} ({compute_type}) trong {elapsed}s!"
            if all_captions
            else "Không phát hiện giọng nói rõ trong audio."
        ),
    }


def main():
    emit_json({"ready": True})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            res = handle_request(req)
            res["id"] = req_id
            res["event"] = "done"
        except Exception as e:
            res = {"id": req_id, "event": "error", "ok": False, "error": str(e)}
        emit_json(res)


if __name__ == "__main__":
    main()
