import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { SttSettingsValues } from "./settings.ts";
import type { DoctorReport } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface ProgressCallback {
  (stage: string, progress: number, message: string): void;
}

export interface WorkerTranscribeResult {
  durationSec: number;
  deviceUsed: string;
  asrModel: string;
  diarizationEngine: string;
  language: string;
  speakers: string[];
  segments: Array<{
    speakerId: string;
    startSec: number;
    endSec: number;
    text: string;
  }>;
}

function getPackageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Works both from src/python-runner.ts and bundled dist/server.js
  if (existsSync(path.join(here, "python", "stt_worker.py"))) {
    return here;
  }
  const parent = path.resolve(here, "..");
  if (existsSync(path.join(parent, "python", "stt_worker.py"))) {
    return parent;
  }
  return parent;
}

function whichSync(candidates: string[]): string | null {
  const pathEnv = process.env.PATH ?? "";
  const extraDirs =
    process.platform === "darwin"
      ? [
          "/opt/homebrew/bin",
          "/usr/local/bin",
          path.join(os.homedir(), ".local", "bin"),
        ]
      : [path.join(os.homedir(), ".local", "bin")];
  const dirs = [...new Set([...pathEnv.split(path.delimiter), ...extraDirs])].filter(
    Boolean,
  );
  const exts =
    process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];

  for (const name of candidates) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const full = path.join(dir, name + ext);
        if (existsSync(full)) return full;
      }
    }
  }
  return null;
}

export class PythonWorkerRunner {
  readonly pluginDataDir: string;
  readonly venvDir: string;
  readonly modelsDir: string;
  readonly scriptPath: string;
  readonly requirementsPath: string;
  readonly pyannoteRequirementsPath: string;
  private readonly activeChildren = new Set<ChildProcess>();

  constructor(pluginDataDir: string) {
    this.pluginDataDir = pluginDataDir;
    this.venvDir = path.join(pluginDataDir, "venv");
    this.modelsDir = path.join(pluginDataDir, "models");
    const root = getPackageRoot();
    this.scriptPath = path.join(root, "python", "stt_worker.py");
    this.requirementsPath = path.join(root, "python", "requirements.txt");
    this.pyannoteRequirementsPath = path.join(
      root,
      "python",
      "requirements-pyannote.txt",
    );
  }

  getVenvPython(): string {
    return process.platform === "win32"
      ? path.join(this.venvDir, "Scripts", "python.exe")
      : path.join(this.venvDir, "bin", "python");
  }

  hasVenv(): boolean {
    return existsSync(this.getVenvPython());
  }

  resolvePythonExecutable(): string | null {
    if (this.hasVenv()) return this.getVenvPython();
    return whichSync(["python3", "python"]);
  }

  private buildEnv(settings: SttSettingsValues): NodeJS.ProcessEnv {
    const extraPath = [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      path.join(os.homedir(), ".local", "bin"),
      process.env.PATH ?? "",
    ]
      .filter(Boolean)
      .join(path.delimiter);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: extraPath,
      PYTHONUNBUFFERED: "1",
      PYTORCH_ENABLE_MPS_FALLBACK: "1",
    };
    if (settings.hfToken?.trim()) {
      env.HF_TOKEN = settings.hfToken.trim();
    }
    if (settings.hfEndpoint?.trim()) {
      env.HF_ENDPOINT = settings.hfEndpoint.trim();
    }
    return env;
  }

  async runDoctor(
    settings: SttSettingsValues,
    storageDir: string,
  ): Promise<DoctorReport> {
    const py = this.resolvePythonExecutable();
    const uvPath = whichSync(["uv"]);
    const hfPath = whichSync(["hf", "huggingface-cli"]);
    const fallback: DoctorReport = {
      platform: process.platform,
      arch: process.arch,
      storageDir,
      venvDir: this.venvDir,
      modelsDir: this.modelsDir,
      venvExists: this.hasVenv(),
      pythonPath: py,
      pythonVersion: null,
      uvAvailable: Boolean(uvPath),
      hfCliAvailable: Boolean(hfPath),
      ffmpegSource: whichSync(["ffmpeg"]) ? "system" : "missing",
      torchAvailable: false,
      torchVersion: null,
      cudaAvailable: false,
      mpsAvailable: false,
      onnxAvailable: false,
      recommendedDevice: "cpu",
      sherpaOnnxAvailable: false,
      pyannoteAvailable: false,
      gigaamModelReady: false,
      gigaamModelPath: null,
      diarizationModelsReady: false,
      notes: py
        ? []
        : ["Python 3.10+ was not found on PATH. Install Python 3.10+ or uv."],
    };
    if (!py || !existsSync(this.scriptPath)) {
      return fallback;
    }

    try {
      const { stdout } = await execFileAsync(
        py,
        [
          this.scriptPath,
          "doctor",
          "--models-dir",
          this.modelsDir,
          "--revision",
          settings.gigaamRevision,
        ],
        {
          env: this.buildEnv(settings),
          timeout: 30_000,
          maxBuffer: 2 * 1024 * 1024,
        },
      );
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        const parsed = JSON.parse(trimmed) as {
          event?: string;
          report?: Partial<DoctorReport>;
        };
        if (parsed.event === "doctor" && parsed.report) {
          return {
            ...fallback,
            ...parsed.report,
            storageDir,
            venvDir: this.venvDir,
            modelsDir: this.modelsDir,
            venvExists: this.hasVenv(),
          };
        }
      }
      return fallback;
    } catch (err) {
      return {
        ...fallback,
        notes: [
          ...fallback.notes,
          `Doctor probe error: ${err instanceof Error ? err.message : String(err)}`,
        ],
      };
    }
  }

  async probeDuration(
    filePath: string,
    settings: SttSettingsValues,
  ): Promise<number | null> {
    const py = this.resolvePythonExecutable();
    if (!py || !existsSync(this.scriptPath)) return null;
    try {
      const { stdout } = await execFileAsync(
        py,
        [this.scriptPath, "probe", "--input", filePath],
        {
          env: this.buildEnv(settings),
          timeout: 20_000,
        },
      );
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim().startsWith("{")) continue;
        const parsed = JSON.parse(line) as {
          event?: string;
          duration_sec?: number | null;
        };
        if (parsed.event === "probe" && typeof parsed.duration_sec === "number") {
          return parsed.duration_sec;
        }
      }
    } catch {
      // Duration probe is best-effort
    }
    return null;
  }

  async setupEnvironment(
    settings: SttSettingsValues,
    options: {
      installPyannote?: boolean;
      signal: AbortSignal;
      onProgress: ProgressCallback;
    },
  ): Promise<void> {
    mkdirSync(this.pluginDataDir, { recursive: true });
    mkdirSync(this.modelsDir, { recursive: true });
    const env = this.buildEnv(settings);
    const uvPath = whichSync(["uv"]);
    const sysPython = whichSync(["python3", "python"]);

    if (!uvPath && !sysPython) {
      throw new Error(
        "Neither uv nor python3 was found on PATH. Install Python 3.10+ or uv first.",
      );
    }

    if (!this.hasVenv()) {
      options.onProgress("setup", 10, "Creating isolated Python virtual environment...");
      if (uvPath) {
        // Pin Python 3.12 for reliable prebuilt wheels (torch, torchaudio, sherpa-onnx, onnxruntime)
        // across macOS arm64, Linux, and Windows; uv fetches standalone CPython 3.12 automatically if absent.
        await this.spawnChecked(
          uvPath,
          ["venv", this.venvDir, "--python", "3.12"],
          env,
          options.signal,
        );
      } else {
        await this.spawnChecked(
          sysPython!,
          ["-m", "venv", this.venvDir],
          env,
          options.signal,
        );
      }
    }

    const venvPython = this.getVenvPython();
    options.onProgress(
      "setup",
      30,
      "Installing PyTorch, Transformers, GigaAM & sherpa-onnx dependencies...",
    );

    if (uvPath) {
      await this.spawnChecked(
        uvPath,
        [
          "pip",
          "install",
          "--python",
          venvPython,
          "-r",
          this.requirementsPath,
        ],
        env,
        options.signal,
      );
      if (options.installPyannote) {
        options.onProgress("setup", 80, "Installing optional pyannote.audio...");
        await this.spawnChecked(
          uvPath,
          [
            "pip",
            "install",
            "--python",
            venvPython,
            "-r",
            this.pyannoteRequirementsPath,
          ],
          env,
          options.signal,
        );
      }
    } else {
      await this.spawnChecked(
        venvPython,
        ["-m", "pip", "install", "--upgrade", "pip"],
        env,
        options.signal,
      );
      await this.spawnChecked(
        venvPython,
        ["-m", "pip", "install", "-r", this.requirementsPath],
        env,
        options.signal,
      );
      if (options.installPyannote) {
        options.onProgress("setup", 80, "Installing optional pyannote.audio...");
        await this.spawnChecked(
          venvPython,
          ["-m", "pip", "install", "-r", this.pyannoteRequirementsPath],
          env,
          options.signal,
        );
      }
    }

    options.onProgress("setup", 100, "Python environment is ready");
  }

  async downloadModels(
    settings: SttSettingsValues,
    options: {
      includeDiarization: boolean;
      signal: AbortSignal;
      onProgress: ProgressCallback;
    },
  ): Promise<void> {
    const py = this.resolvePythonExecutable();
    if (!py) {
      throw new Error(
        "Python runtime not found. Run 'Install Python environment' first.",
      );
    }
    const args = [
      this.scriptPath,
      "download",
      "--models-dir",
      this.modelsDir,
      "--revision",
      settings.gigaamRevision,
      "--method",
      settings.downloadMethod,
    ];
    if (settings.hfEndpoint.trim()) {
      args.push("--hf-endpoint", settings.hfEndpoint.trim());
    }
    if (options.includeDiarization) {
      args.push("--include-diarization");
    }

    await this.runJsonlWorker(
      py,
      args,
      this.buildEnv(settings),
      options.signal,
      options.onProgress,
    );
  }

  async transcribe(
    settings: SttSettingsValues,
    options: {
      inputPath: string;
      speakerCountHint: number | null;
      signal: AbortSignal;
      onProgress: ProgressCallback;
    },
  ): Promise<WorkerTranscribeResult> {
    if (!this.hasVenv()) {
      // Auto-bootstrap isolated venv if missing so first run works smoothly.
      await this.setupEnvironment(settings, {
        installPyannote: settings.diarizationEngine === "pyannote",
        signal: options.signal,
        onProgress: (stage, pct, msg) =>
          options.onProgress(stage, Math.min(20, pct * 0.2), msg),
      });
    }

    const py = this.getVenvPython();
    const outFile = path.join(
      this.pluginDataDir,
      "tmp",
      `result_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.json`,
    );
    mkdirSync(path.dirname(outFile), { recursive: true });

    const args = [
      this.scriptPath,
      "transcribe",
      "--input",
      options.inputPath,
      "--output",
      outFile,
      "--models-dir",
      this.modelsDir,
      "--revision",
      settings.gigaamRevision,
      "--device",
      settings.device,
      "--diarization",
      settings.diarizationEngine,
      "--download-method",
      settings.downloadMethod,
    ];
    if (options.speakerCountHint && options.speakerCountHint > 0) {
      args.push("--num-speakers", String(options.speakerCountHint));
    }
    if (settings.hfEndpoint.trim()) {
      args.push("--hf-endpoint", settings.hfEndpoint.trim());
    }

    try {
      await this.runJsonlWorker(
        py,
        args,
        this.buildEnv(settings),
        options.signal,
        options.onProgress,
      );
      const raw = await readFile(outFile, "utf-8");
      return JSON.parse(raw) as WorkerTranscribeResult;
    } finally {
      await rm(outFile, { force: true }).catch(() => undefined);
    }
  }

  private spawnChecked(
    cmd: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("Job cancelled"));
        return;
      }
      const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
      this.activeChildren.add(child);
      let stderrTail = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf-8")).slice(-2000);
      });

      const onAbort = () => {
        child.kill("SIGTERM");
        setTimeout(() => {
          if (!child.killed) child.kill("SIGKILL");
        }, 4000);
      };
      signal.addEventListener("abort", onAbort, { once: true });

      child.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        this.activeChildren.delete(child);
        reject(err);
      });
      child.on("close", (code) => {
        signal.removeEventListener("abort", onAbort);
        this.activeChildren.delete(child);
        if (signal.aborted) {
          reject(new Error("Job cancelled"));
        } else if (code === 0) {
          resolve();
        } else {
          reject(
            new Error(
              `${path.basename(cmd)} exited with code ${code}: ${stderrTail.trim()}`,
            ),
          );
        }
      });
    });
  }

  private runJsonlWorker(
    py: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
    onProgress: ProgressCallback,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("Job cancelled"));
        return;
      }
      const child = spawn(py, args, { env, stdio: ["ignore", "pipe", "pipe"] });
      this.activeChildren.add(child);

      let stdoutBuf = "";
      let stderrTail = "";
      let lastErrorEvent: string | null = null;

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf-8");
        let idx: number;
        while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line.startsWith("{")) continue;
          try {
            const ev = JSON.parse(line) as {
              event?: string;
              stage?: string;
              percent?: number;
              message?: string;
            };
            if (ev.event === "progress") {
              onProgress(
                ev.stage ?? "running",
                typeof ev.percent === "number" ? ev.percent : 0,
                ev.message ?? "",
              );
            } else if (ev.event === "error" && ev.message) {
              lastErrorEvent = ev.message;
            }
          } catch {
            // Ignore non-JSON log lines from third-party libraries
          }
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf-8")).slice(-3000);
      });

      const onAbort = () => {
        child.kill("SIGTERM");
        setTimeout(() => {
          if (!child.killed) child.kill("SIGKILL");
        }, 4000);
      };
      signal.addEventListener("abort", onAbort, { once: true });

      child.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        this.activeChildren.delete(child);
        reject(err);
      });

      child.on("close", (code) => {
        signal.removeEventListener("abort", onAbort);
        this.activeChildren.delete(child);
        if (signal.aborted) {
          reject(new Error("Job cancelled"));
        } else if (code === 0) {
          resolve();
        } else {
          reject(
            new Error(
              lastErrorEvent ||
                stderrTail.trim() ||
                `Python worker exited with code ${code}`,
            ),
          );
        }
      });
    });
  }

  dispose(): void {
    for (const child of this.activeChildren) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.activeChildren.clear();
  }
}
