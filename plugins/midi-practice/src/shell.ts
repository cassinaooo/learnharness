import { spawn, type ChildProcess } from "node:child_process";

export const SHELL_DEFAULT_TIMEOUT_SEC = 120;
export const SHELL_MAX_TIMEOUT_SEC = 600;
const OUTPUT_LIMIT = 64 * 1024;
const PROC_BUFFER = 1024 * 1024;
const KILL_GRACE_MS = 5000;

/** Byte-capped capture that never splits a UTF-8 character at the cap. */
function capture(limit: number) {
  const bytes = Buffer.alloc(limit);
  let length = 0;
  let truncated = false;
  return {
    append(chunk: Buffer) {
      const count = Math.min(limit - length, chunk.length);
      chunk.copy(bytes, length, 0, count);
      length += count;
      if (chunk.length > count) truncated = true;
    },
    text() {
      let end = length;
      if (truncated && end > 0) {
        let start = end - 1;
        while (start > 0 && (bytes[start]! & 0xc0) === 0x80) start--;
        const lead = bytes[start]!;
        const width = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
        if (end - start < width) end = start;
      }
      return bytes.subarray(0, end).toString("utf8");
    },
    truncated: () => truncated,
  };
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* already gone */ } }
}

function spawnShell(command: string, cwd: string): ChildProcess {
  // Own process group so timeouts/stop reach everything the command started.
  return spawn("bash", ["-lc", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: process.env });
}

export interface ShellResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
}

export function runShell(command: string, cwd: string, timeoutSec: number | undefined, signal?: AbortSignal): Promise<ShellResult> {
  const seconds = timeoutSec ?? SHELL_DEFAULT_TIMEOUT_SEC;
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > SHELL_MAX_TIMEOUT_SEC) {
    return Promise.reject(new Error(`timeoutSec must be between 1 and ${SHELL_MAX_TIMEOUT_SEC}`));
  }
  if (signal?.aborted) return Promise.reject(new Error("Shell command cancelled"));
  const started = Date.now();
  const stdout = capture(OUTPUT_LIMIT);
  const stderr = capture(OUTPUT_LIMIT);
  return new Promise((resolve, reject) => {
    const child = spawnShell(command, cwd);
    let timedOut = false;
    let aborted = false;
    let escalate: NodeJS.Timeout | undefined;
    const stop = () => {
      killGroup(child, "SIGTERM");
      escalate = setTimeout(() => killGroup(child, "SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, seconds * 1000);
    const onAbort = () => { aborted = true; stop(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout!.on("data", (chunk: Buffer) => stdout.append(chunk));
    child.stderr!.on("data", (chunk: Buffer) => stderr.append(chunk));
    child.on("error", (error) => {
      clearTimeout(timer); clearTimeout(escalate);
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("close", (code, sig) => {
      clearTimeout(timer); clearTimeout(escalate);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: code, signal: sig, timedOut, aborted,
        stdout: stdout.text(), stderr: stderr.text(),
        stdoutTruncated: stdout.truncated(), stderrTruncated: stderr.truncated(),
        durationMs: Date.now() - started,
      });
    });
  });
}

export function formatShellResult(result: ShellResult): string {
  const status = result.timedOut ? "timed out (killed)" : result.aborted ? "cancelled (killed)"
    : result.signal ? `killed by ${result.signal}` : `exit ${result.exitCode}`;
  const parts = [`[${status} in ${result.durationMs}ms]`];
  if (result.stdout) parts.push(`--- stdout${result.stdoutTruncated ? " (truncated at 64KB)" : ""} ---\n${result.stdout}`);
  if (result.stderr) parts.push(`--- stderr${result.stderrTruncated ? " (truncated at 64KB)" : ""} ---\n${result.stderr}`);
  if (!result.stdout && !result.stderr) parts.push("(no output)");
  return parts.join("\n");
}

/** Ring buffer addressed by absolute byte offsets, so readers can resume. */
class RingLog {
  private chunks: Buffer[] = [];
  private size = 0;
  /** Absolute offset of the first retained byte. */
  start = 0;
  constructor(private readonly limit: number) {}
  get end(): number { return this.start + this.size; }
  append(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.limit && this.chunks.length) {
      const first = this.chunks[0]!;
      const excess = this.size - this.limit;
      if (first.length <= excess) {
        this.chunks.shift();
        this.size -= first.length;
        this.start += first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.size -= excess;
        this.start += excess;
      }
    }
  }
  read(since: number): { text: string; from: number; to: number; dropped: number } {
    const from = Math.max(since, this.start);
    const all = Buffer.concat(this.chunks);
    const text = all.subarray(Math.min(from - this.start, all.length)).toString("utf8");
    return { text, from, to: this.end, dropped: Math.max(0, this.start - since) };
  }
}

export interface ProcInfo {
  id: string;
  name: string;
  command: string;
  pid: number | null;
  status: "running" | "exited";
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  endedAt: string | null;
  outputBytes: number;
}

interface Proc extends ProcInfo { child: ChildProcess; log: RingLog; killTimer?: NodeJS.Timeout }

/** Long-running processes owned by this plugin activation; all are killed on dispose. */
export class ProcManager {
  private procs = new Map<string, Proc>();
  private seq = 0;
  constructor(private readonly cwd: string) {}

  start(command: string, name?: string): ProcInfo {
    if (typeof command !== "string" || !command.trim()) throw new Error("command must be a nonempty string");
    const id = `p${++this.seq}`;
    const child = spawnShell(command, this.cwd);
    const log = new RingLog(PROC_BUFFER);
    const proc: Proc = {
      id, name: name?.trim() || command.slice(0, 60), command, pid: child.pid ?? null,
      status: "running", exitCode: null, signal: null, startedAt: new Date().toISOString(), endedAt: null,
      outputBytes: 0, child, log,
    };
    const tag = (stream: string) => (chunk: Buffer) => {
      // Interleave both streams; mark stderr lines so the agent can tell them apart.
      const data = stream === "stderr" ? Buffer.from(chunk.toString("utf8").replace(/^(?=.)/gm, "[stderr] ")) : chunk;
      log.append(data);
      proc.outputBytes = log.end;
    };
    child.stdout!.on("data", tag("stdout"));
    child.stderr!.on("data", tag("stderr"));
    child.on("error", (error) => { log.append(Buffer.from(`[spawn error] ${error.message}\n`)); });
    child.on("close", (code, sig) => {
      clearTimeout(proc.killTimer);
      proc.status = "exited"; proc.exitCode = code; proc.signal = sig; proc.endedAt = new Date().toISOString();
    });
    this.procs.set(id, proc);
    return this.info(proc);
  }

  read(id: string, since = 0): ProcInfo & { output: string; from: number; to: number; dropped: number } {
    const proc = this.get(id);
    const chunk = proc.log.read(Math.max(0, Math.floor(since)));
    return { ...this.info(proc), output: chunk.text, from: chunk.from, to: chunk.to, dropped: chunk.dropped };
  }

  stop(id: string): ProcInfo {
    const proc = this.get(id);
    if (proc.status === "running") {
      killGroup(proc.child, "SIGTERM");
      proc.killTimer = setTimeout(() => killGroup(proc.child, "SIGKILL"), KILL_GRACE_MS);
    }
    return this.info(proc);
  }

  list(): ProcInfo[] { return [...this.procs.values()].map((proc) => this.info(proc)); }

  dispose(): void {
    for (const proc of this.procs.values()) if (proc.status === "running") killGroup(proc.child, "SIGKILL");
  }

  private get(id: string): Proc {
    const proc = this.procs.get(id);
    if (!proc) throw new Error(`No process ${id}; see proc_list`);
    return proc;
  }

  private info(proc: Proc): ProcInfo {
    const { child: _child, log: _log, killTimer: _timer, ...info } = proc;
    return { ...info };
  }
}
