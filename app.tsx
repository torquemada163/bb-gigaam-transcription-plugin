import { useCallback, useEffect, useMemo, useState } from "react";
import {
  definePluginApp,
  experimental_usePluginId,
  experimental_useProviders,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type {
  Recording,
  SttJob,
  sttRpcContract,
  TranscriptionDetail,
  TranscriptionListItem,
  TranscriptionStatus,
} from "./server";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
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
import { EnvironmentPanel } from "@/components/stt/environment-panel";
import {
  formatBytes,
  formatTime,
  statusBadgeClasses,
} from "@/components/stt/formatters";
import {
  AddRecordingDialog,
  NewTranscriptionDialog,
} from "@/components/stt/modals";
import { SttSettingsPanel } from "@/components/stt/settings-panel";
import { TranscriptionDetailView } from "@/components/stt/transcription-detail";

type ActiveTab = "transcriptions" | "recordings" | "environment";

function parseSubPath(subPath: string): {
  tab: ActiveTab;
  transcriptionId: string | null;
} {
  const parts = subPath
    .split("/")
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
  if (parts[0] === "recordings") {
    return { tab: "recordings", transcriptionId: null };
  }
  if (parts[0] === "environment") {
    return { tab: "environment", transcriptionId: null };
  }
  if (parts[0] === "transcriptions" && parts[1]) {
    return { tab: "transcriptions", transcriptionId: parts[1] };
  }
  return { tab: "transcriptions", transcriptionId: null };
}

function useSttBadge() {
  const rpc = useRpc<typeof sttRpcContract>();
  const [activeCount, setActiveCount] = useState(0);
  const [uiLanguage, setUiLanguage] = useState<string | undefined>(undefined);

  const refresh = useCallback(() => {
    rpc
      .call("getOverview")
      .then((res) => {
        setActiveCount(res.activeJobCount);
        setUiLanguage(res.uiLanguage);
      })
      .catch(() => undefined);
  }, [rpc]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useRealtime(STT_REALTIME_CHANNEL, refresh);

  if (activeCount <= 0) return null;
  const locale = resolveLocale(uiLanguage);
  return {
    count: activeCount,
    label: translate(locale, "badgeRunning", { count: activeCount }),
  };
}

function SttHeaderActions() {
  const rpc = useRpc<typeof sttRpcContract>();
  const [uiLanguage, setUiLanguage] = useState<string | undefined>(undefined);
  const [overrideLocale, setOverrideLocale] = useState<ResolvedLocale | null>(
    null,
  );

  const refresh = useCallback(() => {
    rpc
      .call("getOverview")
      .then((res) => {
        setUiLanguage(res.uiLanguage);
        setOverrideLocale(null);
      })
      .catch(() => undefined);
  }, [rpc]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useRealtime(STT_REALTIME_CHANNEL, refresh);

  const locale: ResolvedLocale = overrideLocale ?? resolveLocale(uiLanguage);

  async function toggleLocale() {
    const next: ResolvedLocale = locale === "ru" ? "en" : "ru";
    setOverrideLocale(next);
    try {
      await rpc.call("setUiLanguage", { language: next });
    } catch {
      setOverrideLocale(null);
    }
  }

  return (
    <Button
      size="sm"
      variant="outline"
      className="h-7 px-2.5 text-xs font-medium"
      aria-label={translate(locale, "languageToggleTooltip")}
      onClick={() => void toggleLocale()}
    >
      <Icon name="Globe" className="mr-1.5 size-3.5" />
      {translate(locale, "languageToggle")}
    </Button>
  );
}

function SttSettingsSection() {
  const { providers } = experimental_useProviders();
  const options = useMemo(
    () =>
      providers.map((p) => ({
        id: p.id,
        displayName: p.displayName || p.id,
        available: p.available,
      })),
    [providers],
  );
  return <SttSettingsPanel providers={options} />;
}

function SttCenterPage({ subPath }: { subPath: string }) {
  const rpc = useRpc<typeof sttRpcContract>();
  const navigate = useBbNavigate();
  const pluginId = experimental_usePluginId();

  const [uiLangPref, setUiLangPref] = useState<string | undefined>(undefined);
  const [storageDir, setStorageDir] = useState<string>("");
  const [scanningStorage, setScanningStorage] = useState(false);

  const locale = resolveLocale(uiLangPref);
  const t = useCallback(
    (key: TranslationKey, params?: Record<string, string | number>) =>
      translate(locale, key, params),
    [locale],
  );

  const route = useMemo(() => parseSubPath(subPath), [subPath]);

  const [transcriptions, setTranscriptions] = useState<TranscriptionListItem[]>(
    [],
  );
  const [recordings, setRecordings] = useState<Recording[]>([]);
  const [jobs, setJobs] = useState<SttJob[]>([]);
  const [activeDetail, setActiveDetail] = useState<TranscriptionDetail | null>(
    null,
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<TranscriptionStatus | "all">(
    "all",
  );
  const [refreshTick, setRefreshTick] = useState(0);

  // Dialogs
  const [addRecOpen, setAddRecOpen] = useState(false);
  const [newTrOpen, setNewTrOpen] = useState(false);
  const [preselectRecId, setPreselectRecId] = useState<string | null>(null);

  // Inline audio preview on Recordings tab
  const [playingRecordingId, setPlayingRecordingId] = useState<string | null>(
    null,
  );

  const fetchAll = useCallback(async () => {
    try {
      const trimmedQuery = searchQuery.trim();
      const [overview, trRes, recRes, jobsRes] = await Promise.all([
        rpc.call("getOverview"),
        rpc.call("listTranscriptions", {
          ...(trimmedQuery ? { query: trimmedQuery } : {}),
          status: statusFilter,
        }),
        rpc.call("listRecordings", {
          ...(trimmedQuery ? { query: trimmedQuery } : {}),
        }),
        rpc.call("listJobs", { limit: 30 }),
      ]);
      setUiLangPref(overview.uiLanguage);
      setStorageDir(overview.storageDir);
      setTranscriptions(trRes.transcriptions);
      setRecordings(recRes.recordings);
      setJobs(jobsRes.jobs);

      if (route.transcriptionId) {
        try {
          const det = await rpc.call("getTranscription", {
            id: route.transcriptionId,
          });
          setActiveDetail(det);
        } catch {
          setActiveDetail(null);
        }
      } else {
        setActiveDetail(null);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [rpc, searchQuery, statusFilter, route.transcriptionId]);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll, refreshTick]);

  useRealtime(STT_REALTIME_CHANNEL, () => {
    setRefreshTick((n) => n + 1);
  });

  function goToTab(tab: ActiveTab) {
    navigate.toPluginPanel("stt", {
      subPath: tab === "transcriptions" ? "" : tab,
    });
  }

  function openTranscription(id: string) {
    navigate.toPluginPanel("stt", {
      subPath: `transcriptions/${id}`,
    });
  }

  async function handleScanStorage() {
    setScanningStorage(true);
    try {
      const res = await rpc.call("scanStorage");
      if (res.added > 0) {
        toast.success(t("scanStorageAdded", { added: res.added }));
      } else if (res.updated > 0) {
        toast.success(t("scanStorageUpdated", { updated: res.updated }));
      } else {
        toast.info(t("scanStorageNoChanges", { total: res.totalOnDisk }));
      }
      setRefreshTick((n) => n + 1);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setScanningStorage(false);
    }
  }

  async function handleOpenStorageFolder() {
    try {
      await rpc.call("openStorageDirectory");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDeleteRecording(rec: Recording) {
    const count = rec.transcriptionCount ?? 0;
    if (count > 0) {
      const confirmed = window.confirm(
        t("recordingInUseWarning", { count }),
      );
      if (!confirmed) return;
      await rpc.call("deleteRecording", { id: rec.id, force: true });
    } else {
      if (!window.confirm(t("confirmDeleteRecording"))) return;
      await rpc.call("deleteRecording", { id: rec.id, force: true });
    }
    if (playingRecordingId === rec.id) setPlayingRecordingId(null);
    toast.success(t("deleted"));
    setRefreshTick((n) => n + 1);
  }

  const activeJobsCount = jobs.filter(
    (j) => j.status === "queued" || j.status === "running",
  ).length;

  const statusLabelKey: Record<string, TranslationKey> = {
    queued: "statusQueued",
    running: "statusRunning",
    completed: "statusCompleted",
    failed: "statusFailed",
    cancelled: "statusCancelled",
  };

  return (
    <div className="h-full overflow-y-auto p-4 md:p-6">
      <div className="mx-auto w-full max-w-5xl space-y-5">
        {/* Top Navigation Tabs + Primary Actions */}
        {!route.transcriptionId && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant={route.tab === "transcriptions" ? "default" : "ghost"}
                onClick={() => goToTab("transcriptions")}
              >
                <Icon name="FileText" className="mr-1.5 size-4" />
                {t("tabTranscriptions")}
                <span className="ml-1.5 rounded-full bg-background/20 px-1.5 text-[11px]">
                  {transcriptions.length}
                </span>
              </Button>
              <Button
                size="sm"
                variant={route.tab === "recordings" ? "default" : "ghost"}
                onClick={() => goToTab("recordings")}
              >
                <Icon name="Folder" className="mr-1.5 size-4" />
                {t("tabRecordings")}
                <span className="ml-1.5 rounded-full bg-background/20 px-1.5 text-[11px]">
                  {recordings.length}
                </span>
              </Button>
              <Button
                size="sm"
                variant={route.tab === "environment" ? "default" : "ghost"}
                onClick={() => goToTab("environment")}
              >
                <Icon name="Cpu" className="mr-1.5 size-4" />
                {t("tabEnvironment")}
                {activeJobsCount > 0 && (
                  <span className="ml-1.5 rounded-full bg-blue-500/20 px-1.5 text-[11px] text-blue-600 dark:text-blue-300">
                    {activeJobsCount}
                  </span>
                )}
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setAddRecOpen(true)}
              >
                <Icon name="Upload" className="mr-1.5 size-4" />
                {t("addRecording")}
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  setPreselectRecId(null);
                  setNewTrOpen(true);
                }}
              >
                <Icon name="Plus" className="mr-1.5 size-4" />
                {t("newTranscription")}
              </Button>
            </div>
          </div>
        )}

        {/* Detail Route */}
        {route.transcriptionId && activeDetail ? (
          <TranscriptionDetailView
            detail={activeDetail}
            locale={locale}
            onBack={() => goToTab("transcriptions")}
            onChanged={() => setRefreshTick((n) => n + 1)}
            onDeleted={() => {
              setRefreshTick((n) => n + 1);
              goToTab("transcriptions");
            }}
          />
        ) : route.tab === "transcriptions" ? (
          /* Transcriptions List */
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-56 flex-1">
                <Icon
                  name="Search"
                  className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground"
                />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t("searchPlaceholder")}
                  className="pl-8"
                />
              </div>
              <div className="flex flex-wrap gap-1">
                {(
                  [
                    ["all", "allStatuses"],
                    ["completed", "statusCompleted"],
                    ["running", "statusRunning"],
                    ["queued", "statusQueued"],
                    ["failed", "statusFailed"],
                  ] as const
                ).map(([st, labelKey]) => (
                  <Button
                    key={st}
                    size="sm"
                    variant={statusFilter === st ? "secondary" : "ghost"}
                    className="h-8 text-xs"
                    onClick={() => setStatusFilter(st)}
                  >
                    {t(labelKey)}
                  </Button>
                ))}
              </div>
            </div>

            {transcriptions.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border px-6 py-12 text-center">
                <Icon
                  name="Mic"
                  className="mx-auto mb-3 size-8 text-muted-foreground"
                />
                <p className="text-sm text-muted-foreground">
                  {t("emptyTranscriptions")}
                </p>
                <Button
                  size="sm"
                  className="mt-4"
                  onClick={() => {
                    setPreselectRecId(null);
                    setNewTrOpen(true);
                  }}
                >
                  <Icon name="Plus" className="mr-1.5 size-4" />
                  {t("newTranscription")}
                </Button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3">
                {transcriptions.map((item) => {
                  const spkCount = Object.keys(item.speakers).length;
                  return (
                    <Card
                      key={item.id}
                      className="cursor-pointer transition-colors hover:border-primary/40"
                      onClick={() => openTranscription(item.id)}
                    >
                      <CardContent className="space-y-2 py-3.5">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="truncate font-medium text-foreground">
                                {item.title}
                              </h3>
                              <span
                                className={cn(
                                  "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                                  statusBadgeClasses(item.status),
                                )}
                              >
                                {t(statusLabelKey[item.status] ?? "statusCompleted")}
                              </span>
                              <span
                                className={cn(
                                  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
                                  item.recordingExists
                                    ? "border-blue-500/25 bg-blue-500/10 text-blue-700 dark:text-blue-300"
                                    : item.recordingId
                                      ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                                      : "border-border bg-muted/50 text-muted-foreground",
                                )}
                                title={
                                  item.recordingExists && item.recordingFilename
                                    ? item.recordingSizeBytes
                                      ? `${item.recordingFilename} (${formatBytes(item.recordingSizeBytes)})`
                                      : item.recordingFilename
                                    : undefined
                                }
                              >
                                <Icon
                                  name={item.recordingExists ? "Mic" : "FileText"}
                                  className="size-3"
                                />
                                {item.recordingExists
                                  ? t("audioAttachedBadge")
                                  : item.recordingId
                                    ? t("audioFileMissingOnDiskBadge")
                                    : t("audioMissingBadge")}
                              </span>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-2.5 text-xs text-muted-foreground">
                              <span>{item.meetingDate}</span>
                              {item.durationSec !== null && (
                                <>
                                  <span>•</span>
                                  <span>{formatTime(item.durationSec)}</span>
                                </>
                              )}
                              {spkCount > 0 && (
                                <>
                                  <span>•</span>
                                  <span>{t("speakersCount", { count: spkCount })}</span>
                                </>
                              )}
                              {item.commitmentCount > 0 && (
                                <>
                                  <span>•</span>
                                  <span className="font-medium text-primary">
                                    {t("commitmentsCount", {
                                      count: item.commitmentCount,
                                    })}
                                    {item.openCommitmentCount > 0
                                      ? ` (${t("openCommitmentsCount", { count: item.openCommitmentCount })})`
                                      : ""}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        {(item.status === "running" || item.status === "queued") && (
                          <div className="space-y-1">
                            <div className="flex justify-between text-[11px] text-muted-foreground">
                              <span>{item.activeJobStage ?? item.status}</span>
                              <span>{Math.round(item.activeJobProgress ?? 0)}%</span>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                              <div
                                className="h-full bg-primary transition-all duration-300"
                                style={{
                                  width: `${Math.max(4, item.activeJobProgress ?? 0)}%`,
                                }}
                              />
                            </div>
                          </div>
                        )}

                        {item.summaryMd.trim() && (
                          <p className="line-clamp-2 text-xs text-muted-foreground">
                            {item.summaryMd}
                          </p>
                        )}
                        {item.errorMessage && (
                          <p className="text-xs text-destructive">
                            {item.errorMessage}
                          </p>
                        )}
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )}
          </div>
        ) : route.tab === "recordings" ? (
          /* Recordings Storage Manager */
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="relative min-w-56 flex-1 max-w-md">
                <Icon
                  name="Search"
                  className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground"
                />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t("searchPlaceholder")}
                  className="pl-8"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={scanningStorage}
                  onClick={() => void handleScanStorage()}
                >
                  <Icon
                    name="RefreshCw"
                    className={cn(
                      "mr-1.5 size-3.5",
                      scanningStorage && "animate-spin",
                    )}
                  />
                  {scanningStorage ? t("scanningStorage") : t("scanStorage")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void handleOpenStorageFolder()}
                >
                  <Icon name="FolderOpen" className="mr-1.5 size-3.5" />
                  {t("openStorageFolder")}
                </Button>
              </div>
            </div>

            {storageDir && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                <span className="truncate font-mono">{storageDir}</span>
                <span>{t("autoIndexHint")}</span>
              </div>
            )}

            {recordings.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border px-6 py-12 text-center">
                <Icon
                  name="Folder"
                  className="mx-auto mb-3 size-8 text-muted-foreground"
                />
                <p className="text-sm text-muted-foreground">
                  {t("emptyRecordings")}
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={scanningStorage}
                    onClick={() => void handleScanStorage()}
                  >
                    <Icon
                      name="RefreshCw"
                      className={cn(
                        "mr-1.5 size-4",
                        scanningStorage && "animate-spin",
                      )}
                    />
                    {scanningStorage ? t("scanningStorage") : t("scanStorage")}
                  </Button>
                  <Button size="sm" onClick={() => setAddRecOpen(true)}>
                    <Icon name="Upload" className="mr-1.5 size-4" />
                    {t("addRecording")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                {recordings.map((rec) => {
                  const isPlaying = playingRecordingId === rec.id;
                  const audioUrl = `/api/v1/plugins/${encodeURIComponent(pluginId)}/http/audio?recordingId=${encodeURIComponent(rec.id)}`;
                  const linked = rec.linkedTranscriptions ?? [];
                  const linkedCount = linked.length || (rec.transcriptionCount ?? 0);
                  const isUsed = linkedCount > 0;
                  return (
                    <Card key={rec.id}>
                      <CardContent className="space-y-2.5 py-3">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate font-medium text-foreground">
                                {rec.title}
                              </span>
                              <span
                                className={cn(
                                  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
                                  isUsed
                                    ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                                    : "border-border bg-muted/50 text-muted-foreground",
                                )}
                              >
                                <Icon
                                  name={isUsed ? "Check" : "Clock"}
                                  className="size-3"
                                />
                                {isUsed
                                  ? linkedCount > 1
                                    ? t("recordingUsedCountBadge", {
                                        count: linkedCount,
                                      })
                                    : t("recordingUsedBadge")
                                  : t("recordingUnusedBadge")}
                              </span>
                              {rec.fileExists === false && (
                                <span className="rounded-full border border-destructive/30 bg-destructive/15 px-2 py-0.5 text-[11px] font-medium text-destructive">
                                  {t("fileMissing")}
                                </span>
                              )}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                              <span className="font-mono">
                                {rec.originalFilename}
                              </span>
                              <span>•</span>
                              <span>{formatBytes(rec.sizeBytes)}</span>
                              <span>•</span>
                              <span>{formatTime(rec.durationSec)}</span>
                            </div>
                            {linked.length > 0 && (
                              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
                                <span className="text-muted-foreground">
                                  {t("recordingUsedInLabel")}
                                </span>
                                {linked.map((trRef) => (
                                  <button
                                    key={trRef.id}
                                    type="button"
                                    onClick={() => openTranscription(trRef.id)}
                                    className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-primary/10 hover:text-primary"
                                  >
                                    <Icon name="FileText" className="size-3" />
                                    <span className="max-w-56 truncate">
                                      {trRef.title}
                                    </span>
                                    <span className="text-[11px] text-muted-foreground">
                                      ({trRef.meetingDate})
                                    </span>
                                  </button>
                                ))}
                              </div>
                            )}
                            {rec.notes && (
                              <p className="mt-1 text-xs text-muted-foreground">
                                {rec.notes}
                              </p>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5">
                            {rec.fileExists !== false && (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() =>
                                  setPlayingRecordingId(isPlaying ? null : rec.id)
                                }
                              >
                                <Icon
                                  name={isPlaying ? "Square" : "Play"}
                                  className="mr-1.5 size-3.5"
                                />
                                {isPlaying ? t("stopAudio") : t("playAudio")}
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => {
                                setPreselectRecId(rec.id);
                                setNewTrOpen(true);
                              }}
                            >
                              <Icon name="Mic" className="mr-1.5 size-3.5" />
                              {t("transcribeThis")}
                            </Button>
                            <Button
                              size="icon"
                              variant="ghost"
                              className="size-8 text-muted-foreground hover:text-destructive"
                              onClick={() => void handleDeleteRecording(rec)}
                            >
                              <Icon name="Trash2" className="size-4" />
                            </Button>
                          </div>
                        </div>

                        {isPlaying && (
                          <audio
                            controls
                            autoPlay
                            src={audioUrl}
                            className="h-9 w-full"
                          />
                        )}
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          /* Environment & Models */
          <EnvironmentPanel
            locale={locale}
            jobs={jobs}
            refreshSignal={refreshTick}
            onJobsChanged={() => setRefreshTick((n) => n + 1)}
          />
        )}
      </div>

      <AddRecordingDialog
        open={addRecOpen}
        onOpenChange={setAddRecOpen}
        locale={locale}
        onAdded={() => setRefreshTick((n) => n + 1)}
      />

      <NewTranscriptionDialog
        open={newTrOpen}
        onOpenChange={setNewTrOpen}
        locale={locale}
        recordings={recordings}
        preselectedRecordingId={preselectRecId}
        onCreated={(id) => {
          setRefreshTick((n) => n + 1);
          openTranscription(id);
        }}
      />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "stt-center",
    title: "STT Center",
    icon: "Mic",
    path: "stt",
    component: SttCenterPage,
    headerContent: SttHeaderActions,
    experimental_useBadge: useSttBadge,
  });

  app.slots.settingsSection({
    id: "stt-settings",
    component: SttSettingsSection,
  });
});
