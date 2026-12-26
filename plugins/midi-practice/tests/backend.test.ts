import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { activate, resolveModule } from "../src/backend.ts";
import { formatCatalog, readCatalog } from "../src/catalog.ts";
import { editFileTool, listFilesTool, readFileTool, writeFileTool } from "../src/files.ts";
import { parseFingering, validatePlayArgs } from "../src/fingering.ts";
import { confine, projectPaths } from "../src/paths.ts";
import { ReportBroker, validateReport } from "../src/reports.ts";
import { seedLibrary } from "../src/seed.ts";
import { DEFAULT_SETTINGS, SettingsStore } from "../src/settings.ts";
import { ProcManager, runShell } from "../src/shell.ts";

const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const temps: string[] = [];
const tempProject = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "midi-practice-")));
  temps.push(root);
  fs.mkdirSync(path.join(root, ".learnharness"));
  return projectPaths(path.join(root, ".learnharness"));
};
after(() => { for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true }); });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("path confinement", () => {
  it("resolves inside the project and refuses escapes", () => {
    const paths = tempProject();
    assert.equal(confine(paths, "lib/a.js"), path.join(paths.root, "lib/a.js"));
    assert.throws(() => confine(paths, "../x"), /outside/);
    assert.throws(() => confine(paths, "/etc/passwd"), /outside/);
  });
  it("follows symlinks before deciding", () => {
    const paths = tempProject();
    fs.symlinkSync(os.tmpdir(), path.join(paths.root, "out"));
    assert.throws(() => confine(paths, "out/file"), /outside/);
  });
  it("reads but never writes the app data directory", () => {
    const paths = tempProject();
    assert.doesNotThrow(() => confine(paths, ".learnharness/chats.json"));
    assert.throws(() => confine(paths, ".learnharness/x", { write: true }), /app data directory/);
    assert.throws(() => confine(paths, ".learnharness", { write: true }), /app data directory/);
  });
});

describe("file tools", () => {
  it("write, read, edit and list", async () => {
    const paths = tempProject();
    assert.match(await writeFileTool(paths, { path: "lib/x/a.js", content: "one\ntwo\nthree" }), /Created lib\/x\/a.js/);
    assert.match(await writeFileTool(paths, { path: "lib/x/a.js", content: "one\ntwo\ntwo" }), /Overwrote/);
    assert.match(await readFileTool(paths, { path: "lib/x/a.js", offset: 1, limit: 1 }), /lines 2-2 of 3\ntwo$/);
    await assert.rejects(editFileTool(paths, { path: "lib/x/a.js", old: "two", new: "2" }), /occurs 2 times/);
    await assert.rejects(editFileTool(paths, { path: "lib/x/a.js", old: "zzz", new: "2" }), /not found/);
    assert.match(await editFileTool(paths, { path: "lib/x/a.js", old: "two", new: "2", replaceAll: true }), /2 replacements/);
    assert.equal(fs.readFileSync(path.join(paths.root, "lib/x/a.js"), "utf8"), "one\n2\n2");
    const listing = await listFilesTool(paths, { recursive: true });
    assert.match(listing, /^\.learnharness\/$/m);
    assert.match(listing, /^lib\/x\/a\.js$/m);
    await assert.rejects(writeFileTool(paths, { path: ".learnharness/evil", content: "" }), /app data directory/);
  });
});

describe("shell", () => {
  it("runs in the project folder and reports exit codes", async () => {
    const paths = tempProject();
    const result = await runShell("pwd; echo err >&2; exit 3", paths.root, 10);
    assert.equal(result.exitCode, 3);
    assert.equal(result.stdout.trim(), paths.root);
    assert.equal(result.stderr.trim(), "err");
  });
  it("times out, truncates and honors abort", async () => {
    const paths = tempProject();
    const timed = await runShell("sleep 5", paths.root, 1);
    assert.equal(timed.timedOut, true);
    const big = await runShell("head -c 100000 /dev/zero | tr '\\0' a", paths.root, 10);
    assert.equal(big.stdout.length, 64 * 1024);
    assert.equal(big.stdoutTruncated, true);
    const controller = new AbortController();
    const pending = runShell("sleep 5", paths.root, 10, controller.signal);
    setTimeout(() => controller.abort(), 100);
    assert.equal((await pending).aborted, true);
    await assert.rejects(runShell("true", paths.root, 601), /timeoutSec/);
  });
  it("manages background processes with resumable output", async () => {
    const paths = tempProject();
    const procs = new ProcManager(paths.root);
    const info = procs.start("echo hello; echo oops >&2; sleep 30", "demo");
    await sleep(300);
    const first = procs.read(info.id);
    assert.match(first.output, /hello/);
    assert.match(first.output, /\[stderr\] oops/);
    assert.equal(procs.read(info.id, first.to).output, "");
    procs.stop(info.id);
    await sleep(300);
    assert.equal(procs.list()[0]!.status, "exited");
    assert.throws(() => procs.read("nope"), /No process/);
    procs.dispose();
  });
});

describe("catalog, seed and modules", () => {
  it("seeds missing modules only and lists headers", async () => {
    const paths = tempProject();
    fs.mkdirSync(paths.lib);
    fs.writeFileSync(path.join(paths.lib, "play.js"), "// my own player\n");
    const created = await seedLibrary(path.join(pluginRoot, "seed"), paths.lib);
    assert.deepEqual(created, ["compare.js", "sequence-exercise.js", "theory.js"]);
    assert.equal(fs.readFileSync(path.join(paths.lib, "play.js"), "utf8"), "// my own player\n");
    fs.writeFileSync(path.join(paths.lib, "bare.js"), "export const x = 1;\n");
    const catalog = await readCatalog(paths.lib);
    assert.equal(catalog.find((e) => e.path === "play.js")?.header, "my own player");
    assert.equal(catalog.find((e) => e.path === "bare.js")?.header, null);
    assert.match(formatCatalog(catalog), /lib\/bare\.js — \(NO HEADER/);
  });
  it("resolves module paths inside lib/", () => {
    const paths = tempProject();
    fs.mkdirSync(path.join(paths.lib, "sub"), { recursive: true });
    fs.writeFileSync(path.join(paths.lib, "sub/a.js"), "");
    assert.equal(resolveModule(paths, "lib/sub/a.js"), "sub/a.js");
    assert.equal(resolveModule(paths, "./sub/a.js"), "sub/a.js");
    assert.throws(() => resolveModule(paths, "missing.js"), /does not exist/);
    assert.throws(() => resolveModule(paths, "../x.js"), /outside/);
  });
});

describe("settings and reports", () => {
  it("persists validated settings atomically", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mp-settings-")); temps.push(dir);
    const store = new SettingsStore(dir);
    assert.deepEqual(await store.get(), DEFAULT_SETTINGS);
    await assert.rejects(store.set({ ...DEFAULT_SETTINGS, outputChannel: 17 }), /outputChannel/);
    const saved = await store.set({
      ...DEFAULT_SETTINGS,
      input: { id: "i1", name: "USB MIDI Controller 1" },
      metronome: { ...DEFAULT_SETTINGS.metronome, output: "both" },
    });
    assert.equal(saved.input?.name, "USB MIDI Controller 1");
    assert.equal(saved.metronome.output, "both");
    assert.deepEqual(await new SettingsStore(dir).get(), saved);
    await assert.rejects(store.set({ ...DEFAULT_SETTINGS, metronome: { ...DEFAULT_SETTINGS.metronome, output: "speaker" } }), /metronome\.output/);
    // Legacy settings files without metronome.output or with workerModel load cleanly defaulting output to "audio".
    const { output: _omit, ...legacyMetro } = saved.metronome;
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ ...saved, metronome: legacyMetro, workerModel: { provider: "antigravity", id: "gemini-helium" } }));
    assert.equal((await new SettingsStore(dir).get()).metronome.output, "audio");
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ version: 2 }));
    await assert.rejects(new SettingsStore(dir).get(), /newer/);
  });
  it("enforces mandatory L/R + 1-5 fingering notation on play args", () => {
    assert.deepEqual(parseFingering("r1"), { hand: "R", finger: 1 });
    assert.deepEqual(parseFingering("L5"), { hand: "L", finger: 5 });
    assert.deepEqual(parseFingering({ hand: "l", finger: 3 }), { hand: "L", finger: 3 });
    assert.throws(() => parseFingering("R6"), /Invalid or missing finger notation/);
    assert.throws(() => parseFingering({ hand: "R" }), /Invalid or missing finger notation/);
    assert.throws(() => validatePlayArgs("play.js", undefined), /requires args\.events or args\.notes/);
    assert.throws(() => validatePlayArgs("play.js", { events: [{ note: "C4", beat: 0 }] }), /Invalid or missing finger notation/);
    assert.throws(() => validatePlayArgs("sequence-exercise.js", { notes: ["C4", "D4"] }), /Invalid or missing finger notation/);
    assert.doesNotThrow(() => validatePlayArgs("play.js", { events: [{ note: "C4", beat: 0, fingering: "R1" }] }));
    assert.doesNotThrow(() => validatePlayArgs("sequence-exercise.js", { notes: [[{ note: "C3", hand: "L", finger: 5 }, { note: "G3", hand: "L", finger: 1 }], { note: "E4", fingering: "R3" }] }));
    // Explicit opt-out for long/chordal sequences allows omitting finger (and optionally hand), while still validating hand if provided.
    assert.doesNotThrow(() => validatePlayArgs("play.js", { fingering: false, events: [{ note: "C4", beat: 0 }, { note: "E4", beat: 0, hand: "R" }] }));
    assert.doesNotThrow(() => validatePlayArgs("sequence-exercise.js", { fingering: false, notes: [["C3", "G3", "C4"], [{ note: "E4", hand: "R" }]] }));
    assert.throws(() => validatePlayArgs("play.js", { fingering: false, events: [{ note: "C4", beat: 0, hand: "X" }] }), /Invalid hand/);
  });
  it("hands reports to waiters, queues early ones and honors abort", async () => {
    const broker = new ReportBroker();
    assert.equal(broker.deliver("t1", { status: "finished", result: 1 }), "queued");
    assert.deepEqual(await broker.wait("t1", new AbortController().signal), { status: "finished", result: 1 });
    const waiting = broker.wait("t2", new AbortController().signal);
    assert.equal(broker.deliver("t2", { status: "abandoned", result: null }), "delivered");
    assert.equal((await waiting).status, "abandoned");
    const controller = new AbortController();
    const aborted = broker.wait("t3", controller.signal);
    controller.abort(new Error("stop"));
    await assert.rejects(aborted, /stop/);
    assert.throws(() => validateReport({ status: "done" }), /report must be/);
  });
});

/** Minimal host double: enough of PluginBackendContext for activation wiring. */
function fakeHost(paths: ReturnType<typeof projectPaths>) {
  const controller = new AbortController();
  const handlers = new Map<string, (input: unknown) => unknown>();
  const emitted: { topic: string; data: unknown }[] = [];
  const instructions: string[] = [];
  const sessionKinds: unknown[] = [];
  const cleanups: (() => unknown)[] = [];
  let workerRegistrations = 0;
  let toolFactory: ((context: { chatId: string; agent: string; sessionKindId: string }) => unknown[]) | undefined;
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "mp-data-")); temps.push(dataDirectory);
  const ctx = {
    manifest: {}, directory: pluginRoot, dataDirectory, signal: controller.signal,
    cleanup: (fn: () => unknown) => { cleanups.push(fn); },
    learning: { directory: paths.dataDir, getSession: () => ({ settings: { model: { provider: "p", id: "chat-model" } } }) },
    inference: { catalog: async () => ({ defaults: null, models: [] }) },
    workers: {
      register: () => { workerRegistrations++; return () => {}; },
      get: () => { throw new Error("not found"); },
    },
    createBackgroundTool: (_context: unknown, definition: { name: string }) => ({ ...definition, background: true }),
    registerSessionKind: (definition: unknown) => { sessionKinds.push(definition); return () => {}; },
    registerInstructions: (contribution: { text: string }) => { instructions.push(contribution.text); return () => {}; },
    registerTools: (contribution: { create: typeof toolFactory }) => { toolFactory = contribution.create; return () => {}; },
    handle: (name: string, handler: (input: unknown) => unknown) => { handlers.set(name, handler); return () => {}; },
    events: { on: () => () => {}, emit: (topic: string, data: unknown) => { emitted.push({ topic, data }); } },
  };
  return {
    ctx, handlers, emitted, instructions, sessionKinds,
    workerRegistrations: () => workerRegistrations,
    tools: () => toolFactory!({ chatId: "chat1", agent: "teacher", sessionKindId: "teach" }) as {
      name: string;
      workerId?: string;
      execute?: (...args: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }>;
      prepare?: (input: unknown, context: unknown) => Record<string, unknown>;
      run?: (prepared: unknown, runCtx: { chatId: string; agent: string; taskId: string; signal: AbortSignal; setActivity: (a: string) => void }) => Promise<unknown>;
      format?: (outcome: unknown) => Promise<{ text: string; data: Record<string, unknown> }>;
    }[],
    dispose: async () => { controller.abort(); for (const fn of cleanups.reverse()) await fn(); },
  };
}

describe("activation wiring", () => {
  it("registers tools, the live catalog, and awaits exercise reports in-process with zero LLM workers", async () => {
    const paths = tempProject();
    const host = fakeHost(paths);
    await activate(host.ctx as never);
    try {
      assert.equal(host.workerRegistrations(), 0, "no LLM worker should be registered");
      assert.equal(host.sessionKinds.length, 1, "registers native free Chat session kind");
      assert.equal((host.sessionKinds[0] as { id: string; shape: string }).id, "chat");
      assert.equal((host.sessionKinds[0] as { id: string; shape: string }).shape, "free");
      assert.ok(fs.existsSync(path.join(paths.lib, "sequence-exercise.js")), "seed copied");
      assert.match(host.instructions.at(-1)!, /lib\/sequence-exercise\.js — Generic "play this sequence" exercise/);
      const tools = host.tools();
      assert.deepEqual(tools.map((t) => t.name).sort(), ["file_edit", "file_list", "file_read", "file_write", "midi_exercise", "midi_ports", "midi_show", "proc_list", "proc_read", "proc_start", "proc_stop", "shell_run"]);

      // A new module shows up in the next instructions after a write.
      const write = tools.find((t) => t.name === "file_write")!;
      await write.execute!("c1", { path: "lib/scales-drill.js", content: "// drill de escalas\nexport function mount() {}\n" });
      await sleep(200);
      assert.match(host.instructions.at(-1)!, /lib\/scales-drill\.js — drill de escalas/);

      const show = tools.find((t) => t.name === "midi_show")!;
      await assert.rejects(show.execute!("call-bad", { module: "play.js", where: "view" }), /requires args\.events or args\.notes/);
      const validArgs = { events: [{ note: "C4", beat: 0, duration: 1, fingering: "R1" }] };
      const shown = await show.execute!("call-1", { module: "play.js", args: validArgs, where: "view" });
      assert.equal(shown.details.module, "play.js");
      assert.equal(host.emitted.at(-1)!.topic, "stage");
      assert.deepEqual(await host.handlers.get("stage.current")!(undefined) as object, host.emitted.at(-1)!.data);

      const exercise = tools.find((t) => t.name === "midi_exercise")!;
      assert.equal(exercise.workerId, undefined, "midi_exercise uses the zero-token local background path");
      assert.throws(() => exercise.prepare!({ module: "lib/sequence-exercise.js", args: { events: [{ note: "C4", beat: 0 }] }, where: "inline" }, { chatId: "chat1" }), /finger notation/);
      const prepared = exercise.prepare!({ module: "lib/sequence-exercise.js", args: validArgs, where: "inline" }, { chatId: "chat1" });
      assert.deepEqual(prepared, { module: "sequence-exercise.js", args: validArgs, where: "inline", timeoutMin: 20 });
      assert.throws(() => exercise.prepare!({ module: "nope.js", where: "inline" }, { chatId: "chat1" }), /does not exist/);

      const activities: string[] = [];
      const waiting = exercise.run!(prepared, {
        chatId: "chat1",
        agent: "teacher",
        taskId: "local_task_1",
        signal: new AbortController().signal,
        setActivity: (a) => { activities.push(a); },
      });
      await sleep(20);
      assert.match(activities[0] ?? "", /sequence-exercise\.js/);
      const liveStatus = await host.handlers.get("task.status")!({ taskId: "local_task_1" }) as { status: string; waiting: boolean; report: unknown };
      assert.equal(liveStatus.status, "running");
      assert.equal(liveStatus.waiting, true);
      assert.equal(liveStatus.report, null);

      assert.deepEqual(await host.handlers.get("report")!({ taskId: "local_task_1", report: { status: "finished", result: { summary: "ok" } } }), { outcome: "delivered" });
      const runResult = await waiting;
      assert.deepEqual(runResult, { status: "finished", module: "sequence-exercise.js" });
      const doneStatus = await host.handlers.get("task.status")!({ taskId: "local_task_1" }) as { status: string; waiting: boolean; report: unknown };
      assert.equal(doneStatus.status, "succeeded");
      assert.equal(doneStatus.waiting, false);
      assert.deepEqual(doneStatus.report, { status: "finished", result: { summary: "ok" } });

      const formatted = await exercise.format!({ id: "local_task_1", status: "succeeded", result: runResult });
      assert.match(formatted.text, /Exercise result lib\/sequence-exercise\.js \(completed\)/);
      assert.deepEqual(formatted.data, { module: "sequence-exercise.js", status: "finished", result: { summary: "ok" }, taskId: "local_task_1" });

      // Aborting a running exercise marks it cancelled and rejects cleanly.
      const abortCtrl = new AbortController();
      const cancelledRun = exercise.run!(prepared, {
        chatId: "chat1",
        agent: "teacher",
        taskId: "local_task_2",
        signal: abortCtrl.signal,
        setActivity: () => {},
      });
      await sleep(10);
      abortCtrl.abort(new Error("learner ended"));
      await assert.rejects(cancelledRun, /learner ended/);
      const cancelledStatus = await host.handlers.get("task.status")!({ taskId: "local_task_2" }) as { status: string };
      assert.equal(cancelledStatus.status, "cancelled");

      await assert.rejects(Promise.resolve().then(() => host.handlers.get("report")!({ taskId: "../x", report: { status: "finished" } })), /invalid task id/);
    } finally {
      await host.dispose();
    }
  });
});
