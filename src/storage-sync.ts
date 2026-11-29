import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import type { SttRepository } from "./db.ts";
import {
  computeFileSha256,
  isSupportedMediaFile,
  type RecordingStorage,
} from "./storage.ts";

export interface StorageSyncResult {
  added: number;
  updated: number;
  totalOnDisk: number;
  skipped: number;
}

export interface StorageSyncOptions {
  /** Skip filesystem scan if the same folder was synced within this window (ms). */
  onlyIfStaleMs?: number;
  /** Re-probe duration for already indexed files that currently have durationSec === null. */
  probeMissingDuration?: boolean;
}

function defaultTitleFromFilename(filename: string): string {
  const stem = path.basename(filename, path.extname(filename)).trim();
  return stem || "Recording";
}

export class StorageIndexer {
  private readonly repo: SttRepository;
  private readonly storage: RecordingStorage;
  private readonly probeDuration: (filePath: string) => Promise<number | null>;
  private readonly onChanged?: () => void;
  private readonly onWarn?: (msg: string) => void;
  private readonly watchDebounceMs: number;

  private readonly inFlightFilenames = new Set<string>();
  private activeSync: Promise<StorageSyncResult> | null = null;
  private lastSyncDir: string | null = null;
  private lastSyncAt = 0;
  private lastResult: StorageSyncResult = {
    added: 0,
    updated: 0,
    totalOnDisk: 0,
    skipped: 0,
  };

  private watcher: FSWatcher | null = null;
  private watchedDir: string | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: {
    repo: SttRepository;
    storage: RecordingStorage;
    probeDuration: (filePath: string) => Promise<number | null>;
    onChanged?: () => void;
    onWarn?: (msg: string) => void;
    watchDebounceMs?: number;
  }) {
    this.repo = options.repo;
    this.storage = options.storage;
    this.probeDuration = options.probeDuration;
    this.onChanged = options.onChanged;
    this.onWarn = options.onWarn;
    this.watchDebounceMs = options.watchDebounceMs ?? 2500;
  }

  markInFlight(storedFilename: string): void {
    this.inFlightFilenames.add(storedFilename);
  }

  unmarkInFlight(storedFilename: string): void {
    this.inFlightFilenames.delete(storedFilename);
  }

  async sync(
    configuredDir?: string,
    options?: StorageSyncOptions,
  ): Promise<StorageSyncResult> {
    if (this.disposed) {
      return { added: 0, updated: 0, totalOnDisk: 0, skipped: 0 };
    }

    const resolvedDir = this.storage.resolveStorageDir(configuredDir);
    if (
      options?.onlyIfStaleMs &&
      !this.activeSync &&
      this.lastSyncDir === resolvedDir &&
      Date.now() - this.lastSyncAt < options.onlyIfStaleMs
    ) {
      return this.lastResult;
    }

    if (this.activeSync) {
      // Join the in-flight pass; if the caller asked for a fresh manual scan, run one more pass after.
      const prev = await this.activeSync;
      if (options?.onlyIfStaleMs) {
        return prev;
      }
    }

    const runPromise = this.runSyncPass(
      resolvedDir,
      configuredDir,
      Boolean(options?.probeMissingDuration),
    );
    this.activeSync = runPromise;
    try {
      const result = await runPromise;
      this.lastSyncDir = resolvedDir;
      this.lastSyncAt = Date.now();
      this.lastResult = result;
      return result;
    } finally {
      if (this.activeSync === runPromise) {
        this.activeSync = null;
      }
    }
  }

  private async runSyncPass(
    _resolvedDir: string,
    configuredDir: string | undefined,
    probeMissingDuration: boolean,
  ): Promise<StorageSyncResult> {
    const files = await this.storage.listSupportedFilesOnDisk(configuredDir);
    let added = 0;
    let updated = 0;
    let skipped = 0;

    for (const file of files) {
      if (this.disposed) break;
      if (this.inFlightFilenames.has(file.filename)) {
        skipped++;
        continue;
      }

      const existing = this.repo.getRecordingByStoredFilename(file.filename);
      if (!existing) {
        try {
          const sha256 = await computeFileSha256(file.absolutePath);
          const durationSec = await this.probeDuration(file.absolutePath).catch(
            () => null,
          );
          // Re-check in case an explicit import/upload registered the same file concurrently.
          if (
            this.inFlightFilenames.has(file.filename) ||
            this.repo.getRecordingByStoredFilename(file.filename)
          ) {
            skipped++;
            continue;
          }
          this.repo.createRecording({
            title: defaultTitleFromFilename(file.filename),
            originalFilename: file.filename,
            storedFilename: file.filename,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
            durationSec,
            sha256,
            notes: "",
            createdAt: file.createdAt,
          });
          added++;
        } catch (err) {
          skipped++;
          this.onWarn?.(
            `Skipped indexing "${file.filename}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        continue;
      }

      const sizeChanged = existing.sizeBytes !== file.sizeBytes;
      const shouldProbeMissing =
        existing.durationSec === null && probeMissingDuration;

      if (sizeChanged) {
        try {
          const sha256 = await computeFileSha256(file.absolutePath);
          const durationSec = await this.probeDuration(file.absolutePath).catch(
            () => existing.durationSec,
          );
          this.repo.updateRecording(existing.id, {
            sizeBytes: file.sizeBytes,
            sha256,
            durationSec,
          });
          updated++;
        } catch (err) {
          this.onWarn?.(
            `Failed to refresh indexed file "${file.filename}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (shouldProbeMissing) {
        const durationSec = await this.probeDuration(file.absolutePath).catch(
          () => null,
        );
        if (durationSec !== null && durationSec > 0) {
          this.repo.updateRecording(existing.id, { durationSec });
          updated++;
        }
      }
    }

    if ((added > 0 || updated > 0) && !this.disposed) {
      this.onChanged?.();
    }

    return {
      added,
      updated,
      totalOnDisk: files.length,
      skipped,
    };
  }

  watch(configuredDir?: string): void {
    if (this.disposed) return;
    let resolvedDir: string;
    try {
      resolvedDir = this.storage.resolveStorageDir(configuredDir);
    } catch {
      return;
    }

    if (this.watcher && this.watchedDir === resolvedDir) {
      return;
    }

    this.stopWatcher();

    try {
      const watcher = watch(
        resolvedDir,
        { persistent: false },
        (_eventType, filename) => {
          if (this.disposed) return;
          if (filename) {
            const name = filename.toString();
            if (name.startsWith(".") || !isSupportedMediaFile(name)) {
              return;
            }
          }
          this.scheduleDebouncedSync(configuredDir);
        },
      );
      watcher.on("error", (err) => {
        this.onWarn?.(
          `Storage watcher error for ${resolvedDir}: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.stopWatcher();
      });
      this.watcher = watcher;
      this.watchedDir = resolvedDir;
    } catch (err) {
      this.onWarn?.(
        `Could not start storage directory watcher for ${resolvedDir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private scheduleDebouncedSync(configuredDir?: string): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.disposed) return;
      void this.sync(configuredDir, { probeMissingDuration: true }).catch(
        (err) => {
          this.onWarn?.(
            `Background storage sync failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        },
      );
    }, this.watchDebounceMs);
  }

  private stopWatcher(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
      this.watchedDir = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopWatcher();
  }
}
