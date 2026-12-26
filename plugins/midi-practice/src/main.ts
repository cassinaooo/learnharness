import type { PluginFrontendContext, PluginToolRenderProps } from "learnharness-plugin-api";
import { MidiHub, type FrontendSettings, type PortChoice } from "./midi.ts";
import { createApi } from "./api.ts";
import { LibLoader } from "./loader.ts";
import { runModule, showError } from "./runner.ts";
import { mountKeyboard, mountLiveNotes } from "./widgets.ts";

const VIEW_ID = "stage";
/** A midi_show card mounts automatically only right after the call; older cards offer Reabrir. */
const LIVE_SHOW_MS = 60_000;

const DEFAULT_SETTINGS: FrontendSettings = {
  version: 1, input: null, output: null, outputChannel: 1,
  metronome: { output: "audio", channel: 10, accentNote: 37, beatNote: 42, accentVelocity: 100, beatVelocity: 80 },
};

interface StageRequest { key: string; kind: "show" | "exercise"; module: string; args: unknown; taskId?: string; at: string }
interface TaskStatus { status: string; waiting: boolean; report: { status: string; result: unknown } | null; error: string | null }

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const PIANO_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 4v9h2v7M10 20v-7h1V4M14 4v9h-1v7M18 20v-7h-2V4"/></svg>`;

export function activate(ctx: PluginFrontendContext) {
  const hub = new MidiHub(DEFAULT_SETTINGS);
  const stageListeners = new Set<(request: StageRequest) => void>();
  const autoplayed = new Set<string>();

  const loadSettings = async () => {
    try { hub.setSettings(await ctx.call<FrontendSettings>("settings.get")); }
    catch (error) { console.error("[midi-practice] loading settings failed", error); }
  };
  void loadSettings();

  /** Request MIDI silently only when this origin already has permission. */
  const ensureIfGranted = async () => {
    try {
      const permission = await navigator.permissions.query({ name: "midi" as PermissionName });
      if (permission.state === "granted") await hub.ensure();
    } catch { /* permission API unavailable: leave unrequested */ }
  };
  void ensureIfGranted();

  ctx.onNotification((event) => {
    if (event.topic === "settings") hub.setSettings(event.data as FrontendSettings);
    else if (event.topic === "stage") for (const listener of [...stageListeners]) listener(event.data as StageRequest);
    else if (event.topic === "ports.query") {
      const { requestId } = event.data as { requestId: string };
      void (async () => {
        await ensureIfGranted();
        await ctx.call("ports.reply", { requestId, info: { window: document.visibilityState, path: ctx.app.pathname(), ...hub.status() } });
      })().catch((error) => console.error("[midi-practice] ports reply failed", error));
    }
  });
  ctx.onResync(() => { void loadSettings(); });

  // ── Shared pieces ──────────────────────────────────────────────────────
  const statusLabel = (status: string) => ({
    finished: "completed", abandoned: "ended without result", timeout: "timed out",
    succeeded: "completed", failed: "failed", cancelled: "cancelled", interrupted: "interrupted", missing: "task not found",
  } as Record<string, string>)[status] ?? status;

  const header = (container: HTMLElement, module: string, extra?: string) => {
    const row = el("div", "mp-card-header");
    row.append(el("span", "mp-card-title", `lib/${module}`));
    if (extra) row.append(el("span", "mp-card-meta", extra));
    container.append(row);
    return row;
  };

  const renderResult = (container: HTMLElement, result: unknown, signal: AbortSignal) => {
    const summary = (result as { summary?: unknown } | null)?.summary;
    if (typeof summary === "string" && summary.trim()) {
      const box = el("div", "mp-summary");
      container.append(box);
      ctx.ui.mountMarkdown(box, { text: summary }, { signal });
    }
    if (result !== null && result !== undefined) {
      const details = el("details", "mp-json");
      details.append(el("summary", undefined, "Result data"), el("pre", undefined, JSON.stringify(result, null, 2)));
      container.append(details);
    }
  };

  const button = (container: HTMLElement, label: string, onClick: () => void | Promise<void>, signal: AbortSignal, variant: "default" | "outline" | "secondary" = "outline") => {
    const slot = el("span", "mp-button");
    container.append(slot);
    return ctx.ui.mountButton(slot, { label, onClick, variant, size: "sm" }, { signal });
  };

  /** Mount with a child scope so the caller can replace it. */
  const child = (parent: AbortSignal) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    parent.addEventListener("abort", abort, { once: true });
    controller.signal.addEventListener("abort", () => parent.removeEventListener("abort", abort), { once: true });
    return controller;
  };

  /** Running modules survive renderer remounts: the host re-renders a tool card
   * whenever its part objects change identity. Each keyed run lives in its own
   * element; a new mount re-adopts it, and only a run nobody re-adopts within
   * ADOPT_MS is aborted. */
  const persistent = new Map<string, { host: HTMLElement; controller: AbortController; timer?: ReturnType<typeof setTimeout> }>();
  const ADOPT_MS = 1500;
  const mountPersistent = (container: HTMLElement, key: string, start: (host: HTMLElement, signal: AbortSignal) => void, signal: AbortSignal) => {
    let entry = persistent.get(key);
    if (entry) clearTimeout(entry.timer);
    else {
      const host = el("div", "mp-persistent");
      const controller = new AbortController();
      entry = { host, controller };
      persistent.set(key, entry);
      ctx.signal.addEventListener("abort", () => controller.abort(), { once: true });
      start(host, controller.signal);
    }
    container.append(entry.host);
    const owned = entry;
    signal.addEventListener("abort", () => {
      owned.timer = setTimeout(() => {
        if (persistent.get(key) !== owned || owned.host.isConnected) return;
        persistent.delete(key);
        owned.controller.abort();
      }, ADOPT_MS);
    }, { once: true });
  };

  /** Practice replay: never reports to the agent. */
  const replay = (container: HTMLElement, module: string, args: unknown, lockKey: string, signal: AbortSignal) => {
    container.append(el("div", "mp-note", "Practice mode: nothing is sent to the agent."));
    void runModule(container, { ctx, hub, module, args, lockKey: `replay:${lockKey}`, signal });
  };

  /** Render a midi_exercise (card or stage) from its live task state. */
  const renderExercise = async (container: HTMLElement, request: { taskId: string; module: string; args: unknown; where: "inline" | "view" }, signal: AbortSignal, inStage: boolean) => {
    let status: TaskStatus;
    try { status = await ctx.call<TaskStatus>("task.status", { taskId: request.taskId }); }
    catch (error) { showError(container, `Could not read exercise status: ${error instanceof Error ? error.message : String(error)}`); return; }
    if (signal.aborted) return;
    const active = (status.status === "queued" || status.status === "running") && !status.report;
    container.textContent = "";
    if (!active) {
      const final = status.report?.status ?? status.status;
      header(container, request.module, statusLabel(final));
      if (status.error && !status.report) container.append(el("div", "mp-note", status.error));
      renderResult(container, status.report?.result ?? null, signal);
      const actions = el("div", "mp-actions");
      container.append(actions);
      const area = el("div");
      container.append(area);
      let scope: AbortController | null = null;
      button(actions, "Reopen", () => {
        scope?.abort();
        area.textContent = "";
        scope = child(signal);
        replay(area, request.module, request.args, request.taskId, scope.signal);
      }, signal);
      return;
    }
    if (request.where === "view" && !inStage) {
      header(container, request.module, "open in MIDI Practice view");
      try { await ctx.call("stage.push", { key: request.taskId, kind: "exercise", module: request.module, args: request.args, taskId: request.taskId }); }
      catch (error) { showError(container, `Could not open in view: ${error instanceof Error ? error.message : String(error)}`); }
      const actions = el("div", "mp-actions");
      container.append(actions);
      button(actions, "Open view", () => ctx.app.openView(VIEW_ID), signal, "default");
      return;
    }
    header(container, request.module, "exercise in progress");
    const actions = el("div", "mp-actions");
    const area = el("div");
    container.append(area, actions);
    const run = child(signal);
    const report = async (body: { status: "finished" | "abandoned"; result: unknown }) => {
      await ctx.call("report", { taskId: request.taskId, report: body });
      run.abort();
      if (!signal.aborted) await renderExercise(container, request, signal, inStage);
    };
    button(actions, "End", () => report({ status: "abandoned", result: null }), signal);
    void runModule(area, {
      ctx, hub, module: request.module, args: request.args, lockKey: request.taskId, signal: run.signal,
      finish: (result) => report({ status: "finished", result }),
    });
  };

  // ── Inline cards ───────────────────────────────────────────────────────
  ctx.registerToolRenderer({
    toolName: "midi_show",
    mount(container, tool: PluginToolRenderProps) {
      const card = el("div", "mp-card");
      container.append(card);
      const input = (tool.input ?? {}) as { module?: string };
      if (tool.state === "output-error") { header(card, input.module ?? "?", "error"); card.append(el("div", "mp-error", tool.errorText ?? "Failed")); return; }
      if (tool.state !== "output-available") { card.append(el("div", "mp-note", `Preparing lib/${input.module ?? "…"}`)); return; }
      const details = tool.output as { module: string; args: unknown; where: "inline" | "view"; at?: number };
      if (details.where === "view") {
        header(card, details.module, "open in MIDI Practice view");
        const actions = el("div", "mp-actions");
        card.append(actions);
        button(actions, "Open view", () => ctx.app.openView(VIEW_ID), tool.signal, "default");
        return;
      }
      header(card, details.module);
      const area = el("div");
      card.append(area);
      const liveKey = `show:${tool.toolCallId}`;
      const live = persistent.has(liveKey) || (typeof details.at === "number" && Date.now() - details.at < LIVE_SHOW_MS && !autoplayed.has(tool.toolCallId));
      if (live) {
        autoplayed.add(tool.toolCallId);
        mountPersistent(area, liveKey, (host, signal) => { void runModule(host, { ctx, hub, module: details.module, args: details.args, lockKey: tool.toolCallId, signal }); }, tool.signal);
        return;
      }
      const actions = el("div", "mp-actions");
      card.insertBefore(actions, area);
      const replayKey = `show-replay:${tool.toolCallId}`;
      const startReplay = () => mountPersistent(area, replayKey, (host, signal) => {
        void runModule(host, { ctx, hub, module: details.module, args: details.args, lockKey: `replay:${tool.toolCallId}`, signal });
      }, tool.signal);
      if (persistent.has(replayKey)) startReplay();
      button(actions, "Reopen", () => {
        const previous = persistent.get(replayKey);
        if (previous) { persistent.delete(replayKey); previous.controller.abort(); previous.host.remove(); }
        startReplay();
      }, tool.signal);
    },
  });

  ctx.registerToolRenderer({
    toolName: "midi_exercise",
    mount(container, tool: PluginToolRenderProps) {
      const card = el("div", "mp-card");
      container.append(card);
      const input = (tool.input ?? {}) as { module?: string; args?: unknown; where?: "inline" | "view" };
      const module = (input.module ?? "?").replace(/^\.?\/?lib\//, "");
      if (tool.background) {
        const data = (tool.output ?? {}) as { module?: string; status?: string; result?: unknown; error?: string };
        header(card, data.module ?? module, statusLabel(data.status ?? tool.background.status));
        if (data.error) card.append(el("div", "mp-note", data.error));
        renderResult(card, data.result ?? null, tool.signal);
        return;
      }
      if (tool.state === "output-error") { header(card, module, "error"); card.append(el("div", "mp-error", tool.errorText ?? "Failed")); return; }
      if (tool.state !== "output-available") { card.append(el("div", "mp-note", `Preparing exercise lib/${module}`)); return; }
      const taskId = (tool.output as { taskId?: unknown } | undefined)?.taskId;
      if (typeof taskId !== "string") { header(card, module); card.append(el("div", "mp-error", "Host did not return a taskId for this exercise.")); return; }
      mountPersistent(card, `exercise:${taskId}`, (host, signal) => {
        void renderExercise(host, { taskId, module, args: input.args ?? null, where: input.where ?? "inline" }, signal, false);
      }, tool.signal);
    },
  });

  // ── View: live monitor + stage ─────────────────────────────────────────
  ctx.registerView({
    id: VIEW_ID,
    name: "MIDI Practice",
    mount(container, signal) {
      const root = el("div", "mp-view");
      container.append(root);
      const monitor = el("section", "mp-monitor");
      const portLine = el("div", "mp-port-line");
      const keys = el("div");
      const live = el("div");
      monitor.append(portLine, keys, live);
      const stageBox = el("section", "mp-stage");
      root.append(monitor, stageBox);

      const paintPorts = () => {
        const s = hub.status();
        portLine.textContent = "";
        const describe = (label: string, side: MidiStatusSide) => `${label}: ${side.configured ? `${side.configured.name}${side.connected ? "" : " (disconnected)"}` : "not selected"}`;
        portLine.append(el("span", undefined, s.access === "granted" ? `${describe("Input", s.input)} · ${describe("Output", s.output)}` : `Web MIDI: ${s.access}${s.error ? ` (${s.error})` : ""}`));
        if (s.access !== "granted" || !s.input.configured || !s.output.configured) {
          const slot = el("span");
          portLine.append(slot);
          if (s.access !== "granted") button(slot, "Allow Web MIDI", async () => { await hub.ensure(); }, signal);
          else button(slot, "Choose ports", () => ctx.app.openSettings(), signal);
        }
      };
      const offStatus = hub.onStatus(paintPorts);
      signal.addEventListener("abort", offStatus, { once: true });
      paintPorts();
      void hub.ensure().catch(() => paintPorts());
      mountKeyboard(keys, hub, { from: 36, to: 96, live: true }, signal);
      mountLiveNotes(live, hub, signal);

      let scope: AbortController | null = null;
      const render = (request: StageRequest | null) => {
        scope?.abort();
        stageBox.textContent = "";
        if (!request) { stageBox.append(el("div", "mp-note", "No module on stage. The agent uses where: \"view\" to send exercises here.")); return; }
        scope = child(signal);
        const area = el("div", "mp-card");
        stageBox.append(area);
        if (request.kind === "exercise" && request.taskId) void renderExercise(area, { taskId: request.taskId, module: request.module, args: request.args, where: "view" }, scope.signal, true);
        else {
          header(area, request.module);
          void runModule(area, { ctx, hub, module: request.module, args: request.args, lockKey: request.key, signal: scope.signal });
        }
      };
      const listener = (request: StageRequest) => render(request);
      stageListeners.add(listener);
      signal.addEventListener("abort", () => stageListeners.delete(listener), { once: true });
      void ctx.call<StageRequest | null>("stage.current").then((request) => { if (!signal.aborted) render(request); }, (error) => showError(stageBox, String(error)));
    },
  });
  ctx.registerAction({ id: "open-stage", name: "MIDI Practice", icon: PIANO_ICON, run: () => ctx.app.openView(VIEW_ID) });
  ctx.placeAction({ id: "open-stage-sidebar", actionId: "open-stage", location: "sidebar" });

  // ── Settings ───────────────────────────────────────────────────────────
  ctx.registerSettings(async (container, signal) => {
    const root = el("div", "mp-settings");
    container.append(root);
    let settings = await ctx.call<FrontendSettings>("settings.get");
    if (signal.aborted) return;
    const access = el("div", "mp-port-line");
    const rowsBox = el("div");
    root.append(access, rowsBox);

    const save = async (next: FrontendSettings) => {
      settings = await ctx.call<FrontendSettings>("settings.set", next);
      hub.setSettings(settings);
      rows.update({ rows: buildRows() });
      if (metroTest) startMetroTest(); // apply new port/channel/notes while testing
    };

    // Metronome test: on/off with an unsaved bpm (100 on every open), using the saved metronome settings.
    let testBpm = 100;
    let metroTest: AbortController | null = null;
    const testLoader = new LibLoader(async (path) => (await ctx.call<{ source: string }>("lib.read", { path })).source);
    const stopMetroTest = () => { metroTest?.abort(); metroTest = null; };
    const startMetroTest = () => {
      stopMetroTest();
      metroTest = new AbortController();
      createApi({ ctx, hub, loader: testLoader, args: null, signal: metroTest.signal }).metronome({ bpm: testBpm });
    };
    signal.addEventListener("abort", stopMetroTest, { once: true });
    const portOptions = (ports: PortChoice[], chosen: PortChoice | null) => {
      const options = [{ value: "", label: "(none)" }, ...ports.map((p) => ({ value: p.id, label: p.name }))];
      if (chosen && !ports.some((p) => p.id === chosen.id)) options.push({ value: chosen.id, label: `${chosen.name} (disconnected)` });
      return options;
    };
    const portFrom = (ports: PortChoice[], id: string, current: PortChoice | null): PortChoice | null =>
      id ? ports.find((p) => p.id === id) ?? (current?.id === id ? current : null) : null;
    const intRow = (key: string, label: string, value: number, min: number, max: number, apply: (v: number) => FrontendSettings, description?: string) => ({
      key, label, type: "number" as const, value, min, max, step: 1, ...(description ? { description } : {}),
      validate: (v: number) => Number.isInteger(v) && v >= min && v <= max ? undefined : `Integer between ${min} and ${max}`,
      onChange: (v: number) => save(apply(v)),
    });
    const buildRows = () => {
      const s = hub.status();
      const m = settings.metronome;
      const metro = (patch: Partial<FrontendSettings["metronome"]>) => ({ ...settings, metronome: { ...m, ...patch } });
      return [
        { key: "input", label: "Input port", type: "dropdown" as const, description: "Where your played MIDI notes come from (e.g., your USB MIDI keyboard or interface).", value: settings.input?.id ?? "", options: portOptions(s.inputs, settings.input), onChange: (id: string) => save({ ...settings, input: portFrom(s.inputs, id, settings.input) }) },
        { key: "output", label: "Output port", type: "dropdown" as const, description: "Where demos, metronome, and accompaniment are sent.", value: settings.output?.id ?? "", options: portOptions(s.outputs, settings.output), onChange: (id: string) => save({ ...settings, output: portFrom(s.outputs, id, settings.output) }) },
        intRow("outputChannel", "Default output channel", settings.outputChannel, 1, 16, (v) => ({ ...settings, outputChannel: v })),
        {
          key: "metroOutput",
          label: "Metronome: click output",
          type: "dropdown" as const,
          description: "Where metronome clicks play. You can also toggle clicks on/off directly on each exercise card.",
          value: m.output ?? "audio",
          options: [
            { value: "audio", label: "Computer audio" },
            { value: "midi", label: "MIDI output" },
            { value: "both", label: "Computer audio + MIDI" },
          ],
          onChange: (value: string) => save(metro({ output: (value === "midi" || value === "both" ? value : "audio") })),
        },
        intRow("metroChannel", "Metronome: MIDI channel", m.channel, 1, 16, (v) => metro({ channel: v })),
        intRow("metroAccent", "Metronome: beat 1 note", m.accentNote, 0, 127, (v) => metro({ accentNote: v })),
        intRow("metroBeat", "Metronome: other beats note", m.beatNote, 0, 127, (v) => metro({ beatNote: v })),
        intRow("metroAccentVel", "Metronome: beat 1 velocity", m.accentVelocity, 1, 127, (v) => metro({ accentVelocity: v })),
        intRow("metroBeatVel", "Metronome: other beats velocity", m.beatVelocity, 1, 127, (v) => metro({ beatVelocity: v })),
      ];
    };
    const rows = ctx.ui.mountSettingsRows(rowsBox, { rows: buildRows() }, { signal });

    const metroBox = el("div", "mp-model");
    root.append(metroBox);
    metroBox.append(el("div", "mp-model-label", "Test metronome"), el("div", "mp-model-help", "Plays the metronome click using the output, channel, notes, and velocities above. Test BPM is not saved."));
    const metroRowsSlot = el("div");
    const metroButtonSlot = el("span");
    metroBox.append(metroRowsSlot, metroButtonSlot);
    const bpmRow = () => ({
      key: "testBpm", label: "Test BPM", type: "number" as const, value: testBpm, min: 20, max: 300, step: 1,
      validate: (v: number) => Number.isInteger(v) && v >= 20 && v <= 300 ? undefined : "Integer between 20 and 300",
      onChange: (v: number) => { testBpm = v; metroRows.update({ rows: [bpmRow()] }); if (metroTest) startMetroTest(); },
    });
    const metroRows = ctx.ui.mountSettingsRows(metroRowsSlot, { rows: [bpmRow()] }, { signal });
    const metroButton = button(metroButtonSlot, "Start metronome", () => {
      if (metroTest) stopMetroTest(); else startMetroTest();
      metroButton.update({ label: metroTest ? "Stop metronome" : "Start metronome" });
    }, signal, "secondary");

    const paintAccess = () => {
      const s = hub.status();
      access.textContent = "";
      access.append(el("span", undefined, s.access === "granted" ? `Web MIDI granted in this window: ${s.inputs.length} input(s), ${s.outputs.length} output(s).` : `Web MIDI: ${s.access}${s.error ? ` (${s.error})` : ""}. Ports appear after allowing access.`));
      if (s.access !== "granted") { const slot = el("span"); access.append(slot); button(slot, "Allow Web MIDI", async () => { await hub.ensure(); }, signal); }
      rows.update({ rows: buildRows() });
    };
    const offStatus = hub.onStatus(paintAccess);
    signal.addEventListener("abort", offStatus, { once: true });
    paintAccess();
    void ensureIfGranted();
  });
}

type MidiStatusSide = ReturnType<MidiHub["status"]>["input"];
