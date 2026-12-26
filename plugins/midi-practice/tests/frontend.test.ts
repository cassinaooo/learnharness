import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { eventsToNotes } from "../src/api.ts";
import { classifySpecifier, resolveSpecifier, rewriteImports } from "../src/loader.ts";
import { encodeMidi, noteName, parseMidi } from "../src/midi.ts";
import { computeKeyboardLayout } from "../src/widgets.ts";
// Seed modules are plain browser ESM without DOM use at import time.
import { compare } from "../seed/compare.js";
import { chord, identifyChord, noteNumber, scale } from "../seed/theory.js";
import { parseFingering, parseSequence } from "../seed/play.js";

describe("MIDI parsing", () => {
  it("parses channel messages, note-on velocity 0 and pitch bend", () => {
    assert.deepEqual(parseMidi([0x91, 60, 100], 5), { type: "noteon", channel: 2, note: 60, velocity: 100, time: 5, raw: [0x91, 60, 100] });
    assert.equal(parseMidi([0x90, 60, 0], 0)?.type, "noteoff");
    assert.deepEqual(parseMidi([0xb0, 64, 127], 0), { type: "cc", channel: 1, controller: 64, value: 127, time: 0, raw: [0xb0, 64, 127] });
    assert.equal((parseMidi([0xe0, 0, 64], 0) as { value: number }).value, 0);
    assert.equal((parseMidi([0xe0, 0, 0], 0) as { value: number }).value, -8192);
    assert.equal(parseMidi([0xf8], 0)?.type, "other");
  });
  it("encodes events and validates ranges", () => {
    assert.deepEqual(encodeMidi({ type: "noteon", note: 60 }, 10), [0x99, 60, 100]);
    assert.deepEqual(encodeMidi({ type: "pitchbend", value: 8191, channel: 1 }, 1), [0xe0, 127, 127]);
    assert.throws(() => encodeMidi({ type: "noteon", note: 128 }, 1), /note/);
    assert.throws(() => encodeMidi({ type: "cc", controller: 1, value: 1, channel: 17 }, 1), /channel/);
    assert.equal(noteName(60), "C4");
  });
  it("pairs recorded events into notes", () => {
    assert.deepEqual(eventsToNotes([
      { t: 0, type: "noteon", channel: 1, note: 60, velocity: 90 },
      { t: 10, type: "noteon", channel: 1, note: 64, velocity: 80 },
      { t: 500, type: "noteoff", channel: 1, note: 60 },
      { t: 20, type: "cc", channel: 1, controller: 64, value: 127 },
    ]), [
      { note: 60, start: 0, duration: 500, velocity: 90, channel: 1 },
      { note: 64, start: 10, duration: null, velocity: 80, channel: 1 },
    ]);
  });
});

describe("lib/ loader", () => {
  it("classifies and resolves specifiers within lib/", () => {
    assert.equal(classifySpecifier("./a.js"), "relative");
    assert.equal(classifySpecifier("https://esm.sh/x"), "url");
    assert.equal(classifySpecifier("lodash"), "bare");
    assert.equal(resolveSpecifier("sub/a.js", "../b.js"), "b.js");
    assert.equal(resolveSpecifier("a.js", "./sub/c.js"), "sub/c.js");
    assert.throws(() => resolveSpecifier("a.js", "../x.js"), /leaves lib/);
  });
  it("rewrites static, re-export and literal dynamic imports", async () => {
    const source = `import a from "./a.js";\nexport * from './sub/b.js';\nconst c = await import("./c.js");\nimport x from "https://esm.sh/x";\nimport(name);\nimport.meta.url;`;
    const seen: string[] = [];
    const out = await rewriteImports(source, "main.js", async (p) => { seen.push(p); return `blob:${p}`; });
    assert.deepEqual(seen, ["a.js", "sub/b.js", "c.js"]);
    assert.match(out, /import a from "blob:a\.js"/);
    assert.match(out, /export \* from 'blob:sub\/b\.js'/);
    assert.match(out, /import\("blob:c\.js"\)/);
    assert.match(out, /https:\/\/esm\.sh\/x/);
    await assert.rejects(rewriteImports(`import _ from "lodash";`, "m.js", async (p) => p), /Bare import/);
  });
});

describe("seed modules", () => {
  it("theory: names, scales, chords", () => {
    assert.equal(noteNumber("C4"), 60);
    assert.equal(noteNumber("Eb3"), 51);
    assert.equal(noteNumber("Sol"), 67);
    assert.deepEqual(scale("C4", "major"), [60, 62, 64, 65, 67, 69, 71, 72]);
    assert.deepEqual(chord("C4", "maj", { inversion: 1 }), [64, 67, 72]);
    assert.equal(identifyChord([64, 67, 72]), "C maj/E");
  });
  it("play: parses notes and chords into beats with mandatory fingering", () => {
    const parsed = parseSequence({
      notes: [
        { note: "C4", fingering: "R1" },
        [{ note: 60, hand: "L", finger: 5 }, { note: 64, fingering: "R3" }],
      ],
      noteBeats: 2,
      legato: 1,
    });
    assert.deepEqual(
      parsed.map((e: { note: number; beat: number; duration: number; hand: string; finger: number }) => [e.note, e.beat, e.duration, e.hand, e.finger]),
      [[60, 0, 2, "R", 1], [60, 2, 2, "L", 5], [64, 2, 2, "R", 3]],
    );
    assert.deepEqual(parseFingering("l4"), { hand: "L", finger: 4 });
    assert.throws(() => parseSequence({ notes: ["C4", "D4"] }), /Missing fingering/);
    assert.throws(() => parseSequence({ events: [{ note: "C4", beat: 0 }] }), /Missing or invalid fingering/);
    // Opt-out via fingering: false accepts plain note strings/chords and optional hand tags.
    const optedOut = parseSequence({
      fingering: false,
      notes: [["C3", "G3"], { note: "E4", hand: "R" }],
      noteBeats: 2,
      legato: 1,
    });
    assert.deepEqual(
      optedOut.map((e: { note: number; beat: number; hand?: string; finger?: number }) => [e.note, e.beat, e.hand, e.finger]),
      [[48, 0, undefined, undefined], [55, 0, undefined, undefined], [64, 2, "R", undefined]],
    );
  });
  it("widgets: computes aligned white/black keyboard geometry", () => {
    const layout = computeKeyboardLayout(49, 73); // C#3..C#5 expands cleanly to C3..D5
    assert.equal(layout.from, 48);
    assert.equal(layout.to, 74);
    assert.ok(layout.byNote.get(60) && !layout.byNote.get(60)!.black);
    assert.ok(layout.byNote.get(61) && layout.byNote.get(61)!.black);
    assert.ok(layout.octaves.length >= 2);
  });
  it("compare: correct, wrong, missed, extra and timing", () => {
    const target = [{ note: 60, beat: 0 }, { note: 62, beat: 1 }, { note: 64, beat: 2 }, { note: 65, beat: 3 }];
    // 120 bpm → 500ms per beat.
    const played = [
      { note: 60, start: 20, duration: 400, velocity: 90 },
      { note: 63, start: 510, duration: 400, velocity: 80 }, // wrong (62 expected)
      { note: 64, start: 980, duration: 400, velocity: 70 },
      { note: 70, start: 2000, duration: 100, velocity: 50 }, // extra
    ];
    const r = compare(target, played, { bpm: 120 });
    assert.deepEqual(r.counts, { target: 4, correct: 2, wrong: 1, missed: 1, extra: 1 });
    assert.deepEqual(r.wrong, [{ expected: 62, played: 63, beat: 1, offsetMs: 10 }]);
    assert.deepEqual(r.missed, [{ note: 65, beat: 3 }]);
    assert.equal(r.timing?.meanMs, 0);
    assert.match(r.summary, /2\/4/);
  });
});
