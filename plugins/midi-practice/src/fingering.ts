/**
 * Mandatory piano fingering contract for all agent-provided MIDI plays.
 *
 * Accepted forms:
 *   - Compact string: "R1"–"R5" or "L1"–"L5" (case-insensitive)
 *   - Structured fields: { hand: "L" | "R", finger: 1 | 2 | 3 | 4 | 5 }
 *
 * Enforced in three places so no agent-provided play can omit fingering:
 *   1. Tool boundary (midi_show / midi_exercise in backend.ts)
 *   2. Runtime scheduler (api.schedule in api.ts)
 *   3. Seed sequence parser (parseSequence in seed/play.js)
 */

export type Hand = "L" | "R";
export type Finger = 1 | 2 | 3 | 4 | 5;

export interface Fingering {
  hand: Hand;
  finger: Finger;
}

const COMPACT_RE = /^([LR])\s*([1-5])$/i;

function fail(context: string | undefined, detail: string): never {
  const where = context ? ` at ${context}` : "";
  throw new Error(
    `Invalid or missing finger notation${where}: ${detail}. Every note must specify hand ("L" or "R") and finger (1–5), e.g. { hand: "R", finger: 1 } or fingering: "R1".`,
  );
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
 * - For any module that passes args.events or args.notes, every note/event must
 *   carry valid L/R + 1–5 finger notation.
 */
export function validatePlayArgs(module: string, args: unknown): void {
  const requiresSequence = module === "play.js" || module === "sequence-exercise.js";
  if (args === null || args === undefined) {
    if (requiresSequence) {
      throw new Error(`lib/${module} requires args.events or args.notes, and every note must include hand ("L"|"R") and finger (1–5), e.g. fingering: "R1".`);
    }
    return;
  }
  if (typeof args !== "object" || Array.isArray(args)) return;
  const record = args as { events?: unknown; notes?: unknown };
  const hasEvents = record.events !== undefined;
  const hasNotes = record.notes !== undefined;
  if (requiresSequence && !hasEvents && !hasNotes) {
    throw new Error(`lib/${module} requires args.events or args.notes, and every note must include hand ("L"|"R") and finger (1–5), e.g. fingering: "R1".`);
  }
  if (hasEvents) {
    if (!Array.isArray(record.events) || record.events.length === 0) {
      throw new Error("args.events must be a non-empty array of note events with hand and finger notation.");
    }
    record.events.forEach((event, i) => {
      parseFingering(event, `args.events[${i}]`);
    });
  }
  if (hasNotes) {
    if (!Array.isArray(record.notes) || record.notes.length === 0) {
      throw new Error("args.notes must be a non-empty array of notes, each with hand and finger notation (e.g. { note: \"C4\", fingering: \"R1\" }).");
    }
    record.notes.forEach((item, i) => {
      if (Array.isArray(item)) {
        if (item.length === 0) throw new Error(`args.notes[${i}] chord array must not be empty.`);
        item.forEach((member, j) => parseFingering(member, `args.notes[${i}][${j}]`));
      } else {
        parseFingering(item, `args.notes[${i}]`);
      }
    });
  }
}
