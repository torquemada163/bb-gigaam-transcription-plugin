# STT Center for bb

[![CI](https://github.com/torquemada163/bb-gigaam-transcription-plugin/actions/workflows/check.yml/badge.svg)](https://github.com/torquemada163/bb-gigaam-transcription-plugin/actions/workflows/check.yml)
[![Release](https://img.shields.io/github/v/release/torquemada163/bb-gigaam-transcription-plugin)](https://github.com/torquemada163/bb-gigaam-transcription-plugin/releases)
[![bb](https://img.shields.io/badge/bb-0.50%2B-6366f1)](https://getbb.app)
[![Model: GigaAM-v4](https://img.shields.io/badge/ASR-ai--sage%2FGigaAM--v4-10b981)](https://huggingface.co/ai-sage/GigaAM-v4)
[![UI: EN / RU](https://img.shields.io/badge/UI-EN%20%2F%20RU-0ea5e9)](#bilingual-ui)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Local meeting transcription, speaker diarization, audio library management, and structured meeting summaries inside [bb](https://getbb.app).

Powered by [`ai-sage/GigaAM-v4`](https://huggingface.co/ai-sage/GigaAM-v4) (MIT) for high-accuracy speech recognition and `sherpa-onnx` (`NeMo TitaNet Large`, ungated, out of the box) or `pyannote.audio` (optional) for multi-speaker diarization.

![STT Center animated UI demo](docs/assets/demo.svg)

[Features](#what-you-get) · [Install](#install) · [Tested setup & disk usage](#tested-setup--disk-footprint) · [Configuration](docs/configuration.md) · [Development](docs/development.md) · [Changelog](CHANGELOG.md)

## What you get

- **STT Center in bb's left navigation rail** — full workspace with live job progress badges and a built-in **English / Russian (`EN` / `RU`)** UI toggle.
- **Recordings Storage Manager & Auto-Indexing** — store audio/video files on disk (`.wav`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.opus`, `.flac`, `.mp4`, `.mov`, `.mkv`, `.webm`), automatically index recordings saved directly into the storage folder by external apps (e.g. OBS), play them back inline, rename, or delete safely.
- **Transcriptions Manager** — create transcriptions from an existing stored recording or a local file on disk (copied automatically into storage), track date, title, speaker count, search across transcripts and commitments, edit inline, or re-run anytime.
- **Speaker Diarization, Renaming & Merging** — separates speakers automatically with `NeMo TitaNet Large` (or optional `pyannote.audio`), lets you rename `SPEAKER_00` → real participant names, merge duplicate speakers manually or automatically when given the same name, and see per-speaker speech duration.
- **Structured Summaries, Agreements & Promises** — generates an executive summary plus a focused **Agreements & Promises** block highlighting real mutual decisions, explicit promises, and assigned action items (excluding routine standup status chatter), with due dates, checkboxes, and one-click timestamp seek in the built-in audio player.
- **Flexible LLM Backend** — generate summaries using your already-configured **bb agent provider** (via a hidden thread, no extra API keys) or any **OpenAI-compatible API / local Ollama**.
- **Cross-Platform ML Pipeline** — runs on **macOS (Apple Silicon MPS / CPU)**, **Linux (CUDA / CPU)**, and **Windows (CUDA / CPU)** inside an isolated Python virtual environment (`uv` or `venv`) with automatic multi-path model downloads (`local cache → hf CLI → huggingface_hub → direct HTTP / GitHub`) and `ffmpeg` / `imageio-ffmpeg` fallback.
- **CLI & Agent Skill** — inspect and trigger transcriptions from the terminal or bb agents via `bb stt ...`.

## Install

### From a local checkout

```sh
bb plugin install . --yes
```

### From GitHub

```sh
bb plugin install https://github.com/torquemada163/bb-gigaam-transcription-plugin
```

BB installs runtime dependencies and builds the plugin automatically.

### Requirements

- **bb 0.50+** (Plugin SDK 0.6.157+)
- **Python 3.10+** (and optionally [`uv`](https://docs.astral.sh/uv/) for fast virtual environment setup)
- Optional: [`hf` CLI](https://huggingface.co/docs/huggingface_hub/main/en/guides/cli) and `ffmpeg` (if `ffmpeg` is absent, STT Center bundles `imageio-ffmpeg` inside its isolated venv automatically)

## Tested setup & disk footprint

> **Platform status:** End-to-end transcription, diarization, playback, and summarization have currently been **tested on macOS (Apple Silicon) only**. Linux and Windows code paths are implemented and checked in CI (`ubuntu-latest` + `macos-latest` build & unit tests), but live ML runs on Linux/Windows have not been verified yet.

### Tested stack (tools & models)

| Component | Tested version / model |
| --- | --- |
| OS & accelerator | macOS (Apple Silicon `arm64`), PyTorch Metal (`mps`) |
| BB runtime | `bb 0.50.1` (`@get-bb/plugin-sdk 0.6.157`) |
| Python environment | `Python 3.12.13` via isolated `uv` venv (`PyTorch 2.15.0`, `torchaudio 2.11.1`, `transformers 4.57.6`) |
| Speech recognition (ASR) | `ai-sage/GigaAM-v4` (`rnnt` revision, dual-head punctuated `e2e`) |
| Speaker diarization | `sherpa-onnx 2.0.3` (`onnxruntime 1.32.0`) with `sherpa-onnx-pyannote-segmentation-3-0` + `nemo_en_titanet_large.onnx` (NVIDIA NeMo TitaNet Large) |
| Audio/Video decoder | Bundled `imageio-ffmpeg 0.8.2` (works without system `ffmpeg`) |
| Meeting summaries | BB agent provider via hidden thread (`bb-provider` mode) |

### Disk footprint

Measured on macOS Apple Silicon inside `<bbDataDir>/plugins/stt-center/` (excluding your own audio/video recordings):

| Item | Disk space |
| --- | --- |
| Isolated Python venv (`torch`, `torchaudio`, `transformers`, `sherpa-onnx`, `onnxruntime`, `imageio-ffmpeg`, etc.) | ~1.0 GB |
| `ai-sage/GigaAM-v4` (`rnnt`) model weights | ~469 MB |
| `sherpa-onnx` diarization models (`nemo_en_titanet_large.onnx` ~112 MB + `pyannote-segmentation-3-0` ~7.2 MB) | ~119 MB |
| **Total (runtime + models)** | **~1.6 GB** |

*Note: on Linux/Windows machines using CUDA builds of PyTorch, the Python virtual environment requires roughly 2–3 GB more disk space.*

## Quick start

1. Open **STT Center** from bb's left navigation rail.
2. Open the **Models & Setup** tab and click **Install / repair Python venv**, then **Download models**.
3. Click **Add recording** (to store an audio/video file) or **New transcription** (to pick a date, title, and source file and start transcribing).
4. Once complete, rename speakers if needed, review the **Agreements & Promises** list, click timestamps to jump in the audio player, export to Markdown, or click **Discuss in new thread**.

## Bilingual UI

Switch between **English** and **Русский** anytime using the globe toggle in the STT Center header or via **Settings → Installed plugins → STT Center → Interface language**.

## CLI Reference

```sh
bb stt doctor
bb stt list --limit 20
bb stt show <transcription-id> --locale ru
bb stt recordings
bb stt scan
bb stt add /path/to/meeting.m4a --title "Weekly Sync" --date 2026-11-28 --speakers 3 --transcribe
bb stt config
```

## License

[MIT](LICENSE)
