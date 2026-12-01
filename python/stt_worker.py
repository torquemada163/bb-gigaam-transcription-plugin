#!/usr/bin/env python3
"""
Cross-platform ML worker for BB STT Center.

Supports:
- macOS (Apple Silicon MPS + CPU), Linux (CUDA + CPU), Windows (CUDA + CPU)
- Audio & video decoding via system ffmpeg or bundled imageio-ffmpeg
- Speaker diarization via sherpa-onnx (ungated default) or pyannote.audio (optional)
- Speech-to-text via ai-sage/GigaAM-v4 (rnnt / ctc revisions, dual-head e2e punctuation)
- Multi-path model downloads: local cache -> hf CLI -> huggingface_hub -> GitHub/direct URLs
"""

from __future__ import annotations

import argparse
import json
import math
import os
import platform
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
import wave
from pathlib import Path
from typing import Any

# Enable Apple Silicon Metal CPU fallback before importing torch.
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

GIGAAM_REPO_ID = "ai-sage/GigaAM-v4"
GIGAAM_GITHUB_ARCHIVE = "https://github.com/salute-developers/GigaAM/archive/refs/heads/main.zip"

SHERPA_SEG_ARCHIVE_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
    "speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2"
)
SHERPA_EMB_MODEL_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
    "speaker-recongition-models/nemo_en_titanet_large.onnx"
)
SHERPA_SEG_REL_PATH = Path("sherpa-onnx-pyannote-segmentation-3-0") / "model.onnx"
SHERPA_EMB_FILENAME = "nemo_en_titanet_large.onnx"

_CANCELLED = False


def _handle_signal(signum: int, _frame: Any) -> None:
    global _CANCELLED
    _CANCELLED = True
    emit({"event": "cancelled", "signal": signum})
    sys.exit(130)


signal.signal(signal.SIGTERM, _handle_signal)
signal.signal(signal.SIGINT, _handle_signal)


def emit(payload: dict[str, Any]) -> None:
    """Emit a single JSONL event to stdout."""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def emit_progress(stage: str, percent: float, message: str) -> None:
    emit(
        {
            "event": "progress",
            "stage": stage,
            "percent": round(max(0.0, min(100.0, percent)), 1),
            "message": message,
        }
    )


def find_ffmpeg() -> tuple[str | None, str]:
    """Return (ffmpeg_path, source) where source is 'system' | 'imageio-ffmpeg' | 'missing'."""
    system_ffmpeg = shutil.which("ffmpeg")
    if system_ffmpeg:
        return system_ffmpeg, "system"
    try:
        import imageio_ffmpeg  # type: ignore

        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and Path(exe).exists():
            return exe, "imageio-ffmpeg"
    except Exception:
        pass
    return None, "missing"


def ensure_ffmpeg_on_path(bin_dir: Path) -> str | None:
    """
    Ensure an executable literally named `ffmpeg` (or `ffmpeg.exe` on Windows)
    is reachable via PATH, because GigaAM-v4's internal load_audio invokes `ffmpeg`.
    """
    ffmpeg_exe, source = find_ffmpeg()
    if not ffmpeg_exe:
        return None
    if source == "system":
        return ffmpeg_exe

    bin_dir.mkdir(parents=True, exist_ok=True)
    exe_name = "ffmpeg.exe" if platform.system().lower() == "windows" else "ffmpeg"
    shim_path = bin_dir / exe_name
    if not shim_path.exists():
        try:
            shim_path.symlink_to(Path(ffmpeg_exe))
        except OSError:
            shutil.copy2(ffmpeg_exe, shim_path)
            shim_path.chmod(0o755)
    current_path = os.environ.get("PATH", "")
    bin_str = str(bin_dir)
    if bin_str not in current_path.split(os.pathsep):
        os.environ["PATH"] = f"{bin_str}{os.pathsep}{current_path}"
    return str(shim_path)


def find_hf_cli() -> str | None:
    return shutil.which("hf") or shutil.which("huggingface-cli")


def get_gigaam_dir(models_dir: Path, revision: str) -> Path:
    return models_dir / f"gigaam-v4-{revision}"


def is_gigaam_downloaded(model_dir: Path) -> bool:
    if not model_dir.is_dir():
        return False
    has_config = (model_dir / "config.json").is_file()
    has_weights = any(
        model_dir.glob(pattern)
        for pattern in ("*.safetensors", "*.bin", "*.ckpt", "*.pt", "*.onnx")
    )
    return has_config and has_weights


def get_sherpa_paths(models_dir: Path) -> tuple[Path, Path]:
    diar_dir = models_dir / "sherpa-diarization"
    return diar_dir / SHERPA_SEG_REL_PATH, diar_dir / SHERPA_EMB_FILENAME


def is_sherpa_downloaded(models_dir: Path) -> bool:
    seg_path, emb_path = get_sherpa_paths(models_dir)
    return seg_path.is_file() and emb_path.is_file()


def probe_duration_seconds(input_path: Path) -> float | None:
    """Probe audio/video duration in seconds without loading the full file."""
    if input_path.suffix.lower() == ".wav":
        try:
            with wave.open(str(input_path), "rb") as wf:
                frames = wf.getnframes()
                rate = wf.getframerate()
                if rate > 0:
                    return round(frames / float(rate), 2)
        except Exception:
            pass

    try:
        import soundfile as sf  # type: ignore

        info = sf.info(str(input_path))
        if info.duration and info.duration > 0:
            return round(float(info.duration), 2)
    except Exception:
        pass

    ffprobe = shutil.which("ffprobe")
    if ffprobe:
        try:
            res = subprocess.run(
                [
                    ffprobe,
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration",
                    "-of",
                    "default=noprint_wrappers=1:nokey=1",
                    str(input_path),
                ],
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            if res.returncode == 0 and res.stdout.strip():
                return round(float(res.stdout.strip()), 2)
        except Exception:
            pass

    ffmpeg_exe, _ = find_ffmpeg()
    if ffmpeg_exe:
        try:
            res = subprocess.run(
                [ffmpeg_exe, "-i", str(input_path)],
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            for line in res.stderr.splitlines():
                if "Duration:" in line:
                    part = line.split("Duration:", 1)[1].split(",", 1)[0].strip()
                    hms = part.split(":")
                    if len(hms) == 3:
                        return round(
                            int(hms[0]) * 3600 + int(hms[1]) * 60 + float(hms[2]), 2
                        )
        except Exception:
            pass

    return None


def cmd_probe(args: argparse.Namespace) -> int:
    duration = probe_duration_seconds(Path(args.input))
    emit({"event": "probe", "duration_sec": duration})
    return 0


def cmd_doctor(args: argparse.Namespace) -> int:
    models_dir = Path(args.models_dir)
    revision = args.revision or "rnnt"
    notes: list[str] = []

    ffmpeg_exe, ffmpeg_source = find_ffmpeg()
    if ffmpeg_source == "missing":
        notes.append(
            "ffmpeg not found in PATH and imageio-ffmpeg is not installed yet. Install the Python environment or brew install ffmpeg."
        )

    torch_available = False
    torch_version: str | None = None
    cuda_available = False
    mps_available = False
    try:
        import torch  # type: ignore

        torch_available = True
        torch_version = getattr(torch, "__version__", None)
        cuda_available = bool(torch.cuda.is_available())
        mps_available = bool(
            hasattr(torch.backends, "mps") and torch.backends.mps.is_available()
        )
    except Exception:
        notes.append("PyTorch is not installed in the active Python environment.")

    onnx_available = False
    try:
        import onnxruntime  # type: ignore  # noqa: F401

        onnx_available = True
    except Exception:
        pass

    sherpa_available = False
    try:
        import sherpa_onnx  # type: ignore  # noqa: F401

        sherpa_available = True
    except Exception:
        notes.append("sherpa-onnx is not installed (default ungated diarization).")

    pyannote_available = False
    try:
        import pyannote.audio  # type: ignore  # noqa: F401

        pyannote_available = True
    except Exception:
        pass

    if cuda_available:
        recommended_device = "cuda"
    elif mps_available:
        recommended_device = "mps"
    elif onnx_available and not torch_available:
        recommended_device = "onnx"
    else:
        recommended_device = "cpu"

    gigaam_dir = get_gigaam_dir(models_dir, revision)
    gigaam_ready = is_gigaam_downloaded(gigaam_dir)
    diar_ready = is_sherpa_downloaded(models_dir)

    report = {
        "platform": platform.system().lower(),
        "arch": platform.machine().lower(),
        "pythonPath": sys.executable,
        "pythonVersion": platform.python_version(),
        "uvAvailable": shutil.which("uv") is not None,
        "hfCliAvailable": find_hf_cli() is not None,
        "ffmpegSource": ffmpeg_source,
        "torchAvailable": torch_available,
        "torchVersion": torch_version,
        "cudaAvailable": cuda_available,
        "mpsAvailable": mps_available,
        "onnxAvailable": onnx_available,
        "recommendedDevice": recommended_device,
        "sherpaOnnxAvailable": sherpa_available,
        "pyannoteAvailable": pyannote_available,
        "gigaamModelReady": gigaam_ready,
        "gigaamModelPath": str(gigaam_dir) if gigaam_ready else None,
        "diarizationModelsReady": diar_ready,
        "notes": notes,
    }
    emit({"event": "doctor", "report": report})
    return 0


def _download_file(url: str, dest: Path, label: str, base_pct: float, span_pct: float) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")

    req = urllib.request.Request(
        url,
        headers={"User-Agent": "bb-plugin-stt-center/0.1"},
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        total = int(resp.headers.get("Content-Length") or 0)
        downloaded = 0
        last_report = 0.0
        with open(tmp, "wb") as out:
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                downloaded += len(chunk)
                now = time.monotonic()
                if total > 0 and (now - last_report) >= 0.4:
                    frac = downloaded / float(total)
                    emit_progress(
                        "downloading",
                        base_pct + span_pct * frac,
                        f"{label} ({downloaded // (1024 * 1024)}/{max(1, total // (1024 * 1024))} MB)",
                    )
                    last_report = now
    tmp.replace(dest)


def download_gigaam(
    models_dir: Path,
    revision: str,
    method: str,
    hf_endpoint: str | None,
) -> Path:
    target_dir = get_gigaam_dir(models_dir, revision)
    if is_gigaam_downloaded(target_dir):
        emit_progress("downloading", 60, f"GigaAM-v4 ({revision}) already cached")
        return target_dir

    target_dir.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    if hf_endpoint:
        env["HF_ENDPOINT"] = hf_endpoint.rstrip("/")
    token = env.get("HF_TOKEN") or None

    errors: list[str] = []

    # 1. Try Hugging Face CLI (`hf download` or `huggingface-cli download`)
    if method in ("auto", "hf-cli"):
        hf_cli = find_hf_cli()
        if hf_cli:
            emit_progress(
                "downloading",
                15,
                f"Downloading {GIGAAM_REPO_ID} ({revision}) via {Path(hf_cli).name} CLI...",
            )
            cmd = [
                hf_cli,
                "download",
                GIGAAM_REPO_ID,
                "--revision",
                revision,
                "--local-dir",
                str(target_dir),
            ]
            res = subprocess.run(cmd, env=env, capture_output=True, text=True, check=False)
            if res.returncode == 0 and is_gigaam_downloaded(target_dir):
                emit_progress("downloading", 60, f"GigaAM-v4 ({revision}) downloaded via CLI")
                return target_dir
            errors.append(
                f"hf CLI failed (exit {res.returncode}): {(res.stderr or res.stdout).strip()[-400:]}"
            )
        elif method == "hf-cli":
            raise RuntimeError("hf CLI not found on PATH")

    # 2. Try Python huggingface_hub.snapshot_download
    if method in ("auto", "hf-hub"):
        try:
            from huggingface_hub import snapshot_download  # type: ignore

            emit_progress(
                "downloading",
                25,
                f"Downloading {GIGAAM_REPO_ID} ({revision}) via huggingface_hub...",
            )
            snapshot_download(
                repo_id=GIGAAM_REPO_ID,
                revision=revision,
                local_dir=str(target_dir),
                token=token,
                endpoint=hf_endpoint.rstrip("/") if hf_endpoint else None,
            )
            if is_gigaam_downloaded(target_dir):
                emit_progress(
                    "downloading", 60, f"GigaAM-v4 ({revision}) downloaded via huggingface_hub"
                )
                return target_dir
            errors.append("huggingface_hub finished but model files look incomplete")
        except Exception as exc:
            errors.append(f"huggingface_hub failed: {exc}")
            if method == "hf-hub":
                raise RuntimeError("; ".join(errors)) from exc

    # 3. Fallback: Direct HF resolve API / GitHub repository code + direct file download
    if method in ("auto", "github"):
        base_host = (hf_endpoint or "https://huggingface.co").rstrip("/")
        api_url = f"{base_host}/api/models/{GIGAAM_REPO_ID}/tree/{revision}"
        emit_progress(
            "downloading",
            35,
            f"Downloading {GIGAAM_REPO_ID} ({revision}) via direct HTTP fallback...",
        )
        try:
            headers = {"User-Agent": "bb-plugin-stt-center/0.1"}
            if token:
                headers["Authorization"] = f"Bearer {token}"
            req = urllib.request.Request(api_url, headers=headers)
            with urllib.request.urlopen(req, timeout=60) as resp:
                entries = json.loads(resp.read().decode("utf-8"))
            files = [e["path"] for e in entries if e.get("type") == "file"]
            if not files:
                raise RuntimeError("Empty file listing from Hugging Face tree API")
            for idx, rel in enumerate(files):
                dest = target_dir / rel
                if dest.is_file() and dest.stat().st_size > 0:
                    continue
                file_url = f"{base_host}/{GIGAAM_REPO_ID}/resolve/{revision}/{rel}"
                _download_file(
                    file_url,
                    dest,
                    f"GigaAM-v4: {rel}",
                    35.0 + (25.0 * idx / max(1, len(files))),
                    25.0 / max(1, len(files)),
                )
            if is_gigaam_downloaded(target_dir):
                return target_dir
        except Exception as exc:
            errors.append(f"Direct HF HTTP fallback failed: {exc}")

        # Also fetch GitHub repo archive for reference / offline code if requested explicitly
        try:
            gh_zip = models_dir / "salute-developers-GigaAM-main.zip"
            if not gh_zip.is_file():
                _download_file(GIGAAM_GITHUB_ARCHIVE, gh_zip, "GitHub salute-developers/GigaAM", 55, 5)
            errors.append(
                f"Downloaded GitHub repository archive to {gh_zip}, but model weights require access to {GIGAAM_REPO_ID} (or a custom HF mirror)."
            )
        except Exception as gh_exc:
            errors.append(f"GitHub fallback failed: {gh_exc}")

    raise RuntimeError("Failed to download GigaAM-v4: " + " | ".join(errors))


def download_sherpa_diarization(models_dir: Path) -> tuple[Path, Path]:
    seg_path, emb_path = get_sherpa_paths(models_dir)
    diar_dir = models_dir / "sherpa-diarization"
    diar_dir.mkdir(parents=True, exist_ok=True)

    if not seg_path.is_file():
        archive_path = diar_dir / "sherpa-onnx-pyannote-segmentation-3-0.tar.bz2"
        _download_file(
            SHERPA_SEG_ARCHIVE_URL,
            archive_path,
            "Diarization segmentation model (sherpa-onnx)",
            65,
            15,
        )
        emit_progress("downloading", 82, "Extracting segmentation model...")
        with tarfile.open(archive_path, "r:bz2") as tar:
            tar.extractall(path=diar_dir)
        archive_path.unlink(missing_ok=True)

    if not emb_path.is_file():
        _download_file(
            SHERPA_EMB_MODEL_URL,
            emb_path,
            "Speaker embedding model (NeMo TitaNet Large ONNX)",
            84,
            14,
        )

    if not seg_path.is_file() or not emb_path.is_file():
        raise RuntimeError("sherpa-onnx diarization models missing after download")

    emit_progress("downloading", 99, "Diarization models ready")
    return seg_path, emb_path


def cmd_download(args: argparse.Namespace) -> int:
    models_dir = Path(args.models_dir)
    models_dir.mkdir(parents=True, exist_ok=True)
    emit_progress("downloading", 5, "Checking cached models...")

    gigaam_dir = download_gigaam(
        models_dir=models_dir,
        revision=args.revision,
        method=args.method,
        hf_endpoint=args.hf_endpoint or None,
    )
    diar_ready = is_sherpa_downloaded(models_dir)
    if args.include_diarization:
        download_sherpa_diarization(models_dir)
        diar_ready = True

    emit_progress("downloading", 100, "All requested models are ready")
    emit(
        {
            "event": "downloaded",
            "gigaamDir": str(gigaam_dir),
            "diarizationReady": diar_ready,
        }
    )
    return 0


def convert_to_wav16k(input_path: Path, wav_path: Path) -> float:
    ffmpeg_exe, _ = find_ffmpeg()
    if not ffmpeg_exe:
        raise RuntimeError(
            "No ffmpeg binary found. Run 'Install Python environment' (installs imageio-ffmpeg) or install ffmpeg."
        )
    cmd = [
        ffmpeg_exe,
        "-y",
        "-i",
        str(input_path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        str(wav_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0 or not wav_path.is_file():
        raise RuntimeError(f"ffmpeg conversion failed: {res.stderr.strip()[-500:]}")
    with wave.open(str(wav_path), "rb") as wf:
        return wf.getnframes() / float(wf.getframerate())


def diarize_sherpa(
    wav_path: Path,
    models_dir: Path,
    num_speakers: int | None,
) -> list[dict[str, Any]]:
    import numpy as np  # type: ignore
    import sherpa_onnx  # type: ignore
    import soundfile as sf  # type: ignore

    seg_path, emb_path = download_sherpa_diarization(models_dir)
    audio, sample_rate = sf.read(str(wav_path), dtype="float32", always_2d=False)
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    audio = np.ascontiguousarray(audio, dtype=np.float32)

    # sherpa-onnx FastClustering uses L2 distance on normalized embeddings
    # (dist = sqrt(2 * (1 - cos_sim))). For NeMo TitaNet Large, a threshold of
    # 0.80 balances avoiding false merges of similar voices while keeping each
    # speaker cohesive across conference-audio turns.
    num_threads = max(1, min(4, os.cpu_count() or 1))
    clustering = (
        sherpa_onnx.FastClusteringConfig(num_clusters=int(num_speakers))
        if num_speakers and num_speakers > 0
        else sherpa_onnx.FastClusteringConfig(num_clusters=-1, threshold=0.80)
    )
    config = sherpa_onnx.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
            pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(
                model=str(seg_path),
            ),
            num_threads=num_threads,
        ),
        embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=str(emb_path),
            num_threads=num_threads,
        ),
        clustering=clustering,
        min_duration_on=0.5,
        min_duration_off=0.5,
    )
    if not config.validate():
        raise RuntimeError("Invalid sherpa-onnx diarization configuration")

    sd = sherpa_onnx.OfflineSpeakerDiarization(config)
    if sample_rate != sd.sample_rate:
        raise RuntimeError(
            f"Expected {sd.sample_rate} Hz audio for diarization, got {sample_rate} Hz"
        )

    def _cb(num_processed: int, num_total: int) -> int:
        if num_total > 0:
            pct = 15.0 + 25.0 * (num_processed / float(num_total))
            emit_progress(
                "diarization",
                pct,
                f"Diarizing audio ({num_processed}/{num_total} chunks)...",
            )
        return 1 if _CANCELLED else 0

    result = sd.process(audio, callback=_cb).sort_by_start_time()
    turns: list[dict[str, Any]] = []
    for seg in result:
        turns.append(
            {
                "speaker": f"SPEAKER_{int(seg.speaker):02d}",
                "start": max(0.0, float(seg.start)),
                "end": max(0.0, float(seg.end)),
            }
        )
    return turns


def diarize_pyannote(
    wav_path: Path,
    device: str,
    num_speakers: int | None,
) -> list[dict[str, Any]]:
    import torch  # type: ignore
    from pyannote.audio import Pipeline  # type: ignore

    token = os.environ.get("HF_TOKEN") or None
    if not token:
        raise RuntimeError(
            "pyannote.audio requires a Hugging Face token (set hfToken in plugin settings) and accepted model terms."
        )
    emit_progress("diarization", 18, "Loading pyannote/speaker-diarization-3.1...")
    pipeline = Pipeline.from_pretrained(
        "pyannote/speaker-diarization-3.1",
        token=token,
    )
    target_dev = torch.device(device if device in ("cuda", "mps") else "cpu")
    try:
        pipeline.to(target_dev)
    except Exception:
        pipeline.to(torch.device("cpu"))

    emit_progress("diarization", 28, "Running pyannote speaker diarization...")
    kwargs: dict[str, Any] = {}
    if num_speakers and num_speakers > 0:
        kwargs["num_speakers"] = int(num_speakers)
    diarization = pipeline(str(wav_path), **kwargs)

    # Support pyannote 3.x Annotation and 4.x DiarizeOutput
    annotation = getattr(diarization, "speaker_diarization", diarization)
    turns: list[dict[str, Any]] = []
    for turn, _, speaker in annotation.itertracks(yield_label=True):
        turns.append(
            {
                "speaker": str(speaker),
                "start": max(0.0, float(turn.start)),
                "end": max(0.0, float(turn.end)),
            }
        )
    return turns


def simple_vad_turns(wav_path: Path, max_chunk_sec: float = 22.0) -> list[dict[str, Any]]:
    """Fallback single-speaker segmentation by low-energy pauses."""
    import numpy as np  # type: ignore
    import soundfile as sf  # type: ignore

    audio, sr = sf.read(str(wav_path), dtype="float32", always_2d=False)
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    total_sec = len(audio) / float(sr)
    if total_sec <= 0.1:
        return []
    return split_long_turns(
        [{"speaker": "SPEAKER_00", "start": 0.0, "end": total_sec}],
        audio,
        sr,
        max_chunk_sec=max_chunk_sec,
    )


def split_long_turns(
    turns: list[dict[str, Any]],
    audio: Any,
    sr: int,
    max_chunk_sec: float = 22.0,
) -> list[dict[str, Any]]:
    """
    Split turns longer than max_chunk_sec at the quietest point near the boundary,
    because GigaAM short-form transcribe works best on clips <= 25 seconds.
    """
    import numpy as np  # type: ignore

    result: list[dict[str, Any]] = []
    frame_len = max(1, int(0.05 * sr))  # 50ms energy frames
    total_sec = len(audio) / float(sr)

    for turn in turns:
        start = max(0.0, min(total_sec, float(turn["start"])))
        end = max(start, min(total_sec, float(turn["end"])))
        if end - start < 0.2:
            continue

        cur = start
        while cur < end - 0.15:
            if end - cur <= max_chunk_sec:
                result.append({"speaker": turn["speaker"], "start": cur, "end": end})
                break

            search_start = cur + max_chunk_sec * 0.65
            search_end = min(end, cur + max_chunk_sec)
            s_idx = int(search_start * sr)
            e_idx = int(search_end * sr)
            window = audio[s_idx:e_idx]
            if len(window) >= frame_len:
                n_frames = len(window) // frame_len
                framed = window[: n_frames * frame_len].reshape(n_frames, frame_len)
                energies = np.mean(framed * framed, axis=1)
                best_frame = int(np.argmin(energies))
                split_at = search_start + (best_frame * frame_len) / float(sr)
            else:
                split_at = search_end

            if split_at <= cur + 1.0:
                split_at = min(end, cur + max_chunk_sec)

            result.append({"speaker": turn["speaker"], "start": cur, "end": split_at})
            cur = split_at

    return result


def select_device(requested: str) -> str:
    import torch  # type: ignore

    if requested == "cuda":
        if torch.cuda.is_available():
            return "cuda"
        emit_progress("transcription", 42, "CUDA requested but unavailable; falling back to CPU")
        return "cpu"
    if requested == "mps":
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return "mps"
        emit_progress("transcription", 42, "MPS requested but unavailable; falling back to CPU")
        return "cpu"
    if requested in ("cpu", "onnx"):
        return requested
    # auto
    if torch.cuda.is_available():
        return "cuda"
    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def extract_gigaam_text(raw_result: Any) -> str:
    """Normalize GigaAM-v4 transcribe() return value into punctuated text."""
    if raw_result is None:
        return ""
    if isinstance(raw_result, str):
        return raw_result.strip()
    if isinstance(raw_result, dict):
        # GigaAM-v4 dual-head returns {"raw": ..., "e2e": ...}; prefer punctuated e2e.
        for key in ("e2e", "raw", "text"):
            if key in raw_result and raw_result[key] is not None:
                val = raw_result[key]
                text = getattr(val, "text", None)
                if isinstance(text, str) and text.strip():
                    return text.strip()
                if isinstance(val, str) and val.strip():
                    return val.strip()
    text_attr = getattr(raw_result, "text", None)
    if isinstance(text_attr, str):
        return text_attr.strip()
    return str(raw_result).strip()


def load_gigaam_model(model_dir: Path, revision: str, device: str) -> tuple[Any, str]:
    import torch  # type: ignore
    from transformers import AutoModel  # type: ignore

    load_device = "cpu" if device == "onnx" else device
    use_fp16 = load_device == "cuda"

    def _try_load(dev: str, fp16: bool) -> Any:
        try:
            return AutoModel.from_pretrained(
                str(model_dir),
                revision=revision,
                trust_remote_code=True,
                device=dev,
                fp16_encoder=fp16,
            ).eval()
        except TypeError:
            # Fallback if custom GigaAM config doesn't accept device/fp16 kwargs directly
            m = AutoModel.from_pretrained(
                str(model_dir),
                trust_remote_code=True,
            ).eval()
            return m.to(torch.device(dev))

    try:
        model = _try_load(load_device, use_fp16)
        return model, load_device
    except Exception as exc:
        if load_device != "cpu":
            emit_progress(
                "transcription",
                46,
                f"Loading GigaAM-v4 on {load_device} failed ({exc}); retrying on CPU...",
            )
            model = _try_load("cpu", False)
            return model, "cpu"
        raise


def compute_clean_intervals(
    turns: list[dict[str, Any]],
    target_index: int,
) -> list[tuple[float, float]]:
    """
    Return sub-intervals of turns[target_index] that do not overlap with any
    other speaker's turn. Used to compute cleaner speaker embeddings during
    cross-talk / interruptions.
    """
    target = turns[target_index]
    sp = target["speaker"]
    st = float(target["start"])
    en = float(target["end"])
    if en <= st:
        return []

    overlaps: list[tuple[float, float]] = []
    for idx, other in enumerate(turns):
        if idx == target_index or other["speaker"] == sp:
            continue
        ost = float(other["start"])
        oen = float(other["end"])
        if oen > st and ost < en:
            overlaps.append((max(st, ost), min(en, oen)))

    if not overlaps:
        return [(st, en)]

    overlaps.sort()
    pieces: list[tuple[float, float]] = []
    cur = st
    for ost, oen in overlaps:
        if ost > cur:
            pieces.append((cur, ost))
        cur = max(cur, oen)
    if cur < en:
        pieces.append((cur, en))
    return pieces


def _cosine_sim(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na <= 1e-8 or nb <= 1e-8:
        return -1.0
    return dot / (na * nb)


def _add_weighted_vec(a: list[float], b: list[float]) -> list[float]:
    return [x + y for x, y in zip(a, b)]


def merge_speaker_clusters_from_centroids(
    turns: list[dict[str, Any]],
    centroids: dict[str, list[float]],
    major_cos: float = 0.72,
    minor_cos: float = 0.60,
    minor_sec: float = 15.0,
    tiny_sec: float = 2.5,
    max_temporal_gap_sec: float = 5.0,
) -> list[dict[str, Any]]:
    """
    Three-pass speaker cluster refinement using clean-speech centroids:
    1. Agglomerative merge of split clusters with cosine similarity >= major_cos.
    2. Absorb minor fragment clusters (< minor_sec) into the closest larger cluster
       above minor_cos (or 0.45 for < tiny_sec fragments).
    3. Reassign stray micro-clusters (< tiny_sec and <= 2 turns, e.g. 0.8s 'Mm-hmm')
       to the nearest substantial speaker (>= 5s) within max_temporal_gap_sec.
    """
    if not turns:
        return []

    by_sp: dict[str, list[dict[str, Any]]] = {}
    for t in turns:
        by_sp.setdefault(t["speaker"], []).append(t)
    if len(by_sp) <= 1:
        return [dict(t) for t in turns]

    groups: dict[str, list[str]] = {sp: [sp] for sp in by_sp}
    g_dur: dict[str, float] = {
        sp: sum(max(0.0, float(t["end"]) - float(t["start"])) for t in items)
        for sp, items in by_sp.items()
    }
    g_count: dict[str, int] = {sp: len(items) for sp, items in by_sp.items()}
    g_vec: dict[str, list[float]] = {}
    for sp, vec in centroids.items():
        if sp not in by_sp:
            continue
        norm = math.sqrt(sum(x * x for x in vec))
        if norm > 1e-8:
            weight = max(1.0, g_dur[sp])
            g_vec[sp] = [(x / norm) * weight for x in vec]

    def _merge(dst: str, src: str) -> None:
        groups[dst].extend(groups[src])
        g_dur[dst] += g_dur[src]
        g_count[dst] += g_count[src]
        if dst in g_vec and src in g_vec:
            g_vec[dst] = _add_weighted_vec(g_vec[dst], g_vec[src])
        elif src in g_vec and dst not in g_vec:
            g_vec[dst] = g_vec[src]
        del groups[src]
        del g_dur[src]
        del g_count[src]
        g_vec.pop(src, None)

    # Pass 1: Agglomerative centroid merge for clear duplicate clusters
    while True:
        best_cos = -1.0
        best_pair: tuple[str, str] | None = None
        keys = [k for k in groups if k in g_vec]
        for i in range(len(keys)):
            ki = keys[i]
            for j in range(i + 1, len(keys)):
                kj = keys[j]
                cos = _cosine_sim(g_vec[ki], g_vec[kj])
                if cos > best_cos:
                    best_cos = cos
                    best_pair = (ki, kj)
        if best_pair is None or best_cos < major_cos:
            break
        a, b = best_pair
        if g_dur[b] > g_dur[a]:
            a, b = b, a
        _merge(a, b)

    # Pass 2: Absorb minor clusters (< minor_sec) into closest larger cluster
    minor_keys = sorted(
        (k for k in groups if g_dur[k] < minor_sec),
        key=lambda k: g_dur[k],
    )
    for mk in minor_keys:
        if mk not in groups or mk not in g_vec:
            continue
        candidates = [
            k for k in groups if k != mk and k in g_vec and g_dur[k] >= g_dur[mk]
        ]
        if not candidates:
            continue
        best_cos = -1.0
        best_k: str | None = None
        for ck in candidates:
            cos = _cosine_sim(g_vec[mk], g_vec[ck])
            if cos > best_cos:
                best_cos = cos
                best_k = ck
        threshold = 0.45 if g_dur[mk] < tiny_sec else minor_cos
        if best_k is not None and best_cos >= threshold:
            _merge(best_k, mk)

    remap: dict[str, str] = {}
    for canon, members in groups.items():
        for m in members:
            remap[m] = canon

    remapped = [
        {
            "speaker": remap.get(t["speaker"], t["speaker"]),
            "start": float(t["start"]),
            "end": float(t["end"]),
        }
        for t in turns
    ]

    # Pass 3: Reassign stray micro-clusters (< tiny_sec and <= 2 turns) when
    # substantial speakers (>= 5s) exist in the recording.
    substantial = {k for k in groups if g_dur[k] >= 5.0}
    stray = {
        k
        for k in groups
        if k not in substantial and g_dur[k] < tiny_sec and g_count[k] <= 2
    }
    if stray and substantial:
        substantial_turns = [t for t in remapped if t["speaker"] in substantial]
        for turn in remapped:
            sp = turn["speaker"]
            if sp not in stray:
                continue
            st, en = turn["start"], turn["end"]
            best_gap = float("inf")
            best_sp: str | None = None
            for other in substantial_turns:
                if other["end"] >= st and other["start"] <= en:
                    gap = 0.0
                elif other["end"] < st:
                    gap = st - other["end"]
                else:
                    gap = other["start"] - en
                if gap < best_gap:
                    best_gap = gap
                    best_sp = other["speaker"]
            if best_sp is not None and best_gap <= max_temporal_gap_sec:
                turn["speaker"] = best_sp
            elif sp in g_vec:
                # Fallback to closest substantial speaker by embedding if reasonably close
                best_cos = -1.0
                best_emb_sp: str | None = None
                for cand in substantial:
                    if cand not in g_vec:
                        continue
                    cos = _cosine_sim(g_vec[sp], g_vec[cand])
                    if cos > best_cos:
                        best_cos = cos
                        best_emb_sp = cand
                if best_emb_sp is not None and best_cos >= 0.35:
                    turn["speaker"] = best_emb_sp

    return remapped


def refine_sherpa_speakers(
    turns: list[dict[str, Any]],
    audio: Any,
    sample_rate: int,
    emb_path: Path,
    num_threads: int,
    max_sample_sec: float = 60.0,
) -> list[dict[str, Any]]:
    """
    Post-process sherpa-onnx diarization output by recomputing weighted speaker
    centroids strictly from non-overlapping clean speech intervals and merging
    duplicate / fragment clusters caused by cross-talk.
    """
    if len({t["speaker"] for t in turns}) <= 1:
        return turns

    import numpy as np  # type: ignore
    import sherpa_onnx  # type: ignore

    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(
        sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=str(emb_path),
            num_threads=num_threads,
        )
    )

    def _extract(start: float, end: float) -> Any | None:
        s_idx = max(0, int(start * sample_rate))
        e_idx = min(len(audio), int(end * sample_rate))
        clip = audio[s_idx:e_idx]
        if len(clip) < int(0.4 * sample_rate):
            return None
        stream = extractor.create_stream()
        stream.accept_waveform(sample_rate=sample_rate, waveform=clip)
        stream.input_finished()
        if not extractor.is_ready(stream):
            return None
        vec = np.asarray(extractor.compute(stream), dtype=np.float32)
        norm = float(np.linalg.norm(vec))
        return vec / norm if norm > 1e-8 else None

    by_sp_indices: dict[str, list[int]] = {}
    for idx, t in enumerate(turns):
        by_sp_indices.setdefault(t["speaker"], []).append(idx)

    centroids: dict[str, list[float]] = {}
    for sp, indices in by_sp_indices.items():
        clean_pieces: list[tuple[float, float, float]] = []
        raw_pieces: list[tuple[float, float, float]] = []
        for idx in indices:
            st = float(turns[idx]["start"])
            en = float(turns[idx]["end"])
            if en > st:
                raw_pieces.append((en - st, st, en))
            for ps, pe in compute_clean_intervals(turns, idx):
                if pe > ps:
                    clean_pieces.append((pe - ps, ps, pe))

        clean_pieces.sort(reverse=True)
        raw_pieces.sort(reverse=True)
        selected = [p for p in clean_pieces if p[0] >= 0.8]
        if not selected:
            selected = [p for p in raw_pieces if p[0] >= 0.4]

        vecs: list[tuple[float, Any]] = []
        budget = 0.0
        for _dur, ps, pe in selected:
            cur = ps
            while cur < pe and budget < max_sample_sec:
                ce = min(pe, cur + 10.0)
                if ce - cur >= 0.4:
                    v = _extract(cur, ce)
                    if v is not None:
                        w = ce - cur
                        vecs.append((w, v))
                        budget += w
                cur = ce
            if budget >= max_sample_sec:
                break

        if vecs:
            wsum = sum(w * v for w, v in vecs)
            norm = float(np.linalg.norm(wsum))
            if norm > 1e-8:
                centroids[sp] = (wsum / norm).tolist()

    refined = merge_speaker_clusters_from_centroids(turns, centroids)
    return dedupe_overlapping_turns(refined)


def dedupe_overlapping_turns(
    turns: list[dict[str, Any]],
    overlap_ratio: float = 0.75,
    max_duplicate_sec: float = 3.0,
) -> list[dict[str, Any]]:
    """
    Remove short parasitic overlapping turns produced by segmentation echo/artifacts
    (e.g. a 1-2s slice nested inside a longer concurrent turn) and merge overlapping
    turns attributed to the same speaker.
    """
    ordered = sorted(
        (t for t in turns if float(t["end"]) - float(t["start"]) > 0.05),
        key=lambda t: (-(float(t["end"]) - float(t["start"])), float(t["start"])),
    )
    if not ordered:
        return []

    kept: list[dict[str, Any]] = []
    for turn in ordered:
        start = float(turn["start"])
        end = float(turn["end"])
        dur = end - start
        speaker = turn["speaker"]

        dropped = False
        merged_same = False
        for prev in kept:
            p_start = float(prev["start"])
            p_end = float(prev["end"])
            if p_end <= start or p_start >= end:
                continue
            overlap = min(end, p_end) - max(start, p_start)
            if overlap <= 0:
                continue

            if prev["speaker"] == speaker:
                prev["start"] = min(p_start, start)
                prev["end"] = max(p_end, end)
                merged_same = True
                break

            p_dur = p_end - p_start
            # Drop a short fragment mostly nested inside a longer concurrent turn
            if dur <= max_duplicate_sec and p_dur > dur and (overlap / dur) >= overlap_ratio:
                dropped = True
                break

        if not dropped and not merged_same:
            kept.append({"speaker": speaker, "start": start, "end": end})

    kept.sort(key=lambda t: (t["start"], t["end"]))
    return kept


def normalize_speaker_labels(segments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Renumber SPEAKER_XX labels sequentially in order of first appearance."""
    mapping: dict[str, str] = {}
    out: list[dict[str, Any]] = []
    for seg in segments:
        raw_id = seg["speakerId"]
        if raw_id not in mapping:
            mapping[raw_id] = f"SPEAKER_{len(mapping):02d}"
        out.append({**seg, "speakerId": mapping[raw_id]})
    return out


def merge_adjacent_segments(
    segments: list[dict[str, Any]],
    max_gap_sec: float = 1.5,
) -> list[dict[str, Any]]:
    merged: list[dict[str, Any]] = []
    for seg in segments:
        text = seg["text"].strip()
        if not text:
            continue
        if (
            merged
            and merged[-1]["speakerId"] == seg["speakerId"]
            and (seg["startSec"] - merged[-1]["endSec"]) <= max_gap_sec
        ):
            merged[-1]["endSec"] = max(merged[-1]["endSec"], seg["endSec"])
            merged[-1]["text"] = f"{merged[-1]['text']} {text}".strip()
        else:
            merged.append(
                {
                    "speakerId": seg["speakerId"],
                    "startSec": round(seg["startSec"], 2),
                    "endSec": round(seg["endSec"], 2),
                    "text": text,
                }
            )
    return merged


def cmd_transcribe(args: argparse.Namespace) -> int:
    import soundfile as sf  # type: ignore

    input_path = Path(args.input)
    output_path = Path(args.output)
    models_dir = Path(args.models_dir)
    models_dir.mkdir(parents=True, exist_ok=True)

    if not input_path.is_file():
        raise FileNotFoundError(f"Input recording not found: {input_path}")

    with tempfile.TemporaryDirectory(prefix="bb_stt_") as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        ensure_ffmpeg_on_path(tmp_dir / "bin")
        wav_path = tmp_dir / "audio_16k.wav"

        emit_progress("preparing", 5, "Converting audio to 16 kHz mono WAV...")
        duration_sec = convert_to_wav16k(input_path, wav_path)
        emit_progress(
            "preparing",
            12,
            f"Audio prepared ({duration_sec:.1f}s)",
        )

        # Ensure GigaAM model is downloaded before heavy work
        gigaam_dir = download_gigaam(
            models_dir=models_dir,
            revision=args.revision,
            method=args.download_method,
            hf_endpoint=args.hf_endpoint or None,
        )

        device = select_device(args.device)

        # Diarization
        diar_engine = args.diarization
        num_speakers = args.num_speakers if args.num_speakers and args.num_speakers > 0 else None
        emit_progress("diarization", 15, f"Running speaker diarization ({diar_engine})...")

        if diar_engine == "sherpa-onnx":
            raw_turns = diarize_sherpa(wav_path, models_dir, num_speakers)
        elif diar_engine == "pyannote":
            raw_turns = diarize_pyannote(wav_path, device, num_speakers)
        else:
            raw_turns = simple_vad_turns(wav_path)

        audio, sr = sf.read(str(wav_path), dtype="float32", always_2d=False)
        if audio.ndim > 1:
            audio = audio.mean(axis=1)

        if not raw_turns:
            raw_turns = simple_vad_turns(wav_path)
        else:
            raw_turns = dedupe_overlapping_turns(raw_turns)
            if diar_engine == "sherpa-onnx" and not num_speakers:
                _, emb_path = get_sherpa_paths(models_dir)
                if emb_path.is_file():
                    emit_progress(
                        "diarization",
                        41,
                        "Refining speaker clusters from clean non-overlapping speech...",
                    )
                    raw_turns = refine_sherpa_speakers(
                        raw_turns,
                        audio,
                        sr,
                        emb_path=emb_path,
                        num_threads=max(1, min(4, os.cpu_count() or 1)),
                    )

        chunks = split_long_turns(raw_turns, audio, sr, max_chunk_sec=22.0)
        emit_progress(
            "transcription",
            44,
            f"Loading GigaAM-v4 ({args.revision}) on {device} for {len(chunks)} segments...",
        )

        model, actual_device = load_gigaam_model(gigaam_dir, args.revision, device)

        transcribed: list[dict[str, Any]] = []
        total_chunks = max(1, len(chunks))

        for idx, chunk in enumerate(chunks):
            if _CANCELLED:
                return 130
            s_idx = max(0, int(chunk["start"] * sr))
            e_idx = min(len(audio), int(chunk["end"] * sr))
            clip = audio[s_idx:e_idx]
            if len(clip) < int(0.15 * sr):
                continue

            clip_path = tmp_dir / f"seg_{idx:05d}.wav"
            sf.write(str(clip_path), clip, sr, subtype="PCM_16")

            try:
                raw_out = model.transcribe(str(clip_path))
                text = extract_gigaam_text(raw_out)
            except Exception as seg_exc:
                # If Apple Silicon MPS fails on a specific tensor shape, fall back to CPU once.
                if actual_device != "cpu":
                    emit_progress(
                        "transcription",
                        48 + 45 * (idx / float(total_chunks)),
                        f"Device {actual_device} error ({seg_exc}); switching to CPU...",
                    )
                    model, actual_device = load_gigaam_model(
                        gigaam_dir, args.revision, "cpu"
                    )
                    raw_out = model.transcribe(str(clip_path))
                    text = extract_gigaam_text(raw_out)
                else:
                    raise
            finally:
                clip_path.unlink(missing_ok=True)

            if text:
                transcribed.append(
                    {
                        "speakerId": chunk["speaker"],
                        "startSec": chunk["start"],
                        "endSec": chunk["end"],
                        "text": text,
                    }
                )

            pct = 48.0 + 48.0 * ((idx + 1) / float(total_chunks))
            emit_progress(
                "transcription",
                pct,
                f"Transcribed {idx + 1}/{total_chunks} segments ({actual_device})",
            )

        merged = normalize_speaker_labels(merge_adjacent_segments(transcribed))
        speakers = sorted({s["speakerId"] for s in merged})

        # Heuristic language detection (Cyrillic vs Latin)
        sample_text = " ".join(s["text"] for s in merged[:20])
        cyrillic = sum(1 for ch in sample_text if "а" <= ch.lower() <= "я" or ch.lower() == "ё")
        latin = sum(1 for ch in sample_text if "a" <= ch.lower() <= "z")
        detected_lang = "ru" if cyrillic >= latin and cyrillic > 0 else "en"

        payload = {
            "durationSec": round(duration_sec, 2),
            "deviceUsed": actual_device,
            "asrModel": f"{GIGAAM_REPO_ID} ({args.revision})",
            "diarizationEngine": diar_engine,
            "language": detected_lang,
            "speakers": speakers,
            "segments": merged,
        }
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        emit_progress("transcription", 98, "Transcription complete")
        emit({"event": "result", "output": str(output_path), "segmentCount": len(merged)})
        return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="BB STT Center Python ML worker")
    sub = parser.add_subparsers(dest="command", required=True)

    p_doc = sub.add_parser("doctor", help="Check Python runtime, accelerators, and models")
    p_doc.add_argument("--models-dir", required=True)
    p_doc.add_argument("--revision", default="rnnt", choices=["rnnt", "ctc"])

    p_probe = sub.add_parser("probe", help="Probe audio/video duration in seconds")
    p_probe.add_argument("--input", required=True)

    p_dl = sub.add_parser("download", help="Download GigaAM-v4 and diarization models")
    p_dl.add_argument("--models-dir", required=True)
    p_dl.add_argument("--revision", default="rnnt", choices=["rnnt", "ctc"])
    p_dl.add_argument(
        "--method", default="auto", choices=["auto", "hf-cli", "hf-hub", "github"]
    )
    p_dl.add_argument("--hf-endpoint", default="")
    p_dl.add_argument("--include-diarization", action="store_true")

    p_tr = sub.add_parser("transcribe", help="Run diarization + GigaAM-v4 transcription")
    p_tr.add_argument("--input", required=True)
    p_tr.add_argument("--output", required=True)
    p_tr.add_argument("--models-dir", required=True)
    p_tr.add_argument("--revision", default="rnnt", choices=["rnnt", "ctc"])
    p_tr.add_argument(
        "--device", default="auto", choices=["auto", "mps", "cuda", "cpu", "onnx"]
    )
    p_tr.add_argument(
        "--diarization", default="sherpa-onnx", choices=["sherpa-onnx", "pyannote", "none"]
    )
    p_tr.add_argument("--num-speakers", type=int, default=0)
    p_tr.add_argument(
        "--download-method",
        default="auto",
        choices=["auto", "hf-cli", "hf-hub", "github"],
    )
    p_tr.add_argument("--hf-endpoint", default="")

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        if args.command == "doctor":
            return cmd_doctor(args)
        if args.command == "probe":
            return cmd_probe(args)
        if args.command == "download":
            return cmd_download(args)
        if args.command == "transcribe":
            return cmd_transcribe(args)
        return 2
    except Exception as exc:
        emit({"event": "error", "message": str(exc)})
        sys.stderr.write(f"[stt_worker] ERROR: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
