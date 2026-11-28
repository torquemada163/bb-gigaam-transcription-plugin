import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type {
  DeviceMode,
  DiarizationEngine,
  DownloadMethod,
  GigaamRevision,
  SummaryLanguage,
  SummaryProviderMode,
  UiLanguage,
} from "./types.ts";

export interface SttSettingsValues {
  uiLanguage: UiLanguage;
  storageDir: string;
  device: DeviceMode;
  gigaamRevision: GigaamRevision;
  diarizationEngine: DiarizationEngine;
  downloadMethod: DownloadMethod;
  hfToken: string | undefined;
  hfEndpoint: string;
  summaryProviderMode: SummaryProviderMode;
  summaryBbProvider: string;
  summaryBbModel: string;
  summaryApiBaseUrl: string;
  summaryApiKey: string | undefined;
  summaryApiModel: string;
  summaryLanguage: SummaryLanguage;
}

export function defineSttSettings(bb: BbPluginApi) {
  return bb.settings.define({
    uiLanguage: {
      type: "select",
      label: "Interface language / Язык интерфейса",
      options: ["auto", "en", "ru"],
      experimental_optionLabels: {
        auto: "Auto (browser language)",
        en: "English",
        ru: "Русский",
      },
      default: "auto",
    },
    storageDir: {
      type: "string",
      label: "Recordings storage directory (blank = plugin data dir)",
      default: "",
    },
    device: {
      type: "select",
      label: "Compute device",
      options: ["auto", "mps", "cuda", "cpu", "onnx"],
      experimental_optionLabels: {
        auto: "Auto (CUDA → Apple Silicon MPS → CPU)",
        mps: "Apple Silicon (MPS)",
        cuda: "NVIDIA GPU (CUDA)",
        cpu: "CPU (PyTorch)",
        onnx: "CPU / Portable (ONNX Runtime)",
      },
      default: "auto",
    },
    gigaamRevision: {
      type: "select",
      label: "GigaAM-v4 revision",
      options: ["rnnt", "ctc"],
      experimental_optionLabels: {
        rnnt: "RNN-T (highest accuracy + punctuation, recommended)",
        ctc: "CTC (faster)",
      },
      default: "rnnt",
    },
    diarizationEngine: {
      type: "select",
      label: "Speaker diarization engine",
      options: ["sherpa-onnx", "pyannote", "none"],
      experimental_optionLabels: {
        "sherpa-onnx": "sherpa-onnx (ungated, works out of the box)",
        pyannote: "pyannote.audio (requires HF token & license acceptance)",
        none: "Disabled (single speaker / VAD only)",
      },
      default: "sherpa-onnx",
    },
    downloadMethod: {
      type: "select",
      label: "Model download method",
      options: ["auto", "hf-cli", "hf-hub", "github"],
      experimental_optionLabels: {
        auto: "Auto (Local cache → hf CLI → huggingface_hub → GitHub)",
        "hf-cli": "Hugging Face CLI (hf download)",
        "hf-hub": "Python huggingface_hub",
        github: "GitHub / direct URLs",
      },
      default: "auto",
    },
    hfToken: {
      type: "string",
      label: "Hugging Face token (optional; needed for pyannote)",
      secret: true,
    },
    hfEndpoint: {
      type: "string",
      label: "Custom Hugging Face endpoint / mirror (optional)",
      default: "",
    },
    summaryProviderMode: {
      type: "select",
      label: "Summary & agreements LLM backend",
      options: ["bb-provider", "openai-compatible", "disabled"],
      experimental_optionLabels: {
        "bb-provider": "BB agent provider (hidden thread, no extra API key)",
        "openai-compatible": "OpenAI-compatible API / Ollama / LM Studio",
        disabled: "Disabled (transcript only)",
      },
      default: "bb-provider",
    },
    summaryBbProvider: {
      type: "string",
      label: "BB provider ID for summaries (blank = default available)",
      default: "",
    },
    summaryBbModel: {
      type: "string",
      label: "BB model ID for summaries (optional)",
      default: "",
    },
    summaryApiBaseUrl: {
      type: "string",
      label: "OpenAI-compatible API Base URL (e.g. http://127.0.0.1:11434/v1)",
      experimental_schema: z
        .string()
        .refine(
          (val) => val === "" || /^https?:\/\/.+/i.test(val.trim()),
          "Must be empty or a valid http(s) URL",
        ),
      default: "",
    },
    summaryApiKey: {
      type: "string",
      label: "OpenAI-compatible API Key (optional for local Ollama)",
      secret: true,
    },
    summaryApiModel: {
      type: "string",
      label: "OpenAI-compatible Model ID (e.g. gpt-4o-mini, deepseek-chat)",
      default: "",
    },
    summaryLanguage: {
      type: "select",
      label: "Summary output language",
      options: ["auto", "ru", "en"],
      experimental_optionLabels: {
        auto: "Auto (match recording language)",
        ru: "Русский",
        en: "English",
      },
      default: "auto",
    },
  });
}
