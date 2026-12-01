# Changelog

## Unreleased

## 0.2.0 — 2026-12-01

### Diarization & transcription improvements

- Added three-pass clean-speech speaker cluster refinement (`refine_sherpa_speakers` / `merge_speaker_clusters_from_centroids`) in `python/stt_worker.py` for auto-detected `sherpa-onnx` runs: recomputes weighted `NeMo TitaNet Large` centroids strictly from non-overlapping intervals, merges split duplicate clusters (`cos >= 0.72`), absorbs short fragment clusters (`< 15 s`), and reassigns stray micro-fragments (`< 2.5 s`). Dramatically improves speaker counts on meetings with frequent interruptions/cross-talk (e.g. `22 → 13` on a 26.5-minute 13-person standup, while preserving `10 → 10` on clean meetings).
- Upgraded the **Re-transcribe** button in the transcription detail view to open an inline options bar allowing you to set or clear the expected speaker count (`1–30` or Auto) and toggle summary generation before restarting.
- Rounded non-zero speaker durations under 1 second up to `00:01` so active speakers never display `00:00`.

### Summary reliability

- Increased meeting summary timeout from 3 minutes to **10 minutes (`600 s`)** for both BB hidden provider threads and OpenAI-compatible HTTP requests, preventing premature timeouts on long meetings or reasoning models.
- Added an explicit single-turn JSON extraction directive to the summary prompt so hidden BB agent threads skip workspace tool calls and repository workflows (`AGENTS.md` / `MEMORY.md`) and keep internal reasoning concise.
- Surface errors and live progress bars consistently when running **Regenerate summary**, and include an actionable timeout hint suggesting a faster BB provider/model in **Settings → Plugins → STT Center**.

### Recordings & audio-file visibility

- Added clear usage badges (**Transcribed** / **Used in N transcripts** / **Not transcribed**) and clickable linked-transcription chips to each item in **Recordings** so you can immediately see which files have already been transcribed and jump straight to their transcripts.
- Added explicit audio-file status badges (**Audio file** / **No audio file** / **Audio missing on disk**) to both the **Transcriptions** list and the transcription detail header, verified against real files on disk.
- Added filename, size, and a **Delete audio file** action inside the transcription audio player card so you can free disk space after transcription while preserving transcript text, duration, summary, and agreements.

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
