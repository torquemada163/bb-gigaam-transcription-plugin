# STT Center

Local speech-to-text, speaker diarization, and meeting analysis center for [bb](https://getbb.app).

- Adds an **STT Center** destination to bb's left navigation rail with bilingual **English / Russian** UI.
- Manages a local library of audio and video recordings on disk (`wav`, `mp3`, `m4a`, `aac`, `ogg`, `opus`, `flac`, `mp4`, `mov`, `mkv`, `webm`) with automatic folder indexing for externally recorded files, built-in audio playback, and timestamp seeking.
- Runs [`ai-sage/GigaAM-v4`](https://huggingface.co/ai-sage/GigaAM-v4) paired with `sherpa-onnx` (ungated default) or optional `pyannote.audio` speaker diarization on Apple Silicon (MPS), NVIDIA GPU (CUDA), CPU, or ONNX.
- Generates meeting summaries with a dedicated **Agreements & Promises** tracker using either a hidden bb provider thread or an OpenAI-compatible API / local Ollama.
- Exposes `bb stt` CLI commands and an agent skill so coding agents can inspect meeting outcomes directly.
