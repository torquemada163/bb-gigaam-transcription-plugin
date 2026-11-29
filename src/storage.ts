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
import { readdir, rename, stat, unlink } from "node:fs/promises";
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

export interface DiscoveredStorageFile {
  filename: string;
  absolutePath: string;
  mimeType: string;
  sizeBytes: number;
  mtimeMs: number;
  createdAt: string;
}

export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const reader = createReadStream(filePath);
    reader.on("data", (chunk: string | Buffer) => {
      hash.update(chunk);
    });
    reader.on("error", reject);
    reader.on("end", resolve);
  });
  return hash.digest("hex");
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

  getDefaultStorageDir(): string {
    return this.defaultRoot;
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
    if (path.dirname(resolvedSource) === storageDir) {
      const sha256 = await computeFileSha256(resolvedSource);
      return {
        originalFilename,
        storedFilename: originalFilename,
        absolutePath: resolvedSource,
        mimeType: inferMimeType(originalFilename),
        sizeBytes: info.size,
        sha256,
      };
    }

    const storedFilename = sanitizeStoredBasename(originalFilename);
    const destPath = path.join(storageDir, storedFilename);
    const tempDestPath = path.join(storageDir, `.importing_${randomUUID().slice(0, 8)}.part`);

    const hash = createHash("sha256");
    let sizeBytes = 0;

    try {
      await new Promise<void>((resolve, reject) => {
        const reader = createReadStream(resolvedSource);
        const writer = createWriteStream(tempDestPath);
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
      await rename(tempDestPath, destPath);
    } catch (err) {
      await unlink(tempDestPath).catch(() => undefined);
      throw err;
    }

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

  async listSupportedFilesOnDisk(
    configuredDir?: string,
  ): Promise<DiscoveredStorageFile[]> {
    const root = this.resolveStorageDir(configuredDir);
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }

    const results: DiscoveredStorageFile[] = [];
    for (const entry of entries) {
      const name = entry.name;
      if (!name || name.startsWith(".") || path.basename(name) !== name) {
        continue;
      }
      if (!isSupportedMediaFile(name)) {
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) {
        continue;
      }
      const absolutePath = path.join(root, name);
      try {
        const info = await stat(absolutePath);
        if (!info.isFile() || info.size <= 0) {
          continue;
        }
        const mtimeMs = Number.isFinite(info.mtimeMs) ? info.mtimeMs : Date.now();
        results.push({
          filename: name,
          absolutePath,
          mimeType: inferMimeType(name),
          sizeBytes: info.size,
          mtimeMs,
          createdAt: new Date(mtimeMs).toISOString(),
        });
      } catch {
        // File may have been removed or moved while scanning
      }
    }
    return results;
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
        "activate",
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
      if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        return { supported: false, cancelled: false, path: null };
      }
      const filter = SUPPORTED_MEDIA_EXTENSIONS.map((e) => `*${e}`).join(" ");
      try {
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
      } catch (zenErr) {
        if ((zenErr as { code?: string | number }).code === 1) {
          return { supported: true, cancelled: true, path: null };
        }
        // Fallback to KDE kdialog when zenity is not installed
        const { stdout } = await execFileAsync(
          "kdialog",
          [
            "--getopenfilename",
            os.homedir(),
            `${filter} | Audio & Video`,
            "--title",
            "Select audio or video recording",
          ],
          { timeout: 120_000 },
        );
        const picked = stdout.trim();
        return { supported: true, cancelled: !picked, path: picked || null };
      }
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

function normalizePickedDir(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const resolved = path.resolve(trimmed);
  return resolved;
}

/**
 * Opens a native OS folder picker on the local host (Finder on macOS,
 * zenity on Linux, FolderBrowserDialog on Windows).
 */
export async function pickLocalDirectory(
  initialDir?: string,
  prompt = "Select folder for STT Center recordings",
): Promise<{
  supported: boolean;
  cancelled: boolean;
  path: string | null;
}> {
  const platform = process.platform;
  const validInitial =
    initialDir && existsSync(initialDir) ? path.resolve(initialDir) : null;

  try {
    if (platform === "darwin") {
      const script = [
        "on run argv",
        "  set promptText to item 1 of argv",
        "  set defaultDir to item 2 of argv",
        "  activate",
        '  if defaultDir is not "" then',
        "    try",
        "      set chosenFolder to choose folder with prompt promptText default location (POSIX file defaultDir)",
        "    on error errMsg number errNum",
        "      if errNum is -128 then error errMsg number errNum",
        "      set chosenFolder to choose folder with prompt promptText",
        "    end try",
        "  else",
        "    set chosenFolder to choose folder with prompt promptText",
        "  end if",
        "  return POSIX path of chosenFolder",
        "end run",
      ].join("\n");
      const { stdout } = await execFileAsync(
        "osascript",
        ["-e", script, "--", prompt, validInitial ?? ""],
        { timeout: 120_000 },
      );
      const picked = normalizePickedDir(stdout);
      return { supported: true, cancelled: !picked, path: picked };
    }
    if (platform === "linux") {
      if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        return { supported: false, cancelled: false, path: null };
      }
      const zenityArgs = [
        "--file-selection",
        "--directory",
        `--title=${prompt}`,
      ];
      if (validInitial) {
        zenityArgs.push(
          `--filename=${validInitial.endsWith("/") ? validInitial : `${validInitial}/`}`,
        );
      }
      try {
        const { stdout } = await execFileAsync("zenity", zenityArgs, {
          timeout: 120_000,
        });
        const picked = normalizePickedDir(stdout);
        return { supported: true, cancelled: !picked, path: picked };
      } catch (zenErr) {
        if ((zenErr as { code?: string | number }).code === 1) {
          return { supported: true, cancelled: true, path: null };
        }
        // Fallback to KDE kdialog when zenity is not installed
        const { stdout } = await execFileAsync(
          "kdialog",
          [
            "--getexistingdirectory",
            validInitial ?? os.homedir(),
            "--title",
            prompt,
          ],
          { timeout: 120_000 },
        );
        const picked = normalizePickedDir(stdout);
        return { supported: true, cancelled: !picked, path: picked };
      }
    }
    if (platform === "win32") {
      const ps = [
        "Add-Type -AssemblyName System.Windows.Forms;",
        "$d = New-Object System.Windows.Forms.FolderBrowserDialog;",
        "$d.Description = $env:STT_PICKER_TITLE;",
        "$d.ShowNewFolderButton = $true;",
        "if ($env:STT_PICKER_DIR -and (Test-Path -LiteralPath $env:STT_PICKER_DIR)) { $d.SelectedPath = $env:STT_PICKER_DIR };",
        "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $d.SelectedPath }",
      ].join(" ");
      const { stdout } = await execFileAsync(
        "powershell",
        ["-NoProfile", "-STA", "-Command", ps],
        {
          timeout: 120_000,
          env: {
            ...process.env,
            STT_PICKER_TITLE: prompt,
            STT_PICKER_DIR: validInitial ?? "",
          },
        },
      );
      const picked = normalizePickedDir(stdout);
      return { supported: true, cancelled: !picked, path: picked };
    }
    return { supported: false, cancelled: false, path: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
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

/**
 * Opens a directory in the host OS file manager (Finder / Explorer / xdg-open).
 */
export async function openDirectoryInFileManager(
  dirPath: string,
): Promise<{ opened: boolean }> {
  const resolved = path.resolve(dirPath);
  mkdirSync(resolved, { recursive: true });
  try {
    if (process.platform === "darwin") {
      await execFileAsync("open", [resolved], { timeout: 10_000 });
      return { opened: true };
    }
    if (process.platform === "linux") {
      if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        return { opened: false };
      }
      await execFileAsync("xdg-open", [resolved], { timeout: 10_000 });
      return { opened: true };
    }
    if (process.platform === "win32") {
      try {
        await execFileAsync("explorer", [resolved], { timeout: 10_000 });
      } catch (winErr) {
        // Windows explorer.exe commonly exits with code 1 even after opening the folder
        if ((winErr as { code?: string | number }).code !== 1) {
          throw winErr;
        }
      }
      return { opened: true };
    }
    return { opened: false };
  } catch {
    return { opened: false };
  }
}
