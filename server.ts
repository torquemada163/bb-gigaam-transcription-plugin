import { createReadStream } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import {
  cliCommand,
  defineCli,
  experimental_PluginRpcRefusal,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { sttRpcContract, type SttSettingsSnapshot } from "./src/contract.ts";
import {
  formatTranscriptionMarkdown,
  STT_MIGRATIONS,
  SttRepository,
  type SttJobRecord,
} from "./src/db.ts";
import { PythonWorkerRunner } from "./src/python-runner.ts";
import {
  createSttSettingsStore,
  type SttSettingsValues,
} from "./src/settings.ts";
import {
  openDirectoryInFileManager,
  pickLocalDirectory,
  pickLocalMediaFile,
  RecordingStorage,
  resolvePluginDataDir,
} from "./src/storage.ts";
import { StorageIndexer } from "./src/storage-sync.ts";
import { generateMeetingSummary } from "./src/summarizer.ts";
import {
  STT_REALTIME_CHANNEL,
  type Recording,
  type SttRealtimeEvent,
  type TranscriptionListItem,
} from "./src/types.ts";

export { sttRpcContract };
export type { SttSettingsSnapshot };
export type * from "./src/types.ts";

function defaultTitleFromFilename(filename: string): string {
  const stem = path.basename(filename, path.extname(filename)).trim();
  return stem || "Recording";
}

function safeFileSlug(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9а-яё_-]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "transcript";
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export default async function plugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, STT_MIGRATIONS);

  const repo = new SttRepository(db);
  const recovered = repo.recoverInterruptedJobs();
  if (recovered > 0) {
    bb.log.warn(`Recovered ${recovered} interrupted STT job(s) from prior run`);
  }

  const pluginDataDir = resolvePluginDataDir(
    bb.server.experimental_dataDir,
    bb.pluginId,
  );
  const settingsStore = createSttSettingsStore(bb, pluginDataDir);
  const storage = new RecordingStorage(pluginDataDir);
  const runner = new PythonWorkerRunner(pluginDataDir);

  let wakeQueue: (() => void) | null = null;
  const activeJobControllers = new Map<string, AbortController>();

  function notifyQueue(): void {
    if (wakeQueue) {
      const fn = wakeQueue;
      wakeQueue = null;
      fn();
    }
  }

  function publishEvent(event: SttRealtimeEvent): void {
    try {
      bb.realtime.publish(STT_REALTIME_CHANNEL, event);
    } catch {
      // Realtime publish is best-effort
    }
  }

  async function readSettings(): Promise<SttSettingsValues> {
    return settingsStore.get();
  }

  const indexer = new StorageIndexer({
    repo,
    storage,
    probeDuration: async (filePath) => {
      const settings = await readSettings();
      return runner.probeDuration(filePath, settings);
    },
    onChanged: () => publishEvent({ type: "data-changed" }),
    onWarn: (msg) => bb.log.warn(msg),
  });

  async function buildSettingsSnapshot(): Promise<SttSettingsSnapshot> {
    const [pub, secretStatus] = await Promise.all([
      settingsStore.getPublic(),
      settingsStore.getSecretStatus(),
    ]);
    return {
      ...pub,
      resolvedStorageDir: storage.resolveStorageDir(pub.storageDir),
      defaultStorageDir: storage.getDefaultStorageDir(),
      hasHfToken: secretStatus.hasHfToken,
      hasSummaryApiKey: secretStatus.hasSummaryApiKey,
      platform: process.platform,
    };
  }

  function hydrateRecording(rec: Recording, configuredDir: string): Recording {
    return {
      ...rec,
      fileExists: storage.fileExists(rec.storedFilename, configuredDir),
    };
  }

  function hydrateTranscription<T extends TranscriptionListItem>(
    tr: T,
    configuredDir: string,
  ): T {
    if (!tr.recordingId) {
      return { ...tr, recordingExists: false };
    }
    const rec = repo.getRecording(tr.recordingId);
    const existsOnDisk = Boolean(
      rec && storage.fileExists(rec.storedFilename, configuredDir),
    );
    return {
      ...tr,
      recordingExists: existsOnDisk,
    };
  }

  // ---- Background Job Processor ----

  async function runJob(job: SttJobRecord, serviceSignal: AbortSignal) {
    const controller = new AbortController();
    activeJobControllers.set(job.id, controller);

    const onServiceAbort = () => controller.abort();
    serviceSignal.addEventListener("abort", onServiceAbort, { once: true });

    const updateProgress = (stage: string, progress: number, message: string) => {
      repo.updateJob(job.id, {
        status: "running",
        stage,
        progress,
        message,
      });
      publishEvent({
        type: "job-progress",
        jobId: job.id,
        targetId: job.targetId,
        stage,
        progress,
        message,
      });
    };

    try {
      repo.updateJob(job.id, {
        status: "running",
        stage: "starting",
        progress: 1,
        message: "Starting...",
        startedAt: new Date().toISOString(),
        error: null,
      });
      publishEvent({
        type: "job-progress",
        jobId: job.id,
        targetId: job.targetId,
        stage: "starting",
        progress: 1,
      });

      const settings = await readSettings();

      if (job.kind === "setup_env") {
        await runner.setupEnvironment(settings, {
          installPyannote: Boolean(job.payload.installPyannote),
          signal: controller.signal,
          onProgress: updateProgress,
        });
      } else if (job.kind === "download_models") {
        await runner.downloadModels(settings, {
          includeDiarization: job.payload.includeDiarization !== false,
          signal: controller.signal,
          onProgress: updateProgress,
        });
      } else if (job.kind === "transcribe") {
        const transcriptionId = job.targetId;
        if (!transcriptionId) {
          throw new Error("Missing transcription ID for transcribe job");
        }
        const tr = repo.getTranscription(transcriptionId);
        if (!tr) {
          throw new Error(`Transcription ${transcriptionId} not found`);
        }
        if (!tr.recordingId) {
          throw new Error("Transcription has no linked recording");
        }
        const rec = repo.getRecording(tr.recordingId);
        if (!rec) {
          throw new Error("Linked recording no longer exists");
        }
        const inputPath = storage.resolveFilePath(
          rec.storedFilename,
          settings.storageDir,
        );

        repo.updateTranscription(transcriptionId, {
          status: "running",
          errorMessage: null,
          asrModel: `ai-sage/GigaAM-v4 (${settings.gigaamRevision})`,
          diarizationEngine: settings.diarizationEngine,
        });

        const shouldSummarize =
          job.payload.generateSummary !== false &&
          settings.summaryProviderMode !== "disabled";

        const workerResult = await runner.transcribe(settings, {
          inputPath,
          speakerCountHint: tr.speakerCountHint,
          signal: controller.signal,
          onProgress: (stage, pct, message) => {
            const scaled = shouldSummarize ? pct * 0.85 : pct;
            updateProgress(stage, scaled, message);
          },
        });

        if (workerResult.durationSec > 0 && rec.durationSec === null) {
          repo.updateRecording(rec.id, { durationSec: workerResult.durationSec });
        }

        repo.replaceSegments(transcriptionId, workerResult.segments);
        repo.updateTranscription(transcriptionId, {
          language: workerResult.language,
          asrModel: workerResult.asrModel,
          diarizationEngine: workerResult.diarizationEngine,
        });

        if (shouldSummarize && workerResult.segments.length > 0) {
          updateProgress(
            "summary",
            88,
            "Generating summary, agreements and promises...",
          );
          const refreshed = repo.getTranscription(transcriptionId)!;
          try {
            const sum = await generateMeetingSummary(
              bb,
              settings,
              {
                title: refreshed.title,
                meetingDate: refreshed.meetingDate,
                segments: refreshed.segments,
                speakers: refreshed.speakers,
                detectedLanguage: refreshed.language,
              },
              controller.signal,
            );
            repo.updateTranscription(transcriptionId, {
              summaryMd: sum.summaryMd,
              keyTopics: sum.keyTopics,
            });
            repo.replaceCommitments(transcriptionId, sum.commitments);
          } catch (sumErr) {
            const msg = sumErr instanceof Error ? sumErr.message : String(sumErr);
            bb.log.warn(
              `Summary generation failed for ${transcriptionId}: ${msg}`,
            );
            repo.updateTranscription(transcriptionId, {
              errorMessage: `Transcript completed, but summary failed: ${msg}`,
            });
          }
        }

        repo.updateTranscription(transcriptionId, {
          status: "completed",
        });
      } else if (job.kind === "summarize") {
        const transcriptionId = job.targetId;
        if (!transcriptionId) {
          throw new Error("Missing transcription ID for summarize job");
        }
        const tr = repo.getTranscription(transcriptionId);
        if (!tr) {
          throw new Error(`Transcription ${transcriptionId} not found`);
        }
        repo.updateTranscription(transcriptionId, {
          errorMessage: null,
        });
        updateProgress(
          "summary",
          30,
          "Generating summary, agreements and promises...",
        );
        const sum = await generateMeetingSummary(
          bb,
          settings,
          {
            title: tr.title,
            meetingDate: tr.meetingDate,
            segments: tr.segments,
            speakers: tr.speakers,
            detectedLanguage: tr.language,
          },
          controller.signal,
        );
        repo.updateTranscription(transcriptionId, {
          summaryMd: sum.summaryMd,
          keyTopics: sum.keyTopics,
          errorMessage: null,
        });
        repo.replaceCommitments(transcriptionId, sum.commitments);
      }

      repo.updateJob(job.id, {
        status: "completed",
        stage: "completed",
        progress: 100,
        message: "Completed",
        finishedAt: new Date().toISOString(),
      });
      publishEvent({
        type: "job-completed",
        jobId: job.id,
        targetId: job.targetId,
      });
    } catch (err) {
      const isCancelled = controller.signal.aborted;
      const errMsg = err instanceof Error ? err.message : String(err);
      const finalStatus = isCancelled ? "cancelled" : "failed";

      repo.updateJob(job.id, {
        status: finalStatus,
        stage: finalStatus,
        message: isCancelled ? "Cancelled" : "Failed",
        error: isCancelled ? null : errMsg,
        finishedAt: new Date().toISOString(),
      });

      if (job.kind === "transcribe" && job.targetId) {
        repo.updateTranscription(job.targetId, {
          status: isCancelled ? "cancelled" : "failed",
          errorMessage: isCancelled ? null : errMsg,
        });
      } else if (job.kind === "summarize" && job.targetId && !isCancelled) {
        repo.updateTranscription(job.targetId, {
          errorMessage: `Summary failed: ${errMsg}`,
        });
      }

      if (!isCancelled) {
        bb.log.error(`Job ${job.id} (${job.kind}) failed: ${errMsg}`);
      }
      publishEvent({
        type: isCancelled ? "job-cancelled" : "job-failed",
        jobId: job.id,
        targetId: job.targetId,
        message: errMsg,
      });
    } finally {
      serviceSignal.removeEventListener("abort", onServiceAbort);
      activeJobControllers.delete(job.id);
    }
  }

  bb.background.service("stt-job-worker", {
    async start(signal) {
      while (!signal.aborted) {
        const nextJob = repo.getNextQueuedJob();
        if (nextJob) {
          await runJob(nextJob, signal);
          continue;
        }
        await new Promise<void>((resolve) => {
          wakeQueue = resolve;
          void sleep(1500, signal).then(() => {
            if (wakeQueue === resolve) {
              wakeQueue = null;
              resolve();
            }
          });
        });
      }
    },
  });

  bb.background.service("stt-storage-watcher", {
    async start(signal) {
      const onAbort = () => indexer.dispose();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const settings = await readSettings();
        indexer.watch(settings.storageDir);
        const res = await indexer.sync(settings.storageDir, {
          probeMissingDuration: true,
        });
        if (res.added > 0 || res.updated > 0) {
          bb.log.info(
            `Indexed storage directory: added=${res.added}, updated=${res.updated}, total=${res.totalOnDisk}`,
          );
        }
        // Keep service alive until shutdown; watcher handles fs events with debounce.
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      } finally {
        signal.removeEventListener("abort", onAbort);
        indexer.dispose();
      }
    },
  });

  // ---- HTTP Audio Streaming (Range-capable for built-in player) ----

  bb.http.route("GET", "/audio", async (c) => {
    const recordingId = c.req.query("recordingId");
    if (!recordingId) {
      return c.text("Missing recordingId query parameter", 400);
    }
    const rec = repo.getRecording(recordingId);
    if (!rec) {
      return c.text("Recording not found", 404);
    }
    const settings = await readSettings();
    const stat = storage.getFileStat(rec.storedFilename, settings.storageDir);
    if (!stat) {
      return c.text("Audio file missing from disk", 404);
    }

    const total = stat.sizeBytes;
    const rangeHeader = c.req.header("range");
    const baseHeaders: Record<string, string> = {
      "Content-Type": rec.mimeType || "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=3600",
    };

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
      if (!match) {
        return new Response("Invalid Range header", {
          status: 416,
          headers: { "Content-Range": `bytes */${total}` },
        });
      }
      const start = match[1] ? Number.parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(total - 1, Number.parseInt(match[2], 10)) : total - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
        return new Response("Range Not Satisfiable", {
          status: 416,
          headers: { "Content-Range": `bytes */${total}` },
        });
      }
      const stream = createReadStream(stat.absolutePath, { start, end });
      return new Response(Readable.toWeb(stream) as ReadableStream, {
        status: 206,
        headers: {
          ...baseHeaders,
          "Content-Range": `bytes ${start}-${end}/${total}`,
          "Content-Length": String(end - start + 1),
        },
      });
    }

    const stream = createReadStream(stat.absolutePath);
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Length": String(total),
      },
    });
  });

  // ---- RPC Handlers ----

  bb.rpc.register(sttRpcContract, {
    async getOverview() {
      const settings = await readSettings();
      indexer.watch(settings.storageDir);
      await indexer
        .sync(settings.storageDir, { onlyIfStaleMs: 5000 })
        .catch(() => undefined);
      return {
        activeJobCount: repo.countActiveJobs(),
        recordingCount: repo.listRecordings().length,
        transcriptionCount: repo.listTranscriptions().length,
        uiLanguage: settings.uiLanguage,
        storageDir: storage.resolveStorageDir(settings.storageDir),
        summaryProviderMode: settings.summaryProviderMode,
        diarizationEngine: settings.diarizationEngine,
        gigaamRevision: settings.gigaamRevision,
        device: settings.device,
      };
    },

    async getSettings() {
      return buildSettingsSnapshot();
    },

    async updateSettings(patch) {
      try {
        await settingsStore.update(patch);
      } catch (err) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      if (patch.storageDir !== undefined) {
        const next = await readSettings();
        indexer.watch(next.storageDir);
        await indexer
          .sync(next.storageDir, { probeMissingDuration: true })
          .catch(() => undefined);
      }
      publishEvent({ type: "data-changed" });
      return buildSettingsSnapshot();
    },

    async pickStorageDirectory({ prompt }) {
      const settings = await readSettings();
      const currentDir = storage.resolveStorageDir(settings.storageDir);
      return pickLocalDirectory(currentDir, prompt);
    },

    async openStorageDirectory() {
      const settings = await readSettings();
      const dir = storage.resolveStorageDir(settings.storageDir);
      const { opened } = await openDirectoryInFileManager(dir);
      return { opened, path: dir };
    },

    async setUiLanguage({ language }) {
      await settingsStore.update({ uiLanguage: language });
      publishEvent({ type: "data-changed" });
      return { uiLanguage: language };
    },

    async runDoctor() {
      const settings = await readSettings();
      const dir = storage.resolveStorageDir(settings.storageDir);
      return runner.runDoctor(settings, dir);
    },

    async setupPythonEnv({ installPyannote }) {
      const job = repo.enqueueJob({
        kind: "setup_env",
        payload: { installPyannote: Boolean(installPyannote) },
        message: "Queued Python environment setup",
      });
      publishEvent({ type: "data-changed", jobId: job.id });
      notifyQueue();
      const { payload: _p, ...publicJob } = job;
      return publicJob;
    },

    async downloadModels({ includeDiarization }) {
      const job = repo.enqueueJob({
        kind: "download_models",
        payload: { includeDiarization: includeDiarization !== false },
        message: "Queued model download",
      });
      publishEvent({ type: "data-changed", jobId: job.id });
      notifyQueue();
      const { payload: _p, ...publicJob } = job;
      return publicJob;
    },

    listJobs({ limit }) {
      return { jobs: repo.listJobs(limit ?? 30) };
    },

    cancelJob({ jobId }) {
      const job = repo.getJob(jobId);
      if (!job) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Job ${jobId} not found`,
        });
      }
      if (job.status === "queued") {
        repo.updateJob(jobId, {
          status: "cancelled",
          stage: "cancelled",
          message: "Cancelled",
          finishedAt: new Date().toISOString(),
        });
        if (job.kind === "transcribe" && job.targetId) {
          repo.updateTranscription(job.targetId, { status: "cancelled" });
        }
        publishEvent({
          type: "job-cancelled",
          jobId,
          targetId: job.targetId,
        });
        return { cancelled: true };
      }
      const ctrl = activeJobControllers.get(jobId);
      if (ctrl) {
        ctrl.abort();
        return { cancelled: true };
      }
      return { cancelled: false };
    },

    async listRecordings({ query }) {
      const settings = await readSettings();
      indexer.watch(settings.storageDir);
      await indexer
        .sync(settings.storageDir, { onlyIfStaleMs: 1500 })
        .catch(() => undefined);
      const recs = repo
        .listRecordings(query)
        .map((r) => hydrateRecording(r, settings.storageDir));
      return { recordings: recs };
    },

    async scanStorage() {
      const settings = await readSettings();
      indexer.watch(settings.storageDir);
      return indexer.sync(settings.storageDir, { probeMissingDuration: true });
    },

    async pickLocalFile() {
      return pickLocalMediaFile();
    },

    async importLocalRecording({ sourcePath, title, notes }) {
      const settings = await readSettings();
      let stored;
      try {
        stored = await storage.importFromLocalPath(
          sourcePath,
          settings.storageDir,
        );
      } catch (err) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      indexer.markInFlight(stored.storedFilename);
      try {
        const durationSec = await runner.probeDuration(
          stored.absolutePath,
          settings,
        );
        const existing = repo.getRecordingByStoredFilename(stored.storedFilename);
        const rec = existing
          ? repo.updateRecording(existing.id, {
              ...(title?.trim() ? { title: title.trim() } : {}),
              ...(notes !== undefined ? { notes } : {}),
              sizeBytes: stored.sizeBytes,
              sha256: stored.sha256,
              durationSec: durationSec ?? existing.durationSec,
            })!
          : repo.createRecording({
              title:
                title?.trim() || defaultTitleFromFilename(stored.originalFilename),
              originalFilename: stored.originalFilename,
              storedFilename: stored.storedFilename,
              mimeType: stored.mimeType,
              sizeBytes: stored.sizeBytes,
              durationSec,
              sha256: stored.sha256,
              notes: notes ?? "",
            });
        publishEvent({ type: "data-changed" });
        return hydrateRecording(rec, settings.storageDir);
      } finally {
        indexer.unmarkInFlight(stored.storedFilename);
      }
    },

    initUpload({ filename, mimeType, sizeBytes }) {
      try {
        return storage.initUpload({ filename, mimeType, sizeBytes });
      } catch (err) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },

    async uploadChunk({ uploadId, chunkBase64 }) {
      try {
        return await storage.appendUploadChunk(uploadId, chunkBase64);
      } catch (err) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },

    async completeUpload({ uploadId, title, notes }) {
      const settings = await readSettings();
      let stored;
      try {
        stored = await storage.finalizeUpload(uploadId, settings.storageDir);
      } catch (err) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      indexer.markInFlight(stored.storedFilename);
      try {
        const durationSec = await runner.probeDuration(
          stored.absolutePath,
          settings,
        );
        const rec = repo.createRecording({
          title:
            title?.trim() || defaultTitleFromFilename(stored.originalFilename),
          originalFilename: stored.originalFilename,
          storedFilename: stored.storedFilename,
          mimeType: stored.mimeType,
          sizeBytes: stored.sizeBytes,
          durationSec,
          sha256: stored.sha256,
          notes: notes ?? "",
        });
        publishEvent({ type: "data-changed" });
        return hydrateRecording(rec, settings.storageDir);
      } finally {
        indexer.unmarkInFlight(stored.storedFilename);
      }
    },

    abortUpload({ uploadId }) {
      storage.abortUpload(uploadId);
      return { aborted: true };
    },

    async updateRecording({ id, title, notes }) {
      const settings = await readSettings();
      const updated = repo.updateRecording(id, { title, notes });
      if (!updated) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Recording ${id} not found`,
        });
      }
      publishEvent({ type: "data-changed" });
      return hydrateRecording(updated, settings.storageDir);
    },

    async deleteRecording({ id, force }) {
      const rec = repo.getRecording(id);
      if (!rec) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Recording ${id} not found`,
        });
      }
      const refCount = rec.transcriptionCount ?? 0;
      if (refCount > 0 && !force) {
        return { deleted: false, referencedCount: refCount };
      }
      const settings = await readSettings();
      await storage
        .deleteStoredFile(rec.storedFilename, settings.storageDir)
        .catch(() => undefined);
      repo.deleteRecording(id);
      publishEvent({ type: "data-changed" });
      return { deleted: true, referencedCount: refCount };
    },

    async listTranscriptions({ query, status, limit }) {
      const settings = await readSettings();
      return {
        transcriptions: repo
          .listTranscriptions({ query, status, limit })
          .map((item) => hydrateTranscription(item, settings.storageDir)),
      };
    },

    async getTranscription({ id }) {
      const tr = repo.getTranscription(id);
      if (!tr) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Transcription ${id} not found`,
        });
      }
      const settings = await readSettings();
      return hydrateTranscription(tr, settings.storageDir);
    },

    async createTranscription({
      recordingId,
      title,
      meetingDate,
      speakerCountHint,
      generateSummary,
    }) {
      const rec = repo.getRecording(recordingId);
      if (!rec) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Recording ${recordingId} not found`,
        });
      }
      const settings = await readSettings();
      const tr = repo.createTranscription({
        recordingId,
        title,
        meetingDate,
        status: "queued",
        speakerCountHint: speakerCountHint ?? null,
        asrModel: `ai-sage/GigaAM-v4 (${settings.gigaamRevision})`,
        diarizationEngine: settings.diarizationEngine,
      });
      const job = repo.enqueueJob({
        kind: "transcribe",
        targetId: tr.id,
        payload: { generateSummary: generateSummary !== false },
        message: `Queued transcription: ${title}`,
      });
      publishEvent({ type: "data-changed", jobId: job.id, targetId: tr.id });
      notifyQueue();
      const { payload: _p, ...publicJob } = job;
      return { transcription: repo.getTranscription(tr.id)!, job: publicJob };
    },

    updateTranscription({ id, title, meetingDate, summaryMd, keyTopics, speakers }) {
      const updated = repo.updateTranscription(id, {
        title,
        meetingDate,
        summaryMd,
        keyTopics,
        speakers,
      });
      if (!updated) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Transcription ${id} not found`,
        });
      }
      const finalDetail =
        speakers !== undefined
          ? (repo.consolidateSameNameSpeakers(id)?.detail ?? updated)
          : updated;
      publishEvent({ type: "data-changed", targetId: id });
      return finalDetail;
    },

    updateSegment({ id, text, speakerId }) {
      const updated = repo.updateSegment(id, { text, speakerId });
      if (!updated) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Segment ${id} not found`,
        });
      }
      publishEvent({ type: "data-changed", targetId: updated.transcriptionId });
      return updated;
    },

    mergeSpeakers({ transcriptionId, sourceSpeakerIds, targetSpeakerId, targetName }) {
      const merged = repo.mergeSpeakers(transcriptionId, {
        sourceSpeakerIds,
        targetSpeakerId,
        targetName,
      });
      if (!merged) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Transcription ${transcriptionId} not found`,
        });
      }
      publishEvent({ type: "data-changed", targetId: transcriptionId });
      return merged;
    },

    upsertCommitment(input) {
      const tr = repo.getTranscription(input.transcriptionId);
      if (!tr) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Transcription ${input.transcriptionId} not found`,
        });
      }
      const item = repo.upsertCommitment(input);
      publishEvent({ type: "data-changed", targetId: input.transcriptionId });
      return item;
    },

    deleteCommitment({ id }) {
      const deleted = repo.deleteCommitment(id);
      publishEvent({ type: "data-changed" });
      return { deleted };
    },

    deleteTranscription({ id }) {
      const deleted = repo.deleteTranscription(id);
      publishEvent({ type: "data-changed", targetId: id });
      return { deleted };
    },

    regenerateSummary({ id }) {
      const tr = repo.getTranscription(id);
      if (!tr) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Transcription ${id} not found`,
        });
      }
      if (tr.segments.length === 0) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: "Cannot summarize an empty transcript",
        });
      }
      const job = repo.enqueueJob({
        kind: "summarize",
        targetId: id,
        message: `Queued summary regeneration: ${tr.title}`,
      });
      publishEvent({ type: "data-changed", jobId: job.id, targetId: id });
      notifyQueue();
      const { payload: _p, ...publicJob } = job;
      return publicJob;
    },

    retranscribe({ id, speakerCountHint, generateSummary }) {
      const tr = repo.getTranscription(id);
      if (!tr) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Transcription ${id} not found`,
        });
      }
      if (!tr.recordingId) {
        throw new experimental_PluginRpcRefusal({
          code: "invalid",
          message: "Original recording is no longer attached to this transcription",
        });
      }
      repo.updateTranscription(id, {
        status: "queued",
        errorMessage: null,
        speakerCountHint:
          speakerCountHint === undefined ? tr.speakerCountHint : speakerCountHint,
      });
      const job = repo.enqueueJob({
        kind: "transcribe",
        targetId: id,
        payload: { generateSummary: generateSummary !== false },
        message: `Queued re-transcription: ${tr.title}`,
      });
      publishEvent({ type: "data-changed", jobId: job.id, targetId: id });
      notifyQueue();
      const { payload: _p, ...publicJob } = job;
      return publicJob;
    },

    exportMarkdown({ id, locale }) {
      const tr = repo.getTranscription(id);
      if (!tr) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: `Transcription ${id} not found`,
        });
      }
      const md = formatTranscriptionMarkdown(tr, locale ?? "en");
      return {
        filename: `${tr.meetingDate}_${safeFileSlug(tr.title)}.md`,
        markdown: md,
      };
    },
  });

  // ---- CLI (`bb stt ...`) ----

  bb.cli.register(
    defineCli({
      name: "stt",
      summary: "Manage STT Center recordings, GigaAM-v4 transcriptions, and meeting summaries",
      commands: {
        doctor: cliCommand({
          summary: "Check Python environment, accelerators, and downloaded models",
          options: {
            json: { type: "boolean", description: "Emit JSON output" },
          },
          async run({ options }) {
            const settings = await readSettings();
            const report = await runner.runDoctor(
              settings,
              storage.resolveStorageDir(settings.storageDir),
            );
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(report, null, 2) + "\n" };
            }
            const lines = [
              `Platform:        ${report.platform} (${report.arch})`,
              `Storage dir:     ${report.storageDir}`,
              `Python venv:     ${report.venvExists ? "ready" : "not installed"} (${report.venvDir})`,
              `Python:          ${report.pythonVersion ?? "missing"} (${report.pythonPath ?? "-"})`,
              `Accelerator:     ${report.recommendedDevice} (CUDA=${report.cudaAvailable}, MPS=${report.mpsAvailable}, ONNX=${report.onnxAvailable})`,
              `ffmpeg:          ${report.ffmpegSource}`,
              `hf CLI / uv:     hf=${report.hfCliAvailable}, uv=${report.uvAvailable}`,
              `GigaAM-v4:       ${report.gigaamModelReady ? "ready" : "not downloaded"}`,
              `Diarization:     ${report.diarizationModelsReady ? "ready" : "not downloaded"} (sherpa-onnx=${report.sherpaOnnxAvailable}, pyannote=${report.pyannoteAvailable})`,
            ];
            if (report.notes.length > 0) {
              lines.push("", "Notes:", ...report.notes.map((n) => `- ${n}`));
            }
            return { exitCode: 0, stdout: lines.join("\n") + "\n" };
          },
        }),

        list: cliCommand({
          summary: "List transcriptions",
          options: {
            query: { type: "string", description: "Search filter" },
            limit: {
              type: "integer",
              min: 1,
              max: 200,
              default: 25,
              description: "Max rows (1-200)",
            },
            json: { type: "boolean", description: "Emit JSON output" },
          },
          async run({ options }) {
            const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 25)));
            const items = repo.listTranscriptions({
              query: options.query,
              limit,
            });
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ transcriptions: items }, null, 2) + "\n" };
            }
            if (items.length === 0) {
              return { exitCode: 0, stdout: "No transcriptions found.\n" };
            }
            const lines = items.map(
              (item) =>
                `${item.id}  ${item.meetingDate}  [${item.status}]  ${item.title}  (segments=${item.segmentCount}, agreements=${item.commitmentCount})`,
            );
            return { exitCode: 0, stdout: lines.join("\n") + "\n" };
          },
        }),

        show: cliCommand({
          summary: "Show a transcription's summary, agreements, and speaker transcript",
          positionals: [
            { name: "id", description: "Transcription ID (trn_...)", required: true },
          ],
          options: {
            locale: {
              type: "enum",
              values: ["en", "ru"],
              default: "en",
              description: "Markdown headings language",
            },
            json: { type: "boolean", description: "Emit JSON output" },
          },
          async run({ positionals, options }) {
            const tr = repo.getTranscription(positionals.id);
            if (!tr) {
              throw new PluginCliError(`Transcription ${positionals.id} not found`, {
                code: "not_found",
                hint: "Run `bb stt list` to see available transcription IDs.",
              });
            }
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(tr, null, 2) + "\n" };
            }
            return {
              exitCode: 0,
              stdout: formatTranscriptionMarkdown(tr, options.locale),
            };
          },
        }),

        recordings: cliCommand({
          summary: "List recordings stored on disk (syncs new files in storage folder)",
          options: {
            json: { type: "boolean", description: "Emit JSON output" },
          },
          async run({ options }) {
            const settings = await readSettings();
            await indexer.sync(settings.storageDir, {
              probeMissingDuration: true,
            });
            const recs = repo
              .listRecordings()
              .map((r) => hydrateRecording(r, settings.storageDir));
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ recordings: recs }, null, 2) + "\n" };
            }
            if (recs.length === 0) {
              return { exitCode: 0, stdout: "No recordings stored.\n" };
            }
            const lines = recs.map(
              (r) =>
                `${r.id}  ${r.title}  (${(r.sizeBytes / (1024 * 1024)).toFixed(1)} MB, transcripts=${r.transcriptionCount ?? 0}${r.fileExists === false ? ", missing" : ""})`,
            );
            return { exitCode: 0, stdout: lines.join("\n") + "\n" };
          },
        }),

        scan: cliCommand({
          summary: "Scan the storage folder and index audio/video files added externally",
          options: {
            json: { type: "boolean", description: "Emit JSON output" },
          },
          async run({ options }) {
            const settings = await readSettings();
            const result = await indexer.sync(settings.storageDir, {
              probeMissingDuration: true,
            });
            if (options.json) {
              return {
                exitCode: 0,
                stdout:
                  JSON.stringify(
                    {
                      storageDir: storage.resolveStorageDir(settings.storageDir),
                      ...result,
                    },
                    null,
                    2,
                  ) + "\n",
              };
            }
            const dir = storage.resolveStorageDir(settings.storageDir);
            return {
              exitCode: 0,
              stdout: `Scanned ${dir}: added=${result.added}, updated=${result.updated}, total=${result.totalOnDisk}\n`,
            };
          },
        }),

        add: cliCommand({
          summary: "Import a local audio/video file into STT Center storage and optionally transcribe it",
          positionals: [
            { name: "path", description: "Absolute local path to audio/video file", required: true },
          ],
          options: {
            title: { type: "string", description: "Recording / meeting title" },
            date: { type: "string", description: "Meeting date YYYY-MM-DD (default: today)" },
            speakers: {
              type: "integer",
              min: 1,
              max: 30,
              description: "Optional speaker count hint (1-30)",
            },
            transcribe: { type: "boolean", description: "Queue transcription immediately" },
            json: { type: "boolean", description: "Emit JSON output" },
          },
          async run({ positionals, options }) {
            const settings = await readSettings();
            const stored = await storage.importFromLocalPath(
              positionals.path,
              settings.storageDir,
            );
            indexer.markInFlight(stored.storedFilename);
            let rec: Recording;
            try {
              const durationSec = await runner.probeDuration(
                stored.absolutePath,
                settings,
              );
              const title =
                options.title?.trim() ||
                defaultTitleFromFilename(stored.originalFilename);
              const existing = repo.getRecordingByStoredFilename(
                stored.storedFilename,
              );
              rec = existing
                ? repo.updateRecording(existing.id, {
                    ...(options.title?.trim() ? { title } : {}),
                    sizeBytes: stored.sizeBytes,
                    sha256: stored.sha256,
                    durationSec: durationSec ?? existing.durationSec,
                  })!
                : repo.createRecording({
                    title,
                    originalFilename: stored.originalFilename,
                    storedFilename: stored.storedFilename,
                    mimeType: stored.mimeType,
                    sizeBytes: stored.sizeBytes,
                    durationSec,
                    sha256: stored.sha256,
                  });
            } finally {
              indexer.unmarkInFlight(stored.storedFilename);
            }
            const title = options.title?.trim() || rec.title;
            let createdTr = null;
            if (options.transcribe) {
              const meetingDate =
                options.date && /^\d{4}-\d{2}-\d{2}$/.test(options.date)
                  ? options.date
                  : new Date().toISOString().slice(0, 10);
              createdTr = repo.createTranscription({
                recordingId: rec.id,
                title,
                meetingDate,
                speakerCountHint: options.speakers ?? null,
                asrModel: `ai-sage/GigaAM-v4 (${settings.gigaamRevision})`,
                diarizationEngine: settings.diarizationEngine,
              });
              repo.enqueueJob({
                kind: "transcribe",
                targetId: createdTr.id,
                payload: { generateSummary: true },
                message: `Queued transcription: ${title}`,
              });
              notifyQueue();
            }
            publishEvent({ type: "data-changed" });
            if (options.json) {
              return {
                exitCode: 0,
                stdout:
                  JSON.stringify({ recording: rec, transcription: createdTr }, null, 2) +
                  "\n",
              };
            }
            return {
              exitCode: 0,
              stdout: createdTr
                ? `Added recording ${rec.id} and queued transcription ${createdTr.id}.\n`
                : `Added recording ${rec.id} (${rec.title}).\n`,
            };
          },
        }),

        config: cliCommand({
          summary: "Inspect or update STT Center settings",
          options: {
            set: {
              type: "string",
              description: "Update a setting as key=value (e.g. device=mps, summaryLanguage=ru)",
            },
            json: { type: "boolean", description: "Emit JSON output" },
          },
          async run({ options }) {
            if (options.set) {
              const eqIdx = options.set.indexOf("=");
              if (eqIdx <= 0) {
                throw new PluginCliError("Expected --set key=value", {
                  code: "invalid",
                });
              }
              const key = options.set.slice(0, eqIdx).trim();
              const value = options.set.slice(eqIdx + 1);
              try {
                await settingsStore.update({ [key]: value } as Parameters<
                  typeof settingsStore.update
                >[0]);
              } catch (err) {
                throw new PluginCliError(
                  err instanceof Error ? err.message : String(err),
                  { code: "invalid" },
                );
              }
              if (key === "storageDir") {
                const next = await readSettings();
                indexer.watch(next.storageDir);
                await indexer
                  .sync(next.storageDir, { probeMissingDuration: true })
                  .catch(() => undefined);
              }
              publishEvent({ type: "data-changed" });
            }
            const snap = await buildSettingsSnapshot();
            if (options.json) {
              return { exitCode: 0, stdout: JSON.stringify(snap, null, 2) + "\n" };
            }
            const lines = [
              `uiLanguage:           ${snap.uiLanguage}`,
              `storageDir:           ${snap.resolvedStorageDir}${snap.storageDir ? " (custom)" : " (default)"}`,
              `device:               ${snap.device}`,
              `gigaamRevision:       ${snap.gigaamRevision}`,
              `diarizationEngine:    ${snap.diarizationEngine}`,
              `downloadMethod:       ${snap.downloadMethod}`,
              `hfEndpoint:           ${snap.hfEndpoint || "(default)"}`,
              `hfToken:              ${snap.hasHfToken ? "[set]" : "[not set]"}`,
              `summaryProviderMode:  ${snap.summaryProviderMode}`,
              `summaryBbProvider:    ${snap.summaryBbProvider || "(auto)"}`,
              `summaryBbModel:       ${snap.summaryBbModel || "(default)"}`,
              `summaryApiBaseUrl:    ${snap.summaryApiBaseUrl || "(not set)"}`,
              `summaryApiKey:        ${snap.hasSummaryApiKey ? "[set]" : "[not set]"}`,
              `summaryApiModel:      ${snap.summaryApiModel || "(not set)"}`,
              `summaryLanguage:      ${snap.summaryLanguage}`,
            ];
            return { exitCode: 0, stdout: lines.join("\n") + "\n" };
          },
        }),
      },
    }),
  );

  bb.onDispose(() => {
    for (const ctrl of activeJobControllers.values()) {
      ctrl.abort();
    }
    activeJobControllers.clear();
    indexer.dispose();
    runner.dispose();
    storage.dispose();
  });

  bb.log.info(`STT Center ready (dataDir=${pluginDataDir})`);
}
