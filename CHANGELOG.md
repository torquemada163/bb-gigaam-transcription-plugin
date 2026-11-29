# Changelog

## Unreleased

## 0.1.0 — 2026-11-29

### Initial release

- Added the **STT Center** navigation panel in bb's left sidebar rail with live active-job badge and bilingual **English / Russian (`EN` / `RU`)** UI.
- Added SQLite-backed **Recordings Storage Manager** and **Transcriptions Manager** with automatic folder watching/indexing for files saved externally (e.g. OBS), manual folder scan, local Mac/Linux/Windows file picker, chunked browser uploads, Range-capable HTTP audio streaming, and built-in audio player with timestamp seek.
- Added a bilingual **Settings → Plugins → STT Center** panel (`settingsSection`) with native OS folder picker, progressive disclosure, real BB provider selector, and server-side `0600` secret storage.
- Added cross-platform Python ML worker (`python/stt_worker.py`) supporting `ai-sage/GigaAM-v4` (`rnnt` with dual-head `e2e` punctuation and `ctc`), `sherpa-onnx` ungated speaker diarization, optional `pyannote.audio`, Apple Silicon MPS / CUDA / CPU / ONNX auto-selection, `imageio-ffmpeg` fallback, and multi-path model downloads (`local cache → hf CLI → huggingface_hub → direct HTTP / GitHub`).
- Added structured meeting summarization with dedicated **Agreements & Promises** extraction (`agreement`, `promise`, `action_item`), inline editing, speaker renaming, Markdown export, and "Discuss in new thread" integration, supporting both **bb hidden provider threads** and **OpenAI-compatible APIs / Ollama**.
- Added `bb stt` CLI (`doctor`, `list`, `show`, `recordings`, `scan`, `add`, `config`) and the `stt-center` agent skill.
