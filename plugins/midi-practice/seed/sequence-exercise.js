// Generic "play this sequence" exercise: Example + You keybeds, falling-notes tracks with ghost markers, mandatory fingering, count-in + metronome, recording, scoring (compare.js), and result submission.
import { compare } from "./compare.js";
import { noteName } from "./theory.js";
import { parseSequence, rangeFor } from "./play.js";

/**
 * args: { title?, instructions?, events|notes (mandatory fingering — see play.js),
 *         bpm = 70, beatsPerBar = 4, countInBars = 1, metronome = true, showTrack = true,
 *         toleranceBeats = 0.5, ignoreOctave = false, allowListen = true }
 * Result (api.finish): { summary, attempts: [...], best, bpm, target }
 */
export function mount(el, api, args = {}) {
  const target = parseSequence(args);
  const bpm = args.bpm ?? 70;
  const perBar = args.beatsPerBar ?? 4;
  const countInBeats = (args.countInBars ?? 1) * perBar;
  const lastBeat = Math.max(...target.map((e) => e.beat + e.duration));

  const md = document.createElement("div");
  el.append(md);
  const intro = [
    args.title ? `**${args.title}**` : null,
    args.instructions ?? null,
    `${bpm} BPM · ${countInBeats}-beat count-in · ${target.length} notes`,
  ].filter(Boolean).join("\n\n");
  api.ui.markdown(md, intro);

  const deckBox = document.createElement("div");
  const status = document.createElement("div");
  status.className = "mp-note";
  const controls = document.createElement("div");
  controls.className = "mp-actions";
  const resultBox = document.createElement("div");
  el.append(deckBox, status, controls, resultBox);

  let running = null;

  const deck = api.ui.dualDeck(deckBox, {
    ...rangeFor(target, args),
    events: target,
    bpm,
    beatsPerBar: perBar,
    showTrack: args.showTrack !== false,
    ...(args.metronome === false ? { clickTrack: false } : {}),
    onClickTrackChange: (enabled) => { running?.metro?.setMuted(!enabled); },
    toleranceBeats: args.toleranceBeats ?? 0.5,
    ignoreOctave: args.ignoreOctave ?? false,
  });

  const attempts = [];

  const stopRun = () => {
    if (!running) return;
    running.metro?.stop();
    running.demo?.stop();
    for (const t of running.timers) clearTimeout(t);
    deck.stopPlay();
    running = null;
  };

  const listen = () => {
    stopRun();
    const startAt = api.midi.now() + 200;
    const demo = api.schedule(target, { bpm, startAt });
    const metro = api.metronome({
      bpm,
      beatsPerBar: perBar,
      startAt,
      bars: Math.ceil((lastBeat + 0.5) / perBar),
      muted: !deck.isClickEnabled(),
    });
    deck.startPlay({ zeroAtMs: startAt, mode: "demo", endBeat: lastBeat + 0.5 });
    running = { demo, metro, timers: [] };
    status.textContent = "Listening to model…";
    demo.done.then(() => { if (running?.demo === demo) { metro.stop(); running = null; status.textContent = ""; } });
  };

  const start = () => {
    stopRun();
    resultBox.textContent = "";
    const beatMs = api.beatMs(bpm);
    const startAt = api.midi.now() + 300;
    const zero = startAt + countInBeats * beatMs; // beat 0 of the exercise
    const recorder = api.recorder();
    recorder.start(zero);
    const metro = api.metronome({
      bpm,
      beatsPerBar: perBar,
      startAt,
      bars: Math.ceil((countInBeats + lastBeat + 1) / perBar),
      muted: !deck.isClickEnabled(),
    });
    deck.startPlay({ zeroAtMs: zero, mode: "exercise", endBeat: lastBeat + 1 });
    const timers = [];
    running = { metro, timers, recorder };
    for (let i = 0; i < countInBeats; i++) {
      timers.push(setTimeout(() => { status.textContent = `Count-in: ${i + 1} / ${countInBeats}`; }, Math.max(0, startAt + i * beatMs - api.midi.now())));
    }
    timers.push(setTimeout(() => { status.textContent = "Play!"; }, Math.max(0, zero - api.midi.now())));
    const endAt = zero + (lastBeat + 1) * beatMs;
    timers.push(setTimeout(() => finishAttempt(), Math.max(0, endAt - api.midi.now())));
  };

  const finishAttempt = () => {
    if (!running?.recorder) return;
    const recorder = running.recorder;
    recorder.stop();
    stopRun();
    const played = recorder.notes();
    const result = compare(target, played, { bpm, toleranceBeats: args.toleranceBeats ?? 0.5, ignoreOctave: args.ignoreOctave ?? false });
    const { matches, ...compact } = result;
    attempts.push({ ...compact, playedCount: played.length, at: new Date().toISOString() });
    status.textContent = "";
    resultBox.textContent = "";
    api.ui.attemptSummary(resultBox, {
      attemptNumber: attempts.length,
      score: result.score,
      counts: result.counts,
      timing: result.timing,
      target,
      matches,
      wrong: result.wrong,
      missed: result.missed,
    });
    renderControls();
  };

  const send = async () => {
    stopRun();
    const best = attempts.reduce((a, b) => (b.score > (a?.score ?? -1) ? b : a), null);
    const last = attempts[attempts.length - 1];
    await api.finish({
      summary: attempts.length
        ? `${attempts.length} attempt(s). Latest: ${last.summary}. Best score: ${Math.round(best.score * 100)}%.`
        : "No attempts recorded.",
      attempts, best, bpm, title: args.title ?? null,
      target: target.map((e) => ({ note: e.note, name: noteName(e.note), beat: e.beat, duration: e.duration, hand: e.hand, finger: e.finger })),
    });
  };

  let buttons = [];
  const renderControls = () => {
    for (const b of buttons) b.dispose();
    controls.textContent = "";
    buttons = [
      api.ui.button(controls, { label: attempts.length ? "Try again" : "Start", onClick: start }),
      api.ui.button(controls, { label: "Stop", onClick: () => (running?.recorder ? finishAttempt() : stopRun()), variant: "outline" }),
      ...(args.allowListen !== false ? [api.ui.button(controls, { label: "Listen to model", onClick: listen, variant: "outline" })] : []),
      ...(api.canFinish && attempts.length ? [api.ui.button(controls, { label: "Submit result", onClick: send, variant: "secondary" })] : []),
    ];
  };
  renderControls();
  return stopRun;
}
