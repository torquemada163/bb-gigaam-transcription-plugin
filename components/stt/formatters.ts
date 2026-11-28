import type { useRpc } from "@get-bb/plugin-sdk/app";
import type { sttRpcContract } from "@/server";

export function formatTime(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return "—";
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function todayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

const CHUNK_SIZE_BYTES = 1024 * 1024; // 1 MB chunks keep JSON RPC payloads small and reliable

export async function uploadBrowserFile(
  rpc: ReturnType<typeof useRpc<typeof sttRpcContract>>,
  file: File,
  options: {
    title?: string;
    notes?: string;
    onProgress?: (percent: number) => void;
  },
) {
  const { uploadId } = await rpc.call("initUpload", {
    filename: file.name,
    ...(file.type ? { mimeType: file.type } : {}),
    sizeBytes: file.size,
  });

  try {
    let offset = 0;
    while (offset < file.size) {
      const slice = file.slice(offset, offset + CHUNK_SIZE_BYTES);
      const buf = await slice.arrayBuffer();
      const chunkBase64 = arrayBufferToBase64(buf);
      await rpc.call("uploadChunk", { uploadId, chunkBase64 });
      offset += slice.size;
      options.onProgress?.(
        Math.min(99, Math.round((offset / Math.max(1, file.size)) * 100)),
      );
    }
    const trimmedTitle = options.title?.trim();
    const trimmedNotes = options.notes?.trim();
    const recording = await rpc.call("completeUpload", {
      uploadId,
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      ...(trimmedNotes ? { notes: trimmedNotes } : {}),
    });
    options.onProgress?.(100);
    return recording;
  } catch (err) {
    await rpc.call("abortUpload", { uploadId }).catch(() => undefined);
    throw err;
  }
}

export function statusBadgeClasses(status: string): string {
  switch (status) {
    case "completed":
      return "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30";
    case "running":
      return "bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/30";
    case "queued":
      return "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30";
    case "failed":
      return "bg-destructive/15 text-destructive border-destructive/30";
    default:
      return "bg-muted text-muted-foreground border-border";
  }
}

export function speakerBadgeClasses(index: number): string {
  const palette = [
    "bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/25",
    "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/25",
    "bg-purple-500/15 text-purple-700 dark:text-purple-300 border-purple-500/25",
    "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/25",
    "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/25",
    "bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/25",
  ];
  return palette[Math.abs(index) % palette.length];
}
