// Compare recorded execution against target: correct/wrong/missed/extra notes, timing (ms & beats), velocity, and duration.

/**
 * target: [{ note, beat, duration? }] (beats a partir do tempo 0)
 * played: [{ note, start, duration?, velocity }] (ms relativos ao tempo 0 — ex.: api.recorder().notes() com start(origin))
 * options: { bpm, toleranceBeats = 0.5, ignoreOctave = false }
 * Retorna { score, counts, timing, velocity, matches, missed, extra, summary }.
 * @param {{ note: number, beat: number, duration?: number }[]} target
 * @param {{ note: number, start: number, duration?: number | null, velocity: number }[]} played
 * @param {{ bpm: number, toleranceBeats?: number, ignoreOctave?: boolean }} options
 */
export function compare(target, played, { bpm, toleranceBeats = 0.5, ignoreOctave = false } = {}) {
  if (!(bpm > 0)) throw new Error("compare: bpm is required");
  const beatMs = 60000 / bpm;
  const same = (a, b) => (ignoreOctave ? a % 12 === b % 12 : a === b);
  const expected = target.map((t, i) => ({ ...t, index: i, time: t.beat * beatMs }));
  const pending = played.map((p, i) => ({ ...p, index: i }));
  const used = new Set();
  const matches = [];
  const missed = [];

  // Greedy in target order: closest unused played note with the same pitch inside the window.
  for (const t of expected) {
    let best = null;
    for (const p of pending) {
      if (used.has(p.index) || !same(p.note, t.note)) continue;
      const dt = p.start - t.time;
      if (Math.abs(dt) > toleranceBeats * beatMs) continue;
      if (!best || Math.abs(dt) < Math.abs(best.dt)) best = { p, dt };
    }
    if (best) {
      used.add(best.p.index);
      const durationBeats = best.p.duration == null ? null : best.p.duration / beatMs;
      matches.push({
        note: t.note, beat: t.beat, offsetMs: Math.round(best.dt), offsetBeats: round(best.dt / beatMs, 3),
        velocity: best.p.velocity, expectedDuration: t.duration ?? null, playedDuration: durationBeats == null ? null : round(durationBeats, 2),
      });
    } else missed.push({ note: t.note, beat: t.beat });
  }

  // Unmatched played notes: "wrong" if one sits near a missed target time, else "extra".
  const extra = [];
  const wrong = [];
  for (const p of pending) {
    if (used.has(p.index)) continue;
    const nearMiss = missed.find((m) => !m.wrongNote && Math.abs(p.start - m.beat * beatMs) <= toleranceBeats * beatMs);
    if (nearMiss) { nearMiss.wrongNote = p.note; wrong.push({ expected: nearMiss.note, played: p.note, beat: nearMiss.beat, offsetMs: Math.round(p.start - nearMiss.beat * beatMs) }); }
    else extra.push({ note: p.note, atBeat: round(p.start / beatMs, 2), velocity: p.velocity });
  }

  const offsets = matches.map((m) => m.offsetMs);
  const timing = offsets.length ? {
    meanMs: Math.round(mean(offsets)),
    meanAbsMs: Math.round(mean(offsets.map(Math.abs))),
    stdevMs: Math.round(stdev(offsets)),
    tendency: mean(offsets) > 15 ? "late" : mean(offsets) < -15 ? "early" : "on time",
  } : null;
  const velocities = matches.map((m) => m.velocity);
  const velocity = velocities.length ? { mean: Math.round(mean(velocities)), min: Math.min(...velocities), max: Math.max(...velocities), stdev: Math.round(stdev(velocities)) } : null;
  const counts = { target: target.length, correct: matches.length, wrong: wrong.length, missed: missed.length - wrong.length, extra: extra.length };
  const score = target.length ? round(Math.max(0, (matches.length - 0.5 * extra.length) / target.length), 3) : 0;
  const summary = [
    `**${counts.correct}/${counts.target}** correct`,
    counts.wrong ? `${counts.wrong} wrong` : null,
    counts.missed ? `${counts.missed} missed` : null,
    counts.extra ? `${counts.extra} extra` : null,
    timing ? `avg timing ${timing.meanMs > 0 ? "+" : ""}${timing.meanMs} ms (${timing.tendency}, ±${timing.stdevMs} ms)` : null,
  ].filter(Boolean).join(" · ");
  return { score, counts, timing, velocity, matches, wrong, missed: missed.filter((m) => m.wrongNote === undefined).map(({ note, beat }) => ({ note, beat })), extra, summary };
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const stdev = (xs) => { const m = mean(xs); return Math.sqrt(mean(xs.map((x) => (x - m) ** 2))); };
const round = (x, digits) => Math.round(x * 10 ** digits) / 10 ** digits;
