# Configuration

Configure **STT Center** in **Settings → Plugins → STT Center** (bilingual UI with native OS folder picker) or via CLI:

```sh
bb stt config
bb stt config --set <key>=<value>
```

## Settings reference

| Key | Default | Description |
| --- | --- | --- |
| `uiLanguage` | `auto` | Interface language: `auto` (browser locale), `en`, or `ru`. |
| `storageDir` | `""` | Absolute directory where recordings are stored and automatically indexed (files placed there externally, e.g. by OBS, appear automatically). Blank defaults to `<bbDataDir>/plugins/stt-center/recordings`. |
| `device` | `auto` | Compute device: `auto` (`cuda` → `mps` → `cpu`), `mps`, `cuda`, `cpu`, or `onnx`. |
| `gigaamRevision` | `rnnt` | `ai-sage/GigaAM-v4` revision: `rnnt` (dual-head `e2e` with punctuation, recommended) or `ctc` (faster). |
| `diarizationEngine` | `sherpa-onnx` | `sherpa-onnx` (ungated, default), `pyannote` (requires `hfToken` and accepted HF terms), or `none`. |
| `downloadMethod` | `auto` | Model download strategy: `auto` (local cache → `hf` CLI → `huggingface_hub` → direct HTTP / GitHub), `hf-cli`, `hf-hub`, or `github`. |
| `hfToken` | *(secret)* | Optional Hugging Face access token (only required for gated `pyannote` models or private mirrors). Stored encrypted/0600 on the server. |
| `hfEndpoint` | `""` | Optional custom Hugging Face mirror URL. |
| `summaryProviderMode` | `bb-provider` | `bb-provider` (hidden bb thread using your existing providers), `openai-compatible` (OpenAI / DeepSeek / OpenRouter / Ollama), or `disabled`. |
| `summaryBbProvider` | `""` | Optional bb provider ID to use in `bb-provider` mode (blank = default available). |
| `summaryBbModel` | `""` | Optional model ID for `bb-provider` mode. |
| `summaryApiBaseUrl` | `""` | Base URL for `openai-compatible` mode (e.g. `http://127.0.0.1:11434/v1` for Ollama). |
| `summaryApiKey` | *(secret)* | Optional API key for `openai-compatible` mode. |
| `summaryApiModel` | `""` | Model ID for `openai-compatible` mode (e.g. `gpt-4o-mini`, `deepseek-chat`, `qwen2.5:14b`). |
| `summaryLanguage` | `auto` | Output language for summaries & commitments (`auto`, `ru`, `en`). |

## Hardware notes

- **Apple Silicon (M1–M4)**: Uses PyTorch Metal (`mps`) automatically with `PYTORCH_ENABLE_MPS_FALLBACK=1`. If any model operation is unsupported on Metal, the worker transparently falls back to CPU without losing progress.
- **NVIDIA GPU (Linux / Windows)**: Uses CUDA with FP16 encoder when available.
- **CPU-only / Portable**: Works everywhere via PyTorch CPU or ONNX Runtime.
- **Audio/Video decoding**: Uses system `ffmpeg` when on `PATH`, or falls back automatically to `imageio-ffmpeg` inside the plugin's isolated virtual environment.
