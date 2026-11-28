import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { Recording, sttRpcContract } from "@/server";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import {
  translate,
  type ResolvedLocale,
  type TranslationKey,
} from "@/src/i18n";
import { SUPPORTED_MEDIA_EXTENSIONS } from "@/src/types";
import { formatBytes, todayIsoDate, uploadBrowserFile } from "./formatters";

type SourceMode = "existing" | "local" | "upload";

export function AddRecordingDialog({
  open,
  onOpenChange,
  locale,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  locale: ResolvedLocale;
  onAdded: (recording: Recording) => void;
}) {
  const rpc = useRpc<typeof sttRpcContract>();
  const t = (key: TranslationKey, params?: Record<string, string | number>) =>
    translate(locale, key, params);

  const [mode, setMode] = useState<"local" | "upload">("local");
  const [localPath, setLocalPath] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);

  useEffect(() => {
    if (!open) {
      setLocalPath("");
      setSelectedFile(null);
      setTitle("");
      setNotes("");
      setUploadPercent(null);
      setBusy(false);
    }
  }, [open]);

  async function handlePickLocal() {
    const res = await rpc.call("pickLocalFile");
    if (!res.supported) {
      toast.info(t("noLocalPicker"));
      return;
    }
    if (!res.cancelled && res.path) {
      setLocalPath(res.path);
      if (!title.trim()) {
        const base = res.path.split(/[\\/]/).pop() ?? "";
        setTitle(base.replace(/\.[^.]+$/, ""));
      }
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      let recording: Recording;
      const trimmedTitle = title.trim();
      const trimmedNotes = notes.trim();
      if (mode === "local") {
        if (!localPath.trim()) return;
        recording = await rpc.call("importLocalRecording", {
          sourcePath: localPath.trim(),
          ...(trimmedTitle ? { title: trimmedTitle } : {}),
          ...(trimmedNotes ? { notes: trimmedNotes } : {}),
        });
      } else {
        if (!selectedFile) return;
        recording = await uploadBrowserFile(rpc, selectedFile, {
          ...(trimmedTitle ? { title: trimmedTitle } : {}),
          ...(trimmedNotes ? { notes: trimmedNotes } : {}),
          onProgress: (p) => setUploadPercent(p),
        });
      }
      toast.success(t("saved"));
      onAdded(recording);
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setUploadPercent(null);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("addRecording")}</DialogTitle>
          <DialogDescription>{t("dropzoneHint")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant={mode === "local" ? "default" : "outline"}
              onClick={() => setMode("local")}
            >
              <Icon name="FolderOpen" className="mr-1.5 size-4" />
              {t("sourceLocalFile")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={mode === "upload" ? "default" : "outline"}
              onClick={() => setMode("upload")}
            >
              <Icon name="Upload" className="mr-1.5 size-4" />
              {t("sourceUpload")}
            </Button>
          </div>

          {mode === "local" ? (
            <div className="space-y-2">
              <div className="flex gap-2">
                <Input
                  value={localPath}
                  onChange={(e) => setLocalPath(e.target.value)}
                  placeholder={t("localFilePathPlaceholder")}
                  disabled={busy}
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void handlePickLocal()}
                  disabled={busy}
                >
                  {t("chooseLocalFile")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <input
                type="file"
                accept={SUPPORTED_MEDIA_EXTENSIONS.join(",")}
                disabled={busy}
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  setSelectedFile(file);
                  if (file && !title.trim()) {
                    setTitle(file.name.replace(/\.[^.]+$/, ""));
                  }
                }}
                className="block w-full cursor-pointer rounded-md border border-dashed border-border bg-muted/30 p-3 text-sm text-foreground file:mr-3 file:rounded file:border-0 file:bg-secondary file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-secondary-foreground"
              />
              {selectedFile && (
                <p className="text-xs text-muted-foreground">
                  {selectedFile.name} ({formatBytes(selectedFile.size)})
                </p>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-muted-foreground">
              {t("title")}
            </label>
            <Input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t("titlePlaceholder")}
              disabled={busy}
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-muted-foreground">
              {t("notes")}
            </label>
            <Input
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={t("notesPlaceholder")}
              disabled={busy}
            />
          </div>

          {uploadPercent !== null && (
            <p className="text-xs text-muted-foreground">
              {t("uploading", { percent: uploadPercent })}
            </p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              {t("cancel")}
            </Button>
            <Button
              type="submit"
              disabled={
                busy ||
                (mode === "local" ? !localPath.trim() : !selectedFile)
              }
            >
              {busy ? t("importing") : t("saveToStorage")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function NewTranscriptionDialog({
  open,
  onOpenChange,
  locale,
  recordings,
  preselectedRecordingId,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  locale: ResolvedLocale;
  recordings: Recording[];
  preselectedRecordingId?: string | null;
  onCreated: (transcriptionId: string) => void;
}) {
  const rpc = useRpc<typeof sttRpcContract>();
  const t = (key: TranslationKey, params?: Record<string, string | number>) =>
    translate(locale, key, params);

  const [sourceMode, setSourceMode] = useState<SourceMode>(
    preselectedRecordingId ? "existing" : recordings.length > 0 ? "existing" : "local",
  );
  const [recordingId, setRecordingId] = useState<string>(
    preselectedRecordingId ?? recordings[0]?.id ?? "",
  );
  const [localPath, setLocalPath] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [meetingDate, setMeetingDate] = useState(todayIsoDate());
  const [speakerCount, setSpeakerCount] = useState("");
  const [generateSummary, setGenerateSummary] = useState(true);
  const [busy, setBusy] = useState(false);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);

  useEffect(() => {
    if (open) {
      const initialRec =
        (preselectedRecordingId &&
          recordings.find((r) => r.id === preselectedRecordingId)) ||
        null;
      if (initialRec) {
        setSourceMode("existing");
        setRecordingId(initialRec.id);
        setTitle(initialRec.title);
      } else {
        setSourceMode(recordings.length > 0 ? "existing" : "local");
        setRecordingId(recordings[0]?.id ?? "");
        setTitle("");
      }
      setLocalPath("");
      setSelectedFile(null);
      setMeetingDate(todayIsoDate());
      setSpeakerCount("");
      setGenerateSummary(true);
      setUploadPercent(null);
      setBusy(false);
    }
  }, [open, preselectedRecordingId, recordings]);

  async function handlePickLocal() {
    const res = await rpc.call("pickLocalFile");
    if (!res.supported) {
      toast.info(t("noLocalPicker"));
      return;
    }
    if (!res.cancelled && res.path) {
      setLocalPath(res.path);
      if (!title.trim()) {
        const base = res.path.split(/[\\/]/).pop() ?? "";
        setTitle(base.replace(/\.[^.]+$/, ""));
      }
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      let targetRecId = recordingId;
      if (sourceMode === "local") {
        if (!localPath.trim()) return;
        const imported = await rpc.call("importLocalRecording", {
          sourcePath: localPath.trim(),
          title: title.trim(),
        });
        targetRecId = imported.id;
      } else if (sourceMode === "upload") {
        if (!selectedFile) return;
        const uploaded = await uploadBrowserFile(rpc, selectedFile, {
          title: title.trim(),
          onProgress: (p) => setUploadPercent(p),
        });
        targetRecId = uploaded.id;
      }

      if (!targetRecId) {
        toast.error(t("selectRecordingPlaceholder"));
        return;
      }

      const parsedSpeakers = speakerCount.trim()
        ? Number.parseInt(speakerCount.trim(), 10)
        : null;

      const { transcription } = await rpc.call("createTranscription", {
        recordingId: targetRecId,
        title: title.trim(),
        meetingDate,
        speakerCountHint:
          parsedSpeakers && Number.isFinite(parsedSpeakers) && parsedSpeakers > 0
            ? parsedSpeakers
            : null,
        generateSummary,
      });

      toast.success(t("started"));
      onCreated(transcription.id);
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setUploadPercent(null);
    }
  }

  const canSubmit =
    !busy &&
    title.trim().length > 0 &&
    ((sourceMode === "existing" && Boolean(recordingId)) ||
      (sourceMode === "local" && localPath.trim().length > 0) ||
      (sourceMode === "upload" && Boolean(selectedFile)));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("newTranscription")}</DialogTitle>
          <DialogDescription>{t("subtitle")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1.5 sm:col-span-2">
              <label className="text-xs font-medium text-muted-foreground">
                {t("title")}
              </label>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("titlePlaceholder")}
                disabled={busy}
                required
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground">
                {t("meetingDate")}
              </label>
              <Input
                type="date"
                value={meetingDate}
                onChange={(e) => setMeetingDate(e.target.value)}
                disabled={busy}
                required
              />
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-xs font-medium text-muted-foreground">
              {t("sourceLabel")}
            </label>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant={sourceMode === "existing" ? "default" : "outline"}
                onClick={() => setSourceMode("existing")}
              >
                <Icon name="Folder" className="mr-1.5 size-4" />
                {t("sourceExisting")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={sourceMode === "local" ? "default" : "outline"}
                onClick={() => setSourceMode("local")}
              >
                <Icon name="FolderOpen" className="mr-1.5 size-4" />
                {t("sourceLocalFile")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={sourceMode === "upload" ? "default" : "outline"}
                onClick={() => setSourceMode("upload")}
              >
                <Icon name="Upload" className="mr-1.5 size-4" />
                {t("sourceUpload")}
              </Button>
            </div>

            {sourceMode === "existing" && (
              <select
                value={recordingId}
                onChange={(e) => {
                  const id = e.target.value;
                  setRecordingId(id);
                  const rec = recordings.find((r) => r.id === id);
                  if (rec && !title.trim()) {
                    setTitle(rec.title);
                  }
                }}
                disabled={busy}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              >
                <option value="">{t("selectRecordingPlaceholder")}</option>
                {recordings.map((rec) => (
                  <option key={rec.id} value={rec.id}>
                    {rec.title} ({formatBytes(rec.sizeBytes)})
                  </option>
                ))}
              </select>
            )}

            {sourceMode === "local" && (
              <div className="flex gap-2">
                <Input
                  value={localPath}
                  onChange={(e) => setLocalPath(e.target.value)}
                  placeholder={t("localFilePathPlaceholder")}
                  disabled={busy}
                />
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void handlePickLocal()}
                  disabled={busy}
                >
                  {t("chooseLocalFile")}
                </Button>
              </div>
            )}

            {sourceMode === "upload" && (
              <div className="space-y-1.5">
                <input
                  type="file"
                  accept={SUPPORTED_MEDIA_EXTENSIONS.join(",")}
                  disabled={busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null;
                    setSelectedFile(file);
                    if (file && !title.trim()) {
                      setTitle(file.name.replace(/\.[^.]+$/, ""));
                    }
                  }}
                  className="block w-full cursor-pointer rounded-md border border-dashed border-border bg-muted/30 p-3 text-sm text-foreground file:mr-3 file:rounded file:border-0 file:bg-secondary file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-secondary-foreground"
                />
                {selectedFile && (
                  <p className="text-xs text-muted-foreground">
                    {selectedFile.name} ({formatBytes(selectedFile.size)})
                  </p>
                )}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">
                {t("speakerCountLabel")}
              </label>
              <Input
                type="number"
                min={1}
                max={30}
                value={speakerCount}
                onChange={(e) => setSpeakerCount(e.target.value)}
                placeholder={t("speakerCountAuto")}
                disabled={busy}
              />
              <p className="text-[11px] text-muted-foreground">
                {t("speakerCountHint")}
              </p>
            </div>
            <div className="flex items-center gap-2.5 pt-5">
              <Checkbox
                id="stt-gen-summary"
                checked={generateSummary}
                onCheckedChange={(v) => setGenerateSummary(v === true)}
                disabled={busy}
              />
              <label
                htmlFor="stt-gen-summary"
                className="cursor-pointer text-xs text-foreground"
              >
                {t("generateSummaryLabel")}
              </label>
            </div>
          </div>

          {uploadPercent !== null && (
            <p className="text-xs text-muted-foreground">
              {t("uploading", { percent: uploadPercent })}
            </p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {busy ? t("processing") : t("createAndRun")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
