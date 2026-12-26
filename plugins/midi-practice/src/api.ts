import type { PluginFrontendContext } from "learnharness-plugin-api";
import { clickAudio } from "./audio.ts";
import { isFingeringOptedOut, parseFingering, parseOptionalHand, type Finger, type Hand } from "./fingering.ts";
import type { LibLoader } from "./loader.ts";
import { encodeMidi, Sequencer, type MidiEvent, type MidiHub, type OutEvent } from "./midi.ts";
import { mountAttemptSummary, mountDualDeck, mountKeyboard, mountLiveNotes, type AttemptSummaryData, type DualDeckOptions, type KeyboardOptions } from "./widgets.ts";

export interface ScheduledNote {
  note: number;
  beat: number;
  duration?: number;
  velocity?: number;
  channel?: number;
  hand?: Hand;
  finger?: Finger;
  fingering?: string;
}

export interface RecordedEvent { t: number; type: MidiEvent["type"]; channel?: number; note?: number; velocity?: number; controller?: number; value?: number }
export interface RecordedNote { note: number; start: number; duration: number | null; velocity: number; channel: number }

/** Pair note-on/off into notes; times stay relative to the recorder origin. */
export function eventsToNotes(events: RecordedEvent[]): RecordedNote[] {
  const open = new Map<string, RecordedNote>();
  const notes: RecordedNote[] = [];
  for (const e of events) {
    if (e.type !== "noteon" && e.type !== "noteoff") continue;
    const key = `${e.channel}:${e.note}`;
    if (e.type === "noteon") {
      const prior = open.get(key);
      if (prior) prior.duration = e.t - prior.start;
      const note = { note: e.note!, start: e.t, duration: null, velocity: e.velocity!, channel: e.channel! };
      open.set(key, note);
      notes.push(note);
    } else {
      const note = open.get(key);
      if (note) { note.duration = e.t - note.start; open.delete(key); }
    }
  }
  return notes;
}

export interface ApiOptions {
  ctx: PluginFrontendContext;
  hub: MidiHub;
  loader: LibLoader;
  args: unknown;
  signal: AbortSignal;
  /** Present only for midi_exercise in live mode. */
  finish?: (result: unknown) => Promise<void>;
}

export function createApi(options: ApiOptions) {
  const { ctx, hub, loader, signal } = options;
  const sequencers = new Set<Sequencer>();
  /** Notes this api turned on and has not turned off: released on unmount. */
  const sounding = new Map<string, [number, number]>();
  const defaultChannel = () => hub.getSettings().outputChannel;

  const sendBytes = (bytes: number[], at?: number) => {
    if (signal.aborted) return;
    const kind = bytes[0]! & 0xf0;
    const key = `${bytes[0]! & 0x0f}:${bytes[1]}`;
    if (kind === 0x90 && (bytes[2] ?? 0) > 0) sounding.set(key, [bytes[0]! & 0x0f, bytes[1]!]);
    else if (kind === 0x80 || kind === 0x90) sounding.delete(key);
    hub.send(bytes, at);
  };

  const scheduleWith = (sequencer: Sequencer, at: number, bytes: number[]) => sequencer.add(at, () => sendBytes(bytes, at));

  const midi = {
    onMessage(listener: (event: MidiEvent) => void) {
      const off = hub.onMessage(listener);
      signal.addEventListener("abort", off, { once: true });
      return off;
    },
    send(message: number[] | OutEvent, at?: number) {
      sendBytes(Array.isArray(message) ? message : encodeMidi(message, defaultChannel()), at);
    },
    noteOn(note: number, velocity = 100, channel?: number, at?: number) { midi.send({ type: "noteon", note, velocity, channel }, at); },
    noteOff(note: number, channel?: number, at?: number) { midi.send({ type: "noteoff", note, channel }, at); },
    cc(controller: number, value: number, channel?: number, at?: number) { midi.send({ type: "cc", controller, value, channel }, at); },
    allNotesOff() {
      for (const [ch, note] of sounding.values()) { try { hub.send([0x80 | ch, note, 0]); } catch { /* output gone */ } }
      sounding.clear();
    },
    now: () => performance.now(),
    status: () => hub.status(),
  };

  const beatMs = (bpm: number) => {
    if (!(bpm > 0 && bpm < 1000)) throw new Error("bpm must be between 0 and 1000");
    return 60_000 / bpm;
  };

  const track = (sequencer: Sequencer) => {
    sequencers.add(sequencer);
    return () => { sequencer.stop(); sequencers.delete(sequencer); };
  };

  const schedule = (events: ScheduledNote[], opts: { bpm: number; startAt?: number; fromBeat?: number; fingering?: boolean; showFingering?: boolean }) => {
    const beat = beatMs(opts.bpm);
    const optedOut = isFingeringOptedOut(opts);
    const fromBeat = Math.max(0, Number(opts.fromBeat ?? 0));
    // Finger notation enforced unless explicitly opted out via { fingering: false }.
    const normalized = events.map((e, i) => {
      if (!optedOut) return { ...e, ...parseFingering(e, `schedule.events[${i}]`) };
      const hand = parseOptionalHand(e.hand, `schedule.events[${i}]`);
      return { ...e, ...(hand ? { hand } : {}) };
    });
    const startAt = opts.startAt ?? performance.now() + 150;
    const sequencer = new Sequencer();
    const stopSeq = track(sequencer);
    let endAt = startAt;
    for (const e of normalized) {
      const dur = Math.max(0.05, e.duration ?? 1);
      const noteEndBeat = e.beat + dur;
      if (noteEndBeat <= fromBeat + 0.01) continue;
      const ch = (e.channel ?? defaultChannel()) - 1;
      const relStart = Math.max(0, e.beat - fromBeat);
      const relEnd = Math.max(relStart + 0.04, noteEndBeat - fromBeat);
      const on = startAt + relStart * beat;
      const off = startAt + relEnd * beat - 5;
      endAt = Math.max(endAt, off);
      scheduleWith(sequencer, on, encodeMidi({ type: "noteon", note: e.note, velocity: e.velocity ?? 100, channel: ch + 1 }, ch + 1));
      scheduleWith(sequencer, off, encodeMidi({ type: "noteoff", note: e.note, channel: ch + 1 }, ch + 1));
    }
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const timer = setTimeout(resolveDone, Math.max(0, endAt - performance.now()) + 20);
    return {
      startAt, endAt, done,
      stop() { clearTimeout(timer); stopSeq(); midi.allNotesOff(); resolveDone(); },
    };
  };

  const metronome = (opts: { bpm: number; beatsPerBar?: number; startAt?: number; bars?: number; muted?: boolean }) => {
    const beat = beatMs(opts.bpm);
    const perBar = opts.beatsPerBar ?? 4;
    const startAt = opts.startAt ?? performance.now() + 150;
    const total = opts.bars === undefined ? Infinity : opts.bars * perBar;
    let sequencer = new Sequencer();
    let stopSeq = track(sequencer);
    const audioCancels = new Set<() => void>();
    let index = 0;
    let stopped = false;
    let muted = Boolean(opts.muted);
    if (!muted) clickAudio.unlock();

    const cancelPendingAudio = () => {
      for (const cancel of audioCancels) cancel();
      audioCancels.clear();
    };

    // Short lookahead so toggling Click On/Off mid-exercise feels instant while staying sample-accurate.
    const refill = () => {
      if (stopped) return;
      const now = performance.now();
      while (index < total && startAt + index * beat < now - 25) index++;
      if (muted) return;
      const m = hub.getSettings().metronome;
      const out = m.output ?? "audio";
      const wantAudio = out === "audio" || out === "both";
      const wantMidi = out === "midi" || out === "both";
      const horizon = now + 350;
      while (index < total && startAt + index * beat <= horizon) {
        const at = startAt + index * beat;
        const accent = index % perBar === 0;
        if (wantAudio) {
          const cancel = clickAudio.schedule(at, accent);
          audioCancels.add(cancel);
          const cleanupMs = Math.max(50, at - now + 120);
          setTimeout(() => audioCancels.delete(cancel), cleanupMs);
        }
        if (wantMidi) {
          const note = accent ? m.accentNote : m.beatNote;
          scheduleWith(sequencer, at, [0x90 | (m.channel - 1), note, accent ? m.accentVelocity : m.beatVelocity]);
          scheduleWith(sequencer, at + 50, [0x80 | (m.channel - 1), note, 0]);
        }
        index++;
      }
    };
    refill();
    const timer = setInterval(refill, 90);
    const setMuted = (nextMuted: boolean) => {
      if (stopped || muted === nextMuted) return;
      muted = nextMuted;
      if (muted) {
        cancelPendingAudio();
        stopSeq();
        sequencer = new Sequencer();
        stopSeq = track(sequencer);
      } else {
        clickAudio.unlock();
        refill();
      }
    };
    const stop = () => {
      stopped = true;
      clearInterval(timer);
      cancelPendingAudio();
      stopSeq();
    };
    signal.addEventListener("abort", stop, { once: true });
    return { startAt, beatMs: beat, stop, setMuted, isMuted: () => muted };
  };

  const recorder = () => {
    let origin = 0;
    let ignoreBefore = -Infinity;
    let events: RecordedEvent[] = [];
    let off: (() => void) | null = null;
    const attach = () => {
      off?.();
      off = midi.onMessage((e) => {
        if (e.type === "other") return;
        if (e.time < ignoreBefore) return;
        const { raw: _raw, time, ...rest } = e as MidiEvent & { raw: number[] };
        events.push({ ...(rest as Omit<RecordedEvent, "t">), t: Math.round((time - origin) * 10) / 10 });
      });
    };
    return {
      start(at?: number) {
        origin = at ?? performance.now();
        ignoreBefore = -Infinity;
        events = [];
        attach();
      },
      /** Pause capturing without discarding already-recorded events. */
      pause() {
        off?.();
        off = null;
      },
      /** Resume capturing with a shifted timeline origin (ignoring stray events before `ignoreBeforeMs`). */
      resume(newOrigin: number, opts?: { ignoreBeforeMs?: number }) {
        origin = newOrigin;
        ignoreBefore = opts?.ignoreBeforeMs ?? -Infinity;
        attach();
      },
      stop() { off?.(); off = null; return events.slice(); },
      events: () => events.slice(),
      notes: () => eventsToNotes(events),
      get origin() { return origin; },
    };
  };

  let finished = false;
  const api = {
    args: options.args,
    signal,
    midi,
    schedule,
    metronome,
    beatMs,
    recorder,
    ui: {
      keyboard: (el: HTMLElement, opts: KeyboardOptions = {}) => mountKeyboard(el, hub, opts, signal),
      dualDeck: (el: HTMLElement, opts: DualDeckOptions) => mountDualDeck(el, hub, opts, signal),
      attemptSummary: (el: HTMLElement, data: AttemptSummaryData) => mountAttemptSummary(el, data),
      liveNotes: (el: HTMLElement) => mountLiveNotes(el, hub, signal),
      button: (el: HTMLElement, props: Parameters<PluginFrontendContext["ui"]["mountButton"]>[1]) => ctx.ui.mountButton(el, props, { signal }),
      markdown: (el: HTMLElement, text: string) => ctx.ui.mountMarkdown(el, { text }, { signal }),
    },
    importLib: (path: string) => loader.load(path),
    /** midi_exercise: report the result to the agent (once). Elsewhere a no-op. */
    async finish(result: unknown) {
      if (!options.finish) return { reported: false };
      if (finished) throw new Error("finish() was already called");
      finished = true;
      try { await options.finish(result); }
      catch (error) { finished = false; throw error; }
      return { reported: true };
    },
    get canFinish() { return Boolean(options.finish) && !finished; },
  };

  signal.addEventListener("abort", () => {
    for (const sequencer of sequencers) sequencer.stop();
    sequencers.clear();
    midi.allNotesOff();
  }, { once: true });

  return api;
}

export type ModuleApi = ReturnType<typeof createApi>;
