import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureWorkspacePaths,
  HardwareProfileName,
  loadOrCreateBridgeConfig,
  REPO_ROOT,
  writeJsonAtomic,
} from "./workspace.js";

export type QueueLane = "gpu" | "cpu";

export interface HardwareTelemetry {
  gpuName: string | null;
  totalVramMb: number | null;
  freeVramMb: number | null;
  freeRamMb: number;
  totalRamMb: number;
  cpuCores: number;
  configuredProfile: HardwareProfileName;
  resolvedProfile: Exclude<HardwareProfileName, "auto">;
}

export interface LocalJobRecord {
  id: string;
  lane: QueueLane;
  task: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  progressPct: number;
  message: string;
  resolvedHardwareProfile?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

interface InternalJob<T> {
  record: LocalJobRecord;
  payload: Record<string, unknown>;
  resolve: (val: T) => void;
  reject: (err: Error) => void;
  kill?: () => void;
}

interface HardwareProfilesManifest {
  autoThresholds: {
    rtx_8gb_min_free_vram_mb: number;
    low_vram_min_free_vram_mb: number;
    min_free_ram_mb: number;
  };
  profiles: Record<Exclude<HardwareProfileName, "auto">, Record<string, unknown>>;
}

function loadHardwareManifest(): HardwareProfilesManifest {
  const manifestPath = path.join(REPO_ROOT, "local-worker", "hardware_profiles.json");
  return JSON.parse(readFileSync(manifestPath, "utf8")) as HardwareProfilesManifest;
}

const NVIDIA_SMI_TTL_MS = 8_000;
const nvidiaSmiCache: {
  initialized: boolean;
  lastFetchedAt: number;
  refreshing: boolean;
  gpuName: string | null;
  totalVramMb: number | null;
  freeVramMb: number | null;
} = {
  initialized: false,
  lastFetchedAt: 0,
  refreshing: false,
  gpuName: null,
  totalVramMb: null,
  freeVramMb: null,
};

function parseNvidiaSmiOutput(stdout: string): {
  gpuName: string | null;
  totalVramMb: number | null;
  freeVramMb: number | null;
} {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { gpuName: null, totalVramMb: null, freeVramMb: null };
  }
  const firstLine = trimmed.split(/\r?\n/)[0];
  const parts = firstLine.split(",").map((s) => s.trim());
  if (parts.length < 3) {
    return { gpuName: null, totalVramMb: null, freeVramMb: null };
  }
  const parsedTotal = Number(parts[1]);
  const parsedFree = Number(parts[2]);
  return {
    gpuName: parts[0] || null,
    totalVramMb: Number.isFinite(parsedTotal) ? parsedTotal : null,
    freeVramMb: Number.isFinite(parsedFree) ? parsedFree : null,
  };
}

function refreshNvidiaCacheAsync(): void {
  if (nvidiaSmiCache.refreshing) return;
  nvidiaSmiCache.refreshing = true;
  try {
    execFile(
      "nvidia-smi",
      ["--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"],
      { encoding: "utf8", timeout: 2500, windowsHide: true },
      (err, stdout) => {
        nvidiaSmiCache.refreshing = false;
        nvidiaSmiCache.lastFetchedAt = Date.now();
        if (!err && typeof stdout === "string" && stdout.trim()) {
          const parsed = parseNvidiaSmiOutput(stdout);
          nvidiaSmiCache.gpuName = parsed.gpuName;
          nvidiaSmiCache.totalVramMb = parsed.totalVramMb;
          nvidiaSmiCache.freeVramMb = parsed.freeVramMb;
        }
      },
    );
  } catch {
    nvidiaSmiCache.refreshing = false;
    nvidiaSmiCache.lastFetchedAt = Date.now();
  }
}

function getCachedNvidiaTelemetry(): {
  gpuName: string | null;
  totalVramMb: number | null;
  freeVramMb: number | null;
} {
  if (!nvidiaSmiCache.initialized) {
    nvidiaSmiCache.initialized = true;
    nvidiaSmiCache.lastFetchedAt = Date.now();
    try {
      const smi = spawnSync(
        "nvidia-smi",
        ["--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"],
        { encoding: "utf8", timeout: 2500, windowsHide: true },
      );
      if (smi.status === 0 && smi.stdout.trim()) {
        const parsed = parseNvidiaSmiOutput(smi.stdout);
        nvidiaSmiCache.gpuName = parsed.gpuName;
        nvidiaSmiCache.totalVramMb = parsed.totalVramMb;
        nvidiaSmiCache.freeVramMb = parsed.freeVramMb;
      }
    } catch {
      // No NVIDIA GPU or nvidia-smi unavailable -> clean CPU fallback
    }
  } else if (Date.now() - nvidiaSmiCache.lastFetchedAt > NVIDIA_SMI_TTL_MS) {
    refreshNvidiaCacheAsync();
  }

  return {
    gpuName: nvidiaSmiCache.gpuName,
    totalVramMb: nvidiaSmiCache.totalVramMb,
    freeVramMb: nvidiaSmiCache.freeVramMb,
  };
}

export function probeLiveHardware(): HardwareTelemetry {
  const paths = ensureWorkspacePaths();
  const cfg = loadOrCreateBridgeConfig(paths);
  const manifest = loadHardwareManifest();

  const freeRamMb = Math.round(os.freemem() / (1024 * 1024));
  const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
  const cpuCores = os.cpus().length;

  const { gpuName, totalVramMb, freeVramMb } = getCachedNvidiaTelemetry();

  let resolvedProfile: Exclude<HardwareProfileName, "auto">;
  if (cfg.hardwareProfile !== "auto") {
    resolvedProfile = cfg.hardwareProfile === "rtx_8gb" && freeVramMb !== null && freeVramMb < 600
      ? "low_vram"
      : cfg.hardwareProfile;
    if (gpuName === null && resolvedProfile !== "cpu_only") {
      resolvedProfile = "cpu_only";
    }
  } else if (gpuName === null || freeVramMb === null) {
    resolvedProfile = "cpu_only";
  } else if (freeVramMb >= manifest.autoThresholds.rtx_8gb_min_free_vram_mb) {
    resolvedProfile = "rtx_8gb";
  } else if (freeVramMb >= manifest.autoThresholds.low_vram_min_free_vram_mb) {
    resolvedProfile = "low_vram";
  } else {
    resolvedProfile = "cpu_only";
  }

  return {
    gpuName,
    totalVramMb,
    freeVramMb,
    freeRamMb,
    totalRamMb,
    cpuCores,
    configuredProfile: cfg.hardwareProfile,
    resolvedProfile,
  };
}

export function resolveWorkerPythonPath(): string {
  const winVenv = path.join(REPO_ROOT, "local-worker", ".venv", "Scripts", "python.exe");
  if (existsSync(winVenv)) return winVenv;
  const posixVenv = path.join(REPO_ROOT, "local-worker", ".venv", "bin", "python");
  if (existsSync(posixVenv)) return posixVenv;
  return process.platform === "win32" ? "python" : "python3";
}

export class LocalWorkerQueueManager {
  private readonly gpuConcurrency: number;
  private readonly cpuConcurrency: number;
  private readonly gpuPending: InternalJob<unknown>[] = [];
  private readonly cpuPending: InternalJob<unknown>[] = [];
  private readonly active = new Map<string, InternalJob<unknown>>();
  private readonly history: LocalJobRecord[] = [];

  constructor() {
    this.gpuConcurrency = Math.max(1, Number(process.env.SUPER_GPU_CONCURRENCY ?? 1) || 1);
    this.cpuConcurrency = Math.max(1, Number(process.env.SUPER_CPU_CONCURRENCY ?? 2) || 2);
    this.persistState();
  }

  enqueue<T = Record<string, unknown>>(
    lane: QueueLane,
    task: string,
    payload: Record<string, unknown>,
  ): Promise<T> {
    const id = `job_${randomUUID().slice(0, 8)}`;
    const record: LocalJobRecord = {
      id,
      lane,
      task,
      status: "queued",
      progressPct: 0,
      message: "Aguardando na fila local",
      createdAt: new Date().toISOString(),
    };

    return new Promise<T>((resolve, reject) => {
      const job: InternalJob<unknown> = {
        record,
        payload,
        resolve: resolve as (val: unknown) => void,
        reject,
      };
      if (lane === "gpu") this.gpuPending.push(job);
      else this.cpuPending.push(job);
      this.persistState();
      this.pump();
    });
  }

  cancel(jobId: string): boolean {
    for (const queue of [this.gpuPending, this.cpuPending]) {
      const idx = queue.findIndex((j) => j.record.id === jobId);
      if (idx !== -1) {
        const [removed] = queue.splice(idx, 1);
        removed.record.status = "cancelled";
        removed.record.finishedAt = new Date().toISOString();
        removed.record.message = "Cancelado antes de iniciar";
        this.recordHistory(removed.record);
        this.persistState();
        removed.reject(new Error(`Job ${jobId} cancelled`));
        return true;
      }
    }
    const running = this.active.get(jobId);
    if (running && running.kill) {
      running.record.status = "cancelled";
      running.record.message = "Cancelado pelo usuário";
      running.kill();
      return true;
    }
    return false;
  }

  getStatus() {
    const hw = probeLiveHardware();
    return {
      idleVramOverheadMb: this.active.size === 0 ? 0 : null,
      hardware: hw,
      limits: {
        gpuConcurrency: this.gpuConcurrency,
        cpuConcurrency: this.cpuConcurrency,
      },
      activeJobs: [...this.active.values()].map((j) => j.record),
      queuedGpuJobs: this.gpuPending.map((j) => j.record),
      queuedCpuJobs: this.cpuPending.map((j) => j.record),
      recentHistory: this.history.slice(0, 15),
    };
  }

  private recordHistory(rec: LocalJobRecord) {
    this.history.unshift({ ...rec });
    if (this.history.length > 30) this.history.length = 30;
  }

  private persistState() {
    try {
      const paths = ensureWorkspacePaths();
      writeJsonAtomic(paths.queueStateFile, {
        updatedAt: new Date().toISOString(),
        activeJobs: [...this.active.values()].map((j) => j.record),
        queuedGpuCount: this.gpuPending.length,
        queuedCpuCount: this.cpuPending.length,
        recentHistory: this.history.slice(0, 8),
      });
    } catch {
      // Non-fatal
    }
  }

  private countActive(lane: QueueLane): number {
    let count = 0;
    for (const j of this.active.values()) {
      if (j.record.lane === lane) count++;
    }
    return count;
  }

  private pump() {
    while (this.countActive("gpu") < this.gpuConcurrency && this.gpuPending.length > 0) {
      const next = this.gpuPending.shift()!;
      void this.executeJob(next);
    }
    while (this.countActive("cpu") < this.cpuConcurrency && this.cpuPending.length > 0) {
      const next = this.cpuPending.shift()!;
      void this.executeJob(next);
    }
  }

  private async executeJob(job: InternalJob<unknown>) {
    const paths = ensureWorkspacePaths();
    const manifest = loadHardwareManifest();
    const hw = probeLiveHardware();
    const profileSettings = manifest.profiles[hw.resolvedProfile];

    job.record.status = "running";
    job.record.startedAt = new Date().toISOString();
    job.record.resolvedHardwareProfile = hw.resolvedProfile;
    job.record.message = `Executando (${hw.resolvedProfile})`;
    this.active.set(job.record.id, job);
    this.persistState();

    const pythonExe = resolveWorkerPythonPath();
    const workerScript = path.join(REPO_ROOT, "local-worker", "worker.py");
    const requestPayload = JSON.stringify({
      jobId: job.record.id,
      task: job.record.task,
      workspaceDir: paths.root,
      hardware: hw,
      profileSettings,
      args: job.payload,
    });

    // Strip PREMIERE_UXP_TOKEN so child Python/FFmpeg processes never inherit the bridge secret.
    const { PREMIERE_UXP_TOKEN: _dropToken, ...safeEnv } = process.env;
    const child = spawn(pythonExe, [workerScript], {
      cwd: path.join(REPO_ROOT, "local-worker"),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...safeEnv,
        PYTHONIOENCODING: "utf-8",
        PREMIERE_SUPER_WORKSPACE: paths.root,
      },
    });

    const killChildTree = () => {
      if (process.platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
        try {
          const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
          killer.on("error", () => {});
          killer.unref();
        } catch {
          // Ignore
        }
        try {
          child.kill();
        } catch {
          // Ignore
        }
      } else {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore
        }
      }
    };

    job.kill = killChildTree;

    let settled = false;
    const timeoutMs = Math.max(30_000, Number(process.env.SUPER_JOB_TIMEOUT_MS ?? 900_000) || 900_000);
    const jobTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      this.active.delete(job.record.id);
      job.record.finishedAt = new Date().toISOString();
      job.record.status = "failed";
      job.record.error = `Job ${job.record.id} timed out after ${Math.round(timeoutMs / 1000)}s`;
      job.record.message = job.record.error;
      killChildTree();
      this.recordHistory(job.record);
      this.persistState();
      this.pump();
      job.reject(new Error(job.record.error));
    }, timeoutMs);
    jobTimer.unref?.();

    const finishWithError = (errMsg: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(jobTimer);
      this.active.delete(job.record.id);
      job.record.finishedAt = new Date().toISOString();
      job.record.status = "failed";
      job.record.error = errMsg;
      job.record.message = errMsg;
      this.recordHistory(job.record);
      this.persistState();
      this.pump();
      job.reject(new Error(errMsg));
    };

    child.stdin.on("error", () => {});
    child.on("error", (spawnErr) => {
      finishWithError(`Failed to spawn Python worker: ${spawnErr.message}`);
    });

    try {
      child.stdin.write(requestPayload, "utf8");
      child.stdin.end();
    } catch {
      // Handled by error/close events
    }

    let stdoutBuffer = "";
    let stderrText = "";
    let finalJsonLine = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith("PROGRESS:")) {
          try {
            const prog = JSON.parse(trimmed.slice("PROGRESS:".length));
            if (typeof prog.pct === "number") job.record.progressPct = Math.max(0, Math.min(100, Math.round(prog.pct)));
            if (typeof prog.msg === "string") job.record.message = prog.msg;
            this.persistState();
          } catch {
            // Ignore malformed progress line
          }
        } else if (trimmed.startsWith("RESULT:")) {
          finalJsonLine = trimmed.slice("RESULT:".length);
        }
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrText += chunk;
      if (stderrText.length > 16_000) {
        stderrText = stderrText.slice(-16_000);
      }
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(jobTimer);

      if (stdoutBuffer.trim().startsWith("RESULT:")) {
        finalJsonLine = stdoutBuffer.trim().slice("RESULT:".length);
      }
      this.active.delete(job.record.id);
      job.record.finishedAt = new Date().toISOString();

      if (job.record.status === "cancelled") {
        this.recordHistory(job.record);
        this.persistState();
        this.pump();
        job.reject(new Error(`Job ${job.record.id} was cancelled`));
        return;
      }

      if (finalJsonLine) {
        try {
          const parsed = JSON.parse(finalJsonLine) as { ok?: boolean; error?: string; data?: unknown } | null;
          if (parsed && parsed.ok === false) {
            job.record.status = "failed";
            job.record.error = parsed.error || "Local worker reported failure";
            job.record.message = job.record.error;
            this.recordHistory(job.record);
            this.persistState();
            this.pump();
            job.reject(new Error(job.record.error));
            return;
          }
          if (code === 0 && parsed) {
            job.record.status = "completed";
            job.record.progressPct = 100;
            job.record.message = "Concluído (VRAM liberada)";
            this.recordHistory(job.record);
            this.persistState();
            this.pump();
            job.resolve(parsed.data ?? parsed);
            return;
          }
          job.record.status = "failed";
          job.record.error = parsed?.error || stderrText.trim() || `Worker exited with code ${code}`;
        } catch (err) {
          job.record.status = "failed";
          job.record.error = stderrText.trim() || `Unreadable worker output: ${(err as Error).message}`;
        }
      } else {
        job.record.status = "failed";
        job.record.error = stderrText.trim() || `Worker exited with code ${code}`;
      }

      job.record.message = job.record.error ?? "Falha";
      this.recordHistory(job.record);
      this.persistState();
      this.pump();
      job.reject(new Error(job.record.error));
    });
  }
}
