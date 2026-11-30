# Changelog

## Unreleased

## 0.1.0 — 2026-11-29

### Initial release

- Added the **STT Center** navigation panel in bb's left sidebar rail with live active-job badge and bilingual **English / Russian (`EN` / `RU`)** UI.
- Added SQLite-backed **Recordings Storage Manager** and **Transcriptions Manager** with automatic folder watching/indexing for files saved externally (e.g. OBS), manual folder scan, local Mac/Linux/Windows file picker, chunked browser uploads, Range-capable HTTP audio streaming, and built-in audio player with timestamp seek.
- Added a bilingual **Settings → Plugins → STT Center** panel (`settingsSection`) with native OS folder picker, progressive disclosure, real BB provider selector, and server-side `0600` secret storage.
- Added cross-platform Python ML worker (`python/stt_worker.py`) supporting `ai-sage/GigaAM-v4` (`rnnt` with dual-head `e2e` punctuation and `ctc`), `sherpa-onnx` ungated speaker diarization (`NeMo TitaNet Large`, multithreaded, overlap deduplication, sequential speaker numbering), optional `pyannote.audio`, Apple Silicon MPS / CUDA / CPU / ONNX auto-selection, `imageio-ffmpeg` fallback, and multi-path model downloads (`local cache → hf CLI → huggingface_hub → direct HTTP / GitHub`).
- Added structured meeting summarization with precision-focused **Agreements & Promises** extraction (`agreement`, `promise`, `action_item`, filtering out routine standup status updates), inline editing, speaker renaming with manual & automatic same-name merging, Markdown export, and "Discuss in new thread" integration, supporting both **bb hidden provider threads** and **OpenAI-compatible APIs / Ollama**.
- Added `bb stt` CLI (`doctor`, `list`, `show`, `recordings`, `scan`, `add`, `config`) and the `stt-center` agent skill.

### Tested setup & disk footprint

- **Platform status**: Tested end-to-end on **macOS (Apple Silicon `arm64`, MPS) only**. Linux and Windows are supported in code and checked by CI (build & unit tests), but live ML runs on Linux/Windows are not yet verified.
- **Tested stack**: `bb 0.50.1`, `Python 3.12.13` (isolated `uv` venv), `PyTorch 2.15.0`, `torchaudio 2.11.1`, `transformers 4.57.6`, `ai-sage/GigaAM-v4 (rnnt)`, `sherpa-onnx 2.0.3` (`onnxruntime 1.32.0`) with `sherpa-onnx-pyannote-segmentation-3-0` + `nemo_en_titanet_large.onnx`, bundled `imageio-ffmpeg 0.8.2`, and BB hidden-thread summarization.
- **Disk usage (macOS Apple Silicon)**: **~1.6 GB** total (`~1.0 GB` isolated Python venv + `~469 MB` GigaAM-v4 `rnnt` + `~119 MB` diarization models), excluding user recordings.
