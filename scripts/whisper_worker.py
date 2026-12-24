import json
import os
import subprocess
import sys
import tempfile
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


CLAUSE_STARTERS = {
    "if", "but", "so", "when", "because", "and", "then", "around", "now", "well",
    "however", "actually", "there", "they're", "there's", "that's", "while",
    "although", "since", "after", "before", "unless", "meanwhile", "instead",
    "anyway", "also", "basically", "literally", "first", "next", "finally",
    "nhưng", "nếu", "vì", "khi", "sau", "trước", "tuy", "rồi", "còn", "thế", "vậy"
}


def _ends_sentence(tok):
    t = str(tok or "").strip().rstrip('"\')]}»”’')
    return t.endswith((".", "!", "?", "。", "！", "？", "…"))


def _is_capitalized_proper(tok):
    t = str(tok or "").strip().lstrip('"\'([{«“‘')
    return len(t) >= 2 and t[0].isupper() and any(ch.islower() for ch in t[1:])


def _clean_alpha(tok):
    return "".join(ch for ch in str(tok or "").lower() if ch.isalnum() or ch == "'")


def _extract_wav_slice(ffmpeg_exe, media_path, start_sec, dur_sec, out_wav):
    cmd = [
        ffmpeg_exe, "-y", "-hide_banner", "-loglevel", "error",
        "-ss", f"{max(0.0, start_sec):.3f}",
        "-t", f"{max(0.2, dur_sec):.3f}",
        "-i", media_path,
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
        out_wav
    ]
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0 or not os.path.exists(out_wav):
        raise RuntimeError(f"FFmpeg audio slice failed: {proc.stderr.decode('utf-8', 'ignore')[-240:]}")


def _transcribe_window_words(model, wav_path, win_start, lang_arg):
    segs, _info = model.transcribe(
        wav_path,
        language=lang_arg,
        beam_size=1,
        best_of=1,
        word_timestamps=True,
        vad_filter=False,
        condition_on_previous_text=False,
    )
    raw_words = []
    for s in segs:
        for w in (s.words or []):
            tok = (w.word or "").strip()
            if not tok:
                continue
            ws = max(0.0, float(w.start))
            we = max(ws + 0.04, float(w.end))
            raw_words.append({
                "word": tok,
                "start": round(win_start + ws, 3),
                "end": round(win_start + we, 3),
                "raw_dur": round(we - ws, 3),
            })
    return raw_words


def _snap_start_time(t_s, words, min_bound, max_bound, group_a_pad=0.0):
    if not words:
        return round(t_s, 3), False, ""

    # Find word spanning t_s, or nearest word right around t_s
    cut_idx = None
    for i, w in enumerate(words):
        if w["start"] - 0.03 <= t_s <= w["end"] + 0.03:
            cut_idx = i
            break

    # Case 1: t_s is inside a clear gap between words
    if cut_idx is None:
        prev_idx = None
        next_idx = None
        for i, w in enumerate(words):
            if w["end"] < t_s:
                prev_idx = i
            elif w["start"] > t_s and next_idx is None:
                next_idx = i
        if next_idx is not None:
            gap = words[next_idx]["start"] - (words[prev_idx]["end"] if prev_idx is not None else 0.0)
            prev_ends_sent = prev_idx is not None and _ends_sentence(words[prev_idx]["word"])
            if prev_idx is None or prev_ends_sent or gap >= 0.14:
                # Already at a clean pause/sentence boundary! Just ensure gentle lead-in pad.
                ideal = words[next_idx]["start"] - 0.05 - group_a_pad
                floor_t = (words[prev_idx]["end"] + 0.02) if prev_idx is not None else 0.0
                snapped = max(min_bound, floor_t, min(max_bound, ideal))
                # Only adjust if close to t_s (avoid moving intentional silence intro)
                if abs(snapped - t_s) <= 0.25:
                    return round(snapped, 3), abs(snapped - t_s) >= 0.03, f"pause->'{words[next_idx]['word']}'"
                return round(t_s, 3), False, ""
            # Gap is tiny inside a phrase -> treat next_idx as anchor to check prior sentence boundary
            cut_idx = next_idx
        else:
            return round(t_s, 3), False, ""

    # Case 2: t_s hits mid-word OR inside a continuous phrase
    # 2.0 If t_s lands inside a word ending a PREVIOUS sentence (".", "!", "?") -> step FORWARD to the NEW sentence!
    cut_w = words[cut_idx]
    if (
        _ends_sentence(cut_w["word"])
        and cut_idx + 1 < len(words)
        and words[cut_idx + 1]["start"] <= t_s + 0.95
    ):
        nxt_w = words[cut_idx + 1]
        lead_pad = 0.05 + group_a_pad
        snapped = max(min_bound, cut_w["end"] + 0.015, min(max_bound, nxt_w["start"] - lead_pad))
        return round(snapped, 3), abs(snapped - t_s) >= 0.03, f"next_sent->'{nxt_w['word']}'"

    # 2a. If t_s is near the very beginning of cut_word and prev word ended a sentence or had a pause >= 0.14s
    target_idx = cut_idx
    found_sent_start = False

    # Scan backwards up to 0.95s before t_s for a sentence boundary (. ! ?) or pause >= 0.15s
    for j in range(cut_idx, 0, -1):
        w_cur = words[j]
        w_prev = words[j - 1]
        if w_cur["start"] < t_s - 0.95 or w_cur["start"] < min_bound:
            break
        gap = w_cur["start"] - w_prev["end"]
        # Also detect Whisper absorbing a pause into a capitalized/sentence-start word (raw_dur >= 0.45s on short word)
        if _ends_sentence(w_prev["word"]) or gap >= 0.15:
            target_idx = j
            found_sent_start = True
            break

    # 2b. If no sentence boundary within 0.95s back, ensure we don't split a proper-noun pair (e.g. "Elon" + "Musk's")
    if not found_sent_start and target_idx > 0:
        w_cur = words[target_idx]
        w_prev = words[target_idx - 1]
        gap = w_cur["start"] - w_prev["end"]
        if (
            gap < 0.09
            and _is_capitalized_proper(w_prev["word"])
            and not _ends_sentence(w_prev["word"])
            and w_prev["start"] >= t_s - 0.95
            and w_prev["start"] >= min_bound
        ):
            target_idx -= 1

    target_w = words[target_idx]
    prev_end = words[target_idx - 1]["end"] if target_idx > 0 else 0.0
    # Tighten DTW absorbed leading silence on target word if huge
    word_onset = target_w["start"]
    core_len = sum(1 for ch in target_w["word"] if ch.isalnum()) or len(target_w["word"])
    max_w_dur = max(0.32, min(0.80, 0.24 + core_len * 0.055))
    if target_w["raw_dur"] > max_w_dur + 0.15 and target_idx > 0 and _ends_sentence(words[target_idx - 1]["word"]):
        # Whisper sometimes glues silence after a period into the next word's start
        word_onset = max(target_w["start"], target_w["end"] - max_w_dur)

    lead_pad = 0.05 + group_a_pad
    floor_t = max(min_bound, prev_end + 0.015 if target_idx > 0 else 0.0)
    snapped = max(floor_t, min(max_bound, word_onset - lead_pad))
    # Never snap forward past t_s if it would skip part of cut_word!
    if snapped > words[cut_idx]["start"] + 0.02 and t_s < words[cut_idx]["end"] - 0.04:
        snapped = max(floor_t, words[cut_idx]["start"] - 0.04)

    changed = abs(snapped - t_s) >= 0.03
    return round(snapped, 3), changed, f"start->'{target_w['word']}'"


def _snap_end_time(t_e, words, min_bound, max_bound, group_a_pad=0.0):
    if not words:
        return round(t_e, 3), False, ""

    # Find word spanning t_e, or last word ending <= t_e
    anchor_idx = None
    is_mid_word = False
    for i, w in enumerate(words):
        if w["start"] + 0.03 < t_e < w["end"] - 0.02:
            anchor_idx = i
            is_mid_word = True
            break
    if anchor_idx is None:
        for i, w in enumerate(words):
            if w["end"] <= t_e + 0.03:
                anchor_idx = i
        if anchor_idx is None:
            return round(t_e, 3), False, ""

    anchor_w = words[anchor_idx]
    next_w = words[anchor_idx + 1] if anchor_idx + 1 < len(words) else None
    gap_after = (next_w["start"] - anchor_w["end"]) if next_w is not None else 1.0

    # Case 1: Already cleanly after a sentence-ending word or clear silence gap (>= 0.18s) without cutting a word
    if not is_mid_word and (_ends_sentence(anchor_w["word"]) or gap_after >= 0.18):
        tail_pad = 0.08 + group_a_pad
        ceil_t = (next_w["start"] - 0.02) if next_w is not None else max_bound
        ideal = min(max_bound, ceil_t, anchor_w["end"] + tail_pad)
        # Only extend if t_e is too tight (< anchor_w.end + 0.05)
        if t_e < anchor_w["end"] + 0.05 and ideal > t_e:
            return round(ideal, 3), abs(ideal - t_e) >= 0.03, f"pad->'{anchor_w['word']}'"
        return round(t_e, 3), False, ""

    # Case 2: Cuts mid-word OR cuts mid-clause right before sentence/clause finish!
    # Scan forward up to +0.95s (and at most +3 words) to reach the end of the clause/sentence cleanly.
    chosen_idx = anchor_idx
    found_clause_end = False
    max_scan_idx = min(len(words) - 1, anchor_idx + 3)

    for j in range(anchor_idx, max_scan_idx + 1):
        wj = words[j]
        if wj["end"] > t_e + 0.95 or wj["end"] > max_bound:
            break
        wn = words[j + 1] if j + 1 < len(words) else None
        g_after = (wn["start"] - wj["end"]) if wn is not None else 1.0

        if _ends_sentence(wj["word"]) or g_after >= 0.15:
            chosen_idx = j
            found_clause_end = True
            break

        # Detect hidden pause absorbed into a short clause-starter word (e.g. 'if' dur=0.42s after 'minutes')
        if wn is not None:
            wn_clean = _clean_alpha(wn["word"])
            if wn_clean in CLAUSE_STARTERS and wn["raw_dur"] >= 0.30 and len(wn_clean) <= 8:
                chosen_idx = j
                found_clause_end = True
                break

    if not found_clause_end:
        # At minimum ALWAYS finish the word being cut in half (never chop mid-word!)
        chosen_idx = anchor_idx

    chosen_w = words[chosen_idx]
    after_w = words[chosen_idx + 1] if chosen_idx + 1 < len(words) else None
    tail_pad = 0.09 + group_a_pad
    if after_w is not None:
        raw_gap = after_w["start"] - chosen_w["end"]
        if raw_gap >= 0.04:
            ceil_t = min(max_bound, after_w["start"] - 0.015)
        elif _clean_alpha(after_w["word"]) in CLAUSE_STARTERS and after_w["raw_dur"] >= 0.30:
            # Absorbed pause lives at the start of after_w -> safe to take +0.08s into that pause!
            ceil_t = min(max_bound, chosen_w["end"] + 0.10 + group_a_pad)
        else:
            ceil_t = min(max_bound, chosen_w["end"] + 0.05)
    else:
        ceil_t = max_bound

    snapped = max(min_bound, min(ceil_t, chosen_w["end"] + tail_pad))
    changed = abs(snapped - t_e) >= 0.03
    return round(snapped, 3), changed, f"end->'{chosen_w['word']}'"


def handle_snap_boundaries(req):
    media_path = req.get("mediaPath")
    ffmpeg_exe = req.get("ffmpegPath") or "ffmpeg"
    segments = req.get("segments") or []
    total_dur = max(0.1, float(req.get("totalDuration") or 0.0))
    model_name = str(req.get("model") or "small.en").strip()
    device = str(req.get("device") or "cpu").strip()
    compute_type = str(req.get("computeType") or "int8").strip()
    language = str(req.get("language") or "en").strip().lower()

    if not media_path or not os.path.exists(media_path):
        raise ValueError(f"Source media not found: {media_path}")
    if not segments:
        return {"ok": True, "segments": [], "adjustedCount": 0, "notes": []}

    if language == "vi" and model_name.endswith(".en"):
        model_name = model_name[:-3]
    lang_arg = "en" if model_name.endswith(".en") else (language if language in ("en", "vi", "ja", "ko", "zh", "fr", "de", "es") else None)

    t0 = time.perf_counter()
    model, _batched = get_pipeline(model_name=model_name, device=device, compute_type=compute_type)

    # Collect boundary windows and merge overlapping ones so we run Whisper the minimum number of times!
    raw_windows = []
    for seg in segments:
        s = max(0.0, float(seg.get("start") or 0.0))
        e = min(total_dur if total_dur > 0.1 else 1e9, float(seg.get("end") or 0.0))
        if e <= s + 0.05:
            continue
        raw_windows.append((max(0.0, s - 2.6), min(total_dur, s + 1.8) if total_dur > 0.1 else s + 1.8))
        raw_windows.append((max(0.0, e - 3.0), min(total_dur, e + 1.8) if total_dur > 0.1 else e + 1.8))

    raw_windows.sort(key=lambda x: x[0])
    merged_windows = []
    for ws, we in raw_windows:
        if merged_windows and ws <= merged_windows[-1][1] + 0.8:
            merged_windows[-1] = (merged_windows[-1][0], max(merged_windows[-1][1], we))
        else:
            merged_windows.append((ws, we))

    all_words = []
    tmp_dir = tempfile.mkdtemp(prefix="pc_snap_")
    try:
        for idx, (ws, we) in enumerate(merged_windows):
            dur = max(0.3, we - ws)
            wav_path = os.path.join(tmp_dir, f"w_{idx}.wav")
            _extract_wav_slice(ffmpeg_exe, media_path, ws, dur, wav_path)
            w_list = _transcribe_window_words(model, wav_path, ws, lang_arg)
            all_words.extend(w_list)
    finally:
        for fn in os.listdir(tmp_dir):
            try:
                os.remove(os.path.join(tmp_dir, fn))
            except OSError:
                pass
        try:
            os.rmdir(tmp_dir)
        except OSError:
            pass

    all_words.sort(key=lambda w: (w["start"], w["end"]))

    snapped_out = []
    adjusted_count = 0
    notes = []

    for i, seg in enumerate(segments):
        orig_s = max(0.0, float(seg.get("start") or 0.0))
        orig_e = min(total_dur if total_dur > 0.1 else orig_s + 3600.0, float(seg.get("end") or 0.0))
        if orig_e <= orig_s + 0.05:
            snapped_out.append({**seg, "start": round(orig_s, 3), "end": round(orig_e, 3)})
            continue

        prev_limit = float(snapped_out[-1]["end"]) if snapped_out else 0.0
        # Only enforce prev_limit if segments are chronologically ordered and non-overlapping
        min_s = prev_limit if (i > 0 and orig_s >= prev_limit - 0.2) else 0.0
        next_start = float(segments[i + 1].get("start") or total_dur) if i + 1 < len(segments) else total_dur
        max_e = min(total_dur, next_start - 0.05) if (i + 1 < len(segments) and next_start > orig_e + 0.1) else total_dur

        ov_in = max(0.0, float(seg.get("overlapIn") or 0.0))
        ov_out = max(0.0, float(seg.get("overlapOut") or 0.0))
        pad_in = min(0.06, ov_in / 2.0) if ov_in > 0.02 else 0.0
        pad_out = min(0.07, ov_out / 2.0) if ov_out > 0.02 else 0.0

        s_words = [w for w in all_words if w["end"] >= orig_s - 2.0 and w["start"] <= orig_s + 1.8]
        new_s, s_chg, s_note = _snap_start_time(orig_s, s_words, min_s, max(min_s + 0.2, orig_e - 0.3), group_a_pad=pad_in)

        e_words = [w for w in all_words if w["end"] >= orig_e - 2.0 and w["start"] <= orig_e + 2.0]
        new_e, e_chg, e_note = _snap_end_time(orig_e, e_words, new_s + 0.3, max(new_s + 0.3, max_e), group_a_pad=pad_out)

        if s_chg:
            adjusted_count += 1
            notes.append(f"seg{i+1}.start {orig_s:.2f}->{new_s:.2f} ({s_note})")
        if e_chg:
            adjusted_count += 1
            notes.append(f"seg{i+1}.end {orig_e:.2f}->{new_e:.2f} ({e_note})")

        snapped_out.append({
            **seg,
            "start": round(new_s, 3),
            "end": round(new_e, 3),
        })

    elapsed = round(time.perf_counter() - t0, 2)
    return {
        "ok": True,
        "segments": snapped_out,
        "adjustedCount": adjusted_count,
        "notes": notes,
        "elapsedSec": elapsed,
        "windowCount": len(merged_windows),
    }


def handle_request(req):
    req_id = req.get("id")
    action = req.get("action", "transcribe")
    if action == "ping":
        return {"ok": True, "engine": "faster-whisper (CTranslate2 Batched)"}
    if action == "snap_boundaries":
        return handle_snap_boundaries(req)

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
