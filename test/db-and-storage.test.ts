import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import {
  formatTranscriptionMarkdown,
  STT_MIGRATIONS,
  SttRepository,
} from "../src/db.ts";
import { RecordingStorage } from "../src/storage.ts";

function createTestRepo(): { repo: SttRepository; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "stt-db-test-"));
  const db = new Database(path.join(dir, "test.db"));
  for (const sql of STT_MIGRATIONS) {
    db.exec(sql);
  }
  return {
    repo: new SttRepository(db),
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("SttRepository", () => {
  it("manages recordings, transcriptions, segments, speaker names, and commitments", () => {
    const { repo, cleanup } = createTestRepo();
    try {
      const rec = repo.createRecording({
        title: "Product Sync",
        originalFilename: "sync.m4a",
        storedFilename: "123_sync.m4a",
        mimeType: "audio/mp4",
        sizeBytes: 2048,
        durationSec: 125.4,
        sha256: "abc123",
      });
      assert.equal(rec.title, "Product Sync");
      assert.equal(rec.transcriptionCount, 0);

      const tr = repo.createTranscription({
        recordingId: rec.id,
        title: "Weekly Product Sync",
        meetingDate: "2026-11-28",
        speakerCountHint: 2,
      });
      assert.equal(tr.status, "queued");
      assert.equal(repo.getRecording(rec.id)?.transcriptionCount, 1);

      repo.replaceSegments(tr.id, [
        {
          speakerId: "SPEAKER_00",
          startSec: 0,
          endSec: 12.5,
          text: "Давайте запустим релиз в пятницу.",
        },
        {
          speakerId: "SPEAKER_01",
          startSec: 13.0,
          endSec: 25.0,
          text: "Договорились, я подготовлю changelog до четверга.",
        },
      ]);

      repo.updateTranscription(tr.id, {
        status: "completed",
        language: "ru",
        speakers: { SPEAKER_00: "Алексей", SPEAKER_01: "Мария" },
        summaryMd: "Обсудили дату релиза и подготовку документации.",
        keyTopics: ["Релиз", "Документация"],
      });

      const cmt = repo.upsertCommitment({
        transcriptionId: tr.id,
        kind: "promise",
        owner: "Мария",
        recipient: "Алексей",
        description: "Подготовить changelog до четверга",
        dueText: "Четверг",
        sourceStartSec: 13.0,
      });
      assert.equal(cmt.done, false);

      // Toggle done and verify openCommitmentCount updates
      repo.upsertCommitment({
        id: cmt.id,
        transcriptionId: tr.id,
        kind: "promise",
        owner: "Мария",
        recipient: "Алексей",
        description: "Подготовить changelog до четверга",
        dueText: "Четверг",
        sourceStartSec: 13.0,
        done: true,
      });

      const detail = repo.getTranscription(tr.id)!;
      assert.equal(detail.segments.length, 2);
      assert.equal(detail.commitments.length, 1);
      assert.equal(detail.commitments[0].done, true);
      assert.equal(detail.openCommitmentCount, 0);

      // Search matches segment text & commitments
      const found = repo.listTranscriptions({ query: "changelog" });
      assert.equal(found.length, 1);
      assert.equal(found[0].id, tr.id);

      // Markdown export renders renamed speakers & commitments in RU and EN
      const mdRu = formatTranscriptionMarkdown(detail, "ru");
      assert.match(mdRu, /## Договорённости и обещания/);
      assert.match(mdRu, /Мария → Алексей/);
      assert.match(mdRu, /\[00:13 – 00:25\] Мария/);

      const mdEn = formatTranscriptionMarkdown(detail, "en");
      assert.match(mdEn, /## Agreements & Promises/);

      // Deleting recording preserves transcript with recordingId = null
      repo.deleteRecording(rec.id);
      const afterDel = repo.getTranscription(tr.id)!;
      assert.equal(afterDel.recordingId, null);
      assert.equal(afterDel.segments.length, 2);
    } finally {
      cleanup();
    }
  });

  it("recovers interrupted running jobs on restart", () => {
    const { repo, cleanup } = createTestRepo();
    try {
      const tr = repo.createTranscription({
        recordingId: null,
        title: "Interrupted",
        meetingDate: "2026-11-28",
        status: "running",
      });
      const job = repo.enqueueJob({ kind: "transcribe", targetId: tr.id });
      repo.updateJob(job.id, { status: "running", progress: 40 });
      assert.equal(repo.countActiveJobs(), 1);

      const recovered = repo.recoverInterruptedJobs();
      assert.equal(recovered, 1);
      assert.equal(repo.countActiveJobs(), 0);
      assert.equal(repo.getJob(job.id)?.status, "failed");
      assert.equal(repo.getTranscription(tr.id)?.status, "failed");
    } finally {
      cleanup();
    }
  });

  it("merges speakers manually and automatically consolidates same-name speakers", () => {
    const { repo, cleanup } = createTestRepo();
    try {
      const tr = repo.createTranscription({
        recordingId: null,
        title: "Daily Standup",
        meetingDate: "2026-11-30",
        status: "completed",
      });
      repo.replaceSegments(tr.id, [
        { speakerId: "SPEAKER_00", startSec: 0, endSec: 5, text: "Привет." },
        { speakerId: "SPEAKER_01", startSec: 5.5, endSec: 10, text: "Продолжаю фразу." },
        { speakerId: "SPEAKER_02", startSec: 15, endSec: 25, text: "Другой спикер." },
        { speakerId: "SPEAKER_03", startSec: 25.4, endSec: 30, text: "Ещё мысль." },
      ]);
      repo.upsertCommitment({
        transcriptionId: tr.id,
        kind: "promise",
        owner: "SPEAKER_01",
        recipient: "SPEAKER_02",
        description: "Проверить логи",
      });

      // Manual merge: SPEAKER_01 -> SPEAKER_00 should coalesce adjacent turns (gap 0.5s <= 1.5s)
      const afterManual = repo.mergeSpeakers(tr.id, {
        sourceSpeakerIds: ["SPEAKER_01"],
        targetSpeakerId: "SPEAKER_00",
        targetName: "Алексей",
      })!;
      assert.equal(Object.keys(afterManual.speakers).length, 3);
      assert.equal(afterManual.speakers.SPEAKER_00, "Алексей");
      assert.equal(afterManual.segments.length, 3);
      assert.equal(afterManual.segments[0].text, "Привет. Продолжаю фразу.");
      assert.equal(afterManual.segments[0].endSec, 10);
      assert.equal(afterManual.commitments[0].owner, "Алексей");

      // Automatic merge on same name (case-insensitive)
      repo.updateTranscription(tr.id, {
        speakers: {
          ...afterManual.speakers,
          SPEAKER_02: "Антон",
          SPEAKER_03: "антон",
        },
      });
      const consolidated = repo.consolidateSameNameSpeakers(tr.id)!;
      assert.equal(consolidated.mergedCount, 1);
      assert.equal(Object.keys(consolidated.detail.speakers).length, 2);
      // SPEAKER_02 had 10s vs SPEAKER_03 4.6s, so SPEAKER_02 is kept as target
      assert.equal(consolidated.detail.speakers.SPEAKER_02, "Антон");
      assert.equal(consolidated.detail.segments.length, 2);
      assert.equal(
        consolidated.detail.segments[1].text,
        "Другой спикер. Ещё мысль.",
      );
    } finally {
      cleanup();
    }
  });

  it("exposes linkedTranscriptions on recordings and preserves duration after recording deletion", () => {
    const { repo, cleanup } = createTestRepo();
    try {
      const recUsed = repo.createRecording({
        title: "Daily sync audio",
        originalFilename: "daily.aac",
        storedFilename: "daily.aac",
        mimeType: "audio/aac",
        sizeBytes: 2_000_000,
        durationSec: 120.5,
        sha256: "hash_used",
      });
      const recUnused = repo.createRecording({
        title: "Unused memo",
        originalFilename: "memo.aac",
        storedFilename: "memo.aac",
        mimeType: "audio/aac",
        sizeBytes: 500_000,
        durationSec: 30,
        sha256: "hash_unused",
      });

      const tr = repo.createTranscription({
        recordingId: recUsed.id,
        title: "Ops daily",
        meetingDate: "2026-12-01",
        status: "completed",
      });
      repo.replaceSegments(tr.id, [
        { speakerId: "SPEAKER_00", startSec: 0, endSec: 45.2, text: "Привет." },
        { speakerId: "SPEAKER_01", startSec: 46, endSec: 118.4, text: "Готово." },
      ]);

      const recs = repo.listRecordings();
      const usedRow = recs.find((r) => r.id === recUsed.id)!;
      const unusedRow = recs.find((r) => r.id === recUnused.id)!;
      assert.equal(usedRow.transcriptionCount, 1);
      assert.equal(usedRow.linkedTranscriptions?.length, 1);
      assert.equal(usedRow.linkedTranscriptions?.[0].id, tr.id);
      assert.equal(usedRow.linkedTranscriptions?.[0].title, "Ops daily");
      assert.equal(unusedRow.transcriptionCount, 0);
      assert.deepEqual(unusedRow.linkedTranscriptions, []);

      const beforeDelete = repo.getTranscription(tr.id)!;
      assert.equal(beforeDelete.recordingExists, true);
      assert.equal(beforeDelete.recordingFilename, "daily.aac");
      assert.equal(beforeDelete.recordingSizeBytes, 2_000_000);
      assert.equal(beforeDelete.durationSec, 120.5);

      // Deleting the recording keeps transcript text and falls back duration to max segment endSec
      repo.deleteRecording(recUsed.id);
      const afterDelete = repo.getTranscription(tr.id)!;
      assert.equal(afterDelete.recordingId, null);
      assert.equal(afterDelete.recordingExists, false);
      assert.equal(afterDelete.recordingFilename, null);
      assert.equal(afterDelete.recordingSizeBytes, null);
      assert.equal(afterDelete.durationSec, 118.4);
      assert.equal(afterDelete.segments.length, 2);
    } finally {
      cleanup();
    }
  });
});

describe("RecordingStorage", () => {
  it("imports local files and supports chunked browser upload", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "stt-storage-test-"));
    try {
      const storage = new RecordingStorage(path.join(tmpDir, "plugin-data"));
      const srcAudio = path.join(tmpDir, "sample.wav");
      const content = Buffer.from("RIFF0000WAVEfmt mock audio bytes");
      writeFileSync(srcAudio, content);

      const imported = await storage.importFromLocalPath(srcAudio);
      assert.equal(imported.originalFilename, "sample.wav");
      assert.equal(imported.sizeBytes, content.length);
      assert.equal(imported.mimeType, "audio/wav");
      assert.equal(storage.fileExists(imported.storedFilename), true);

      // Chunked upload
      const { uploadId } = storage.initUpload({
        filename: "meeting.mp4",
        sizeBytes: content.length,
      });
      await storage.appendUploadChunk(
        uploadId,
        content.subarray(0, 10).toString("base64"),
      );
      await storage.appendUploadChunk(
        uploadId,
        content.subarray(10).toString("base64"),
      );
      const uploaded = await storage.finalizeUpload(uploadId);
      assert.equal(uploaded.sizeBytes, content.length);
      assert.equal(uploaded.sha256, imported.sha256);
      assert.equal(uploaded.mimeType, "video/mp4");

      // Path traversal rejection
      assert.throws(() => storage.resolveFilePath("../escape.wav"));

      // Unsupported extension rejection
      assert.throws(() => storage.initUpload({ filename: "notes.txt" }));

      // Delete stored file
      assert.equal(await storage.deleteStoredFile(imported.storedFilename), true);
      assert.equal(storage.fileExists(imported.storedFilename), false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
