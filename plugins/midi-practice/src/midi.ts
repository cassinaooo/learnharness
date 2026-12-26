/** Per-window Web MIDI hub: one MIDIAccess, the Settings-chosen input/output. */

export interface PortChoice { id: string; name: string }
export type MetronomeOutput = "audio" | "midi" | "both";
export interface FrontendSettings {
  input: PortChoice | null;
  output: PortChoice | null;
  outputChannel: number;
  metronome: { output: MetronomeOutput; channel: number; accentNote: number; beatNote: number; accentVelocity: number; beatVelocity: number };
  version: 1;
}

export type MidiEvent =
  | { type: "noteon"; channel: number; note: number; velocity: number; time: number; raw: number[] }
  | { type: "noteoff"; channel: number; note: number; velocity: number; time: number; raw: number[] }
  | { type: "polyaftertouch"; channel: number; note: number; value: number; time: number; raw: number[] }
  | { type: "cc"; channel: number; controller: number; value: number; time: number; raw: number[] }
  | { type: "program"; channel: number; value: number; time: number; raw: number[] }
  | { type: "aftertouch"; channel: number; value: number; time: number; raw: number[] }
  | { type: "pitchbend"; channel: number; value: number; time: number; raw: number[] }
  | { type: "other"; time: number; raw: number[] };

/** Parse one MIDI message. Note-on with velocity 0 is a note-off. Pitch bend is −8192…8191. */
export function parseMidi(data: ArrayLike<number>, time: number): MidiEvent | null {
  const raw = Array.from(data);
  const status = raw[0];
  if (status === undefined) return null;
  if (status >= 0xf0) return { type: "other", time, raw };
  const kind = status & 0xf0;
  const channel = (status & 0x0f) + 1;
  const a = raw[1] ?? 0;
  const b = raw[2] ?? 0;
  switch (kind) {
    case 0x90: return b === 0 ? { type: "noteoff", channel, note: a, velocity: 0, time, raw } : { type: "noteon", channel, note: a, velocity: b, time, raw };
    case 0x80: return { type: "noteoff", channel, note: a, velocity: b, time, raw };
    case 0xa0: return { type: "polyaftertouch", channel, note: a, value: b, time, raw };
    case 0xb0: return { type: "cc", channel, controller: a, value: b, time, raw };
    case 0xc0: return { type: "program", channel, value: a, time, raw };
    case 0xd0: return { type: "aftertouch", channel, value: a, time, raw };
    case 0xe0: return { type: "pitchbend", channel, value: ((b << 7) | a) - 8192, time, raw };
    default: return { type: "other", time, raw };
  }
}

export interface OutEvent { type: "noteon" | "noteoff" | "cc" | "program" | "pitchbend" | "aftertouch"; channel?: number; note?: number; velocity?: number; controller?: number; value?: number }

const clamp7 = (n: number, name: string) => {
  if (!Number.isInteger(n) || n < 0 || n > 127) throw new Error(`${name} must be an integer 0–127`);
  return n;
};
const channelByte = (channel: number) => {
  if (!Number.isInteger(channel) || channel < 1 || channel > 16) throw new Error("channel must be 1–16");
  return channel - 1;
};

/** Encode an event object into MIDI bytes. */
export function encodeMidi(event: OutEvent, defaultChannel: number): number[] {
  const ch = channelByte(event.channel ?? defaultChannel);
  switch (event.type) {
    case "noteon": return [0x90 | ch, clamp7(event.note ?? -1, "note"), clamp7(event.velocity ?? 100, "velocity")];
    case "noteoff": return [0x80 | ch, clamp7(event.note ?? -1, "note"), clamp7(event.velocity ?? 0, "velocity")];
    case "cc": return [0xb0 | ch, clamp7(event.controller ?? -1, "controller"), clamp7(event.value ?? -1, "value")];
    case "program": return [0xc0 | ch, clamp7(event.value ?? -1, "value")];
    case "aftertouch": return [0xd0 | ch, clamp7(event.value ?? -1, "value")];
    case "pitchbend": {
      const v = (event.value ?? 0) + 8192;
      if (!Number.isInteger(v) || v < 0 || v > 16383) throw new Error("pitchbend value must be −8192…8191");
      return [0xe0 | ch, v & 0x7f, v >> 7];
    }
    default: throw new Error(`Unsupported event type ${(event as { type: string }).type}`);
  }
}

export type AccessState = "unsupported" | "unrequested" | "pending" | "granted" | "denied";

export interface MidiStatus {
  access: AccessState;
  error: string | null;
  inputs: PortChoice[];
  outputs: PortChoice[];
  input: { configured: PortChoice | null; connected: boolean };
  output: { configured: PortChoice | null; connected: boolean };
}

function pick<T extends MIDIPort>(ports: Iterable<T>, choice: PortChoice | null): T | null {
  if (!choice) return null;
  const list = [...ports];
  return list.find((p) => p.id === choice.id && p.state === "connected")
    ?? list.find((p) => p.name === choice.name && p.state === "connected") ?? null;
}

export class MidiHub {
  private access: MIDIAccess | null = null;
  private accessPromise: Promise<MIDIAccess> | null = null;
  private state: AccessState = typeof navigator !== "undefined" && "requestMIDIAccess" in navigator ? "unrequested" : "unsupported";
  private error: string | null = null;
  private input: MIDIInput | null = null;
  private output: MIDIOutput | null = null;
  private listeners = new Set<(event: MidiEvent) => void>();
  private statusListeners = new Set<() => void>();
  private readonly onInput = (message: Event) => {
    const m = message as MIDIMessageEvent;
    if (!m.data) return;
    const now = performance.now();
    // Guard against Web MIDI driver timestamp clock-domain drift (e.g. post-suspend ALSA).
    const time = typeof m.timeStamp === "number" && Number.isFinite(m.timeStamp) && Math.abs(m.timeStamp - now) < 250
      ? m.timeStamp
      : now;
    const event = parseMidi(m.data, time);
    if (!event) return;
    for (const listener of [...this.listeners]) {
      try { listener(event); } catch (error) { console.error("[midi-practice] MIDI listener failed", error); }
    }
  };

  constructor(private settings: FrontendSettings) {}

  setSettings(settings: FrontendSettings): void {
    this.settings = settings;
    this.bind();
  }

  getSettings(): FrontendSettings { return this.settings; }

  /** Request Web MIDI (Chrome prompts once per origin). */
  ensure(): Promise<MIDIAccess> {
    if (this.access) return Promise.resolve(this.access);
    if (this.state === "unsupported") return Promise.reject(new Error("Web MIDI is not supported in this browser"));
    this.accessPromise ??= (async () => {
      this.state = "pending";
      this.emitStatus();
      try {
        const access = await navigator.requestMIDIAccess({ sysex: false });
        this.access = access;
        this.state = "granted";
        this.error = null;
        access.addEventListener("statechange", () => { this.bind(); });
        this.bind();
        return access;
      } catch (error) {
        this.state = "denied";
        this.error = error instanceof Error ? error.message : String(error);
        this.accessPromise = null;
        this.emitStatus();
        throw error;
      }
    })();
    return this.accessPromise;
  }

  private bind(): void {
    if (!this.access) return;
    const nextInput = pick(this.access.inputs.values(), this.settings.input);
    if (nextInput !== this.input) {
      this.input?.removeEventListener("midimessage", this.onInput);
      this.input = nextInput;
      // addEventListener implicitly opens the port.
      this.input?.addEventListener("midimessage", this.onInput);
    }
    this.output = pick(this.access.outputs.values(), this.settings.output);
    this.emitStatus();
  }

  onMessage(listener: (event: MidiEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  onStatus(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => { this.statusListeners.delete(listener); };
  }

  private emitStatus(): void {
    for (const listener of [...this.statusListeners]) { try { listener(); } catch { /* ignore */ } }
  }

  /** Send raw bytes, optionally at a performance.now() timestamp. */
  send(bytes: number[], at?: number): void {
    if (!this.output) {
      throw new Error(this.settings.output ? `MIDI output "${this.settings.output.name}" is not connected` : "No MIDI output chosen (Settings → MIDI Practice)");
    }
    this.output.send(bytes, at);
  }

  hasOutput(): boolean { return this.output !== null; }

  status(): MidiStatus {
    const list = (ports?: Iterable<MIDIPort>) => ports ? [...ports].map((p) => ({ id: p.id, name: p.name ?? p.id })) : [];
    return {
      access: this.state,
      error: this.error,
      inputs: list(this.access?.inputs.values()),
      outputs: list(this.access?.outputs.values()),
      input: { configured: this.settings.input, connected: this.input !== null },
      output: { configured: this.settings.output, connected: this.output !== null },
    };
  }
}

/** Lookahead scheduler: events are sent with Web MIDI timestamps shortly before
 * they are due, so stop() can cancel everything not yet handed to the browser. */
export class Sequencer {
  private queue: { at: number; send: () => void }[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  constructor(private readonly lookaheadMs = 120, private readonly tickMs = 25) {}

  add(at: number, send: () => void): void {
    if (this.stopped) return;
    this.queue.push({ at, send });
    this.queue.sort((x, y) => x.at - y.at);
    this.timer ??= setInterval(() => this.flush(), this.tickMs);
    this.flush();
  }

  private flush(): void {
    const horizon = performance.now() + this.lookaheadMs;
    while (this.queue.length && this.queue[0]!.at <= horizon) {
      const item = this.queue.shift()!;
      try { item.send(); } catch (error) { console.error("[midi-practice] scheduled send failed", error); }
    }
    if (!this.queue.length && this.timer !== null) { clearInterval(this.timer); this.timer = null; }
  }

  stop(): void {
    this.stopped = true;
    this.queue = [];
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
  }
}

const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
export const noteName = (note: number) => `${NAMES[note % 12]}${Math.floor(note / 12) - 1}`;
