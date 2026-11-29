import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  deviceModeSchema,
  diarizationEngineSchema,
  downloadMethodSchema,
  gigaamRevisionSchema,
  summaryLanguageSchema,
  summaryProviderModeSchema,
  uiLanguageSchema,
  type DeviceMode,
  type DiarizationEngine,
  type DownloadMethod,
  type GigaamRevision,
  type SummaryLanguage,
  type SummaryProviderMode,
  type UiLanguage,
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

export interface SttPublicSettings {
  uiLanguage: UiLanguage;
  storageDir: string;
  device: DeviceMode;
  gigaamRevision: GigaamRevision;
  diarizationEngine: DiarizationEngine;
  downloadMethod: DownloadMethod;
  hfEndpoint: string;
  summaryProviderMode: SummaryProviderMode;
  summaryBbProvider: string;
  summaryBbModel: string;
  summaryApiBaseUrl: string;
  summaryApiModel: string;
  summaryLanguage: SummaryLanguage;
}

export const DEFAULT_STT_PUBLIC_SETTINGS: SttPublicSettings = {
  uiLanguage: "auto",
  storageDir: "",
  device: "auto",
  gigaamRevision: "rnnt",
  diarizationEngine: "sherpa-onnx",
  downloadMethod: "auto",
  hfEndpoint: "",
  summaryProviderMode: "bb-provider",
  summaryBbProvider: "",
  summaryBbModel: "",
  summaryApiBaseUrl: "",
  summaryApiModel: "",
  summaryLanguage: "auto",
};

const optionalHttpUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine(
    (val) => val === "" || /^https?:\/\/.+/i.test(val),
    "Must be empty or a valid http(s) URL",
  );

export const sttPublicSettingsSchema = z.object({
  uiLanguage: uiLanguageSchema.default("auto"),
  storageDir: z.string().trim().max(1000).default(""),
  device: deviceModeSchema.default("auto"),
  gigaamRevision: gigaamRevisionSchema.default("rnnt"),
  diarizationEngine: diarizationEngineSchema.default("sherpa-onnx"),
  downloadMethod: downloadMethodSchema.default("auto"),
  hfEndpoint: optionalHttpUrlSchema.default(""),
  summaryProviderMode: summaryProviderModeSchema.default("bb-provider"),
  summaryBbProvider: z.string().trim().max(120).default(""),
  summaryBbModel: z.string().trim().max(200).default(""),
  summaryApiBaseUrl: optionalHttpUrlSchema.default(""),
  summaryApiModel: z.string().trim().max(200).default(""),
  summaryLanguage: summaryLanguageSchema.default("auto"),
});

export const sttSettingsPatchSchema = z
  .object({
    uiLanguage: uiLanguageSchema.optional(),
    storageDir: z.string().trim().max(1000).optional(),
    device: deviceModeSchema.optional(),
    gigaamRevision: gigaamRevisionSchema.optional(),
    diarizationEngine: diarizationEngineSchema.optional(),
    downloadMethod: downloadMethodSchema.optional(),
    hfEndpoint: optionalHttpUrlSchema.optional(),
    summaryProviderMode: summaryProviderModeSchema.optional(),
    summaryBbProvider: z.string().trim().max(120).optional(),
    summaryBbModel: z.string().trim().max(200).optional(),
    summaryApiBaseUrl: optionalHttpUrlSchema.optional(),
    summaryApiModel: z.string().trim().max(200).optional(),
    summaryLanguage: summaryLanguageSchema.optional(),
    /** Pass a non-empty string to save, or null / empty string to clear. */
    hfToken: z.string().max(1000).nullable().optional(),
    /** Pass a non-empty string to save, or null / empty string to clear. */
    summaryApiKey: z.string().max(1000).nullable().optional(),
  })
  .strict();

export type SttSettingsPatch = z.infer<typeof sttSettingsPatchSchema>;

interface StoredSecrets {
  hfToken?: string;
  summaryApiKey?: string;
}

export interface KvLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

const SETTINGS_KV_KEY = "stt_settings_v1";

/**
 * Manages STT Center configuration.
 * - Non-secret settings live in `bb.storage.kv`.
 * - Secrets (`hfToken`, `summaryApiKey`) live exclusively on disk in a 0600 file
 *   under `<pluginDataDir>/secrets/stt-secrets.json` and are never returned to the frontend.
 */
export class SttSettingsStore {
  private readonly kv: KvLike;
  private readonly secretsDir: string;
  private readonly secretsFile: string;

  constructor(kv: KvLike, pluginDataDir: string) {
    this.kv = kv;
    this.secretsDir = path.join(pluginDataDir, "secrets");
    this.secretsFile = path.join(this.secretsDir, "stt-secrets.json");
  }

  private readSecrets(): StoredSecrets {
    const secrets: StoredSecrets = {};
    if (existsSync(this.secretsFile)) {
      try {
        const parsed = JSON.parse(readFileSync(this.secretsFile, "utf8")) as Record<
          string,
          unknown
        >;
        if (typeof parsed.hfToken === "string" && parsed.hfToken.trim()) {
          secrets.hfToken = parsed.hfToken.trim();
        }
        if (
          typeof parsed.summaryApiKey === "string" &&
          parsed.summaryApiKey.trim()
        ) {
          secrets.summaryApiKey = parsed.summaryApiKey.trim();
        }
        return secrets;
      } catch {
        // Fall through to legacy secret lookup
      }
    }

    // Legacy fallback if older bb.settings secret files exist in <pluginDataDir>/secrets/
    for (const key of ["hfToken", "summaryApiKey"] as const) {
      const legacyPath = path.join(this.secretsDir, key);
      if (existsSync(legacyPath)) {
        try {
          const val = readFileSync(legacyPath, "utf8").trim();
          if (val) secrets[key] = val;
        } catch {
          // Ignore unreadable legacy file
        }
      }
    }
    return secrets;
  }

  private writeSecrets(next: StoredSecrets): void {
    mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 });
    const clean: StoredSecrets = {};
    if (next.hfToken?.trim()) clean.hfToken = next.hfToken.trim();
    if (next.summaryApiKey?.trim()) {
      clean.summaryApiKey = next.summaryApiKey.trim();
    }
    writeFileSync(this.secretsFile, JSON.stringify(clean, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      chmodSync(this.secretsFile, 0o600);
    } catch {
      // Best-effort on Windows
    }
  }

  async getPublic(): Promise<SttPublicSettings> {
    const raw = await this.kv.get<unknown>(SETTINGS_KV_KEY);
    if (!raw || typeof raw !== "object") {
      return { ...DEFAULT_STT_PUBLIC_SETTINGS };
    }
    const parsed = sttPublicSettingsSchema.safeParse(raw);
    if (parsed.success) {
      return parsed.data;
    }
    // Field-by-field recovery so one bad key never wipes valid settings
    const obj = raw as Record<string, unknown>;
    return {
      uiLanguage: uiLanguageSchema.safeParse(obj.uiLanguage).success
        ? (obj.uiLanguage as UiLanguage)
        : DEFAULT_STT_PUBLIC_SETTINGS.uiLanguage,
      storageDir:
        typeof obj.storageDir === "string"
          ? obj.storageDir.trim()
          : DEFAULT_STT_PUBLIC_SETTINGS.storageDir,
      device: deviceModeSchema.safeParse(obj.device).success
        ? (obj.device as DeviceMode)
        : DEFAULT_STT_PUBLIC_SETTINGS.device,
      gigaamRevision: gigaamRevisionSchema.safeParse(obj.gigaamRevision).success
        ? (obj.gigaamRevision as GigaamRevision)
        : DEFAULT_STT_PUBLIC_SETTINGS.gigaamRevision,
      diarizationEngine: diarizationEngineSchema.safeParse(obj.diarizationEngine)
        .success
        ? (obj.diarizationEngine as DiarizationEngine)
        : DEFAULT_STT_PUBLIC_SETTINGS.diarizationEngine,
      downloadMethod: downloadMethodSchema.safeParse(obj.downloadMethod).success
        ? (obj.downloadMethod as DownloadMethod)
        : DEFAULT_STT_PUBLIC_SETTINGS.downloadMethod,
      hfEndpoint: optionalHttpUrlSchema.safeParse(obj.hfEndpoint).success
        ? String(obj.hfEndpoint ?? "").trim()
        : DEFAULT_STT_PUBLIC_SETTINGS.hfEndpoint,
      summaryProviderMode: summaryProviderModeSchema.safeParse(
        obj.summaryProviderMode,
      ).success
        ? (obj.summaryProviderMode as SummaryProviderMode)
        : DEFAULT_STT_PUBLIC_SETTINGS.summaryProviderMode,
      summaryBbProvider:
        typeof obj.summaryBbProvider === "string"
          ? obj.summaryBbProvider.trim()
          : DEFAULT_STT_PUBLIC_SETTINGS.summaryBbProvider,
      summaryBbModel:
        typeof obj.summaryBbModel === "string"
          ? obj.summaryBbModel.trim()
          : DEFAULT_STT_PUBLIC_SETTINGS.summaryBbModel,
      summaryApiBaseUrl: optionalHttpUrlSchema.safeParse(obj.summaryApiBaseUrl)
        .success
        ? String(obj.summaryApiBaseUrl ?? "").trim()
        : DEFAULT_STT_PUBLIC_SETTINGS.summaryApiBaseUrl,
      summaryApiModel:
        typeof obj.summaryApiModel === "string"
          ? obj.summaryApiModel.trim()
          : DEFAULT_STT_PUBLIC_SETTINGS.summaryApiModel,
      summaryLanguage: summaryLanguageSchema.safeParse(obj.summaryLanguage)
        .success
        ? (obj.summaryLanguage as SummaryLanguage)
        : DEFAULT_STT_PUBLIC_SETTINGS.summaryLanguage,
    };
  }

  async get(): Promise<SttSettingsValues> {
    const pub = await this.getPublic();
    const secrets = this.readSecrets();
    return {
      ...pub,
      hfToken: secrets.hfToken,
      summaryApiKey: secrets.summaryApiKey,
    };
  }

  async getSecretStatus(): Promise<{
    hasHfToken: boolean;
    hasSummaryApiKey: boolean;
  }> {
    const secrets = this.readSecrets();
    return {
      hasHfToken: Boolean(secrets.hfToken),
      hasSummaryApiKey: Boolean(secrets.summaryApiKey),
    };
  }

  async update(patchInput: SttSettingsPatch): Promise<SttSettingsValues> {
    const patch = sttSettingsPatchSchema.parse(patchInput);
    const current = await this.getPublic();

    const { hfToken, summaryApiKey, ...publicPatch } = patch;
    const mergedPublic = sttPublicSettingsSchema.parse({
      ...current,
      ...Object.fromEntries(
        Object.entries(publicPatch).filter(([, v]) => v !== undefined),
      ),
    });

    await this.kv.set(SETTINGS_KV_KEY, mergedPublic);

    if (hfToken !== undefined || summaryApiKey !== undefined) {
      const secrets = this.readSecrets();
      if (hfToken !== undefined) {
        if (hfToken === null || !hfToken.trim()) {
          delete secrets.hfToken;
        } else {
          secrets.hfToken = hfToken.trim();
        }
      }
      if (summaryApiKey !== undefined) {
        if (summaryApiKey === null || !summaryApiKey.trim()) {
          delete secrets.summaryApiKey;
        } else {
          secrets.summaryApiKey = summaryApiKey.trim();
        }
      }
      this.writeSecrets(secrets);
    }

    const freshSecrets = this.readSecrets();
    return {
      ...mergedPublic,
      hfToken: freshSecrets.hfToken,
      summaryApiKey: freshSecrets.summaryApiKey,
    };
  }
}

export function createSttSettingsStore(
  bb: BbPluginApi,
  pluginDataDir: string,
): SttSettingsStore {
  return new SttSettingsStore(bb.storage.kv, pluginDataDir);
}
