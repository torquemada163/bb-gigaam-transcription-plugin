import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { rename, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { SUPPORTED_MEDIA_EXTENSIONS } from "./types.ts";

const execFileAsync = promisify(execFile);

const EXTENSION_TO_MIME: Record<string, string> = {
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".wma": "audio/x-ms-wma",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".m4v": "video/x-m4v",
};

export function inferMimeType(filename: string, provided?: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext in EXTENSION_TO_MIME) {
    return EXTENSION_TO_MIME[ext];
  }
  if (provided && provided.trim()) {
    return provided.trim();
  }
  return "application/octet-stream";
}

export function isSupportedMediaFile(filename: string): boolean {
  const ext = path.extname(filename).toLowerCase();
  return (SUPPORTED_MEDIA_EXTENSIONS as readonly string[]).includes(ext);
}

function sanitizeStoredBasename(originalFilename: string): string {
  const ext = path.extname(originalFilename).toLowerCase() || ".bin";
  const stem = path
    .basename(originalFilename, path.extname(originalFilename))
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  const safeStem = stem || "recording";
  return `${Date.now()}_${randomUUID().slice(0, 8)}_${safeStem}${ext}`;
}

export function resolvePluginDataDir(
  bbDataDir: string | null | undefined,
  pluginId: string,
): string {
  const base =
    bbDataDir && bbDataDir.trim()
      ? bbDataDir.trim()
      : path.join(os.homedir(), ".bb");
  return path.join(base, "plugins", pluginId);
}

export interface StoredFileResult {
  storedFilename: string;
  absolutePath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

interface PendingUpload {
  id: string;
  tempPath: string;
  originalFilename: string;
  mimeType: string;
  expectedBytes: number | null;
  receivedBytes: number;
  hash: ReturnType<typeof createHash>;
  createdAt: number;
}

export class RecordingStorage {
  private readonly defaultRoot: string;
  private readonly tempRoot: string;
  private readonly uploads = new Map<string, PendingUpload>();

  constructor(pluginDataDir: string) {
    this.defaultRoot = path.join(pluginDataDir, "recordings");
    this.tempRoot = path.join(pluginDataDir, "tmp");
  }

  resolveStorageDir(configuredDir?: string): string {
    const trimmed = configuredDir?.trim();
    const target = trimmed ? path.resolve(trimmed) : this.defaultRoot;
    mkdirSync(target, { recursive: true });
    return target;
  }

  resolveFilePath(storedFilename: string, configuredDir?: string): string {
    const root = this.resolveStorageDir(configuredDir);
    const cleaned = path.basename(storedFilename);
    if (!cleaned || cleaned !== storedFilename) {
      throw new Error("Invalid stored filename");
    }
    const full = path.resolve(root, cleaned);
    if (!full.startsWith(root + path.sep) && full !== root) {
      throw new Error("Path escapes storage root");
    }
    return full;
  }

  fileExists(storedFilename: string, configuredDir?: string): boolean {
    try {
      const full = this.resolveFilePath(storedFilename, configuredDir);
      return existsSync(full);
    } catch {
      return false;
    }
  }

  async importFromLocalPath(
    sourcePath: string,
    configuredDir?: string,
  ): Promise<StoredFileResult & { originalFilename: string }> {
    const resolvedSource = path.resolve(sourcePath.trim());
    const info = await stat(resolvedSource);
    if (!info.isFile()) {
      throw new Error("Selected path is not a regular file");
    }
    const originalFilename = path.basename(resolvedSource);
    if (!isSupportedMediaFile(originalFilename)) {
      throw new Error(
        `Unsupported media extension "${path.extname(originalFilename)}". Supported: ${SUPPORTED_MEDIA_EXTENSIONS.join(", ")}`,
      );
    }

    const storageDir = this.resolveStorageDir(configuredDir);
    const storedFilename = sanitizeStoredBasename(originalFilename);
    const destPath = path.join(storageDir, storedFilename);

    const hash = createHash("sha256");
    let sizeBytes = 0;

    await new Promise<void>((resolve, reject) => {
      const reader = createReadStream(resolvedSource);
      const writer = createWriteStream(destPath);
      reader.on("data", (chunk: string | Buffer) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        sizeBytes += buf.length;
        hash.update(buf);
      });
      reader.on("error", reject);
      writer.on("error", reject);
      writer.on("finish", resolve);
      reader.pipe(writer);
    });

    return {
      originalFilename,
      storedFilename,
      absolutePath: destPath,
      mimeType: inferMimeType(originalFilename),
      sizeBytes,
      sha256: hash.digest("hex"),
    };
  }

  initUpload(input: {
    filename: string;
    mimeType?: string;
    sizeBytes?: number;
  }): { uploadId: string } {
    if (!isSupportedMediaFile(input.filename)) {
      throw new Error(
        `Unsupported media extension "${path.extname(input.filename)}". Supported: ${SUPPORTED_MEDIA_EXTENSIONS.join(", ")}`,
      );
    }
    mkdirSync(this.tempRoot, { recursive: true });
    const id = `upl_${randomUUID().slice(0, 12)}`;
    const tempPath = path.join(this.tempRoot, `${id}.part`);
    this.uploads.set(id, {
      id,
      tempPath,
      originalFilename: path.basename(input.filename),
      mimeType: inferMimeType(input.filename, input.mimeType),
      expectedBytes: input.sizeBytes ?? null,
      receivedBytes: 0,
      hash: createHash("sha256"),
      createdAt: Date.now(),
    });
    return { uploadId: id };
  }

  async appendUploadChunk(
    uploadId: string,
    chunkBase64: string,
  ): Promise<{ receivedBytes: number }> {
    const upload = this.uploads.get(uploadId);
    if (!upload) {
      throw new Error("Upload session not found or expired");
    }
    const buf = Buffer.from(chunkBase64, "base64");
    upload.hash.update(buf);
    upload.receivedBytes += buf.length;

    await new Promise<void>((resolve, reject) => {
      const ws = createWriteStream(upload.tempPath, { flags: "a" });
      ws.on("error", reject);
      ws.on("finish", resolve);
      ws.end(buf);
    });

    return { receivedBytes: upload.receivedBytes };
  }

  async finalizeUpload(
    uploadId: string,
    configuredDir?: string,
  ): Promise<StoredFileResult & { originalFilename: string }> {
    const upload = this.uploads.get(uploadId);
    if (!upload) {
      throw new Error("Upload session not found or expired");
    }
    this.uploads.delete(uploadId);
    if (upload.receivedBytes === 0 || !existsSync(upload.tempPath)) {
      throw new Error("Uploaded file is empty");
    }

    const storageDir = this.resolveStorageDir(configuredDir);
    const storedFilename = sanitizeStoredBasename(upload.originalFilename);
    const destPath = path.join(storageDir, storedFilename);

    try {
      await rename(upload.tempPath, destPath);
    } catch {
      // Cross-device rename fallback (e.g. custom external drive storageDir)
      await new Promise<void>((resolve, reject) => {
        const reader = createReadStream(upload.tempPath);
        const writer = createWriteStream(destPath);
        reader.on("error", reject);
        writer.on("error", reject);
        writer.on("finish", resolve);
        reader.pipe(writer);
      });
      await unlink(upload.tempPath).catch(() => undefined);
    }

    return {
      originalFilename: upload.originalFilename,
      storedFilename,
      absolutePath: destPath,
      mimeType: upload.mimeType,
      sizeBytes: upload.receivedBytes,
      sha256: upload.hash.digest("hex"),
    };
  }

  abortUpload(uploadId: string): void {
    const upload = this.uploads.get(uploadId);
    if (!upload) return;
    this.uploads.delete(uploadId);
    if (existsSync(upload.tempPath)) {
      try {
        unlinkSync(upload.tempPath);
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  async deleteStoredFile(
    storedFilename: string,
    configuredDir?: string,
  ): Promise<boolean> {
    const full = this.resolveFilePath(storedFilename, configuredDir);
    if (!existsSync(full)) return false;
    await unlink(full);
    return true;
  }

  getFileStat(
    storedFilename: string,
    configuredDir?: string,
  ): { absolutePath: string; sizeBytes: number } | null {
    const full = this.resolveFilePath(storedFilename, configuredDir);
    if (!existsSync(full)) return null;
    const info = statSync(full);
    if (!info.isFile()) return null;
    return { absolutePath: full, sizeBytes: info.size };
  }

  dispose(): void {
    for (const id of [...this.uploads.keys()]) {
      this.abortUpload(id);
    }
  }
}

/**
 * Opens a native OS file picker on the local host (macOS / Linux / Windows).
 * Returns null if cancelled or unsupported in a headless environment.
 */
export async function pickLocalMediaFile(): Promise<{
  supported: boolean;
  cancelled: boolean;
  path: string | null;
}> {
  const platform = process.platform;
  try {
    if (platform === "darwin") {
      const script = [
        'set chosenFile to choose file with prompt "Select audio or video recording"',
        "return POSIX path of chosenFile",
      ].join("\n");
      const { stdout } = await execFileAsync("osascript", ["-e", script], {
        timeout: 120_000,
      });
      const picked = stdout.trim();
      return { supported: true, cancelled: !picked, path: picked || null };
    }
    if (platform === "linux") {
      const filter = SUPPORTED_MEDIA_EXTENSIONS.map((e) => `*${e}`).join(" ");
      const { stdout } = await execFileAsync(
        "zenity",
        [
          "--file-selection",
          "--title=Select audio or video recording",
          `--file-filter=Audio/Video | ${filter}`,
        ],
        { timeout: 120_000 },
      );
      const picked = stdout.trim();
      return { supported: true, cancelled: !picked, path: picked || null };
    }
    if (platform === "win32") {
      const ps = [
        "Add-Type -AssemblyName System.Windows.Forms;",
        "$d = New-Object System.Windows.Forms.OpenFileDialog;",
        "$d.Title = 'Select audio or video recording';",
        "$d.Filter = 'Audio/Video|*.wav;*.mp3;*.m4a;*.ogg;*.opus;*.flac;*.mp4;*.mov;*.mkv;*.webm|All Files|*.*';",
        "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }",
      ].join(" ");
      const { stdout } = await execFileAsync(
        "powershell",
        ["-NoProfile", "-STA", "-Command", ps],
        { timeout: 120_000 },
      );
      const picked = stdout.trim();
      return { supported: true, cancelled: !picked, path: picked || null };
    }
    return { supported: false, cancelled: false, path: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // macOS osascript returns exit code 1 with "User canceled" (-128)
    if (
      msg.includes("-128") ||
      msg.toLowerCase().includes("cancel") ||
      (err as { code?: number }).code === 1
    ) {
      return { supported: true, cancelled: true, path: null };
    }
    return { supported: false, cancelled: false, path: null };
  }
}
