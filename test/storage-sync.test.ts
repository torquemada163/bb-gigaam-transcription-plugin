import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { STT_MIGRATIONS, SttRepository } from "../src/db.ts";
import { RecordingStorage } from "../src/storage.ts";
import { StorageIndexer } from "../src/storage-sync.ts";

function setupFixture() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "stt-sync-test-"));
  const db = new Database(path.join(tmpDir, "test.db"));
  for (const sql of STT_MIGRATIONS) {
    db.exec(sql);
  }
  const repo = new SttRepository(db);
  const storage = new RecordingStorage(path.join(tmpDir, "plugin-data"));
  const customDir = path.join(tmpDir, "external-recordings");
  mkdirSync(customDir, { recursive: true });
  return {
    tmpDir,
    customDir,
    repo,
    storage,
    cleanup: () => {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("StorageIndexer", () => {
  it("indexes external audio/video files and ignores unsupported, hidden, empty files, and subdirectories", async () => {
    const { customDir, repo, storage, cleanup } = setupFixture();
    try {
      writeFileSync(
        path.join(customDir, "Telemost_2026-11-30_10-00-00.aac"),
        Buffer.from("fake-aac-audio-stream-bytes"),
      );
      writeFileSync(path.join(customDir, ".DS_Store"), Buffer.from("junk"));
      writeFileSync(path.join(customDir, ".importing_123.part"), Buffer.from("part"));
      writeFileSync(path.join(customDir, "notes.txt"), Buffer.from("hello"));
      writeFileSync(path.join(customDir, "empty.mp3"), Buffer.alloc(0));
      mkdirSync(path.join(customDir, "nested.mp4"));

      let changedCalls = 0;
      const indexer = new StorageIndexer({
        repo,
        storage,
        probeDuration: async () => 42.5,
        onChanged: () => {
          changedCalls++;
        },
      });

      const first = await indexer.sync(customDir, { probeMissingDuration: true });
      assert.equal(first.added, 1);
      assert.equal(first.updated, 0);
      assert.equal(first.totalOnDisk, 1);
      assert.equal(changedCalls, 1);

      const recs = repo.listRecordings();
      assert.equal(recs.length, 1);
      assert.equal(recs[0].title, "Telemost_2026-11-30_10-00-00");
      assert.equal(recs[0].storedFilename, "Telemost_2026-11-30_10-00-00.aac");
      assert.equal(recs[0].mimeType, "audio/aac");
      assert.equal(recs[0].durationSec, 42.5);
      assert.ok(recs[0].sha256.length === 64);

      // Second sync without changes should be a no-op
      const second = await indexer.sync(customDir, { probeMissingDuration: true });
      assert.equal(second.added, 0);
      assert.equal(second.updated, 0);
      assert.equal(second.totalOnDisk, 1);
      assert.equal(changedCalls, 1);

      indexer.dispose();
    } finally {
      cleanup();
    }
  });

  it("refreshes size, hash, and duration when a file grows (e.g. OBS finishes recording)", async () => {
    const { customDir, repo, storage, cleanup } = setupFixture();
    try {
      const target = path.join(customDir, "meeting.aac");
      writeFileSync(target, Buffer.from("initial-chunk"));

      let probeValue: number | null = null;
      const indexer = new StorageIndexer({
        repo,
        storage,
        probeDuration: async () => probeValue,
      });

      const first = await indexer.sync(customDir);
      assert.equal(first.added, 1);
      const initialRec = repo.getRecordingByStoredFilename("meeting.aac")!;
      assert.equal(initialRec.durationSec, null);
      const initialHash = initialRec.sha256;

      // Simulate OBS finishing writing more bytes to the same file
      writeFileSync(target, Buffer.from("initial-chunk-plus-finalized-meeting-audio"));
      probeValue = 185.2;

      const second = await indexer.sync(customDir);
      assert.equal(second.added, 0);
      assert.equal(second.updated, 1);

      const refreshed = repo.getRecordingByStoredFilename("meeting.aac")!;
      assert.equal(refreshed.id, initialRec.id);
      assert.equal(refreshed.durationSec, 185.2);
      assert.notEqual(refreshed.sha256, initialHash);
      assert.equal(
        refreshed.sizeBytes,
        Buffer.byteLength("initial-chunk-plus-finalized-meeting-audio"),
      );

      indexer.dispose();
    } finally {
      cleanup();
    }
  });

  it("skips in-flight files and avoids duplicating files already inside storageDir on import", async () => {
    const { customDir, repo, storage, cleanup } = setupFixture();
    try {
      const filePath = path.join(customDir, "existing_in_storage.m4a");
      writeFileSync(filePath, Buffer.from("m4a-data-content"));

      const indexer = new StorageIndexer({
        repo,
        storage,
        probeDuration: async () => 12,
      });

      indexer.markInFlight("existing_in_storage.m4a");
      const skippedRes = await indexer.sync(customDir);
      assert.equal(skippedRes.added, 0);
      assert.equal(skippedRes.skipped, 1);
      indexer.unmarkInFlight("existing_in_storage.m4a");

      // Importing a file that already lives in storageDir indexes it in-place without copying
      const imported = await storage.importFromLocalPath(filePath, customDir);
      assert.equal(imported.storedFilename, "existing_in_storage.m4a");
      assert.equal(imported.absolutePath, filePath);

      const onDisk = await storage.listSupportedFilesOnDisk(customDir);
      assert.equal(onDisk.length, 1);

      indexer.dispose();
    } finally {
      cleanup();
    }
  });
});
