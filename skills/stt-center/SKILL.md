---
name: stt-center
description: "Manage local meeting recordings, GigaAM-v4 speaker-diarized transcriptions, summaries, and extracted agreements/promises via STT Center (`bb stt`)."
---

# STT Center (`bb stt`)

STT Center provides a local speech-to-text, speaker diarization, and meeting analysis workspace inside BB.

## CLI Commands

- `bb stt doctor [--json]` — Inspect Python venv, GPU/MPS/CPU accelerators, `ffmpeg`/`imageio-ffmpeg`, `hf` CLI, `ai-sage/GigaAM-v4`, and diarization models.
- `bb stt list [--query <text>] [--limit <1-200>] [--json]` — List transcriptions with status, segment counts, and agreement counts.
- `bb stt show <transcription-id> [--locale en|ru] [--json]` — Print a transcription's Markdown summary, agreements/promises, and speaker-attributed transcript.
- `bb stt recordings [--json]` — Sync and list audio/video files stored in the STT Center media library.
- `bb stt scan [--json]` — Scan the configured storage folder and index audio/video files placed there externally (e.g. by OBS).
- `bb stt add <path> [--title <title>] [--date YYYY-MM-DD] [--speakers <1-30>] [--transcribe] [--json]` — Copy a local audio/video file into managed storage and optionally queue transcription + summary.
- `bb stt config [--set <key=value>] [--json]` — Inspect or update STT Center settings (secret values are never printed).

## Configuration

Settings live in BB under **Settings → Plugins → STT Center** (interactive bilingual UI with native OS folder picker) or via `bb stt config --set <key=value>`:

- `uiLanguage`: `auto` | `en` | `ru`
- `storageDir`: custom directory for stored recordings (blank = `<bbDataDir>/plugins/stt-center/recordings`)
- `device`: `auto` | `mps` | `cuda` | `cpu` | `onnx`
- `gigaamRevision`: `rnnt` (default, dual-head punctuated output) | `ctc`
- `diarizationEngine`: `sherpa-onnx` (ungated default) | `pyannote` (requires `hfToken`) | `none`
- `downloadMethod`: `auto` | `hf-cli` | `hf-hub` | `github`
- `summaryProviderMode`: `bb-provider` | `openai-compatible` | `disabled`
- `summaryLanguage`: `auto` | `ru` | `en`

## Constraints

- Secret settings (`hfToken`, `summaryApiKey`) are stored server-side and never printed.
- Python dependencies live in an isolated virtual environment under `<bbDataDir>/plugins/stt-center/venv`.
