import { z } from "zod";

export const uiLanguageSchema = z.enum(["auto", "en", "ru"]);
export type UiLanguage = z.infer<typeof uiLanguageSchema>;

export const deviceModeSchema = z.enum(["auto", "mps", "cuda", "cpu", "onnx"]);
export type DeviceMode = z.infer<typeof deviceModeSchema>;

export const gigaamRevisionSchema = z.enum(["rnnt", "ctc"]);
export type GigaamRevision = z.infer<typeof gigaamRevisionSchema>;

export const diarizationEngineSchema = z.enum([
  "sherpa-onnx",
  "pyannote",
  "none",
]);
export type DiarizationEngine = z.infer<typeof diarizationEngineSchema>;

export const downloadMethodSchema = z.enum([
  "auto",
  "hf-cli",
  "hf-hub",
  "github",
]);
export type DownloadMethod = z.infer<typeof downloadMethodSchema>;

export const summaryProviderModeSchema = z.enum([
  "bb-provider",
  "openai-compatible",
  "disabled",
]);
export type SummaryProviderMode = z.infer<typeof summaryProviderModeSchema>;

export const summaryLanguageSchema = z.enum(["auto", "ru", "en"]);
export type SummaryLanguage = z.infer<typeof summaryLanguageSchema>;

export const transcriptionStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type TranscriptionStatus = z.infer<typeof transcriptionStatusSchema>;

export const commitmentKindSchema = z.enum([
  "agreement",
  "promise",
  "action_item",
]);
export type CommitmentKind = z.infer<typeof commitmentKindSchema>;

export const jobKindSchema = z.enum([
  "transcribe",
  "summarize",
  "download_models",
  "setup_env",
]);
export type JobKind = z.infer<typeof jobKindSchema>;

export const jobStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);
export type JobStatus = z.infer<typeof jobStatusSchema>;

export const linkedTranscriptionRefSchema = z.object({
  id: z.string(),
  title: z.string(),
  meetingDate: z.string(),
  status: transcriptionStatusSchema,
});
export type LinkedTranscriptionRef = z.infer<
  typeof linkedTranscriptionRefSchema
>;

export const recordingSchema = z.object({
  id: z.string(),
  title: z.string(),
  originalFilename: z.string(),
  storedFilename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  durationSec: z.number().nonnegative().nullable(),
  sha256: z.string(),
  notes: z.string(),
  createdAt: z.string(),
  transcriptionCount: z.number().int().nonnegative().optional(),
  linkedTranscriptions: z.array(linkedTranscriptionRefSchema).optional(),
  fileExists: z.boolean().optional(),
});
export type Recording = z.infer<typeof recordingSchema>;

export const segmentSchema = z.object({
  id: z.string(),
  transcriptionId: z.string(),
  seq: z.number().int().nonnegative(),
  speakerId: z.string(),
  startSec: z.number().nonnegative(),
  endSec: z.number().nonnegative(),
  text: z.string(),
  edited: z.boolean(),
});
export type Segment = z.infer<typeof segmentSchema>;

export const commitmentSchema = z.object({
  id: z.string(),
  transcriptionId: z.string(),
  kind: commitmentKindSchema,
  owner: z.string(),
  recipient: z.string(),
  description: z.string(),
  dueText: z.string().nullable(),
  sourceStartSec: z.number().nonnegative().nullable(),
  done: z.boolean(),
  createdAt: z.string(),
});
export type Commitment = z.infer<typeof commitmentSchema>;

export const transcriptionSummarySchema = z.object({
  id: z.string(),
  recordingId: z.string().nullable(),
  recordingTitle: z.string().nullable(),
  recordingFilename: z.string().nullable().optional(),
  recordingSizeBytes: z.number().int().nonnegative().nullable().optional(),
  recordingExists: z.boolean(),
  title: z.string(),
  meetingDate: z.string(),
  status: transcriptionStatusSchema,
  language: z.string().nullable(),
  speakerCountHint: z.number().int().positive().nullable(),
  speakers: z.record(z.string(), z.string()),
  summaryMd: z.string(),
  keyTopics: z.array(z.string()),
  errorMessage: z.string().nullable(),
  asrModel: z.string(),
  diarizationEngine: z.string(),
  segmentCount: z.number().int().nonnegative(),
  commitmentCount: z.number().int().nonnegative(),
  openCommitmentCount: z.number().int().nonnegative(),
  durationSec: z.number().nonnegative().nullable(),
  activeJobStage: z.string().nullable(),
  activeJobProgress: z.number().min(0).max(100).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TranscriptionListItem = z.infer<typeof transcriptionSummarySchema>;

export const transcriptionDetailSchema = transcriptionSummarySchema.extend({
  segments: z.array(segmentSchema),
  commitments: z.array(commitmentSchema),
});
export type TranscriptionDetail = z.infer<typeof transcriptionDetailSchema>;

export const jobSchema = z.object({
  id: z.string(),
  kind: jobKindSchema,
  targetId: z.string().nullable(),
  status: jobStatusSchema,
  stage: z.string(),
  progress: z.number().min(0).max(100),
  message: z.string(),
  error: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
});
export type SttJob = z.infer<typeof jobSchema>;

export const doctorReportSchema = z.object({
  platform: z.string(),
  arch: z.string(),
  storageDir: z.string(),
  venvDir: z.string(),
  modelsDir: z.string(),
  venvExists: z.boolean(),
  pythonPath: z.string().nullable(),
  pythonVersion: z.string().nullable(),
  uvAvailable: z.boolean(),
  hfCliAvailable: z.boolean(),
  ffmpegSource: z.enum(["system", "imageio-ffmpeg", "missing"]),
  torchAvailable: z.boolean(),
  torchVersion: z.string().nullable(),
  cudaAvailable: z.boolean(),
  mpsAvailable: z.boolean(),
  onnxAvailable: z.boolean(),
  recommendedDevice: z.string(),
  sherpaOnnxAvailable: z.boolean(),
  pyannoteAvailable: z.boolean(),
  gigaamModelReady: z.boolean(),
  gigaamModelPath: z.string().nullable(),
  diarizationModelsReady: z.boolean(),
  notes: z.array(z.string()),
});
export type DoctorReport = z.infer<typeof doctorReportSchema>;

export const sttRealtimeEventSchema = z.object({
  type: z.enum([
    "job-progress",
    "job-completed",
    "job-failed",
    "job-cancelled",
    "data-changed",
  ]),
  jobId: z.string().optional(),
  targetId: z.string().nullable().optional(),
  stage: z.string().optional(),
  progress: z.number().optional(),
  message: z.string().optional(),
});
export type SttRealtimeEvent = z.infer<typeof sttRealtimeEventSchema>;

export const SUPPORTED_MEDIA_EXTENSIONS = [
  ".wav",
  ".mp3",
  ".m4a",
  ".ogg",
  ".opus",
  ".flac",
  ".aac",
  ".wma",
  ".mp4",
  ".mov",
  ".mkv",
  ".webm",
  ".m4v",
] as const;

export const STT_REALTIME_CHANNEL = "stt:updates";
