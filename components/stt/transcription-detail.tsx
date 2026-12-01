import { useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_copyToClipboard,
  experimental_saveFile,
  experimental_usePluginId,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type {
  Commitment,
  CommitmentKind,
  Segment,
  sttRpcContract,
  TranscriptionDetail,
} from "@/server";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import {
  translate,
  type ResolvedLocale,
  type TranslationKey,
} from "@/src/i18n";
import {
  formatBytes,
  formatTime,
  speakerBadgeClasses,
  statusBadgeClasses,
} from "./formatters";

export function TranscriptionDetailView({
  detail,
  locale,
  onBack,
  onChanged,
  onDeleted,
}: {
  detail: TranscriptionDetail;
  locale: ResolvedLocale;
  onBack: () => void;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const rpc = useRpc<typeof sttRpcContract>();
  const navigate = useBbNavigate();
  const pluginId = experimental_usePluginId();
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const t = (key: TranslationKey, params?: Record<string, string | number>) =>
    translate(locale, key, params);

  // Header metadata editing
  const [editingMeta, setEditingMeta] = useState(false);
  const [metaTitle, setMetaTitle] = useState(detail.title);
  const [metaDate, setMetaDate] = useState(detail.meetingDate);

  // Summary editing
  const [editingSummary, setEditingSummary] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState(detail.summaryMd);

  // Speaker rename map & manual merge state
  const [speakerDrafts, setSpeakerDrafts] = useState<Record<string, string>>(
    detail.speakers,
  );
  const [speakersSavedHint, setSpeakersSavedHint] = useState(false);
  const [mergingSourceId, setMergingSourceId] = useState<string | null>(null);
  const [mergeTargetId, setMergeTargetId] = useState<string>("");
  const [mergingBusy, setMergingBusy] = useState(false);

  // Segment inline edit
  const [editingSegmentId, setEditingSegmentId] = useState<string | null>(null);
  const [segmentTextDraft, setSegmentTextDraft] = useState("");
  const [segmentSpeakerDraft, setSegmentSpeakerDraft] = useState("");

  // Re-transcribe options bar
  const [retranscribeOpen, setRetranscribeOpen] = useState(false);
  const [retranscribeSpeakers, setRetranscribeSpeakers] = useState(
    detail.speakerCountHint ? String(detail.speakerCountHint) : "",
  );
  const [retranscribeSummary, setRetranscribeSummary] = useState(true);

  // New / edit commitment form
  const [addingCommitment, setAddingCommitment] = useState(false);
  const [editingCommitmentId, setEditingCommitmentId] = useState<string | null>(
    null,
  );
  const [cmtKind, setCmtKind] = useState<CommitmentKind>("agreement");
  const [cmtOwner, setCmtOwner] = useState("");
  const [cmtRecipient, setCmtRecipient] = useState("");
  const [cmtDescription, setCmtDescription] = useState("");
  const [cmtDue, setCmtDue] = useState("");

  useEffect(() => {
    setMetaTitle(detail.title);
    setMetaDate(detail.meetingDate);
    setSummaryDraft(detail.summaryMd);
    setSpeakerDrafts(detail.speakers);
    setRetranscribeSpeakers(
      detail.speakerCountHint ? String(detail.speakerCountHint) : "",
    );
  }, [detail]);

  const speakerOrder = useMemo(() => {
    const ids = new Set<string>(Object.keys(detail.speakers));
    for (const seg of detail.segments) ids.add(seg.speakerId);
    return Array.from(ids);
  }, [detail.speakers, detail.segments]);

  const speakerStats = useMemo(() => {
    const map = new Map<string, { count: number; durationSec: number }>();
    for (const seg of detail.segments) {
      const cur = map.get(seg.speakerId) ?? { count: 0, durationSec: 0 };
      cur.count += 1;
      cur.durationSec += Math.max(0, seg.endSec - seg.startSec);
      map.set(seg.speakerId, cur);
    }
    return map;
  }, [detail.segments]);

  const pendingAutoMergeCount = useMemo(() => {
    const byName = new Map<string, number>();
    for (const id of speakerOrder) {
      const name = (speakerDrafts[id] ?? "").trim();
      if (!name || name === id) continue;
      const key = name.toLocaleLowerCase();
      byName.set(key, (byName.get(key) ?? 0) + 1);
    }
    let dupes = 0;
    for (const count of byName.values()) {
      if (count > 1) dupes += count - 1;
    }
    return dupes;
  }, [speakerOrder, speakerDrafts]);

  function displaySpeaker(speakerId: string): string {
    return detail.speakers[speakerId]?.trim() || speakerId;
  }

  function seekAudio(seconds: number | null) {
    if (seconds === null || !audioRef.current) return;
    audioRef.current.currentTime = Math.max(0, seconds);
    void audioRef.current.play().catch(() => undefined);
  }

  async function saveMeta() {
    if (!metaTitle.trim()) return;
    await rpc.call("updateTranscription", {
      id: detail.id,
      title: metaTitle.trim(),
      meetingDate: metaDate,
    });
    setEditingMeta(false);
    toast.success(t("saved"));
    onChanged();
  }

  async function saveSummary() {
    await rpc.call("updateTranscription", {
      id: detail.id,
      summaryMd: summaryDraft,
    });
    setEditingSummary(false);
    toast.success(t("saved"));
    onChanged();
  }

  async function saveSpeakerNames() {
    const beforeCount = speakerOrder.length;
    const updated = await rpc.call("updateTranscription", {
      id: detail.id,
      speakers: speakerDrafts,
    });
    const afterCount = Object.keys(updated.speakers).length;
    const mergedCount = Math.max(0, beforeCount - afterCount);
    setSpeakersSavedHint(true);
    setMergingSourceId(null);
    if (mergedCount > 0) {
      toast.success(t("speakersAutoMerged", { count: mergedCount }));
    } else {
      toast.success(t("saved"));
    }
    onChanged();
  }

  function startManualMerge(sourceId: string) {
    setMergingSourceId(sourceId);
    const defaultTarget = speakerOrder.find((id) => id !== sourceId) ?? "";
    setMergeTargetId(defaultTarget);
  }

  async function confirmManualMerge() {
    if (!mergingSourceId || !mergeTargetId || mergingSourceId === mergeTargetId) {
      return;
    }
    setMergingBusy(true);
    try {
      const targetDraft = speakerDrafts[mergeTargetId]?.trim();
      await rpc.call("mergeSpeakers", {
        transcriptionId: detail.id,
        sourceSpeakerIds: [mergingSourceId],
        targetSpeakerId: mergeTargetId,
        ...(targetDraft ? { targetName: targetDraft } : {}),
      });
      setMergingSourceId(null);
      setMergeTargetId("");
      setSpeakersSavedHint(true);
      toast.success(t("speakersMerged"));
      onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setMergingBusy(false);
    }
  }

  async function saveSegment(seg: Segment) {
    await rpc.call("updateSegment", {
      id: seg.id,
      text: segmentTextDraft,
      speakerId: segmentSpeakerDraft || seg.speakerId,
    });
    setEditingSegmentId(null);
    toast.success(t("saved"));
    onChanged();
  }

  function startAddCommitment() {
    setEditingCommitmentId(null);
    setCmtKind("agreement");
    setCmtOwner("");
    setCmtRecipient("");
    setCmtDescription("");
    setCmtDue("");
    setAddingCommitment(true);
  }

  function startEditCommitment(item: Commitment) {
    setEditingCommitmentId(item.id);
    setCmtKind(item.kind);
    setCmtOwner(item.owner);
    setCmtRecipient(item.recipient);
    setCmtDescription(item.description);
    setCmtDue(item.dueText ?? "");
    setAddingCommitment(true);
  }

  async function saveCommitment() {
    if (!cmtDescription.trim()) return;
    await rpc.call("upsertCommitment", {
      ...(editingCommitmentId ? { id: editingCommitmentId } : {}),
      transcriptionId: detail.id,
      kind: cmtKind,
      owner: cmtOwner.trim(),
      recipient: cmtRecipient.trim(),
      description: cmtDescription.trim(),
      dueText: cmtDue.trim() || null,
    });
    setAddingCommitment(false);
    setEditingCommitmentId(null);
    toast.success(t("saved"));
    onChanged();
  }

  async function toggleCommitmentDone(item: Commitment, done: boolean) {
    await rpc.call("upsertCommitment", {
      id: item.id,
      transcriptionId: detail.id,
      kind: item.kind,
      owner: item.owner,
      recipient: item.recipient,
      description: item.description,
      dueText: item.dueText,
      sourceStartSec: item.sourceStartSec,
      done,
    });
    onChanged();
  }

  async function removeCommitment(id: string) {
    await rpc.call("deleteCommitment", { id });
    toast.success(t("deleted"));
    onChanged();
  }

  async function handleRegenerateSummary() {
    try {
      await rpc.call("regenerateSummary", { id: detail.id });
      setSpeakersSavedHint(false);
      toast.success(t("started"));
      onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRetranscribe() {
    try {
      const parsed = retranscribeSpeakers.trim()
        ? Math.max(1, Math.min(30, Number.parseInt(retranscribeSpeakers.trim(), 10)))
        : null;
      const hint = parsed !== null && Number.isFinite(parsed) ? parsed : null;
      await rpc.call("retranscribe", {
        id: detail.id,
        speakerCountHint: hint,
        generateSummary: retranscribeSummary,
      });
      setRetranscribeOpen(false);
      toast.success(t("started"));
      onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCopyMarkdown() {
    const res = await rpc.call("exportMarkdown", { id: detail.id, locale });
    const ok = await experimental_copyToClipboard({ text: res.markdown });
    if (ok) toast.success(t("copiedToClipboard"));
  }

  async function handleDownloadMarkdown() {
    const res = await rpc.call("exportMarkdown", { id: detail.id, locale });
    const blob = new Blob([res.markdown], { type: "text/markdown;charset=utf-8" });
    await experimental_saveFile({ fileName: res.filename, blob });
  }

  async function handleDiscussInThread() {
    const res = await rpc.call("exportMarkdown", { id: detail.id, locale });
    const prompt =
      locale === "ru"
        ? `Вот расшифровка и саммари встречи "${detail.title}" (${detail.meetingDate}). Давай обсудим итоги и договорённости:\n\n${res.markdown}`
        : `Here is the transcript and summary of the meeting "${detail.title}" (${detail.meetingDate}). Let's review the key outcomes and agreements:\n\n${res.markdown}`;
    navigate.toCompose({ initialPrompt: prompt, focusPrompt: true });
  }

  async function handleDelete() {
    if (!window.confirm(t("confirmDeleteTranscription"))) return;
    await rpc.call("deleteTranscription", { id: detail.id });
    toast.success(t("deleted"));
    onDeleted();
  }

  async function handleDeleteAudioFile() {
    if (!detail.recordingId) return;
    if (!window.confirm(t("confirmDeleteAudioFromTranscription"))) return;
    try {
      await rpc.call("deleteRecording", { id: detail.recordingId, force: true });
      toast.success(t("deleted"));
      onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  const audioUrl = detail.recordingId
    ? `/api/v1/plugins/${encodeURIComponent(pluginId)}/http/audio?recordingId=${encodeURIComponent(detail.recordingId)}`
    : null;

  const statusLabelKey: Record<string, TranslationKey> = {
    queued: "statusQueued",
    running: "statusRunning",
    completed: "statusCompleted",
    failed: "statusFailed",
    cancelled: "statusCancelled",
  };

  return (
    <div className="space-y-5">
      {/* Top Bar */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <Button
            variant="ghost"
            size="sm"
            className="-ml-2 h-7 px-2 text-muted-foreground"
            onClick={onBack}
          >
            <Icon name="ArrowLeft" className="mr-1.5 size-4" />
            {t("backToList")}
          </Button>

          {editingMeta ? (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Input
                value={metaTitle}
                onChange={(e) => setMetaTitle(e.target.value)}
                className="max-w-md"
              />
              <Input
                type="date"
                value={metaDate}
                onChange={(e) => setMetaDate(e.target.value)}
                className="w-40"
              />
              <Button size="sm" onClick={() => void saveMeta()}>
                {t("save")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setEditingMeta(false)}
              >
                {t("cancel")}
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-xl font-semibold tracking-tight text-foreground">
                {detail.title}
              </h2>
              <span
                className={cn(
                  "rounded-full border px-2 py-0.5 text-xs font-medium",
                  statusBadgeClasses(detail.status),
                )}
              >
                {t(statusLabelKey[detail.status] ?? "statusCompleted")}
              </span>
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium",
                  detail.recordingExists
                    ? "border-blue-500/25 bg-blue-500/10 text-blue-700 dark:text-blue-300"
                    : detail.recordingId
                      ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                      : "border-border bg-muted/50 text-muted-foreground",
                )}
                title={
                  detail.recordingExists && detail.recordingFilename
                    ? detail.recordingSizeBytes
                      ? `${detail.recordingFilename} (${formatBytes(detail.recordingSizeBytes)})`
                      : detail.recordingFilename
                    : undefined
                }
              >
                <Icon
                  name={detail.recordingExists ? "Mic" : "FileText"}
                  className="size-3"
                />
                {detail.recordingExists
                  ? t("audioAttachedBadge")
                  : detail.recordingId
                    ? t("audioFileMissingOnDiskBadge")
                    : t("audioMissingBadge")}
              </span>
              <Button
                size="icon"
                variant="ghost"
                className="size-7 text-muted-foreground"
                aria-label={t("editMetadata")}
                onClick={() => setEditingMeta(true)}
              >
                <Icon name="Pencil" className="size-3.5" />
              </Button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span>{detail.meetingDate}</span>
            <span>•</span>
            <span>{formatTime(detail.durationSec)}</span>
            <span>•</span>
            <span>{detail.asrModel}</span>
            <span>•</span>
            <span>{detail.diarizationEngine}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            onClick={() => void handleRegenerateSummary()}
            disabled={detail.segments.length === 0}
          >
            <Icon name="Sparkles" className="mr-1.5 size-3.5" />
            {t("regenerateSummary")}
          </Button>
          {detail.recordingExists && (
            <Button
              size="sm"
              variant={retranscribeOpen ? "secondary" : "outline"}
              onClick={() => setRetranscribeOpen((v) => !v)}
            >
              <Icon name="RefreshCw" className="mr-1.5 size-3.5" />
              {t("retranscribe")}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => void handleCopyMarkdown()}
          >
            <Icon name="Copy" className="mr-1.5 size-3.5" />
            {t("copyMarkdown")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void handleDownloadMarkdown()}
          >
            <Icon name="Download" className="mr-1.5 size-3.5" />
            {t("exportMarkdown")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void handleDiscussInThread()}
          >
            <Icon name="MessageSquare" className="mr-1.5 size-3.5" />
            {t("discussInThread")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            onClick={() => void handleDelete()}
          >
            <Icon name="Trash2" className="size-4" />
          </Button>
        </div>
      </div>

      {/* Re-transcribe Options Bar */}
      {retranscribeOpen && detail.recordingExists && (
        <div className="space-y-2.5 rounded-lg border border-border bg-muted/35 p-3.5 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 font-medium text-foreground">
              <span>{t("speakerCountLabel")}</span>
              <Input
                type="number"
                min={1}
                max={30}
                value={retranscribeSpeakers}
                onChange={(e) => setRetranscribeSpeakers(e.target.value)}
                placeholder={t("speakerCountAuto")}
                className="h-8 w-36 text-xs"
              />
            </label>
            <label className="flex items-center gap-2 text-foreground">
              <Checkbox
                checked={retranscribeSummary}
                onCheckedChange={(v) => setRetranscribeSummary(v === true)}
              />
              <span>{t("generateSummaryLabel")}</span>
            </label>
            <div className="ml-auto flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setRetranscribeOpen(false)}
              >
                {t("cancel")}
              </Button>
              <Button size="sm" onClick={() => void handleRetranscribe()}>
                <Icon name="RefreshCw" className="mr-1.5 size-3.5" />
                {t("retranscribeConfirm")}
              </Button>
            </div>
          </div>
          <p className="text-[11px] text-muted-foreground">
            {t("retranscribeSpeakersHint")}
          </p>
        </div>
      )}

      {/* Live Progress / Error Banner */}
      {(detail.status === "running" ||
        detail.status === "queued" ||
        Boolean(detail.activeJobStage)) && (
        <div className="rounded-lg border border-border bg-muted/40 p-3.5">
          <div className="flex items-center justify-between text-xs font-medium text-foreground">
            <span>{detail.activeJobStage ?? detail.status}</span>
            <span>{Math.round(detail.activeJobProgress ?? 0)}%</span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full bg-primary transition-all duration-300"
              style={{ width: `${Math.max(4, detail.activeJobProgress ?? 0)}%` }}
            />
          </div>
        </div>
      )}

      {detail.errorMessage && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          <span className="font-semibold">{t("errorPrefix")}: </span>
          {detail.errorMessage}
        </div>
      )}

      {/* Built-in Audio Player */}
      <Card>
        <CardContent className="space-y-2 py-3">
          {audioUrl && detail.recordingExists ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
                  <Icon name="Mic" className="size-4 shrink-0 text-blue-600 dark:text-blue-400" />
                  <span className="font-medium text-foreground">
                    {t("audioPlayer")}
                  </span>
                  {(detail.recordingFilename || detail.recordingTitle) && (
                    <span className="truncate font-mono text-[11px]">
                      {detail.recordingFilename ?? detail.recordingTitle}
                    </span>
                  )}
                  {detail.recordingSizeBytes !== null &&
                    detail.recordingSizeBytes !== undefined && (
                      <span className="shrink-0 text-[11px]">
                        • {formatBytes(detail.recordingSizeBytes)}
                      </span>
                    )}
                </div>
                {detail.recordingId && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                    onClick={() => void handleDeleteAudioFile()}
                  >
                    <Icon name="Trash2" className="mr-1.5 size-3.5" />
                    {t("deleteAudioFile")}
                  </Button>
                )}
              </div>
              <audio
                ref={audioRef}
                controls
                preload="metadata"
                src={audioUrl}
                className="h-9 w-full"
              />
            </>
          ) : (
            <div className="flex items-center gap-2.5 text-xs text-muted-foreground">
              <Icon name="FileText" className="size-4 shrink-0" />
              <span className="font-medium text-foreground">
                {detail.recordingId
                  ? t("audioFileMissingOnDiskBadge")
                  : t("audioMissingBadge")}
              </span>
              <span>—</span>
              <span>
                {detail.recordingId ? t("audioMissing") : t("audioRemovedNotice")}
              </span>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Agreements & Promises (Highlighted Separate Block) */}
      <Card className="border-primary/30">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Icon name="ListChecks" className="size-4 text-primary" />
            {t("commitmentsSection")}
            <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-normal text-muted-foreground">
              {detail.commitments.length}
            </span>
          </CardTitle>
          <Button size="sm" variant="outline" onClick={startAddCommitment}>
            <Icon name="Plus" className="mr-1 size-3.5" />
            {t("addCommitment")}
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {addingCommitment && (
            <div className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <select
                  value={cmtKind}
                  onChange={(e) => setCmtKind(e.target.value as CommitmentKind)}
                  className="rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground"
                >
                  <option value="agreement">{t("commitmentKindAgreement")}</option>
                  <option value="promise">{t("commitmentKindPromise")}</option>
                  <option value="action_item">{t("commitmentKindAction")}</option>
                </select>
                <Input
                  value={cmtOwner}
                  onChange={(e) => setCmtOwner(e.target.value)}
                  placeholder={t("commitmentOwner")}
                  className="h-8 text-xs"
                />
                <Input
                  value={cmtRecipient}
                  onChange={(e) => setCmtRecipient(e.target.value)}
                  placeholder={t("commitmentRecipient")}
                  className="h-8 text-xs"
                />
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <Input
                  value={cmtDescription}
                  onChange={(e) => setCmtDescription(e.target.value)}
                  placeholder={t("commitmentWhat")}
                  className="h-8 text-xs sm:col-span-2"
                />
                <Input
                  value={cmtDue}
                  onChange={(e) => setCmtDue(e.target.value)}
                  placeholder={t("commitmentDue")}
                  className="h-8 text-xs"
                />
              </div>
              <div className="flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setAddingCommitment(false)}
                >
                  {t("cancel")}
                </Button>
                <Button size="sm" onClick={() => void saveCommitment()}>
                  {t("save")}
                </Button>
              </div>
            </div>
          )}

          {detail.commitments.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("commitmentsEmpty")}</p>
          ) : (
            <ul className="divide-y divide-border">
              {detail.commitments.map((item) => {
                const kindLabel =
                  item.kind === "promise"
                    ? t("commitmentKindPromise")
                    : item.kind === "action_item"
                      ? t("commitmentKindAction")
                      : t("commitmentKindAgreement");
                return (
                  <li
                    key={item.id}
                    className="flex items-start gap-3 py-2.5 text-sm"
                  >
                    <Checkbox
                      checked={item.done}
                      onCheckedChange={(v) =>
                        void toggleCommitmentDone(item, v === true)
                      }
                      className="mt-0.5"
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-secondary-foreground">
                          {kindLabel}
                        </span>
                        {(item.owner || item.recipient) && (
                          <span className="text-xs font-medium text-foreground">
                            {item.owner}
                            {item.recipient ? ` → ${item.recipient}` : ""}
                          </span>
                        )}
                        {item.dueText && (
                          <span className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">
                            {item.dueText}
                          </span>
                        )}
                        {item.sourceStartSec !== null && detail.recordingExists && (
                          <button
                            type="button"
                            onClick={() => seekAudio(item.sourceStartSec)}
                            className="font-mono text-[11px] text-primary hover:underline"
                            title={t("commitmentJumpToAudio", {
                              time: formatTime(item.sourceStartSec),
                            })}
                          >
                            [{formatTime(item.sourceStartSec)}]
                          </button>
                        )}
                      </div>
                      <p
                        className={cn(
                          "text-sm text-foreground",
                          item.done && "text-muted-foreground line-through",
                        )}
                      >
                        {item.description}
                      </p>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-7 text-muted-foreground"
                        onClick={() => startEditCommitment(item)}
                      >
                        <Icon name="Pencil" className="size-3.5" />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-7 text-muted-foreground hover:text-destructive"
                        onClick={() => void removeCommitment(item.id)}
                      >
                        <Icon name="Trash2" className="size-3.5" />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* Summary Section */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Icon name="FileText" className="size-4" />
            {t("summarySection")}
          </CardTitle>
          {!editingSummary && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setSummaryDraft(detail.summaryMd);
                setEditingSummary(true);
              }}
            >
              <Icon name="Pencil" className="mr-1.5 size-3.5" />
              {t("edit")}
            </Button>
          )}
        </CardHeader>
        <CardContent className="space-y-3">
          {detail.keyTopics.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                {t("keyTopics")}:
              </span>
              {detail.keyTopics.map((topic, i) => (
                <span
                  key={`${topic}-${i}`}
                  className="rounded-full border border-border bg-muted/50 px-2.5 py-0.5 text-xs text-foreground"
                >
                  {topic}
                </span>
              ))}
            </div>
          )}

          {editingSummary ? (
            <div className="space-y-2">
              <textarea
                value={summaryDraft}
                onChange={(e) => setSummaryDraft(e.target.value)}
                rows={8}
                className="w-full rounded-md border border-input bg-background p-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
              <div className="flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setEditingSummary(false)}
                >
                  {t("cancel")}
                </Button>
                <Button size="sm" onClick={() => void saveSummary()}>
                  {t("save")}
                </Button>
              </div>
            </div>
          ) : detail.summaryMd.trim() ? (
            <div className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">
              {detail.summaryMd}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t("summaryEmpty")}</p>
          )}
        </CardContent>
      </Card>

      {/* Speaker Rename + Transcript */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Icon name="Users" className="size-4" />
            {t("transcriptSection")}
            <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-normal text-muted-foreground">
              {detail.segments.length}
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {speakerOrder.length > 0 && (
            <div className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t("speakersPanel")}
                  </span>
                  <span className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                    {speakerOrder.length}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant={pendingAutoMergeCount > 0 ? "default" : "secondary"}
                  className="h-7 text-xs"
                  onClick={() => void saveSpeakerNames()}
                >
                  {pendingAutoMergeCount > 0
                    ? t("applyAndMergeSpeakers", { count: pendingAutoMergeCount })
                    : t("applySpeakerNames")}
                </Button>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {speakerOrder.map((spkId, idx) => {
                  const stats = speakerStats.get(spkId);
                  const isMergingThis = mergingSourceId === spkId;
                  return (
                    <div
                      key={spkId}
                      className={cn(
                        "flex items-center gap-1.5 rounded-md p-1",
                        isMergingThis && "bg-primary/10 ring-1 ring-primary/30",
                      )}
                    >
                      <span
                        className={cn(
                          "shrink-0 rounded border px-1.5 py-0.5 font-mono text-[11px]",
                          speakerBadgeClasses(idx),
                        )}
                        title={
                          stats
                            ? `${stats.count} / ${formatTime(stats.durationSec > 0 ? Math.max(1, Math.round(stats.durationSec)) : 0)}`
                            : undefined
                        }
                      >
                        {spkId}
                      </span>
                      <Input
                        value={speakerDrafts[spkId] ?? spkId}
                        onChange={(e) =>
                          setSpeakerDrafts((prev) => ({
                            ...prev,
                            [spkId]: e.target.value,
                          }))
                        }
                        placeholder={t("renameSpeakerPlaceholder")}
                        className="h-7 min-w-0 flex-1 text-xs"
                      />
                      {stats && (
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                          {formatTime(
                            stats.durationSec > 0
                              ? Math.max(1, Math.round(stats.durationSec))
                              : 0,
                          )}
                        </span>
                      )}
                      {speakerOrder.length > 1 && (
                        <Button
                          size="icon"
                          variant={isMergingThis ? "secondary" : "ghost"}
                          className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
                          aria-label={t("mergeSpeaker")}
                          onClick={() =>
                            isMergingThis
                              ? setMergingSourceId(null)
                              : startManualMerge(spkId)
                          }
                        >
                          <Icon name="GitMerge" className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>

              {mergingSourceId && speakerOrder.length > 1 && (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-primary/30 bg-background/80 p-2 text-xs">
                  <span className="font-medium text-foreground">
                    {t("mergeSpeakerInto", {
                      source: `${displaySpeaker(mergingSourceId)}${displaySpeaker(mergingSourceId) !== mergingSourceId ? ` (${mergingSourceId})` : ""}`,
                    })}
                  </span>
                  <select
                    value={mergeTargetId}
                    onChange={(e) => setMergeTargetId(e.target.value)}
                    disabled={mergingBusy}
                    className="min-w-44 flex-1 rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
                  >
                    <option value="">{t("selectTargetSpeaker")}</option>
                    {speakerOrder
                      .filter((id) => id !== mergingSourceId)
                      .map((id) => {
                        const st = speakerStats.get(id);
                        const label = displaySpeaker(id);
                        return (
                          <option key={id} value={id}>
                            {label !== id ? `${label} (${id})` : id}
                            {st ? ` — ${formatTime(st.durationSec)}` : ""}
                          </option>
                        );
                      })}
                  </select>
                  <Button
                    size="sm"
                    className="h-7 text-xs"
                    disabled={mergingBusy || !mergeTargetId}
                    onClick={() => void confirmManualMerge()}
                  >
                    <Icon name="GitMerge" className="mr-1 size-3.5" />
                    {t("mergeSpeakerConfirm")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={mergingBusy}
                    onClick={() => setMergingSourceId(null)}
                  >
                    {t("cancel")}
                  </Button>
                </div>
              )}

              {speakerOrder.length > 1 && (
                <p className="text-[11px] text-muted-foreground">
                  {t("speakersAutoMergeHint")}
                </p>
              )}
              {speakersSavedHint && (
                <p className="text-xs text-muted-foreground">
                  {t("speakersUpdatedHint")}
                </p>
              )}
            </div>
          )}

          {detail.segments.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("transcriptEmpty")}</p>
          ) : (
            <div className="divide-y divide-border">
              {detail.segments.map((seg) => {
                const spkIdx = Math.max(0, speakerOrder.indexOf(seg.speakerId));
                const isEditing = editingSegmentId === seg.id;
                return (
                  <div key={seg.id} className="group py-2.5">
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            "rounded border px-2 py-0.5 text-xs font-medium",
                            speakerBadgeClasses(spkIdx),
                          )}
                        >
                          {displaySpeaker(seg.speakerId)}
                        </span>
                        <button
                          type="button"
                          onClick={() => seekAudio(seg.startSec)}
                          disabled={!detail.recordingExists}
                          className="font-mono text-xs text-muted-foreground hover:text-primary hover:underline disabled:no-underline"
                        >
                          {formatTime(seg.startSec)} – {formatTime(seg.endSec)}
                        </button>
                      </div>
                      {!isEditing && (
                        <Button
                          size="icon"
                          variant="ghost"
                          className="size-6 opacity-0 transition-opacity group-hover:opacity-100"
                          aria-label={t("editSegment")}
                          onClick={() => {
                            setEditingSegmentId(seg.id);
                            setSegmentTextDraft(seg.text);
                            setSegmentSpeakerDraft(seg.speakerId);
                          }}
                        >
                          <Icon name="Pencil" className="size-3.5" />
                        </Button>
                      )}
                    </div>

                    {isEditing ? (
                      <div className="space-y-2 pt-1">
                        <div className="flex items-center gap-2">
                          <select
                            value={segmentSpeakerDraft}
                            onChange={(e) => setSegmentSpeakerDraft(e.target.value)}
                            className="rounded-md border border-input bg-background px-2 py-1 text-xs"
                          >
                            {speakerOrder.map((id) => (
                              <option key={id} value={id}>
                                {displaySpeaker(id)} ({id})
                              </option>
                            ))}
                          </select>
                        </div>
                        <textarea
                          value={segmentTextDraft}
                          onChange={(e) => setSegmentTextDraft(e.target.value)}
                          rows={3}
                          className="w-full rounded-md border border-input bg-background p-2 text-sm text-foreground"
                        />
                        <div className="flex justify-end gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setEditingSegmentId(null)}
                          >
                            {t("cancel")}
                          </Button>
                          <Button
                            size="sm"
                            onClick={() => void saveSegment(seg)}
                          >
                            {t("save")}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <p className="text-sm leading-relaxed text-foreground">
                        {seg.text}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
