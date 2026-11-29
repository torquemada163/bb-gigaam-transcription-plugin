import { useCallback, useEffect, useState } from "react";
import { useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type {
  DeviceMode,
  DiarizationEngine,
  DoctorReport,
  DownloadMethod,
  GigaamRevision,
  SttSettingsSnapshot,
  sttRpcContract,
  SummaryLanguage,
  SummaryProviderMode,
  UiLanguage,
} from "@/server";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  resolveLocale,
  translate,
  type ResolvedLocale,
  type TranslationKey,
} from "@/src/i18n";
import { STT_REALTIME_CHANNEL } from "@/src/types";
import type { SttSettingsPatch } from "@/src/settings";

export interface SettingsProviderOption {
  id: string;
  displayName: string;
  available?: boolean;
}

const SELECT_CLASSES =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground shadow-xs transition-colors focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50";

export function SttSettingsPanel({
  providers,
}: {
  providers: SettingsProviderOption[];
}) {
  const rpc = useRpc<typeof sttRpcContract>();
  const navigate = useBbNavigate();

  const [settings, setSettings] = useState<SttSettingsSnapshot | null>(null);
  const [doctor, setDoctor] = useState<DoctorReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [pickingFolder, setPickingFolder] = useState(false);

  // Manual path edit disclosure
  const [manualPathOpen, setManualPathOpen] = useState(false);
  const [manualPathDraft, setManualPathDraft] = useState("");

  // Advanced downloads disclosure
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // Draft text / secret fields
  const [hfEndpointDraft, setHfEndpointDraft] = useState("");
  const [hfTokenDraft, setHfTokenDraft] = useState("");
  const [bbModelDraft, setBbModelDraft] = useState("");
  const [apiBaseUrlDraft, setApiBaseUrlDraft] = useState("");
  const [apiModelDraft, setApiModelDraft] = useState("");
  const [apiKeyDraft, setApiKeyDraft] = useState("");

  const locale: ResolvedLocale = resolveLocale(settings?.uiLanguage);
  const t = useCallback(
    (key: TranslationKey, params?: Record<string, string | number>) =>
      translate(locale, key, params),
    [locale],
  );

  const syncDrafts = useCallback((snap: SttSettingsSnapshot) => {
    setManualPathDraft(snap.storageDir);
    setHfEndpointDraft(snap.hfEndpoint);
    setBbModelDraft(snap.summaryBbModel);
    setApiBaseUrlDraft(snap.summaryApiBaseUrl);
    setApiModelDraft(snap.summaryApiModel);
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const snap = await rpc.call("getSettings");
      setSettings(snap);
      syncDrafts(snap);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
    rpc
      .call("runDoctor")
      .then((rep) => setDoctor(rep))
      .catch(() => undefined);
  }, [rpc, syncDrafts]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useRealtime(STT_REALTIME_CHANNEL, () => {
    rpc
      .call("getSettings")
      .then((snap) => {
        setSettings(snap);
        syncDrafts(snap);
      })
      .catch(() => undefined);
  });

  async function savePatch(
    key: string,
    patch: SttSettingsPatch,
    silent = false,
  ) {
    setSavingKey(key);
    try {
      const updated = await rpc.call("updateSettings", patch);
      setSettings(updated);
      syncDrafts(updated);
      if (!silent) {
        toast.success(t("settingsSaved"));
      }
      return updated;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setSavingKey(null);
    }
  }

  async function handleChooseFolder() {
    setPickingFolder(true);
    try {
      const res = await rpc.call("pickStorageDirectory", {
        prompt: t("settingsChooseFolderPrompt"),
      });
      if (!res.supported) {
        setManualPathOpen(true);
        toast.info(t("settingsNoFolderPicker"));
        return;
      }
      if (res.cancelled || !res.path) return;
      await savePatch("storageDir", { storageDir: res.path });
      setManualPathOpen(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setPickingFolder(false);
    }
  }

  async function handleOpenFolder() {
    try {
      await rpc.call("openStorageDirectory");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleResetStorageDir() {
    await savePatch("storageDir", { storageDir: "" });
    setManualPathOpen(false);
  }

  async function handleSaveManualPath() {
    await savePatch("storageDir", { storageDir: manualPathDraft.trim() });
    setManualPathOpen(false);
  }

  async function handleSaveHfToken() {
    const trimmed = hfTokenDraft.trim();
    if (!trimmed) return;
    const res = await savePatch("hfToken", { hfToken: trimmed });
    if (res) setHfTokenDraft("");
  }

  async function handleClearHfToken() {
    await savePatch("hfToken", { hfToken: null });
    setHfTokenDraft("");
  }

  async function handleSaveHfEndpoint() {
    const trimmed = hfEndpointDraft.trim();
    if (trimmed && !/^https?:\/\/.+/i.test(trimmed)) {
      toast.error(t("settingsInvalidUrl"));
      return;
    }
    await savePatch("hfEndpoint", { hfEndpoint: trimmed });
  }

  async function handleSaveApiBaseUrl() {
    const trimmed = apiBaseUrlDraft.trim();
    if (trimmed && !/^https?:\/\/.+/i.test(trimmed)) {
      toast.error(t("settingsInvalidUrl"));
      return;
    }
    await savePatch("summaryApiBaseUrl", { summaryApiBaseUrl: trimmed });
  }

  async function handleSaveApiKey() {
    const trimmed = apiKeyDraft.trim();
    if (!trimmed) return;
    const res = await savePatch("summaryApiKey", { summaryApiKey: trimmed });
    if (res) setApiKeyDraft("");
  }

  async function handleClearApiKey() {
    await savePatch("summaryApiKey", { summaryApiKey: null });
    setApiKeyDraft("");
  }

  if (loading || !settings) {
    return (
      <div className="rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground">
        {t("settingsLoading")}
      </div>
    );
  }

  const isMac = settings.platform === "darwin";
  const isWin = settings.platform === "win32";
  const isCustomStorage = settings.storageDir.trim().length > 0;
  const knownProviderIds = new Set(providers.map((p) => p.id));
  const storagePathPlaceholder = isWin
    ? "C:\\Users\\you\\Documents\\Meetings"
    : isMac
      ? t("settingsStoragePathPlaceholder")
      : "/home/you/Meetings";
  const openFolderLabel = isMac
    ? t("settingsOpenFolderMac")
    : isWin
      ? t("settingsOpenFolderWin")
      : t("settingsOpenFolder");

  function renderChoiceCard<T extends string>({
    value,
    current,
    title,
    description,
    badge,
    onSelect,
  }: {
    value: T;
    current: T;
    title: string;
    description: string;
    badge?: string;
    onSelect: (next: T) => void;
  }) {
    const active = value === current;
    return (
      <button
        type="button"
        onClick={() => onSelect(value)}
        className={cn(
          "flex flex-col items-start rounded-lg border p-3 text-left transition-colors",
          active
            ? "border-primary bg-primary/5 shadow-xs"
            : "border-border bg-background hover:border-foreground/25 hover:bg-muted/40",
        )}
      >
        <div className="flex w-full items-center justify-between gap-2">
          <span className="text-sm font-medium text-foreground">{title}</span>
          {badge && (
            <span className="rounded-full bg-primary/12 px-2 py-0.5 text-[10px] font-medium text-primary">
              {badge}
            </span>
          )}
        </div>
        <span className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {description}
        </span>
      </button>
    );
  }

  function renderSecretField({
    label,
    placeholder,
    hasSecret,
    draft,
    setDraft,
    saving,
    onSave,
    onClear,
  }: {
    label: string;
    placeholder: string;
    hasSecret: boolean;
    draft: string;
    setDraft: (v: string) => void;
    saving: boolean;
    onSave: () => void;
    onClear: () => void;
  }) {
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-sm font-medium text-foreground">{label}</label>
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
              hasSecret
                ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                : "border-border bg-muted/50 text-muted-foreground",
            )}
          >
            <Icon
              name={hasSecret ? "Check" : "Lock"}
              className="size-3"
            />
            {hasSecret ? t("settingsSecretStored") : t("settingsSecretNotSet")}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="password"
            autoComplete="off"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={hasSecret ? "••••••••••••••••" : placeholder}
            className="min-w-48 flex-1 font-mono text-xs"
            onKeyDown={(e) => {
              if (e.key === "Enter" && draft.trim()) {
                e.preventDefault();
                onSave();
              }
            }}
          />
          <Button
            size="sm"
            variant="secondary"
            disabled={!draft.trim() || saving}
            onClick={onSave}
          >
            {t("save")}
          </Button>
          {hasSecret && (
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              disabled={saving}
              onClick={onClear}
            >
              {t("settingsSecretClear")}
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* 1. General & Storage */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Icon name="Folder" className="size-4 text-muted-foreground" />
            {t("settingsSectionGeneral")}
          </CardTitle>
          <p className="text-xs text-muted-foreground">
            {t("settingsSectionGeneralDesc")}
          </p>
        </CardHeader>
        <CardContent className="space-y-5">
          {/* Interface Language */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium text-foreground">
                {t("settingsUiLanguage")}
              </div>
              <p className="text-xs text-muted-foreground">
                {t("settingsUiLanguageHint")}
              </p>
            </div>
            <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5">
              {(
                [
                  ["auto", t("settingsUiLanguageAuto")],
                  ["ru", "Русский"],
                  ["en", "English"],
                ] as [UiLanguage, string][]
              ).map(([lang, label]) => (
                <button
                  key={lang}
                  type="button"
                  disabled={savingKey === "uiLanguage"}
                  onClick={() =>
                    void savePatch("uiLanguage", { uiLanguage: lang }, true)
                  }
                  className={cn(
                    "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                    settings.uiLanguage === lang
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="border-t border-border" />

          {/* Recordings Storage Folder */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-foreground">
                  {t("settingsStorageDir")}
                </span>
                <span
                  className={cn(
                    "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                    isCustomStorage
                      ? "border-primary/30 bg-primary/10 text-primary"
                      : "border-border bg-muted/60 text-muted-foreground",
                  )}
                >
                  {isCustomStorage
                    ? t("settingsStorageBadgeCustom")
                    : t("settingsStorageBadgeDefault")}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setManualPathDraft(settings.storageDir || settings.resolvedStorageDir);
                  setManualPathOpen((v) => !v);
                }}
                className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              >
                {t("settingsEditPathManually")}
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/35 px-3 py-2.5">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <Icon
                  name="FolderOpen"
                  className="size-4 shrink-0 text-primary"
                />
                <span
                  title={settings.resolvedStorageDir}
                  className="truncate font-mono text-xs text-foreground"
                >
                  {settings.resolvedStorageDir}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={pickingFolder || savingKey === "storageDir"}
                  onClick={() => void handleChooseFolder()}
                >
                  <Icon name="FolderOpen" className="mr-1.5 size-3.5" />
                  {isMac
                    ? t("settingsChooseFolderMac")
                    : t("settingsChooseFolder")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void handleOpenFolder()}
                >
                  <Icon name="ExternalLink" className="mr-1.5 size-3.5" />
                  {openFolderLabel}
                </Button>
                {isCustomStorage && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={savingKey === "storageDir"}
                    onClick={() => void handleResetStorageDir()}
                  >
                    {t("settingsResetDefault")}
                  </Button>
                )}
              </div>
            </div>

            {manualPathOpen && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Input
                  value={manualPathDraft}
                  onChange={(e) => setManualPathDraft(e.target.value)}
                  placeholder={storagePathPlaceholder}
                  className="min-w-56 flex-1 font-mono text-xs"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleSaveManualPath();
                    }
                  }}
                />
                <Button
                  size="sm"
                  disabled={savingKey === "storageDir"}
                  onClick={() => void handleSaveManualPath()}
                >
                  {t("save")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setManualPathOpen(false)}
                >
                  {t("cancel")}
                </Button>
              </div>
            )}

            <p className="text-xs text-muted-foreground">
              {t("settingsStorageDirHint")}
            </p>
          </div>
        </CardContent>
      </Card>

      {/* 2. Speech Recognition & Diarization */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Icon name="Mic" className="size-4 text-muted-foreground" />
            {t("settingsSectionSpeech")}
          </CardTitle>
          <p className="text-xs text-muted-foreground">
            {t("settingsSectionSpeechDesc")}
          </p>
        </CardHeader>
        <CardContent className="space-y-5">
          {/* Compute device */}
          <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-2">
            <div>
              <label
                htmlFor="stt-device-select"
                className="text-sm font-medium text-foreground"
              >
                {t("settingsDevice")}
              </label>
              <p className="text-xs text-muted-foreground">
                {t("settingsDeviceHint")}
              </p>
            </div>
            <select
              id="stt-device-select"
              value={settings.device}
              disabled={savingKey === "device"}
              onChange={(e) =>
                void savePatch("device", {
                  device: e.target.value as DeviceMode,
                })
              }
              className={SELECT_CLASSES}
            >
              <option value="auto">{t("settingsDeviceAuto")}</option>
              {(isMac || settings.device === "mps") && (
                <option value="mps">{t("settingsDeviceMps")}</option>
              )}
              {(!isMac || settings.device === "cuda") && (
                <option value="cuda">{t("settingsDeviceCuda")}</option>
              )}
              <option value="cpu">{t("settingsDeviceCpu")}</option>
              <option value="onnx">{t("settingsDeviceOnnx")}</option>
            </select>
          </div>

          <div className="border-t border-border" />

          {/* GigaAM-v4 revision */}
          <div className="space-y-2">
            <div className="text-sm font-medium text-foreground">
              {t("settingsGigaamRevision")}
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {renderChoiceCard<GigaamRevision>({
                value: "rnnt",
                current: settings.gigaamRevision,
                title: t("settingsGigaamRnntTitle"),
                description: t("settingsGigaamRnntDesc"),
                badge: t("settingsRecommended"),
                onSelect: (next) =>
                  void savePatch("gigaamRevision", { gigaamRevision: next }),
              })}
              {renderChoiceCard<GigaamRevision>({
                value: "ctc",
                current: settings.gigaamRevision,
                title: t("settingsGigaamCtcTitle"),
                description: t("settingsGigaamCtcDesc"),
                onSelect: (next) =>
                  void savePatch("gigaamRevision", { gigaamRevision: next }),
              })}
            </div>
          </div>

          <div className="border-t border-border" />

          {/* Diarization Engine */}
          <div className="space-y-2.5">
            <div className="text-sm font-medium text-foreground">
              {t("settingsDiarization")}
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {renderChoiceCard<DiarizationEngine>({
                value: "sherpa-onnx",
                current: settings.diarizationEngine,
                title: t("settingsDiarizationSherpaTitle"),
                description: t("settingsDiarizationSherpaDesc"),
                badge: t("settingsRecommended"),
                onSelect: (next) =>
                  void savePatch("diarizationEngine", {
                    diarizationEngine: next,
                  }),
              })}
              {renderChoiceCard<DiarizationEngine>({
                value: "pyannote",
                current: settings.diarizationEngine,
                title: t("settingsDiarizationPyannoteTitle"),
                description: t("settingsDiarizationPyannoteDesc"),
                onSelect: (next) =>
                  void savePatch("diarizationEngine", {
                    diarizationEngine: next,
                  }),
              })}
              {renderChoiceCard<DiarizationEngine>({
                value: "none",
                current: settings.diarizationEngine,
                title: t("settingsDiarizationNoneTitle"),
                description: t("settingsDiarizationNoneDesc"),
                onSelect: (next) =>
                  void savePatch("diarizationEngine", {
                    diarizationEngine: next,
                  }),
              })}
            </div>

            {settings.diarizationEngine === "pyannote" && (
              <div className="space-y-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3.5">
                <p className="text-xs text-amber-700 dark:text-amber-300">
                  {t("settingsPyannoteTokenNotice")}
                </p>
                {renderSecretField({
                  label: t("settingsHfToken"),
                  placeholder: t("settingsHfTokenPlaceholder"),
                  hasSecret: settings.hasHfToken,
                  draft: hfTokenDraft,
                  setDraft: setHfTokenDraft,
                  saving: savingKey === "hfToken",
                  onSave: () => void handleSaveHfToken(),
                  onClear: () => void handleClearHfToken(),
                })}
              </div>
            )}
          </div>

          {/* Collapsible Advanced Download Settings */}
          <div className="border-t border-border pt-2">
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              className="flex w-full items-center justify-between py-1 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <span className="flex items-center gap-1.5">
                <Icon
                  name={advancedOpen ? "ChevronDown" : "ChevronRight"}
                  className="size-3.5"
                />
                {t("settingsAdvancedDownloads")}
              </span>
            </button>

            {advancedOpen && (
              <div className="mt-3 space-y-4 rounded-lg border border-border bg-muted/25 p-3.5">
                <div className="space-y-1.5">
                  <label
                    htmlFor="stt-download-method"
                    className="text-sm font-medium text-foreground"
                  >
                    {t("settingsDownloadMethod")}
                  </label>
                  <select
                    id="stt-download-method"
                    value={settings.downloadMethod}
                    disabled={savingKey === "downloadMethod"}
                    onChange={(e) =>
                      void savePatch("downloadMethod", {
                        downloadMethod: e.target.value as DownloadMethod,
                      })
                    }
                    className={SELECT_CLASSES}
                  >
                    <option value="auto">{t("settingsDownloadAuto")}</option>
                    <option value="hf-cli">{t("settingsDownloadHfCli")}</option>
                    <option value="hf-hub">{t("settingsDownloadHfHub")}</option>
                    <option value="github">{t("settingsDownloadGithub")}</option>
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="stt-hf-endpoint"
                    className="text-sm font-medium text-foreground"
                  >
                    {t("settingsHfEndpoint")}
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      id="stt-hf-endpoint"
                      value={hfEndpointDraft}
                      onChange={(e) => setHfEndpointDraft(e.target.value)}
                      placeholder={t("settingsHfEndpointPlaceholder")}
                      className="min-w-48 flex-1 text-xs"
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleSaveHfEndpoint();
                        }
                      }}
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={
                        savingKey === "hfEndpoint" ||
                        hfEndpointDraft.trim() === settings.hfEndpoint
                      }
                      onClick={() => void handleSaveHfEndpoint()}
                    >
                      {t("save")}
                    </Button>
                  </div>
                </div>

                {settings.diarizationEngine !== "pyannote" &&
                  renderSecretField({
                    label: t("settingsHfToken"),
                    placeholder: t("settingsHfTokenPlaceholder"),
                    hasSecret: settings.hasHfToken,
                    draft: hfTokenDraft,
                    setDraft: setHfTokenDraft,
                    saving: savingKey === "hfToken",
                    onSave: () => void handleSaveHfToken(),
                    onClear: () => void handleClearHfToken(),
                  })}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* 3. Summaries & Agreements (LLM) */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Icon name="Sparkles" className="size-4 text-muted-foreground" />
            {t("settingsSectionSummary")}
          </CardTitle>
          <p className="text-xs text-muted-foreground">
            {t("settingsSectionSummaryDesc")}
          </p>
        </CardHeader>
        <CardContent className="space-y-5">
          {/* Summary Mode */}
          <div className="space-y-2">
            <div className="text-sm font-medium text-foreground">
              {t("settingsSummaryMode")}
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {renderChoiceCard<SummaryProviderMode>({
                value: "bb-provider",
                current: settings.summaryProviderMode,
                title: t("settingsSummaryModeBbTitle"),
                description: t("settingsSummaryModeBbDesc"),
                badge: t("settingsRecommended"),
                onSelect: (next) =>
                  void savePatch("summaryProviderMode", {
                    summaryProviderMode: next,
                  }),
              })}
              {renderChoiceCard<SummaryProviderMode>({
                value: "openai-compatible",
                current: settings.summaryProviderMode,
                title: t("settingsSummaryModeApiTitle"),
                description: t("settingsSummaryModeApiDesc"),
                onSelect: (next) =>
                  void savePatch("summaryProviderMode", {
                    summaryProviderMode: next,
                  }),
              })}
              {renderChoiceCard<SummaryProviderMode>({
                value: "disabled",
                current: settings.summaryProviderMode,
                title: t("settingsSummaryModeDisabledTitle"),
                description: t("settingsSummaryModeDisabledDesc"),
                onSelect: (next) =>
                  void savePatch("summaryProviderMode", {
                    summaryProviderMode: next,
                  }),
              })}
            </div>
          </div>

          {/* Mode-specific fields */}
          {settings.summaryProviderMode === "bb-provider" && (
            <div className="space-y-4 rounded-lg border border-border bg-muted/25 p-3.5">
              <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="stt-bb-provider"
                    className="text-sm font-medium text-foreground"
                  >
                    {t("settingsSummaryBbProvider")}
                  </label>
                  <p className="text-xs text-muted-foreground">
                    {t("settingsSummaryBbProviderHint")}
                  </p>
                </div>
                <select
                  id="stt-bb-provider"
                  value={settings.summaryBbProvider}
                  disabled={savingKey === "summaryBbProvider"}
                  onChange={(e) =>
                    void savePatch("summaryBbProvider", {
                      summaryBbProvider: e.target.value,
                    })
                  }
                  className={SELECT_CLASSES}
                >
                  <option value="">{t("settingsSummaryBbProviderAuto")}</option>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.displayName}
                      {p.available === false ? " (unavailable)" : ""}
                    </option>
                  ))}
                  {settings.summaryBbProvider &&
                    !knownProviderIds.has(settings.summaryBbProvider) && (
                      <option value={settings.summaryBbProvider}>
                        {settings.summaryBbProvider}
                      </option>
                    )}
                </select>
              </div>

              <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-2">
                <label
                  htmlFor="stt-bb-model"
                  className="text-sm font-medium text-foreground"
                >
                  {t("settingsSummaryBbModel")}
                </label>
                <div className="flex items-center gap-2">
                  <Input
                    id="stt-bb-model"
                    value={bbModelDraft}
                    onChange={(e) => setBbModelDraft(e.target.value)}
                    placeholder={t("settingsSummaryBbModelPlaceholder")}
                    className="flex-1 text-xs"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void savePatch("summaryBbModel", {
                          summaryBbModel: bbModelDraft.trim(),
                        });
                      }
                    }}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={
                      savingKey === "summaryBbModel" ||
                      bbModelDraft.trim() === settings.summaryBbModel
                    }
                    onClick={() =>
                      void savePatch("summaryBbModel", {
                        summaryBbModel: bbModelDraft.trim(),
                      })
                    }
                  >
                    {t("save")}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {settings.summaryProviderMode === "openai-compatible" && (
            <div className="space-y-4 rounded-lg border border-border bg-muted/25 p-3.5">
              <div className="space-y-1.5">
                <label
                  htmlFor="stt-api-url"
                  className="text-sm font-medium text-foreground"
                >
                  {t("settingsSummaryApiBaseUrl")}
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    id="stt-api-url"
                    value={apiBaseUrlDraft}
                    onChange={(e) => setApiBaseUrlDraft(e.target.value)}
                    placeholder={t("settingsSummaryApiBaseUrlPlaceholder")}
                    className="min-w-48 flex-1 font-mono text-xs"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleSaveApiBaseUrl();
                      }
                    }}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={
                      savingKey === "summaryApiBaseUrl" ||
                      apiBaseUrlDraft.trim() === settings.summaryApiBaseUrl
                    }
                    onClick={() => void handleSaveApiBaseUrl()}
                  >
                    {t("save")}
                  </Button>
                </div>
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {[
                    ["Ollama", "http://127.0.0.1:11434/v1"],
                    ["LM Studio", "http://127.0.0.1:1234/v1"],
                    ["OpenAI", "https://api.openai.com/v1"],
                    ["DeepSeek", "https://api.deepseek.com/v1"],
                  ].map(([name, url]) => (
                    <button
                      key={name}
                      type="button"
                      onClick={() => {
                        setApiBaseUrlDraft(url);
                        void savePatch("summaryApiBaseUrl", {
                          summaryApiBaseUrl: url,
                        });
                      }}
                      className="rounded-md border border-border bg-background px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
                    >
                      {name}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="stt-api-model"
                  className="text-sm font-medium text-foreground"
                >
                  {t("settingsSummaryApiModel")}
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    id="stt-api-model"
                    value={apiModelDraft}
                    onChange={(e) => setApiModelDraft(e.target.value)}
                    placeholder={t("settingsSummaryApiModelPlaceholder")}
                    className="min-w-48 flex-1 font-mono text-xs"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void savePatch("summaryApiModel", {
                          summaryApiModel: apiModelDraft.trim(),
                        });
                      }
                    }}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={
                      savingKey === "summaryApiModel" ||
                      apiModelDraft.trim() === settings.summaryApiModel
                    }
                    onClick={() =>
                      void savePatch("summaryApiModel", {
                        summaryApiModel: apiModelDraft.trim(),
                      })
                    }
                  >
                    {t("save")}
                  </Button>
                </div>
              </div>

              {renderSecretField({
                label: t("settingsSummaryApiKey"),
                placeholder: t("settingsSummaryApiKeyPlaceholder"),
                hasSecret: settings.hasSummaryApiKey,
                draft: apiKeyDraft,
                setDraft: setApiKeyDraft,
                saving: savingKey === "summaryApiKey",
                onSave: () => void handleSaveApiKey(),
                onClear: () => void handleClearApiKey(),
              })}
            </div>
          )}

          {/* Summary Language */}
          {settings.summaryProviderMode !== "disabled" && (
            <>
              <div className="border-t border-border" />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-sm font-medium text-foreground">
                  {t("settingsSummaryLanguage")}
                </span>
                <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5">
                  {(
                    [
                      ["auto", t("settingsSummaryLangAuto")],
                      ["ru", "Русский"],
                      ["en", "English"],
                    ] as [SummaryLanguage, string][]
                  ).map(([lang, label]) => (
                    <button
                      key={lang}
                      type="button"
                      disabled={savingKey === "summaryLanguage"}
                      onClick={() =>
                        void savePatch("summaryLanguage", {
                          summaryLanguage: lang,
                        })
                      }
                      className={cn(
                        "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                        settings.summaryLanguage === lang
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* 4. Quick Runtime Status & Link to STT Center */}
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3.5">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-sm font-medium text-foreground">
              <Icon name="Cpu" className="size-4 text-muted-foreground" />
              {t("settingsSectionStatus")}
            </div>
            {doctor && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]",
                    doctor.venvExists
                      ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                      : "border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300",
                  )}
                >
                  Python {doctor.pythonVersion ?? t("missing")}
                </span>
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]",
                    doctor.gigaamModelReady
                      ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                      : "border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300",
                  )}
                >
                  GigaAM-v4: {doctor.gigaamModelReady ? t("ready") : t("missing")}
                </span>
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px]",
                    doctor.diarizationModelsReady
                      ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                      : "border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300",
                  )}
                >
                  {t("envDiarization")}:{" "}
                  {doctor.diarizationModelsReady ? t("ready") : t("missing")}
                </span>
              </div>
            )}
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              navigate.toPluginPanel("stt", { subPath: "environment" })
            }
          >
            <Icon name="ArrowRight" className="mr-1.5 size-3.5" />
            {t("settingsOpenSttCenter")}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
