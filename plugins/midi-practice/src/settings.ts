import fs from "node:fs/promises";
import path from "node:path";

export interface PortChoice { id: string; name: string }
export type MetronomeOutput = "audio" | "midi" | "both";
const METRONOME_OUTPUTS: readonly MetronomeOutput[] = ["audio", "midi", "both"];

export interface MidiPracticeSettings {
  version: 1;
  /** Web MIDI ports chosen in Settings; null = none opened (no automatic guess). */
  input: PortChoice | null;
  output: PortChoice | null;
  /** 1–16, default channel for agent output. */
  outputChannel: number;
  metronome: { output: MetronomeOutput; channel: number; accentNote: number; beatNote: number; accentVelocity: number; beatVelocity: number };
}

export const DEFAULT_SETTINGS: MidiPracticeSettings = {
  version: 1,
  input: null,
  output: null,
  outputChannel: 1,
  metronome: { output: "audio", channel: 10, accentNote: 37, beatNote: 42, accentVelocity: 100, beatVelocity: 80 },
};

const int = (value: unknown, min: number, max: number, name: string): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer ${min}–${max}`);
  return value;
};

function port(value: unknown, name: string): PortChoice | null {
  if (value === null) return null;
  const v = value as Partial<PortChoice> | undefined;
  if (!v || typeof v !== "object" || typeof v.id !== "string" || typeof v.name !== "string") throw new Error(`${name} must be null or {id, name}`);
  return { id: v.id, name: v.name };
}

function metronomeOutput(value: unknown): MetronomeOutput {
  if (value === undefined) return "audio";
  if (typeof value !== "string" || !METRONOME_OUTPUTS.includes(value as MetronomeOutput)) {
    throw new Error(`metronome.output must be one of ${METRONOME_OUTPUTS.join(", ")}`);
  }
  return value as MetronomeOutput;
}

export function validateSettings(value: unknown): MidiPracticeSettings {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object") throw new Error("settings must be an object");
  if (v.version !== 1) throw new Error("Unsupported settings version");
  const m = v.metronome as Record<string, unknown> | undefined;
  if (!m || typeof m !== "object") throw new Error("metronome must be an object");
  return {
    version: 1,
    input: port(v.input, "input"),
    output: port(v.output, "output"),
    outputChannel: int(v.outputChannel, 1, 16, "outputChannel"),
    metronome: {
      output: metronomeOutput(m.output),
      channel: int(m.channel, 1, 16, "metronome.channel"),
      accentNote: int(m.accentNote, 0, 127, "metronome.accentNote"),
      beatNote: int(m.beatNote, 0, 127, "metronome.beatNote"),
      accentVelocity: int(m.accentVelocity, 1, 127, "metronome.accentVelocity"),
      beatVelocity: int(m.beatVelocity, 1, 127, "metronome.beatVelocity"),
    },
  };
}

export class SettingsStore {
  private cached: MidiPracticeSettings | undefined;
  constructor(private readonly dataDirectory: string) {}
  private get file(): string { return path.join(this.dataDirectory, "settings.json"); }

  async get(): Promise<MidiPracticeSettings> {
    if (this.cached) return this.cached;
    let raw: string;
    try { raw = await fs.readFile(this.file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return (this.cached = structuredClone(DEFAULT_SETTINGS));
      throw error;
    }
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed?.version === "number" && parsed.version > 1) throw new Error(`settings.json version ${parsed.version} is newer than this plugin understands`);
    return (this.cached = validateSettings(parsed));
  }

  async set(value: unknown): Promise<MidiPracticeSettings> {
    const settings = validateSettings(value);
    await fs.mkdir(this.dataDirectory, { recursive: true });
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(settings, null, 2) + "\n", "utf8");
    await fs.rename(temp, this.file);
    this.cached = settings;
    return settings;
  }
}
