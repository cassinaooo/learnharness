import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { PluginBackendContext, PluginBackgroundTaskContext, PluginTaskOutcome, PluginTools } from "learnharness-plugin-api";
import { formatCatalog, instructionsText, readCatalog } from "./catalog.ts";
import { editFileTool, listFilesTool, readFileTool, writeFileTool } from "./files.ts";
import { validatePlayArgs } from "./fingering.ts";
import { confine, projectPaths, type ProjectPaths } from "./paths.ts";
import { ReportBroker, validateReport, type ExerciseReport } from "./reports.ts";
import { seedLibrary } from "./seed.ts";
import { SettingsStore } from "./settings.ts";
import { formatShellResult, ProcManager, runShell, SHELL_MAX_TIMEOUT_SEC } from "./shell.ts";

type Tool = ReturnType<PluginTools["create"]>[number];
const AGENTS = ["teacher", "practice", "prober", "free"] as const;
const CHAT_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;
const EXERCISE_DEFAULT_MIN = 20;
const EXERCISE_MAX_MIN = 120;
const REPORT_MAX_BYTES = 200 * 1024;
const PORTS_TIMEOUT_MS = 5000;

interface PreparedExercise {
  module: string;
  args: unknown;
  where: "inline" | "view";
  timeoutMin: number;
}

interface ExerciseTaskState {
  status: "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
  module: string;
  error: string | null;
}

export interface StageRequest {
  /** taskId for exercises, toolCallId for shows: the card/view lock key. */
  key: string;
  kind: "show" | "exercise";
  module: string;
  args: unknown;
  taskId?: string;
  at: string;
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} as Record<string, unknown> });
const where = { type: "string", enum: ["inline", "view"], description: "inline = card in the chat; view = the MIDI Practice page (live keyboard on top, module below)." };
const moduleParam = { type: "string", minLength: 1, description: "Module path inside lib/, e.g. \"sequence-exercise.js\"." };
const argsParam = { description: "JSON passed to the module as args / api.args." };

/** Normalize and confine a lib/ module path; the file must exist. */
export function resolveModule(paths: ProjectPaths, module: string): string {
  if (typeof module !== "string" || !module.trim()) throw new Error("module must be a path inside lib/");
  const clean = module.trim().replace(/^\.?\/?lib\//, "");
  const absolute = confine(paths, clean, { base: paths.lib });
  if (!absolute.endsWith(".js")) throw new Error("module must be a .js file in lib/");
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) throw new Error(`lib/${clean} does not exist; write it first (see the lib/ catalog)`);
  return path.relative(paths.lib, absolute).split(path.sep).join("/");
}

export async function activate(ctx: PluginBackendContext) {
  const paths = projectPaths(ctx.learning.directory);
  const settings = new SettingsStore(ctx.dataDirectory);
  const broker = new ReportBroker();
  const procs = new ProcManager(paths.root);
  const reportsDir = path.join(ctx.dataDirectory, "reports");
  let stage: StageRequest | null = null;
  const portWaiters = new Map<string, (info: unknown) => void>();
  const exerciseTasks = new Map<string, ExerciseTaskState>();
  ctx.cleanup(() => procs.dispose());

  // ── Free-form Chat session kind (native upstream #1745 plugin session) ──
  const unregisterChatKind = ctx.registerSessionKind({
    id: "chat",
    shape: "free",
    label: "Chat",
    icon: CHAT_ICON,
    prompts: {
      free: [{ text: "You are a helpful, direct assistant. Use any available tools when useful, and respond concisely." }],
    },
    tools: {
      free: {
        ask_user_question: false,
        demo: false,
        visual: false,
        research: false,
        pdf: false,
        read: false,
        ls: false,
        find: false,
        grep: false,
        show_image: false,
        query_sessions: false,
        grep_sessions: false,
      },
    },
  });
  ctx.cleanup(() => unregisterChatKind());

  try { await seedLibrary(path.join(ctx.directory, "seed"), paths.lib); }
  catch (error) { console.error("[midi-practice] seeding lib/ failed:", error); }

  // ── Instructions with the live lib/ catalog ────────────────────────────
  let unregisterInstructions: (() => void) | undefined;
  let lastCatalog = "";
  let refreshing: Promise<void> | undefined;
  let refreshAgain = false;
  const refreshInstructions = (): Promise<void> => {
    if (refreshing) { refreshAgain = true; return refreshing; }
    refreshing = (async () => {
      do {
        refreshAgain = false;
        const catalog = formatCatalog(await readCatalog(paths.lib));
        if (ctx.signal.aborted) return;
        if (catalog === lastCatalog && unregisterInstructions) continue;
        lastCatalog = catalog;
        const previous = unregisterInstructions;
        unregisterInstructions = ctx.registerInstructions({ agents: [...AGENTS], text: instructionsText(catalog) });
        previous?.();
      } while (refreshAgain && !ctx.signal.aborted);
    })().catch((error) => console.error("[midi-practice] catalog refresh failed:", error)).finally(() => { refreshing = undefined; });
    return refreshing;
  };
  await refreshInstructions();
  ctx.cleanup(() => unregisterInstructions?.());
  try {
    const watcher = fs.watch(paths.lib, { recursive: true }, () => { void refreshInstructions(); });
    watcher.on("error", () => { /* lib/ removed: tools still refresh on writes and turns */ });
    ctx.cleanup(() => watcher.close());
  } catch { /* no lib/ watch available */ }

  // ── Stage (view) and frontend round trips ──────────────────────────────
  const pushStage = (request: StageRequest) => {
    if (stage?.key === request.key) return;
    stage = request;
    ctx.events.emit("stage", request);
  };

  const reportFile = (taskId: string) => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) throw new Error("invalid task id");
    return path.join(reportsDir, `${taskId}.json`);
  };
  const readStoredReport = async (taskId: string): Promise<ExerciseReport | null> => {
    try { return JSON.parse(await fsp.readFile(reportFile(taskId), "utf8")) as ExerciseReport; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  };

  ctx.handle("lib.read", async (input) => {
    const module = resolveModule(paths, (input as { path?: string })?.path ?? "");
    return { path: module, source: await fsp.readFile(path.join(paths.lib, module), "utf8") };
  });
  ctx.handle("settings.get", () => settings.get());
  ctx.handle("settings.set", async (input) => {
    const saved = await settings.set(input);
    ctx.events.emit("settings", saved);
    return saved;
  });
  ctx.handle("report", (input) => {
    const { taskId, report } = (input ?? {}) as { taskId?: unknown; report?: unknown };
    if (typeof taskId !== "string") throw new Error("taskId required");
    reportFile(taskId);
    const valid = validateReport(report);
    const size = Buffer.byteLength(JSON.stringify(valid));
    if (size > REPORT_MAX_BYTES) throw new Error(`Report is ${size} bytes; keep it under ${REPORT_MAX_BYTES} (summarize before api.finish)`);
    return { outcome: broker.deliver(taskId, valid) };
  });
  ctx.handle("task.status", async (input) => {
    const taskId = (input as { taskId?: unknown })?.taskId;
    if (typeof taskId !== "string") throw new Error("taskId required");
    const tracked = exerciseTasks.get(taskId);
    const report = await readStoredReport(taskId);
    let status: string = tracked?.status ?? (report ? "succeeded" : "missing");
    let error: string | null = tracked?.error ?? null;
    if (!tracked && !report) {
      try {
        const legacy = ctx.workers.get(taskId);
        status = legacy.status;
        error = legacy.error?.message ?? null;
      } catch { /* not a legacy worker task */ }
    }
    return {
      status,
      waiting: broker.isWaiting(taskId),
      report,
      error,
    };
  });
  ctx.handle("stage.current", () => stage);
  ctx.handle("stage.push", (input) => {
    const v = input as Partial<StageRequest> | null;
    if (!v || typeof v.key !== "string" || typeof v.module !== "string" || (v.kind !== "show" && v.kind !== "exercise")) throw new Error("invalid stage request");
    const module = resolveModule(paths, v.module);
    pushStage({ key: v.key, kind: v.kind, module, args: v.args ?? null, ...(v.taskId ? { taskId: v.taskId } : {}), at: new Date().toISOString() });
    return null;
  });
  ctx.handle("ports.reply", (input) => {
    const { requestId, info } = (input ?? {}) as { requestId?: unknown; info?: unknown };
    if (typeof requestId !== "string") throw new Error("requestId required");
    const waiter = portWaiters.get(requestId);
    if (waiter) { portWaiters.delete(requestId); waiter(info); }
    return null;
  });

  // ── In-process exercise runner (zero tokens) ───────────────────────────
  const awaitExerciseReport = async (prepared: PreparedExercise, runCtx: PluginBackgroundTaskContext) => {
    const { module, args, where, timeoutMin } = prepared;
    exerciseTasks.set(runCtx.taskId, { status: "running", module, error: null });
    runCtx.setActivity(`waiting for learner (lib/${module})`);
    if (where === "view") {
      pushStage({ key: runCtx.taskId, kind: "exercise", module, args, taskId: runCtx.taskId, at: new Date().toISOString() });
    }
    let report: ExerciseReport | { status: "timeout"; result: null } | null = await readStoredReport(runCtx.taskId);
    if (!report) {
      const timeout = AbortSignal.timeout(timeoutMin * 60_000);
      const combined = AbortSignal.any([runCtx.signal, timeout]);
      try {
        report = await broker.wait(runCtx.taskId, combined);
      } catch (error) {
        if (!timeout.aborted) {
          exerciseTasks.set(runCtx.taskId, {
            status: runCtx.signal.aborted ? "cancelled" : "failed",
            module,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        report = { status: "timeout", result: null };
      }
      await fsp.mkdir(reportsDir, { recursive: true });
      await fsp.writeFile(reportFile(runCtx.taskId), JSON.stringify(report), "utf8");
    }
    exerciseTasks.set(runCtx.taskId, { status: "succeeded", module, error: null });
    return { status: report.status, module };
  };

  const formatOutcome = async (outcome: PluginTaskOutcome, module: string) => {
    exerciseTasks.set(outcome.id, {
      status: outcome.status,
      module,
      error: outcome.status === "succeeded" ? null : outcome.error.message,
    });
    if (outcome.status !== "succeeded") return { text: `Exercise lib/${module}: ${outcome.status} — ${outcome.error.message}`, data: { module, status: outcome.status, error: outcome.error.message } };
    const stored = await readStoredReport(outcome.id);
    const status = stored?.status ?? (outcome.result as { status?: string })?.status ?? "unknown";
    const result = stored?.result ?? null;
    const label = status === "finished" ? "completed" : status === "abandoned" ? "abandoned by learner" : status === "timeout" ? "timed out" : status;
    return {
      text: `Exercise result lib/${module} (${label}):\n${JSON.stringify(result, null, 1)}`,
      data: { module, status, result, taskId: outcome.id },
    };
  };

  // ── Agent tools ────────────────────────────────────────────────────────
  ctx.registerTools({
    agents: [...AGENTS],
    create: (context) => {
      void refreshInstructions();
      const afterWrite = <T>(value: T) => { void refreshInstructions(); return value; };
      const tools: Tool[] = [
        {
          name: "file_read", label: "Read file",
          description: "Read a UTF-8 text file in the project folder (relative path). Optional line offset (0-based) and limit.",
          parameters: { type: "object", properties: { path: { type: "string" }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1 } }, required: ["path"], additionalProperties: false },
          execute: async (_id: string, input: { path: string; offset?: number; limit?: number }) => text(await readFileTool(paths, input)),
        },
        {
          name: "file_write", label: "Write file",
          description: "Create or overwrite a text file in the project folder (relative path; parent folders are created). Writing inside .learnharness/ is refused.",
          parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false },
          execute: async (_id: string, input: { path: string; content: string }) => afterWrite(text(await writeFileTool(paths, input))),
        },
        {
          name: "file_edit", label: "Edit file",
          description: "Replace exact text in a project file. Fails if `old` is missing, or occurs more than once without replaceAll.",
          parameters: { type: "object", properties: { path: { type: "string" }, old: { type: "string", minLength: 1 }, new: { type: "string" }, replaceAll: { type: "boolean" } }, required: ["path", "old", "new"], additionalProperties: false },
          execute: async (_id: string, input: { path: string; old: string; new: string; replaceAll?: boolean }) => afterWrite(text(await editFileTool(paths, input))),
        },
        {
          name: "file_list", label: "List files",
          description: "List a folder in the project (default: the project root). recursive skips node_modules/.git.",
          parameters: { type: "object", properties: { path: { type: "string" }, recursive: { type: "boolean" } }, additionalProperties: false },
          execute: async (_id: string, input: { path?: string; recursive?: boolean }) => text(await listFilesTool(paths, input)),
        },
        {
          name: "shell_run", label: "Run shell command",
          description: `Run a bash command (bash -lc) with cwd = the project folder and wait for it. timeoutSec defaults to 120 (max ${SHELL_MAX_TIMEOUT_SEC}). stdout and stderr are each truncated at 64KB. For servers/watchers use proc_start.`,
          parameters: { type: "object", properties: { command: { type: "string", minLength: 1 }, timeoutSec: { type: "integer", minimum: 1, maximum: SHELL_MAX_TIMEOUT_SEC } }, required: ["command"], additionalProperties: false },
          execute: async (_id: string, input: { command: string; timeoutSec?: number }, signal?: AbortSignal) =>
            afterWrite(text(formatShellResult(await runShell(input.command, paths.root, input.timeoutSec, signal)))),
        },
        {
          name: "proc_start", label: "Start background process",
          description: "Start a long-running bash command in the project folder. Output (stdout + [stderr]-marked lines) goes to a 1MB ring buffer; read it with proc_read. Processes die when the server stops.",
          parameters: { type: "object", properties: { command: { type: "string", minLength: 1 }, name: { type: "string" } }, required: ["command"], additionalProperties: false },
          execute: async (_id: string, input: { command: string; name?: string }) => {
            const info = procs.start(input.command, input.name);
            return { ...text(`Started ${info.id} (pid ${info.pid}): ${info.name}`), details: info };
          },
        },
        {
          name: "proc_read", label: "Read process output",
          description: "Read a background process's output from byte offset `since` (default 0), plus its status. Pass the returned `to` as the next `since` to get only new output.",
          parameters: { type: "object", properties: { id: { type: "string" }, since: { type: "integer", minimum: 0 } }, required: ["id"], additionalProperties: false },
          execute: async (_id: string, input: { id: string; since?: number }) => {
            const r = procs.read(input.id, input.since);
            const head = `[${r.id} ${r.status}${r.status === "exited" ? ` exit=${r.exitCode}${r.signal ? ` signal=${r.signal}` : ""}` : ""}; bytes ${r.from}-${r.to}${r.dropped ? `; ${r.dropped} older bytes dropped` : ""}]`;
            return text(`${head}\n${r.output || "(no new output)"}`);
          },
        },
        {
          name: "proc_stop", label: "Stop background process",
          description: "Stop a background process (SIGTERM to its process group, SIGKILL after 5s).",
          parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
          execute: async (_id: string, input: { id: string }) => text(`Stopping ${procs.stop(input.id).id}`),
        },
        {
          name: "proc_list", label: "List background processes",
          description: "List background processes started with proc_start.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          execute: async () => {
            const list = procs.list();
            return text(list.length ? list.map((p) => `${p.id} ${p.status}${p.status === "exited" ? `(${p.exitCode ?? p.signal})` : ""} pid=${p.pid} ${p.name} — ${p.command}`).join("\n") : "No background processes.");
          },
        },
        {
          name: "midi_show", label: "Show MIDI module",
          description: "Mount a lib/ module (export function mount(el, api, args)) inline in the chat or in the MIDI Practice view, and return immediately. Every note in args.events or args.notes MUST specify hand (\"L\"|\"R\") and finger (1–5), e.g. fingering: \"R1\", unless you explicitly set args.fingering = false for long/chordal sequences.",
          parameters: { type: "object", properties: { module: moduleParam, args: argsParam, where }, required: ["module", "where"], additionalProperties: false },
          execute: async (toolCallId: string, input: { module: string; args?: unknown; where: "inline" | "view" }) => {
            const module = resolveModule(paths, input.module);
            validatePlayArgs(module, input.args);
            if (input.where === "view") pushStage({ key: toolCallId, kind: "show", module, args: input.args ?? null, at: new Date().toISOString() });
            return { ...text(`Mounted lib/${module} (${input.where}).`), details: { module, args: input.args ?? null, where: input.where, at: Date.now() } };
          },
        },
        ctx.createBackgroundTool(context, {
          name: "midi_exercise", label: "MIDI exercise",
          description: `Mount a lib/ exercise module and wait for the learner. Every note in args.events or args.notes MUST specify hand ("L"|"R") and finger (1–5), e.g. fingering: "R1", unless you explicitly set args.fingering = false for long/chordal sequences. The module calls api.finish(result); that result arrives later as a separate message and starts your next turn. After calling this, end your turn. timeoutMin defaults to ${EXERCISE_DEFAULT_MIN} (max ${EXERCISE_MAX_MIN}).`,
          parameters: { type: "object", properties: { module: moduleParam, args: argsParam, where, timeoutMin: { type: "integer", minimum: 1, maximum: EXERCISE_MAX_MIN } }, required: ["module", "where"], additionalProperties: false } as never,
          prepare(input: { module: string; args?: unknown; where: "inline" | "view"; timeoutMin?: number }): PreparedExercise {
            const module = resolveModule(paths, input.module);
            validatePlayArgs(module, input.args);
            const timeoutMin = input.timeoutMin ?? EXERCISE_DEFAULT_MIN;
            if (!Number.isInteger(timeoutMin) || timeoutMin < 1 || timeoutMin > EXERCISE_MAX_MIN) throw new Error(`timeoutMin must be 1–${EXERCISE_MAX_MIN}`);
            return { module, args: input.args ?? null, where: input.where, timeoutMin };
          },
          run(prepared: unknown, runCtx: PluginBackgroundTaskContext) {
            return awaitExerciseReport(prepared as PreparedExercise, runCtx);
          },
          format: (outcome: PluginTaskOutcome) => {
            const module = exerciseTasks.get(outcome.id)?.module
              ?? (outcome.status === "succeeded" ? (outcome.result as { module?: string } | null)?.module : undefined)
              ?? "?";
            return formatOutcome(outcome, module);
          },
        } as never),
        {
          name: "midi_ports", label: "MIDI ports",
          description: "Ask a connected browser tab for its Web MIDI state: access, available ports, and the input/output chosen in Settings.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          execute: async (_id: string, _input: unknown, signal?: AbortSignal) => {
            const requestId = `ports_${Date.now()}_${Math.random().toString(36).slice(2)}`;
            const reply = new Promise<unknown>((resolve) => {
              const timer = setTimeout(() => { portWaiters.delete(requestId); resolve(null); }, PORTS_TIMEOUT_MS);
              signal?.addEventListener("abort", () => { clearTimeout(timer); portWaiters.delete(requestId); resolve(null); }, { once: true });
              portWaiters.set(requestId, (info) => { clearTimeout(timer); resolve(info); });
            });
            ctx.events.emit("ports.query", { requestId });
            const info = await reply;
            const saved = await settings.get();
            if (!info) return text(`No connected browser tab answered within ${PORTS_TIMEOUT_MS / 1000}s. Configured: input=${saved.input?.name ?? "none"}, output=${saved.output?.name ?? "none"}. The learner needs the app open in Chrome.`);
            return { ...text(JSON.stringify({ tab: info, configured: { input: saved.input, output: saved.output, outputChannel: saved.outputChannel, metronome: saved.metronome } }, null, 1)), details: info };
          },
        },
      ];
      return tools;
    },
  });
}
