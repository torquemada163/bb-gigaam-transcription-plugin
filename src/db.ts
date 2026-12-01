import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type {
  Commitment,
  CommitmentKind,
  JobKind,
  JobStatus,
  LinkedTranscriptionRef,
  Recording,
  Segment,
  SttJob,
  TranscriptionDetail,
  TranscriptionListItem,
  TranscriptionStatus,
} from "./types.ts";

// Append-only SQLite migrations managed by bb.storage.migrate(db, STT_MIGRATIONS).
export const STT_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS recordings (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    original_filename TEXT NOT NULL,
    stored_filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    duration_sec REAL,
    sha256 TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS transcriptions (
    id TEXT PRIMARY KEY,
    recording_id TEXT REFERENCES recordings(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    meeting_date TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    language TEXT,
    speaker_count_hint INTEGER,
    speakers_json TEXT NOT NULL DEFAULT '{}',
    summary_md TEXT NOT NULL DEFAULT '',
    key_topics_json TEXT NOT NULL DEFAULT '[]',
    error_message TEXT,
    asr_model TEXT NOT NULL DEFAULT 'ai-sage/GigaAM-v4',
    diarization_engine TEXT NOT NULL DEFAULT 'sherpa-onnx',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS segments (
    id TEXT PRIMARY KEY,
    transcription_id TEXT NOT NULL REFERENCES transcriptions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    speaker_id TEXT NOT NULL,
    start_sec REAL NOT NULL,
    end_sec REAL NOT NULL,
    text TEXT NOT NULL,
    edited INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_segments_transcription_seq
    ON segments(transcription_id, seq);`,
  `CREATE TABLE IF NOT EXISTS commitments (
    id TEXT PRIMARY KEY,
    transcription_id TEXT NOT NULL REFERENCES transcriptions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'agreement',
    owner TEXT NOT NULL DEFAULT '',
    recipient TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL,
    due_text TEXT,
    source_start_sec REAL,
    done INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_commitments_transcription
    ON commitments(transcription_id);`,
  `CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    target_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    stage TEXT NOT NULL DEFAULT 'queued',
    progress REAL NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    error TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_jobs_status_created
    ON jobs(status, created_at);`,
  `CREATE INDEX IF NOT EXISTS idx_recordings_stored_filename
    ON recordings(stored_filename);`,
];

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function formatTimestamp(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function resolveSpeakerName(
  speakerId: string,
  speakers: Record<string, string>,
): string {
  const mapped = speakers[speakerId]?.trim();
  return mapped ? mapped : speakerId;
}

export function formatTranscriptionMarkdown(
  detail: TranscriptionDetail,
  locale: "en" | "ru" = "en",
): string {
  const lines: string[] = [];
  const isRu = locale === "ru";
  lines.push(`# ${detail.title}`);
  lines.push("");
  lines.push(
    isRu
      ? `- **Дата встречи**: ${detail.meetingDate}`
      : `- **Meeting date**: ${detail.meetingDate}`,
  );
  if (detail.durationSec !== null) {
    lines.push(
      isRu
        ? `- **Длительность**: ${formatTimestamp(detail.durationSec)}`
        : `- **Duration**: ${formatTimestamp(detail.durationSec)}`,
    );
  }
  lines.push(
    isRu
      ? `- **Модель**: ${detail.asrModel} (${detail.diarizationEngine})`
      : `- **Model**: ${detail.asrModel} (${detail.diarizationEngine})`,
  );

  const speakerNames = Object.entries(detail.speakers).map(([id, name]) =>
    name && name !== id ? `${name} (${id})` : id,
  );
  if (speakerNames.length > 0) {
    lines.push(
      isRu
        ? `- **Участники**: ${speakerNames.join(", ")}`
        : `- **Speakers**: ${speakerNames.join(", ")}`,
    );
  }

  lines.push("");
  lines.push(isRu ? "## Саммари" : "## Summary");
  lines.push("");
  lines.push(
    detail.summaryMd.trim() || (isRu ? "_Саммари отсутствует._" : "_No summary._"),
  );

  if (detail.keyTopics.length > 0) {
    lines.push("");
    lines.push(isRu ? "### Ключевые темы" : "### Key topics");
    lines.push("");
    for (const topic of detail.keyTopics) {
      lines.push(`- ${topic}`);
    }
  }

  lines.push("");
  lines.push(
    isRu ? "## Договорённости и обещания" : "## Agreements & Promises",
  );
  lines.push("");
  if (detail.commitments.length === 0) {
    lines.push(
      isRu
        ? "_Договорённостей и обещаний не зафиксировано._"
        : "_No agreements or promises recorded._",
    );
  } else {
    for (const item of detail.commitments) {
      const check = item.done ? "x" : " ";
      const kindLabel = isRu
        ? item.kind === "promise"
          ? "Обещание"
          : item.kind === "action_item"
            ? "Задача"
            : "Договорённость"
        : item.kind === "promise"
          ? "Promise"
          : item.kind === "action_item"
            ? "Action item"
            : "Agreement";
      const parties = [item.owner, item.recipient ? `→ ${item.recipient}` : ""]
        .filter(Boolean)
        .join(" ");
      const due = item.dueText ? ` (${item.dueText})` : "";
      const ts =
        item.sourceStartSec !== null
          ? ` [${formatTimestamp(item.sourceStartSec)}]`
          : "";
      lines.push(
        `- [${check}] **${kindLabel}**${parties ? ` — **${parties}**` : ""}: ${item.description}${due}${ts}`,
      );
    }
  }

  lines.push("");
  lines.push(isRu ? "## Расшифровка по лицам" : "## Transcript");
  lines.push("");
  if (detail.segments.length === 0) {
    lines.push(isRu ? "_Расшифровка пуста._" : "_No transcript segments._");
  } else {
    for (const seg of detail.segments) {
      const name = resolveSpeakerName(seg.speakerId, detail.speakers);
      lines.push(
        `- **[${formatTimestamp(seg.startSec)} – ${formatTimestamp(seg.endSec)}] ${name}**: ${seg.text}`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

interface RecordingRow {
  id: string;
  title: string;
  original_filename: string;
  stored_filename: string;
  mime_type: string;
  size_bytes: number;
  duration_sec: number | null;
  sha256: string;
  notes: string;
  created_at: string;
  transcription_count?: number;
}

interface TranscriptionRow {
  id: string;
  recording_id: string | null;
  recording_title: string | null;
  recording_original_filename: string | null;
  recording_stored_filename: string | null;
  recording_size_bytes: number | null;
  recording_duration_sec: number | null;
  segments_max_end_sec: number | null;
  title: string;
  meeting_date: string;
  status: string;
  language: string | null;
  speaker_count_hint: number | null;
  speakers_json: string;
  summary_md: string;
  key_topics_json: string;
  error_message: string | null;
  asr_model: string;
  diarization_engine: string;
  segment_count: number;
  commitment_count: number;
  open_commitment_count: number;
  active_job_stage: string | null;
  active_job_progress: number | null;
  created_at: string;
  updated_at: string;
}

interface SegmentRow {
  id: string;
  transcription_id: string;
  seq: number;
  speaker_id: string;
  start_sec: number;
  end_sec: number;
  text: string;
  edited: number;
}

interface CommitmentRow {
  id: string;
  transcription_id: string;
  kind: string;
  owner: string;
  recipient: string;
  description: string;
  due_text: string | null;
  source_start_sec: number | null;
  done: number;
  created_at: string;
}

interface JobRow {
  id: string;
  kind: string;
  target_id: string | null;
  status: string;
  stage: string;
  progress: number;
  message: string;
  error: string | null;
  payload_json: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface SttJobRecord extends SttJob {
  payload: Record<string, unknown>;
}

export class SttRepository {
  readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
    this.db.pragma("foreign_keys = ON");
  }

  // ---- Recordings ----

  createRecording(input: {
    id?: string;
    title: string;
    originalFilename: string;
    storedFilename: string;
    mimeType: string;
    sizeBytes: number;
    durationSec?: number | null;
    sha256?: string;
    notes?: string;
    createdAt?: string;
  }): Recording {
    const id = input.id ?? `rec_${randomUUID().slice(0, 12)}`;
    const createdAt = input.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO recordings
         (id, title, original_filename, stored_filename, mime_type, size_bytes, duration_sec, sha256, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.originalFilename,
        input.storedFilename,
        input.mimeType,
        input.sizeBytes,
        input.durationSec ?? null,
        input.sha256 ?? "",
        input.notes ?? "",
        createdAt,
      );
    return this.getRecording(id)!;
  }

  getRecording(id: string): Recording | null {
    const row = this.db
      .prepare(
        `SELECT r.*,
                (SELECT COUNT(*) FROM transcriptions t WHERE t.recording_id = r.id) AS transcription_count
         FROM recordings r
         WHERE r.id = ?`,
      )
      .get(id) as RecordingRow | undefined;
    return row ? this.mapRecording(row) : null;
  }

  getRecordingByStoredFilename(storedFilename: string): Recording | null {
    const row = this.db
      .prepare(
        `SELECT r.*,
                (SELECT COUNT(*) FROM transcriptions t WHERE t.recording_id = r.id) AS transcription_count
         FROM recordings r
         WHERE r.stored_filename = ?
         ORDER BY r.created_at DESC
         LIMIT 1`,
      )
      .get(storedFilename) as RecordingRow | undefined;
    return row ? this.mapRecording(row) : null;
  }

  listRecordings(query?: string): Recording[] {
    const q = query?.trim();
    const rows = (
      q
        ? this.db
            .prepare(
              `SELECT r.*,
                      (SELECT COUNT(*) FROM transcriptions t WHERE t.recording_id = r.id) AS transcription_count
               FROM recordings r
               WHERE r.title LIKE ? OR r.original_filename LIKE ? OR r.notes LIKE ?
               ORDER BY r.created_at DESC`,
            )
            .all(`%${q}%`, `%${q}%`, `%${q}%`)
        : this.db
            .prepare(
              `SELECT r.*,
                      (SELECT COUNT(*) FROM transcriptions t WHERE t.recording_id = r.id) AS transcription_count
               FROM recordings r
               ORDER BY r.created_at DESC`,
            )
            .all()
    ) as RecordingRow[];
    const recordings = rows.map((row) => this.mapRecording(row));
    if (recordings.length === 0) return recordings;

    const placeholders = recordings.map(() => "?").join(", ");
    const linkRows = this.db
      .prepare(
        `SELECT id, recording_id, title, meeting_date, status
         FROM transcriptions
         WHERE recording_id IN (${placeholders})
         ORDER BY meeting_date DESC, created_at DESC`,
      )
      .all(...recordings.map((r) => r.id)) as Array<{
      id: string;
      recording_id: string;
      title: string;
      meeting_date: string;
      status: string;
    }>;

    const byRecId = new Map<string, LinkedTranscriptionRef[]>();
    for (const lr of linkRows) {
      const list = byRecId.get(lr.recording_id) ?? [];
      list.push({
        id: lr.id,
        title: lr.title,
        meetingDate: lr.meeting_date,
        status: lr.status as TranscriptionStatus,
      });
      byRecId.set(lr.recording_id, list);
    }

    return recordings.map((rec) => {
      const linked = byRecId.get(rec.id) ?? [];
      return {
        ...rec,
        transcriptionCount: linked.length,
        linkedTranscriptions: linked,
      };
    });
  }

  updateRecording(
    id: string,
    patch: {
      title?: string;
      notes?: string;
      durationSec?: number | null;
      sizeBytes?: number;
      sha256?: string;
    },
  ): Recording | null {
    const current = this.getRecording(id);
    if (!current) return null;
    this.db
      .prepare(
        `UPDATE recordings
         SET title = ?, notes = ?, duration_sec = ?, size_bytes = ?, sha256 = ?
         WHERE id = ?`,
      )
      .run(
        patch.title ?? current.title,
        patch.notes ?? current.notes,
        patch.durationSec === undefined ? current.durationSec : patch.durationSec,
        patch.sizeBytes === undefined ? current.sizeBytes : patch.sizeBytes,
        patch.sha256 === undefined ? current.sha256 : patch.sha256,
        id,
      );
    return this.getRecording(id);
  }

  deleteRecording(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM recordings WHERE id = ?`).run(id);
    return res.changes > 0;
  }

  // ---- Transcriptions ----

  createTranscription(input: {
    id?: string;
    recordingId: string | null;
    title: string;
    meetingDate: string;
    status?: TranscriptionStatus;
    speakerCountHint?: number | null;
    asrModel?: string;
    diarizationEngine?: string;
  }): TranscriptionDetail {
    const id = input.id ?? `trn_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO transcriptions
         (id, recording_id, title, meeting_date, status, speaker_count_hint, asr_model, diarization_engine, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.recordingId,
        input.title,
        input.meetingDate,
        input.status ?? "queued",
        input.speakerCountHint ?? null,
        input.asrModel ?? "ai-sage/GigaAM-v4",
        input.diarizationEngine ?? "sherpa-onnx",
        now,
        now,
      );
    return this.getTranscription(id)!;
  }

  listTranscriptions(options?: {
    query?: string;
    status?: TranscriptionStatus | "all";
    limit?: number;
  }): TranscriptionListItem[] {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (options?.status && options.status !== "all") {
      conditions.push("t.status = ?");
      params.push(options.status);
    }
    const q = options?.query?.trim();
    if (q) {
      const like = `%${q}%`;
      conditions.push(
        `(t.title LIKE ? OR t.summary_md LIKE ? OR t.speakers_json LIKE ? OR EXISTS (
            SELECT 1 FROM segments s WHERE s.transcription_id = t.id AND s.text LIKE ?
          ) OR EXISTS (
            SELECT 1 FROM commitments c WHERE c.transcription_id = t.id AND (c.description LIKE ? OR c.owner LIKE ? OR c.recipient LIKE ?)
          ))`,
      );
      params.push(like, like, like, like, like, like, like);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limitClause =
      options?.limit && options.limit > 0 ? `LIMIT ${Math.floor(options.limit)}` : "";

    const rows = this.db
      .prepare(
        `SELECT t.*,
                r.title AS recording_title,
                r.original_filename AS recording_original_filename,
                r.stored_filename AS recording_stored_filename,
                r.size_bytes AS recording_size_bytes,
                r.duration_sec AS recording_duration_sec,
                (SELECT MAX(s.end_sec) FROM segments s WHERE s.transcription_id = t.id) AS segments_max_end_sec,
                (SELECT COUNT(*) FROM segments s WHERE s.transcription_id = t.id) AS segment_count,
                (SELECT COUNT(*) FROM commitments c WHERE c.transcription_id = t.id) AS commitment_count,
                (SELECT COUNT(*) FROM commitments c WHERE c.transcription_id = t.id AND c.done = 0) AS open_commitment_count,
                (SELECT j.stage FROM jobs j WHERE j.target_id = t.id AND j.status IN ('queued', 'running') ORDER BY j.created_at DESC LIMIT 1) AS active_job_stage,
                (SELECT j.progress FROM jobs j WHERE j.target_id = t.id AND j.status IN ('queued', 'running') ORDER BY j.created_at DESC LIMIT 1) AS active_job_progress
         FROM transcriptions t
         LEFT JOIN recordings r ON r.id = t.recording_id
         ${whereClause}
         ORDER BY t.meeting_date DESC, t.created_at DESC
         ${limitClause}`,
      )
      .all(...params) as TranscriptionRow[];

    return rows.map((row) => this.mapTranscriptionSummary(row));
  }

  getTranscription(id: string): TranscriptionDetail | null {
    const row = this.db
      .prepare(
        `SELECT t.*,
                r.title AS recording_title,
                r.original_filename AS recording_original_filename,
                r.stored_filename AS recording_stored_filename,
                r.size_bytes AS recording_size_bytes,
                r.duration_sec AS recording_duration_sec,
                (SELECT MAX(s.end_sec) FROM segments s WHERE s.transcription_id = t.id) AS segments_max_end_sec,
                (SELECT COUNT(*) FROM segments s WHERE s.transcription_id = t.id) AS segment_count,
                (SELECT COUNT(*) FROM commitments c WHERE c.transcription_id = t.id) AS commitment_count,
                (SELECT COUNT(*) FROM commitments c WHERE c.transcription_id = t.id AND c.done = 0) AS open_commitment_count,
                (SELECT j.stage FROM jobs j WHERE j.target_id = t.id AND j.status IN ('queued', 'running') ORDER BY j.created_at DESC LIMIT 1) AS active_job_stage,
                (SELECT j.progress FROM jobs j WHERE j.target_id = t.id AND j.status IN ('queued', 'running') ORDER BY j.created_at DESC LIMIT 1) AS active_job_progress
         FROM transcriptions t
         LEFT JOIN recordings r ON r.id = t.recording_id
         WHERE t.id = ?`,
      )
      .get(id) as TranscriptionRow | undefined;
    if (!row) return null;

    const segments = (
      this.db
        .prepare(
          `SELECT * FROM segments WHERE transcription_id = ? ORDER BY seq ASC`,
        )
        .all(id) as SegmentRow[]
    ).map((s) => this.mapSegment(s));

    const commitments = (
      this.db
        .prepare(
          `SELECT * FROM commitments WHERE transcription_id = ? ORDER BY done ASC, created_at ASC`,
        )
        .all(id) as CommitmentRow[]
    ).map((c) => this.mapCommitment(c));

    return {
      ...this.mapTranscriptionSummary(row),
      segments,
      commitments,
    };
  }

  updateTranscription(
    id: string,
    patch: {
      title?: string;
      meetingDate?: string;
      status?: TranscriptionStatus;
      language?: string | null;
      speakerCountHint?: number | null;
      speakers?: Record<string, string>;
      summaryMd?: string;
      keyTopics?: string[];
      errorMessage?: string | null;
      asrModel?: string;
      diarizationEngine?: string;
    },
  ): TranscriptionDetail | null {
    const current = this.getTranscription(id);
    if (!current) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE transcriptions
         SET title = ?,
             meeting_date = ?,
             status = ?,
             language = ?,
             speaker_count_hint = ?,
             speakers_json = ?,
             summary_md = ?,
             key_topics_json = ?,
             error_message = ?,
             asr_model = ?,
             diarization_engine = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title ?? current.title,
        patch.meetingDate ?? current.meetingDate,
        patch.status ?? current.status,
        patch.language === undefined ? current.language : patch.language,
        patch.speakerCountHint === undefined
          ? current.speakerCountHint
          : patch.speakerCountHint,
        JSON.stringify(patch.speakers ?? current.speakers),
        patch.summaryMd ?? current.summaryMd,
        JSON.stringify(patch.keyTopics ?? current.keyTopics),
        patch.errorMessage === undefined
          ? current.errorMessage
          : patch.errorMessage,
        patch.asrModel ?? current.asrModel,
        patch.diarizationEngine ?? current.diarizationEngine,
        now,
        id,
      );
    return this.getTranscription(id);
  }

  deleteTranscription(id: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM transcriptions WHERE id = ?`)
      .run(id);
    return res.changes > 0;
  }

  // ---- Segments ----

  replaceSegments(
    transcriptionId: string,
    segments: Array<{
      speakerId: string;
      startSec: number;
      endSec: number;
      text: string;
    }>,
  ): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(`DELETE FROM segments WHERE transcription_id = ?`)
        .run(transcriptionId);
      const insert = this.db.prepare(
        `INSERT INTO segments (id, transcription_id, seq, speaker_id, start_sec, end_sec, text, edited)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
      );
      const speakers: Record<string, string> = {};
      segments.forEach((seg, index) => {
        if (!speakers[seg.speakerId]) {
          speakers[seg.speakerId] = seg.speakerId;
        }
        insert.run(
          `seg_${randomUUID().slice(0, 12)}`,
          transcriptionId,
          index,
          seg.speakerId,
          seg.startSec,
          seg.endSec,
          seg.text,
        );
      });
      // Merge newly discovered speaker IDs with any existing display names.
      const existing = this.db
        .prepare(`SELECT speakers_json FROM transcriptions WHERE id = ?`)
        .get(transcriptionId) as { speakers_json: string } | undefined;
      const existingMap = safeParseJson<Record<string, string>>(
        existing?.speakers_json,
        {},
      );
      const merged: Record<string, string> = { ...speakers };
      for (const [k, v] of Object.entries(existingMap)) {
        if (k in merged && v) {
          merged[k] = v;
        }
      }
      this.db
        .prepare(
          `UPDATE transcriptions SET speakers_json = ?, updated_at = ? WHERE id = ?`,
        )
        .run(JSON.stringify(merged), new Date().toISOString(), transcriptionId);
    });
    tx();
  }

  updateSegment(
    segmentId: string,
    patch: { text?: string; speakerId?: string },
  ): Segment | null {
    const row = this.db
      .prepare(`SELECT * FROM segments WHERE id = ?`)
      .get(segmentId) as SegmentRow | undefined;
    if (!row) return null;
    const nextText = patch.text ?? row.text;
    const nextSpeaker = patch.speakerId ?? row.speaker_id;
    this.db
      .prepare(
        `UPDATE segments SET text = ?, speaker_id = ?, edited = 1 WHERE id = ?`,
      )
      .run(nextText, nextSpeaker, segmentId);
    this.db
      .prepare(`UPDATE transcriptions SET updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), row.transcription_id);
    const updated = this.db
      .prepare(`SELECT * FROM segments WHERE id = ?`)
      .get(segmentId) as SegmentRow;
    return this.mapSegment(updated);
  }

  mergeSpeakers(
    transcriptionId: string,
    input: {
      sourceSpeakerIds: string[];
      targetSpeakerId: string;
      targetName?: string;
    },
  ): TranscriptionDetail | null {
    const current = this.getTranscription(transcriptionId);
    if (!current) return null;

    const targetId = input.targetSpeakerId.trim();
    if (!targetId) return current;

    const sourceSet = new Set(
      input.sourceSpeakerIds
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s !== targetId),
    );
    const trimmedTargetName = input.targetName?.trim();
    if (sourceSet.size === 0 && !trimmedTargetName) {
      return current;
    }

    const tx = this.db.transaction(() => {
      const now = new Date().toISOString();

      // Reassign segments and coalesce immediately adjacent same-speaker turns (gap <= 1.5s)
      const segRows = this.db
        .prepare(
          `SELECT * FROM segments WHERE transcription_id = ? ORDER BY seq ASC`,
        )
        .all(transcriptionId) as SegmentRow[];

      const coalesced: Array<{
        id: string;
        speaker_id: string;
        start_sec: number;
        end_sec: number;
        text: string;
        edited: number;
      }> = [];

      for (const row of segRows) {
        const nextSpeaker = sourceSet.has(row.speaker_id)
          ? targetId
          : row.speaker_id;
        const prev = coalesced[coalesced.length - 1];
        if (
          prev &&
          prev.speaker_id === nextSpeaker &&
          row.start_sec - prev.end_sec <= 1.5
        ) {
          prev.end_sec = Math.max(prev.end_sec, row.end_sec);
          prev.text = `${prev.text} ${row.text}`.trim();
          prev.edited = prev.edited || row.edited ? 1 : 0;
        } else {
          coalesced.push({
            id: row.id,
            speaker_id: nextSpeaker,
            start_sec: row.start_sec,
            end_sec: row.end_sec,
            text: row.text,
            edited: row.edited,
          });
        }
      }

      this.db
        .prepare(`DELETE FROM segments WHERE transcription_id = ?`)
        .run(transcriptionId);
      const insertSeg = this.db.prepare(
        `INSERT INTO segments (id, transcription_id, seq, speaker_id, start_sec, end_sec, text, edited)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      coalesced.forEach((seg, idx) => {
        insertSeg.run(
          seg.id,
          transcriptionId,
          idx,
          seg.speaker_id,
          seg.start_sec,
          seg.end_sec,
          seg.text,
          seg.edited,
        );
      });

      // Update speaker map
      const nextSpeakers: Record<string, string> = {};
      for (const [k, v] of Object.entries(current.speakers)) {
        if (!sourceSet.has(k)) {
          nextSpeakers[k] = v;
        }
      }
      const resolvedTargetName =
        trimmedTargetName || nextSpeakers[targetId]?.trim() || targetId;
      nextSpeakers[targetId] = resolvedTargetName;

      // Replace literal merged speaker IDs in commitments owner/recipient if present
      if (sourceSet.size > 0) {
        const cmtRows = this.db
          .prepare(`SELECT id, owner, recipient FROM commitments WHERE transcription_id = ?`)
          .all(transcriptionId) as Array<{
          id: string;
          owner: string;
          recipient: string;
        }>;
        const updateCmt = this.db.prepare(
          `UPDATE commitments SET owner = ?, recipient = ? WHERE id = ?`,
        );
        for (const c of cmtRows) {
          let owner = c.owner;
          let recipient = c.recipient;
          let changed = false;
          for (const srcId of sourceSet) {
            if (owner.includes(srcId)) {
              owner = owner.replaceAll(srcId, resolvedTargetName);
              changed = true;
            }
            if (recipient.includes(srcId)) {
              recipient = recipient.replaceAll(srcId, resolvedTargetName);
              changed = true;
            }
          }
          if (changed) {
            updateCmt.run(owner, recipient, c.id);
          }
        }
      }

      this.db
        .prepare(
          `UPDATE transcriptions SET speakers_json = ?, updated_at = ? WHERE id = ?`,
        )
        .run(JSON.stringify(nextSpeakers), now, transcriptionId);
    });

    tx();
    return this.getTranscription(transcriptionId);
  }

  consolidateSameNameSpeakers(
    transcriptionId: string,
  ): { detail: TranscriptionDetail; mergedCount: number } | null {
    const current = this.getTranscription(transcriptionId);
    if (!current) return null;

    // Calculate total speech duration per speaker so we keep the primary ID
    const durationBySpeaker = new Map<string, number>();
    for (const seg of current.segments) {
      durationBySpeaker.set(
        seg.speakerId,
        (durationBySpeaker.get(seg.speakerId) ?? 0) +
          Math.max(0, seg.endSec - seg.startSec),
      );
    }

    const groups = new Map<string, { displayName: string; ids: string[] }>();
    for (const [id, rawName] of Object.entries(current.speakers)) {
      const name = rawName.trim();
      if (!name || name === id) continue;
      const key = name.toLocaleLowerCase();
      const existing = groups.get(key);
      if (existing) {
        existing.ids.push(id);
      } else {
        groups.set(key, { displayName: name, ids: [id] });
      }
    }

    let mergedCount = 0;
    let latest: TranscriptionDetail = current;
    for (const group of groups.values()) {
      if (group.ids.length < 2) continue;
      const sorted = [...group.ids].sort(
        (a, b) =>
          (durationBySpeaker.get(b) ?? 0) - (durationBySpeaker.get(a) ?? 0),
      );
      const [targetId, ...sourceIds] = sorted;
      const res = this.mergeSpeakers(transcriptionId, {
        sourceSpeakerIds: sourceIds,
        targetSpeakerId: targetId,
        targetName: group.displayName,
      });
      if (res) {
        latest = res;
        mergedCount += sourceIds.length;
      }
    }

    return { detail: latest, mergedCount };
  }

  // ---- Commitments ----

  replaceCommitments(
    transcriptionId: string,
    items: Array<{
      kind: CommitmentKind;
      owner: string;
      recipient: string;
      description: string;
      dueText?: string | null;
      sourceStartSec?: number | null;
      done?: boolean;
    }>,
  ): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(`DELETE FROM commitments WHERE transcription_id = ?`)
        .run(transcriptionId);
      const insert = this.db.prepare(
        `INSERT INTO commitments
         (id, transcription_id, kind, owner, recipient, description, due_text, source_start_sec, done, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const now = new Date().toISOString();
      for (const item of items) {
        insert.run(
          `cmt_${randomUUID().slice(0, 12)}`,
          transcriptionId,
          item.kind,
          item.owner,
          item.recipient,
          item.description,
          item.dueText ?? null,
          item.sourceStartSec ?? null,
          item.done ? 1 : 0,
          now,
        );
      }
      this.db
        .prepare(`UPDATE transcriptions SET updated_at = ? WHERE id = ?`)
        .run(now, transcriptionId);
    });
    tx();
  }

  upsertCommitment(input: {
    id?: string;
    transcriptionId: string;
    kind: CommitmentKind;
    owner: string;
    recipient: string;
    description: string;
    dueText?: string | null;
    sourceStartSec?: number | null;
    done?: boolean;
  }): Commitment {
    const now = new Date().toISOString();
    if (input.id) {
      const existing = this.db
        .prepare(`SELECT * FROM commitments WHERE id = ?`)
        .get(input.id) as CommitmentRow | undefined;
      if (existing) {
        this.db
          .prepare(
            `UPDATE commitments
             SET kind = ?, owner = ?, recipient = ?, description = ?, due_text = ?, source_start_sec = ?, done = ?
             WHERE id = ?`,
          )
          .run(
            input.kind,
            input.owner,
            input.recipient,
            input.description,
            input.dueText === undefined ? existing.due_text : input.dueText,
            input.sourceStartSec === undefined
              ? existing.source_start_sec
              : input.sourceStartSec,
            input.done === undefined ? existing.done : input.done ? 1 : 0,
            input.id,
          );
        this.db
          .prepare(`UPDATE transcriptions SET updated_at = ? WHERE id = ?`)
          .run(now, existing.transcription_id);
        const updated = this.db
          .prepare(`SELECT * FROM commitments WHERE id = ?`)
          .get(input.id) as CommitmentRow;
        return this.mapCommitment(updated);
      }
    }
    const id = input.id ?? `cmt_${randomUUID().slice(0, 12)}`;
    this.db
      .prepare(
        `INSERT INTO commitments
         (id, transcription_id, kind, owner, recipient, description, due_text, source_start_sec, done, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.transcriptionId,
        input.kind,
        input.owner,
        input.recipient,
        input.description,
        input.dueText ?? null,
        input.sourceStartSec ?? null,
        input.done ? 1 : 0,
        now,
      );
    this.db
      .prepare(`UPDATE transcriptions SET updated_at = ? WHERE id = ?`)
      .run(now, input.transcriptionId);
    const created = this.db
      .prepare(`SELECT * FROM commitments WHERE id = ?`)
      .get(id) as CommitmentRow;
    return this.mapCommitment(created);
  }

  deleteCommitment(id: string): boolean {
    const row = this.db
      .prepare(`SELECT transcription_id FROM commitments WHERE id = ?`)
      .get(id) as { transcription_id: string } | undefined;
    const res = this.db.prepare(`DELETE FROM commitments WHERE id = ?`).run(id);
    if (row && res.changes > 0) {
      this.db
        .prepare(`UPDATE transcriptions SET updated_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), row.transcription_id);
    }
    return res.changes > 0;
  }

  // ---- Jobs ----

  enqueueJob(input: {
    kind: JobKind;
    targetId?: string | null;
    payload?: Record<string, unknown>;
    message?: string;
  }): SttJobRecord {
    const id = `job_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO jobs (id, kind, target_id, status, stage, progress, message, payload_json, created_at)
         VALUES (?, ?, ?, 'queued', 'queued', 0, ?, ?, ?)`,
      )
      .run(
        id,
        input.kind,
        input.targetId ?? null,
        input.message ?? "Queued",
        JSON.stringify(input.payload ?? {}),
        now,
      );
    return this.getJob(id)!;
  }

  getJob(id: string): SttJobRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM jobs WHERE id = ?`)
      .get(id) as JobRow | undefined;
    return row ? this.mapJob(row) : null;
  }

  getNextQueuedJob(): SttJobRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1`,
      )
      .get() as JobRow | undefined;
    return row ? this.mapJob(row) : null;
  }

  listJobs(limit = 30): SttJob[] {
    const rows = this.db
      .prepare(`SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as JobRow[];
    return rows.map((row) => {
      const { payload: _ignored, ...job } = this.mapJob(row);
      return job;
    });
  }

  countActiveJobs(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM jobs WHERE status IN ('queued', 'running')`,
      )
      .get() as { cnt: number };
    return row.cnt;
  }

  updateJob(
    id: string,
    patch: {
      status?: JobStatus;
      stage?: string;
      progress?: number;
      message?: string;
      error?: string | null;
      startedAt?: string | null;
      finishedAt?: string | null;
    },
  ): SttJobRecord | null {
    const current = this.getJob(id);
    if (!current) return null;
    this.db
      .prepare(
        `UPDATE jobs
         SET status = ?, stage = ?, progress = ?, message = ?, error = ?, started_at = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? current.status,
        patch.stage ?? current.stage,
        patch.progress === undefined
          ? current.progress
          : Math.max(0, Math.min(100, patch.progress)),
        patch.message ?? current.message,
        patch.error === undefined ? current.error : patch.error,
        patch.startedAt === undefined ? current.startedAt : patch.startedAt,
        patch.finishedAt === undefined ? current.finishedAt : patch.finishedAt,
        id,
      );
    return this.getJob(id);
  }

  recoverInterruptedJobs(): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE jobs
         SET status = 'failed', error = 'Interrupted by server restart', finished_at = ?
         WHERE status = 'running'`,
      )
      .run(now);
    this.db
      .prepare(
        `UPDATE transcriptions
         SET status = 'failed', error_message = 'Interrupted by server restart', updated_at = ?
         WHERE status = 'running'`,
      )
      .run(now);
    return res.changes;
  }

  // ---- Mappers ----

  private mapRecording(row: RecordingRow): Recording {
    return {
      id: row.id,
      title: row.title,
      originalFilename: row.original_filename,
      storedFilename: row.stored_filename,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      durationSec: row.duration_sec,
      sha256: row.sha256,
      notes: row.notes,
      createdAt: row.created_at,
      transcriptionCount: row.transcription_count ?? 0,
    };
  }

  private mapTranscriptionSummary(row: TranscriptionRow): TranscriptionListItem {
    return {
      id: row.id,
      recordingId: row.recording_id,
      recordingTitle: row.recording_title,
      recordingFilename: row.recording_original_filename ?? null,
      recordingSizeBytes: row.recording_size_bytes ?? null,
      recordingExists: Boolean(row.recording_id && row.recording_stored_filename),
      title: row.title,
      meetingDate: row.meeting_date,
      status: row.status as TranscriptionStatus,
      language: row.language,
      speakerCountHint: row.speaker_count_hint,
      speakers: safeParseJson<Record<string, string>>(row.speakers_json, {}),
      summaryMd: row.summary_md,
      keyTopics: safeParseJson<string[]>(row.key_topics_json, []),
      errorMessage: row.error_message,
      asrModel: row.asr_model,
      diarizationEngine: row.diarization_engine,
      segmentCount: row.segment_count ?? 0,
      commitmentCount: row.commitment_count ?? 0,
      openCommitmentCount: row.open_commitment_count ?? 0,
      durationSec: row.recording_duration_sec ?? row.segments_max_end_sec ?? null,
      activeJobStage: row.active_job_stage ?? null,
      activeJobProgress: row.active_job_progress ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapSegment(row: SegmentRow): Segment {
    return {
      id: row.id,
      transcriptionId: row.transcription_id,
      seq: row.seq,
      speakerId: row.speaker_id,
      startSec: row.start_sec,
      endSec: row.end_sec,
      text: row.text,
      edited: row.edited === 1,
    };
  }

  private mapCommitment(row: CommitmentRow): Commitment {
    return {
      id: row.id,
      transcriptionId: row.transcription_id,
      kind: row.kind as CommitmentKind,
      owner: row.owner,
      recipient: row.recipient,
      description: row.description,
      dueText: row.due_text,
      sourceStartSec: row.source_start_sec,
      done: row.done === 1,
      createdAt: row.created_at,
    };
  }

  private mapJob(row: JobRow): SttJobRecord {
    return {
      id: row.id,
      kind: row.kind as JobKind,
      targetId: row.target_id,
      status: row.status as JobStatus,
      stage: row.stage,
      progress: row.progress,
      message: row.message,
      error: row.error,
      payload: safeParseJson<Record<string, unknown>>(row.payload_json, {}),
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    };
  }
}
