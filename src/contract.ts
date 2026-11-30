import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  sttPublicSettingsSchema,
  sttSettingsPatchSchema,
} from "./settings.ts";
import {
  commitmentKindSchema,
  commitmentSchema,
  doctorReportSchema,
  jobSchema,
  recordingSchema,
  segmentSchema,
  transcriptionDetailSchema,
  transcriptionStatusSchema,
  transcriptionSummarySchema,
  uiLanguageSchema,
} from "./types.ts";

export const sttSettingsSnapshotSchema = sttPublicSettingsSchema.extend({
  resolvedStorageDir: z.string(),
  defaultStorageDir: z.string(),
  hasHfToken: z.boolean(),
  hasSummaryApiKey: z.boolean(),
  platform: z.string(),
});
export type SttSettingsSnapshot = z.infer<typeof sttSettingsSnapshotSchema>;

export const sttRpcContract = defineRpcContract({
  // ---- Overview & Settings ----
  getOverview: {
    input: z.null(),
    output: z.object({
      activeJobCount: z.number().int().nonnegative(),
      recordingCount: z.number().int().nonnegative(),
      transcriptionCount: z.number().int().nonnegative(),
      uiLanguage: uiLanguageSchema,
      storageDir: z.string(),
      summaryProviderMode: z.string(),
      diarizationEngine: z.string(),
      gigaamRevision: z.string(),
      device: z.string(),
    }),
  },
  getSettings: {
    input: z.null(),
    output: sttSettingsSnapshotSchema,
  },
  updateSettings: {
    input: sttSettingsPatchSchema,
    output: sttSettingsSnapshotSchema,
  },
  pickStorageDirectory: {
    input: z
      .object({
        prompt: z.string().max(200).optional(),
      })
      .strict(),
    output: z.object({
      supported: z.boolean(),
      cancelled: z.boolean(),
      path: z.string().nullable(),
    }),
  },
  openStorageDirectory: {
    input: z.null(),
    output: z.object({
      opened: z.boolean(),
      path: z.string(),
    }),
  },
  setUiLanguage: {
    input: z.object({ language: uiLanguageSchema }).strict(),
    output: z.object({ uiLanguage: uiLanguageSchema }),
  },

  // ---- Environment & Jobs ----
  runDoctor: {
    input: z.null(),
    output: doctorReportSchema,
  },
  setupPythonEnv: {
    input: z.object({ installPyannote: z.boolean().optional() }).strict(),
    output: jobSchema,
  },
  downloadModels: {
    input: z
      .object({
        includeDiarization: z.boolean().optional(),
      })
      .strict(),
    output: jobSchema,
  },
  listJobs: {
    input: z.object({ limit: z.number().int().min(1).max(100).optional() }).strict(),
    output: z.object({ jobs: z.array(jobSchema) }),
  },
  cancelJob: {
    input: z.object({ jobId: z.string().min(1) }).strict(),
    output: z.object({ cancelled: z.boolean() }),
  },

  // ---- Recordings Storage ----
  listRecordings: {
    input: z.object({ query: z.string().optional() }).strict(),
    output: z.object({ recordings: z.array(recordingSchema) }),
  },
  scanStorage: {
    input: z.null(),
    output: z.object({
      added: z.number().int().nonnegative(),
      updated: z.number().int().nonnegative(),
      totalOnDisk: z.number().int().nonnegative(),
      skipped: z.number().int().nonnegative(),
    }),
  },
  pickLocalFile: {
    input: z.null(),
    output: z.object({
      supported: z.boolean(),
      cancelled: z.boolean(),
      path: z.string().nullable(),
    }),
  },
  importLocalRecording: {
    input: z
      .object({
        sourcePath: z.string().min(1),
        title: z.string().trim().max(200).optional(),
        notes: z.string().max(4000).optional(),
      })
      .strict(),
    output: recordingSchema,
  },
  initUpload: {
    input: z
      .object({
        filename: z.string().min(1).max(300),
        mimeType: z.string().max(200).optional(),
        sizeBytes: z.number().int().nonnegative().optional(),
      })
      .strict(),
    output: z.object({ uploadId: z.string() }),
  },
  uploadChunk: {
    input: z
      .object({
        uploadId: z.string().min(1),
        chunkBase64: z.string().min(1),
      })
      .strict(),
    output: z.object({ receivedBytes: z.number().int().nonnegative() }),
  },
  completeUpload: {
    input: z
      .object({
        uploadId: z.string().min(1),
        title: z.string().trim().max(200).optional(),
        notes: z.string().max(4000).optional(),
      })
      .strict(),
    output: recordingSchema,
  },
  abortUpload: {
    input: z.object({ uploadId: z.string().min(1) }).strict(),
    output: z.object({ aborted: z.boolean() }),
  },
  updateRecording: {
    input: z
      .object({
        id: z.string().min(1),
        title: z.string().trim().min(1).max(200).optional(),
        notes: z.string().max(4000).optional(),
      })
      .strict(),
    output: recordingSchema,
  },
  deleteRecording: {
    input: z
      .object({
        id: z.string().min(1),
        force: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      deleted: z.boolean(),
      referencedCount: z.number().int().nonnegative(),
    }),
  },

  // ---- Transcriptions ----
  listTranscriptions: {
    input: z
      .object({
        query: z.string().optional(),
        status: z.union([transcriptionStatusSchema, z.literal("all")]).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      })
      .strict(),
    output: z.object({ transcriptions: z.array(transcriptionSummarySchema) }),
  },
  getTranscription: {
    input: z.object({ id: z.string().min(1) }).strict(),
    output: transcriptionDetailSchema,
  },
  createTranscription: {
    input: z
      .object({
        recordingId: z.string().min(1),
        title: z.string().trim().min(1).max(200),
        meetingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        speakerCountHint: z.number().int().min(1).max(30).nullable().optional(),
        generateSummary: z.boolean().optional(),
      })
      .strict(),
    output: z.object({
      transcription: transcriptionDetailSchema,
      job: jobSchema,
    }),
  },
  updateTranscription: {
    input: z
      .object({
        id: z.string().min(1),
        title: z.string().trim().min(1).max(200).optional(),
        meetingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        summaryMd: z.string().max(100_000).optional(),
        keyTopics: z.array(z.string().max(300)).max(50).optional(),
        speakers: z.record(z.string(), z.string().max(120)).optional(),
      })
      .strict(),
    output: transcriptionDetailSchema,
  },
  updateSegment: {
    input: z
      .object({
        id: z.string().min(1),
        text: z.string().max(20_000).optional(),
        speakerId: z.string().min(1).max(120).optional(),
      })
      .strict(),
    output: segmentSchema,
  },
  mergeSpeakers: {
    input: z
      .object({
        transcriptionId: z.string().min(1),
        sourceSpeakerIds: z.array(z.string().min(1).max(120)).min(1),
        targetSpeakerId: z.string().min(1).max(120),
        targetName: z.string().max(120).optional(),
      })
      .strict(),
    output: transcriptionDetailSchema,
  },
  upsertCommitment: {
    input: z
      .object({
        id: z.string().optional(),
        transcriptionId: z.string().min(1),
        kind: commitmentKindSchema,
        owner: z.string().max(160),
        recipient: z.string().max(160),
        description: z.string().trim().min(1).max(2000),
        dueText: z.string().max(200).nullable().optional(),
        sourceStartSec: z.number().nonnegative().nullable().optional(),
        done: z.boolean().optional(),
      })
      .strict(),
    output: commitmentSchema,
  },
  deleteCommitment: {
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({ deleted: z.boolean() }),
  },
  deleteTranscription: {
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({ deleted: z.boolean() }),
  },
  regenerateSummary: {
    input: z.object({ id: z.string().min(1) }).strict(),
    output: jobSchema,
  },
  retranscribe: {
    input: z
      .object({
        id: z.string().min(1),
        speakerCountHint: z.number().int().min(1).max(30).nullable().optional(),
        generateSummary: z.boolean().optional(),
      })
      .strict(),
    output: jobSchema,
  },
  exportMarkdown: {
    input: z
      .object({
        id: z.string().min(1),
        locale: z.enum(["en", "ru"]).optional(),
      })
      .strict(),
    output: z.object({
      filename: z.string(),
      markdown: z.string(),
    }),
  },
});
