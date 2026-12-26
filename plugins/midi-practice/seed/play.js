// Demo: plays a sequence (args.events or args.notes; fingering required by default or opt out via fingering: false) on MIDI out with Pause/Resume and aligned Example + You keybeds.
import { noteNumber } from "./theory.js";

const FINGERING_RE = /^([LR])\s*([1-5])$/i;

/** Normalize "R1".."L5" or { hand: "L"|"R", finger: 1..5 } (required unless args.fingering === false). */
export function parseFingering(item, context = "note") {
  if (typeof item === "string") {
    const m = item.trim().match(FINGERING_RE);
    if (!m) throw new Error(`Invalid fingering at ${context}: "${item}". Use "R1"-"R5" or "L1"-"L5".`);
    return { hand: m[1].toUpperCase(), finger: Number(m[2]) };
  }
  if (item && typeof item === "object" && !Array.isArray(item)) {
    if (item.fingering !== undefined) return parseFingering(item.fingering, context);
    const hand = typeof item.hand === "string" ? item.hand.trim().toUpperCase() : "";
    const finger = typeof item.finger === "string" && /^[1-5]$/.test(item.finger.trim()) ? Number(item.finger.trim()) : item.finger;
    if ((hand === "L" || hand === "R") && Number.isInteger(finger) && finger >= 1 && finger <= 5) {
      return { hand, finger };
    }
  }
  throw new Error(`Missing or invalid fingering at ${context}. Specify hand ("L"|"R") and finger (1-5), e.g. { note: "C4", fingering: "R1" } (or pass fingering: false for long/chordal sequences).`);
}

function parseOptionalHand(handRaw, context = "note") {
  if (handRaw === undefined || handRaw === null) return undefined;
  if (typeof handRaw === "string") {
    const h = handRaw.trim().toUpperCase();
    if (h === "L" || h === "R") return h;
  }
  throw new Error(`Invalid hand at ${context}: ${JSON.stringify(handRaw)}. Expected "L" or "R".`);
}

/**
 * Normalize a sequence into { note, beat, duration, velocity, hand?, finger?, channel? } events.
 * - args.events: [{ note|name, beat, duration?, velocity?, channel?, fingering | hand + finger }]
 * - args.notes: sequence of note items (or chord arrays). When args.fingering === false,
 *   plain strings/numbers ("C4", 60) and hand-only objects ({ note: "C4", hand: "L" }) are also accepted.
 */
export function parseSequence(args = {}) {
  const toNote = (n) => (typeof n === "number" ? n : noteNumber(n));
  const optedOut = args.fingering === false || args.showFingering === false;
  if (Array.isArray(args.events)) {
    if (args.events.length === 0) throw new Error("args.events must not be empty");
    return args.events.map((e, i) => {
      if (!e || typeof e !== "object") throw new Error(`args.events[${i}] must be an object with note`);
      const extra = optedOut
        ? (() => { const hand = parseOptionalHand(e.hand, `args.events[${i}]`); return hand ? { hand } : {}; })()
        : parseFingering(e, `args.events[${i}]`);
      return {
        note: toNote(e.note ?? e.name),
        beat: Number(e.beat ?? 0),
        duration: Number(e.duration ?? 1),
        velocity: e.velocity ?? 96,
        ...extra,
        ...(e.channel ? { channel: e.channel } : {}),
      };
    });
  }
  if (Array.isArray(args.notes)) {
    if (args.notes.length === 0) throw new Error("args.notes must not be empty");
    const step = Number(args.noteBeats ?? 1);
    const events = [];
    args.notes.forEach((item, i) => {
      const members = Array.isArray(item) ? item : [item];
      members.forEach((member, j) => {
        const ctx = Array.isArray(item) ? `args.notes[${i}][${j}]` : `args.notes[${i}]`;
        if (typeof member === "string" || typeof member === "number") {
          if (!optedOut) throw new Error(`Missing fingering at ${ctx}. Use { note: "C4", fingering: "R1" } (or pass fingering: false).`);
          events.push({
            note: toNote(member),
            beat: i * step,
            duration: step * (args.legato ?? 0.9),
            velocity: args.velocity ?? 96,
          });
          return;
        }
        if (!member || typeof member !== "object") {
          throw new Error(`Invalid note at ${ctx}.`);
        }
        const extra = optedOut
          ? (() => { const hand = parseOptionalHand(member.hand, ctx); return hand ? { hand } : {}; })()
          : parseFingering(member, ctx);
        events.push({
          note: toNote(member.note ?? member.name),
          beat: i * step,
          duration: member.duration !== undefined ? Number(member.duration) : step * (args.legato ?? 0.9),
          velocity: member.velocity ?? args.velocity ?? 96,
          ...extra,
          ...(member.channel ? { channel: member.channel } : {}),
        });
      });
    });
    return events;
  }
  throw new Error("Provide args.events or args.notes");
}

/** Keyboard range covering the notes with comfortable octave margins. */
export function rangeFor(events, args = {}) {
  if (args.range) return args.range;
  const notes = events.map((e) => e.note);
  const lo = Math.min(...notes), hi = Math.max(...notes);
  return { from: Math.max(0, Math.floor((lo - 2) / 12) * 12), to: Math.min(127, Math.ceil((hi + 2) / 12) * 12) };
}

export function mount(el, api, args = {}) {
  const showFingering = args.fingering !== false && args.showFingering !== false;
  const events = parseSequence(args);
  const bpm = args.bpm ?? 80;
  const perBar = args.beatsPerBar ?? 4;
  const lastBeat = Math.max(...events.map((e) => e.beat + e.duration));
  if (args.title || args.text) {
    const md = document.createElement("div");
    el.append(md);
    api.ui.markdown(md, [args.title ? `**${args.title}**` : "", args.text ?? ""].filter(Boolean).join("\n\n"));
  }
  const deckBox = document.createElement("div");
  const controls = document.createElement("div");
  controls.className = "mp-actions";
  const status = document.createElement("div");
  status.className = "mp-note";
  el.append(deckBox, controls, status);

  let playing = null;
  let metro = null;
  let state = "idle"; // "idle" | "playing" | "paused"
  let pausedBeat = 0;

  const deck = api.ui.dualDeck(deckBox, {
    ...rangeFor(events, args),
    events,
    bpm,
    beatsPerBar: perBar,
    showTrack: args.showTrack !== false,
    showFingering,
    ...(args.metronome !== undefined ? { clickTrack: Boolean(args.metronome) } : {}),
    onClickTrackChange: (enabled) => { metro?.setMuted(!enabled); },
  });

  let pauseBtn = null;
  const syncPauseButton = () => {
    if (!pauseBtn) return;
    pauseBtn.update({
      label: state === "paused" ? "Resume" : "Pause",
      disabled: state === "idle",
    });
  };

  const stop = () => {
    playing?.stop(); playing = null;
    metro?.stop(); metro = null;
    state = "idle";
    pausedBeat = 0;
    deck.stopPlay();
    status.textContent = "";
    syncPauseButton();
  };

  const play = () => {
    stop();
    const startAt = api.midi.now() + 200;
    const beatMs = api.beatMs(bpm);
    const countIn = args.metronome ? (args.countInBars ?? 1) * perBar : 0;
    const begin = startAt + countIn * beatMs;
    metro = api.metronome({
      bpm,
      beatsPerBar: perBar,
      startAt,
      bars: Math.ceil((countIn + lastBeat) / perBar),
      muted: !deck.isClickEnabled(),
    });
    let current;
    try { current = api.schedule(events, { bpm, startAt: begin, fingering: showFingering }); }
    catch (error) { metro.stop(); metro = null; status.textContent = String(error.message ?? error); return; }
    playing = current;
    state = "playing";
    pausedBeat = 0;
    deck.startPlay({ zeroAtMs: begin, mode: "demo", endBeat: lastBeat + 0.5 });
    status.textContent = `Playing at ${bpm} BPM…`;
    syncPauseButton();
    current.done.then(() => {
      if (playing === current && state === "playing") {
        metro?.stop(); metro = null;
        playing = null;
        state = "idle";
        status.textContent = "";
        syncPauseButton();
      }
    });
  };

  const togglePause = () => {
    if (state === "playing") {
      const b = deck.pause();
      pausedBeat = Math.max(0, b ?? 0);
      playing?.stop(); playing = null;
      metro?.stop(); metro = null;
      state = "paused";
      status.textContent = "Paused";
      syncPauseButton();
      return;
    }
    if (state === "paused") {
      const startAt = api.midi.now() + 120;
      const beatMs = api.beatMs(bpm);
      const remaining = Math.max(0.25, lastBeat - pausedBeat);
      metro = api.metronome({
        bpm,
        beatsPerBar: perBar,
        startAt,
        bars: Math.ceil(remaining / perBar),
        muted: !deck.isClickEnabled(),
      });
      let current;
      try { current = api.schedule(events, { bpm, startAt, fromBeat: pausedBeat, fingering: showFingering }); }
      catch (error) { metro.stop(); metro = null; status.textContent = String(error.message ?? error); return; }
      playing = current;
      state = "playing";
      deck.resume({ zeroAtMs: startAt - pausedBeat * beatMs });
      status.textContent = `Playing at ${bpm} BPM…`;
      syncPauseButton();
      current.done.then(() => {
        if (playing === current && state === "playing") {
          metro?.stop(); metro = null;
          playing = null;
          state = "idle";
          status.textContent = "";
          syncPauseButton();
        }
      });
    }
  };

  api.ui.button(controls, { label: "Play", onClick: play });
  pauseBtn = api.ui.button(controls, { label: "Pause", onClick: togglePause, variant: "outline", disabled: true });
  api.ui.button(controls, { label: "Stop", onClick: stop, variant: "outline" });
  if (args.autoplay !== false) play();
  return stop;
}
