/**
 * Piano fingering contract for agent-provided MIDI plays.
 *
 * Accepted forms:
 *   - Compact string: "R1"–"R5" or "L1"–"L5" (case-insensitive)
 *   - Structured fields: { hand: "L" | "R", finger: 1 | 2 | 3 | 4 | 5 }
 *
 * Required by default in three places:
 *   1. Tool boundary (midi_show / midi_exercise in backend.ts)
 *   2. Runtime scheduler (api.schedule in api.ts)
 *   3. Seed sequence parser (parseSequence in seed/play.js)
 *
 * The agent may explicitly opt out for long sequences or dense chord progressions
 * by setting `fingering: false` (or `showFingering: false`) in args / schedule opts.
 * When opted out, `finger` is omitted and `hand` ("L"|"R") is optional.
 */

export type Hand = "L" | "R";
export type Finger = 1 | 2 | 3 | 4 | 5;

export interface Fingering {
  hand: Hand;
  finger: Finger;
}

export interface OptionalFingering {
  hand?: Hand;
  finger?: Finger;
}

const COMPACT_RE = /^([LR])\s*([1-5])$/i;

function fail(context: string | undefined, detail: string): never {
  const where = context ? ` at ${context}` : "";
  throw new Error(
    `Invalid or missing finger notation${where}: ${detail}. Every note must specify hand ("L" or "R") and finger (1–5), e.g. { hand: "R", finger: 1 } or fingering: "R1" (or pass fingering: false in args for long/chordal sequences).`,
  );
}

/** True when args/options explicitly opt out of finger markings (`fingering: false` or `showFingering: false`). */
export function isFingeringOptedOut(container: unknown): boolean {
  if (!container || typeof container !== "object" || Array.isArray(container)) return false;
  const r = container as { fingering?: unknown; showFingering?: unknown };
  return r.fingering === false || r.showFingering === false;
}

/** Parse optional hand ("L"|"R") when fingering is opted out; rejects malformed non-empty hand values. */
export function parseOptionalHand(value: unknown, context?: string): Hand | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim().toUpperCase();
    if (trimmed === "L" || trimmed === "R") return trimmed;
  }
  const where = context ? ` at ${context}` : "";
  throw new Error(`Invalid hand${where}: got ${JSON.stringify(value)}. Expected "L" or "R".`);
}

/** Parse a compact "R1"/"L5" string or { hand, finger } object into normalized Fingering. */
export function parseFingering(value: unknown, context?: string): Fingering {
  if (typeof value === "string") {
    const m = value.trim().match(COMPACT_RE);
    if (!m) fail(context, `got "${value}"`);
    return { hand: m[1]!.toUpperCase() as Hand, finger: Number(m[2]) as Finger };
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const v = value as { fingering?: unknown; hand?: unknown; finger?: unknown };
    if (v.fingering !== undefined) return parseFingering(v.fingering, context);
    const handRaw = typeof v.hand === "string" ? v.hand.trim().toUpperCase() : "";
    const hand = handRaw === "L" || handRaw === "R" ? (handRaw as Hand) : null;
    const fingerNum = typeof v.finger === "string" && /^[1-5]$/.test(v.finger.trim()) ? Number(v.finger.trim()) : v.finger;
    const finger = typeof fingerNum === "number" && Number.isInteger(fingerNum) && fingerNum >= 1 && fingerNum <= 5
      ? (fingerNum as Finger)
      : null;
    if (!hand || !finger) {
      fail(context, `got hand=${JSON.stringify(v.hand)}, finger=${JSON.stringify(v.finger)}`);
    }
    return { hand, finger };
  }
  fail(context, `got ${JSON.stringify(value)}`);
}

export function formatFingering(f: Fingering): string {
  return `${f.hand}${f.finger}`;
}

/**
 * Validate tool args for midi_show / midi_exercise at the backend boundary.
 * - For play.js / sequence-exercise.js, args.events or args.notes is required.
 * - Unless `args.fingering === false` (or `args.showFingering === false`), every
 *   note/event must carry valid L/R + 1–5 finger notation.
 * - When opted out, per-note `hand` ("L"|"R") is optional (validated if present)
 *   and plain note names/numbers are also accepted in `args.notes`.
 */
export function validatePlayArgs(module: string, args: unknown): void {
  const requiresSequence = module === "play.js" || module === "sequence-exercise.js";
  if (args === null || args === undefined) {
    if (requiresSequence) {
      throw new Error(`lib/${module} requires args.events or args.notes, and every note must include hand ("L"|"R") and finger (1–5), e.g. fingering: "R1" (or pass fingering: false for long/chordal sequences).`);
    }
    return;
  }
  if (typeof args !== "object" || Array.isArray(args)) return;
  const record = args as { events?: unknown; notes?: unknown };
  const hasEvents = record.events !== undefined;
  const hasNotes = record.notes !== undefined;
  const optedOut = isFingeringOptedOut(record);
  if (requiresSequence && !hasEvents && !hasNotes) {
    throw new Error(`lib/${module} requires args.events or args.notes, and every note must include hand ("L"|"R") and finger (1–5), e.g. fingering: "R1" (or pass fingering: false for long/chordal sequences).`);
  }
  const checkItem = (item: unknown, ctx: string) => {
    if (!optedOut) {
      parseFingering(item, ctx);
      return;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = item as { hand?: unknown };
      parseOptionalHand(obj.hand, ctx);
    }
  };
  if (hasEvents) {
    if (!Array.isArray(record.events) || record.events.length === 0) {
      throw new Error("args.events must be a non-empty array of note events.");
    }
    record.events.forEach((event, i) => {
      checkItem(event, `args.events[${i}]`);
    });
  }
  if (hasNotes) {
    if (!Array.isArray(record.notes) || record.notes.length === 0) {
      throw new Error("args.notes must be a non-empty array of notes.");
    }
    record.notes.forEach((item, i) => {
      if (Array.isArray(item)) {
        if (item.length === 0) throw new Error(`args.notes[${i}] chord array must not be empty.`);
        item.forEach((member, j) => checkItem(member, `args.notes[${i}][${j}]`));
      } else {
        checkItem(item, `args.notes[${i}]`);
      }
    });
  }
}
