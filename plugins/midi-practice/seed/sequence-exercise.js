// Generic "play this sequence" exercise: Example + You keybeds, falling-notes tracks with ghost markers, Pause/Resume (1-bar resume count-in), optional fingering opt-out, click track, recording, scoring (compare.js), and result submission.
import { compare } from "./compare.js";
import { noteName } from "./theory.js";
import { parseSequence, rangeFor } from "./play.js";

/**
 * args: { title?, instructions?, events|notes (fingering required by default; set fingering: false to opt out),
 *         bpm = 70, beatsPerBar = 4, countInBars = 1, metronome = true, showTrack = true,
 *         fingering = true, toleranceBeats = 0.5, ignoreOctave = false, allowListen = true }
 * Result (api.finish): { summary, attempts: [...], best, bpm, target }
 */
export function mount(el, api, args = {}) {
  const showFingering = args.fingering !== false && args.showFingering !== false;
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
    showFingering,
    ...(args.metronome === false ? { clickTrack: false } : {}),
    onClickTrackChange: (enabled) => { running?.metro?.setMuted(!enabled); },
    toleranceBeats: args.toleranceBeats ?? 0.5,
    ignoreOctave: args.ignoreOctave ?? false,
  });

  const attempts = [];

  const clearTimers = (runObj) => {
    if (!runObj) return;
    for (const t of runObj.timers) clearTimeout(t);
    runObj.timers = [];
  };

  const stopRun = () => {
    if (!running) return;
    running.metro?.stop();
    running.demo?.stop();
    clearTimers(running);
    deck.stopPlay();
    running = null;
    status.textContent = "";
    renderControls();
  };

  const listen = () => {
    stopRun();
    const startAt = api.midi.now() + 200;
    const demo = api.schedule(target, { bpm, startAt, fingering: showFingering });
    const metro = api.metronome({
      bpm,
      beatsPerBar: perBar,
      startAt,
      bars: Math.ceil((lastBeat + 0.5) / perBar),
      muted: !deck.isClickEnabled(),
    });
    deck.startPlay({ zeroAtMs: startAt, mode: "demo", endBeat: lastBeat + 0.5 });
    const current = { kind: "demo", paused: false, pausedBeat: 0, demo, metro, timers: [] };
    running = current;
    status.textContent = "Listening to model…";
    renderControls();
    demo.done.then(() => {
      if (running === current && !current.paused && current.demo === demo) {
        metro.stop();
        running = null;
        status.textContent = "";
        renderControls();
      }
    });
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
    running = { kind: "exercise", paused: false, pausedBeat: 0, metro, timers, recorder };
    for (let i = 0; i < countInBeats; i++) {
      timers.push(setTimeout(() => { status.textContent = `Count-in: ${i + 1} / ${countInBeats}`; }, Math.max(0, startAt + i * beatMs - api.midi.now())));
    }
    timers.push(setTimeout(() => { status.textContent = "Play!"; }, Math.max(0, zero - api.midi.now())));
    const endAt = zero + (lastBeat + 1) * beatMs;
    timers.push(setTimeout(() => finishAttempt(), Math.max(0, endAt - api.midi.now())));
    renderControls();
  };

  const togglePause = () => {
    if (!running) return;
    const beatMs = api.beatMs(bpm);
    if (!running.paused) {
      const b = deck.pause();
      running.paused = true;
      running.pausedBeat = b ?? 0;
      running.metro?.stop();
      running.metro = null;
      running.demo?.stop();
      running.demo = null;
      running.recorder?.pause();
      clearTimers(running);
      status.textContent = "Paused";
      renderControls();
      return;
    }

    // Resume from pausedBeat
    const resumeFromBeat = Math.max(0, running.pausedBeat);
    if (running.kind === "demo") {
      const startAt = api.midi.now() + 120;
      const remaining = Math.max(0.5, lastBeat + 0.5 - resumeFromBeat);
      const demo = api.schedule(target, { bpm, startAt, fromBeat: resumeFromBeat, fingering: showFingering });
      const metro = api.metronome({
        bpm,
        beatsPerBar: perBar,
        startAt,
        bars: Math.ceil(remaining / perBar),
        muted: !deck.isClickEnabled(),
      });
      deck.resume({ zeroAtMs: startAt - resumeFromBeat * beatMs });
      const current = running;
      current.paused = false;
      current.demo = demo;
      current.metro = metro;
      status.textContent = "Listening to model…";
      renderControls();
      demo.done.then(() => {
        if (running === current && !current.paused && current.demo === demo) {
          metro.stop();
          running = null;
          status.textContent = "";
          renderControls();
        }
      });
      return;
    }

    // Live exercise resume: 1-bar count-in leading right back into resumeFromBeat.
    const countInStart = api.midi.now() + 250;
    const resumeAtMs = countInStart + perBar * beatMs;
    const zero = resumeAtMs - resumeFromBeat * beatMs;
    const remaining = Math.max(1, lastBeat + 1 - resumeFromBeat);
    const metro = api.metronome({
      bpm,
      beatsPerBar: perBar,
      startAt: countInStart,
      bars: Math.ceil((perBar + remaining) / perBar),
      muted: !deck.isClickEnabled(),
    });
    running.recorder.resume(zero, { ignoreBeforeMs: resumeAtMs - Math.min(150, beatMs * 0.25) });
    deck.resume({ zeroAtMs: zero, countInStartMs: countInStart, resumeAtMs });
    running.paused = false;
    running.metro = metro;
    running.timers = [];
    for (let i = 0; i < perBar; i++) {
      running.timers.push(setTimeout(() => { status.textContent = `Resuming: ${i + 1} / ${perBar}`; }, Math.max(0, countInStart + i * beatMs - api.midi.now())));
    }
    running.timers.push(setTimeout(() => { status.textContent = "Play!"; }, Math.max(0, resumeAtMs - api.midi.now())));
    const endAt = zero + (lastBeat + 1) * beatMs;
    running.timers.push(setTimeout(() => finishAttempt(), Math.max(0, endAt - api.midi.now())));
    renderControls();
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
      target: target.map((e) => ({
        note: e.note,
        name: noteName(e.note),
        beat: e.beat,
        duration: e.duration,
        ...(e.hand ? { hand: e.hand } : {}),
        ...(e.finger ? { finger: e.finger } : {}),
      })),
    });
  };

  let buttons = [];
  const renderControls = () => {
    for (const b of buttons) b.dispose();
    controls.textContent = "";
    buttons = [
      api.ui.button(controls, { label: attempts.length ? "Try again" : "Start", onClick: start }),
      api.ui.button(controls, { label: running?.paused ? "Resume" : "Pause", onClick: togglePause, variant: "outline", disabled: !running }),
      api.ui.button(controls, { label: "Stop", onClick: () => (running?.recorder ? finishAttempt() : stopRun()), variant: "outline" }),
      ...(args.allowListen !== false ? [api.ui.button(controls, { label: "Listen to model", onClick: listen, variant: "outline" })] : []),
      ...(api.canFinish && attempts.length ? [api.ui.button(controls, { label: "Submit result", onClick: send, variant: "secondary" })] : []),
    ];
  };
  renderControls();
  return stopRun;
}
