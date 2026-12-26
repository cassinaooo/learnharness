import type { PluginFrontendContext } from "learnharness-plugin-api";
import { createApi } from "./api.ts";
import { LibLoader } from "./loader.ts";
import type { MidiHub } from "./midi.ts";

export interface RunOptions {
  ctx: PluginFrontendContext;
  hub: MidiHub;
  module: string;
  args: unknown;
  /** One running instance per key across this browser's windows (Web Locks). */
  lockKey: string;
  signal: AbortSignal;
  /** Live midi_exercise: send api.finish(result) to the agent. */
  finish?: (result: unknown) => Promise<void>;
}

const el = (tag: string, className: string, text?: string) => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

export function showError(container: HTMLElement, message: string): void {
  container.append(el("div", "mp-error", message));
}

/** Mount lib/<module> into `container` until `signal` aborts. */
export async function runModule(container: HTMLElement, options: RunOptions): Promise<void> {
  const { ctx, hub, signal } = options;
  const body = el("div", "mp-module");
  container.append(body);
  const loader = new LibLoader(async (path) => (await ctx.call<{ source: string }>("lib.read", { path })).source);
  signal.addEventListener("abort", () => loader.dispose(), { once: true });

  const mount = async () => {
    // Request MIDI up front so modules can send immediately; failure is shown, not fatal.
    try { await hub.ensure(); } catch (error) { showError(body, `Web MIDI unavailable: ${error instanceof Error ? error.message : String(error)}`); }
    if (signal.aborted) return;
    let namespace: Record<string, unknown>;
    try { namespace = await loader.load(options.module); }
    catch (error) {
      showError(body, `Failed to load lib/${options.module}: ${error instanceof Error ? error.message : String(error)}`);
      console.error("[midi-practice]", error);
      return;
    }
    if (signal.aborted) return;
    if (typeof namespace.mount !== "function") { showError(body, `lib/${options.module} does not export mount(el, api, args)`); return; }
    const api = createApi({ ctx, hub, loader, args: options.args, signal, ...(options.finish ? { finish: options.finish } : {}) });
    try {
      const cleanup = await (namespace.mount as (el: HTMLElement, api: unknown, args: unknown) => unknown)(body, api, options.args);
      if (typeof cleanup === "function") {
        if (signal.aborted) await cleanup();
        else signal.addEventListener("abort", () => { void Promise.resolve().then(() => (cleanup as () => unknown)()).catch((error) => console.error("[midi-practice] module cleanup failed", error)); }, { once: true });
      }
    } catch (error) {
      showError(body, `Error in lib/${options.module}: ${error instanceof Error ? error.message : String(error)}`);
      console.error("[midi-practice]", error);
    }
  };

  if (!("locks" in navigator)) return mount();
  await navigator.locks.request(`midi-practice:${options.lockKey}`, { ifAvailable: true }, async (lock) => {
    if (!lock) {
      body.append(el("div", "mp-note", "This module is already running in another window."));
      return;
    }
    await mount();
    // Hold the lock for the mount's lifetime.
    if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
}
