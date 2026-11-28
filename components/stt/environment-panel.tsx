import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { DoctorReport, SttJob, sttRpcContract } from "@/server";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  translate,
  type ResolvedLocale,
  type TranslationKey,
} from "@/src/i18n";
import { statusBadgeClasses } from "./formatters";

export function EnvironmentPanel({
  locale,
  jobs,
  refreshSignal,
  onJobsChanged,
}: {
  locale: ResolvedLocale;
  jobs: SttJob[];
  refreshSignal: number;
  onJobsChanged: () => void;
}) {
  const rpc = useRpc<typeof sttRpcContract>();
  const t = (key: TranslationKey, params?: Record<string, string | number>) =>
    translate(locale, key, params);

  const [report, setReport] = useState<DoctorReport | null>(null);
  const [loading, setLoading] = useState(false);

  const loadDoctor = useCallback(async () => {
    setLoading(true);
    try {
      const res = await rpc.call("runDoctor");
      setReport(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [rpc]);

  useEffect(() => {
    void loadDoctor();
  }, [loadDoctor, refreshSignal]);

  async function handleSetupEnv() {
    try {
      await rpc.call("setupPythonEnv", { installPyannote: false });
      toast.success(t("started"));
      onJobsChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDownloadModels() {
    try {
      await rpc.call("downloadModels", { includeDiarization: true });
      toast.success(t("started"));
      onJobsChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCancelJob(jobId: string) {
    try {
      await rpc.call("cancelJob", { jobId });
      toast.info(t("jobCancelled"));
      onJobsChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  function statusPill(ok: boolean, text?: string) {
    return (
      <span
        className={cn(
          "rounded-full border px-2 py-0.5 text-xs font-medium",
          ok
            ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
            : "border-amber-500/30 bg-amber-500/15 text-amber-700 dark:text-amber-300",
        )}
      >
        {text ?? (ok ? t("ready") : t("missing"))}
      </span>
    );
  }

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0">
          <div>
            <CardTitle className="text-base">{t("envTitle")}</CardTitle>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t("envSubtitle")}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => void loadDoctor()}
              disabled={loading}
            >
              <Icon name="RefreshCw" className="mr-1.5 size-3.5" />
              {t("runDoctor")}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => void handleSetupEnv()}>
              <Icon name="Cpu" className="mr-1.5 size-3.5" />
              {t("setupEnv")}
            </Button>
            <Button size="sm" onClick={() => void handleDownloadModels()}>
              <Icon name="Download" className="mr-1.5 size-3.5" />
              {t("downloadModels")}
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {!report ? (
            <p className="text-sm text-muted-foreground">{t("processing")}</p>
          ) : (
            <div className="space-y-4">
              <dl className="divide-y divide-border text-sm">
                <div className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted-foreground">{t("envPlatform")}</dt>
                  <dd className="font-mono text-xs text-foreground">
                    {report.platform} / {report.arch}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted-foreground">{t("envStorageDir")}</dt>
                  <dd className="truncate font-mono text-xs text-foreground">
                    {report.storageDir}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted-foreground">{t("envVenv")}</dt>
                  <dd className="flex items-center gap-2">
                    {statusPill(report.venvExists)}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted-foreground">{t("envPython")}</dt>
                  <dd className="font-mono text-xs text-foreground">
                    {report.pythonVersion ?? t("missing")}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted-foreground">{t("envUv")}</dt>
                  <dd>{statusPill(report.uvAvailable, report.uvAvailable ? t("available") : t("missing"))}</dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted-foreground">{t("envHfCli")}</dt>
                  <dd>{statusPill(report.hfCliAvailable, report.hfCliAvailable ? t("available") : t("missing"))}</dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted-foreground">{t("envFfmpeg")}</dt>
                  <dd>
                    {statusPill(
                      report.ffmpegSource !== "missing",
                      report.ffmpegSource,
                    )}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted-foreground">{t("envAccelerator")}</dt>
                  <dd className="font-mono text-xs text-foreground">
                    {report.recommendedDevice.toUpperCase()} (torch{" "}
                    {report.torchVersion ?? "—"}, MPS={String(report.mpsAvailable)}, CUDA=
                    {String(report.cudaAvailable)}, ONNX={String(report.onnxAvailable)})
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted-foreground">{t("envGigaam")}</dt>
                  <dd>{statusPill(report.gigaamModelReady)}</dd>
                </div>
                <div className="flex items-center justify-between gap-4 py-2">
                  <dt className="text-muted-foreground">{t("envDiarization")}</dt>
                  <dd>
                    {statusPill(
                      report.diarizationModelsReady && report.sherpaOnnxAvailable,
                    )}
                  </dd>
                </div>
              </dl>

              {report.notes.length > 0 && (
                <ul className="space-y-1 rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground">
                  {report.notes.map((n, i) => (
                    <li key={i}>• {n}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">{t("activeJobs")}</CardTitle>
        </CardHeader>
        <CardContent>
          {jobs.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("noJobs")}</p>
          ) : (
            <ul className="divide-y divide-border">
              {jobs.map((job) => {
                const isActive =
                  job.status === "queued" || job.status === "running";
                return (
                  <li key={job.id} className="space-y-1.5 py-2.5 text-sm">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                            statusBadgeClasses(job.status),
                          )}
                        >
                          {job.status}
                        </span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {job.kind}
                        </span>
                        <span className="text-xs text-foreground">
                          {job.message}
                        </span>
                      </div>
                      {isActive && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 text-xs text-destructive"
                          onClick={() => void handleCancelJob(job.id)}
                        >
                          {t("cancelJob")}
                        </Button>
                      )}
                    </div>
                    {isActive && (
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full bg-primary transition-all duration-300"
                          style={{ width: `${Math.max(3, job.progress)}%` }}
                        />
                      </div>
                    )}
                    {job.error && (
                      <p className="text-xs text-destructive">{job.error}</p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
